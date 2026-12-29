import assert from "node:assert/strict";
import { test } from "node:test";
import { explainCacheMiss } from "../src/explain.ts";

test("cache misses name the prompt, tool, history, model and idle causes", () => {
	let id = 0, clock = Date.parse("2026-11-27T10:00:00Z");
	const entry = (fields: object, minutes = 1) => ({ id: String(++id), timestamp: new Date(clock += minutes * 60_000).toISOString(), ...fields });
	// `minutes` pass before the request begins, `slow` more while it generates.
	const reply = (cacheRead: number, cacheWrite: number, minutes = 1, model = "fable", slow = 0, provider = "claude-bridge") => entry({
		type: "message",
		message: { role: "assistant", provider, model, timestamp: clock + minutes * 60_000, usage: { input: cacheRead + cacheWrite ? 2 : 0, cacheRead, cacheWrite, cost: { input: 0, cacheWrite: cacheWrite / 100_000 } } },
	}, minutes + slow);
	const system = (message: object) => entry({ type: "message", message: { role: "system", content: "", ...message } });
	const explain = (branch: any[], ttlMs = 3_600_000) => explainCacheMiss(branch, branch.at(-1).id, ttlMs);
	const head = system({ sections: { rules: "<rules>\n- keep\n</rules>", pinote: "same line\nold instructions here" }, toolsAdded: [{ name: "pinote_tags" }, { name: "browser" }] });
	const first = reply(0, 60_000);

	assert.equal(explain([head, first, reply(60_000, 500)]), undefined, "cache hit");
	assert.equal(explain([head, first, reply(0, 0)]), undefined, "failed request without usage");
	assert.deepEqual(explain([head, first, reply(8_000, 52_000, 1, "gpt", 0, "openai-codex")])!.causes, ["model changed: claude-bridge/fable → openai-codex/gpt"]);
	// A provider that never reports caching has no misses; one that did, and now reads nothing, has.
	const uncached = (provider: string): any => { const full: any = reply(0, 0, 1, "gpt", 0, provider); full.message.usage.input = 60_000; return full; };
	assert.equal(explain([head, uncached("local"), uncached("local")]), undefined);
	assert.equal(explain([head, first, uncached("local")]), undefined, "another provider's cache reports");
	const refresh = entry({ type: "usage", kind: "cache_warm", provider: "local", model: "gpt", usage: { input: 0, cacheRead: 60_000, cacheWrite: 0 } });
	assert.match(explain([head, uncached("local"), refresh, uncached("local")])!.causes[0], /^unknown/);
	// A server-side fallback answers under the requested model's name.
	const fallback: any = reply(8_000, 52_000);
	fallback.message.responseModel = "opus";
	assert.deepEqual(explain([head, first, fallback])!.causes, ["model changed: claude-bridge/fable → claude-bridge/fable (answered by opus)"]);
	assert.deepEqual(explain([head, reply(0, 60_000, 1, "gpt", 0, "openai-codex"), uncached("openai-codex")])!.causes, ["unknown: no prompt, tool or history change recorded"]);
	// The lifetime is the caller's; Pi's cache warming for the model counts as use.
	const warm = () => entry({ type: "usage", kind: "cache_warm", provider: "claude-bridge", model: "fable" }, 4);
	assert.deepEqual(explain([head, reply(0, 60_000), reply(8_000, 52_000, 8)], 300_000)!.causes, ["idle 8 min: cache expired"]);
	assert.match(explain([head, reply(0, 60_000), warm(), reply(8_000, 52_000, 4)], 300_000)!.causes[0], /^unknown/);
	// The cache was last used when the previous request began, not when its response ended, and a refresh
	// sent while the missing response streamed came too late.
	assert.deepEqual(explain([head, reply(0, 60_000, 1, "fable", 8), reply(8_000, 52_000)], 300_000)!.causes, ["idle 9 min: cache expired"]);
	assert.deepEqual(explain([head, reply(0, 60_000), warm(), reply(8_000, 52_000, -1, "fable", 2)], 120_000)!.causes, ["idle 3 min: cache expired"]);
	assert.equal(explain([head, reply(0, 60_000)]), undefined, "first request");

	const delta = system({
		sections: { pinote: "same line\nnew instructions here", extra: "<extra/>", rules: null },
		toolsAdded: [{ name: "pinote_tags", description: "redefined" }, { name: "delegate" }],
		toolsRemoved: [{ name: "pinote_tags" }, "browser"],
	});
	// A failed request between the two replies is not the baseline.
	assert.deepEqual(explain([head, first, reply(0, 0), delta, reply(8_000, 52_000)]), {
		rewritten: 52_002, read: 8_000, cost: 0.52,
		causes: [
			"prompt section changed: pinote\n- old instructions here\n+ new instructions here",
			"prompt section added: extra",
			"prompt section removed: rules",
			"tools changed: ~pinote_tags, +delegate, -browser",
		],
	});
	// None of these explain a miss: a slow response with an entry written 61 minutes into it (its request
	// began an hour earlier), a retry omitting its own failed reply, an edit to a compacted-away entry.
	const user = () => entry({ type: "message", message: { role: "user", content: "prompt" } });
	const failed = reply(0, 0), dropped = user(), kept = user();
	assert.deepEqual(explain([
		head, dropped, kept, entry({ type: "compaction", firstKeptEntryId: kept.id }), reply(0, 60_000), failed,
		entry({ type: "context_edit", targetId: failed.id }), entry({ type: "context_edit", targetId: dropped.id, replacement: null }),
		entry({ type: "session_info" }, 61), reply(8_000, 52_000, -60, "fable", 61),
	])!.causes, ["unknown: no prompt, tool or history change recorded (trace with CLAUDE_BRIDGE_TRACE_DIR)"]);
	const rewritten = explain([head, reply(0, 60_000), entry({ type: "compaction" }), entry({ type: "context_edit", targetId: head.id }), reply(8_000, 30_000, 90, "opus")])!.causes;
	assert.deepEqual(rewritten.slice(0, 3), [
		"model changed: claude-bridge/fable → claude-bridge/opus",
		"compaction rewrote the history",
		"a context edit replaced or removed an earlier entry",
	]);
	assert.match(rewritten[3], /^idle \d+ min: cache expired$/);
	assert.equal(rewritten.length, 4);

	// The bridge keeps a running query's prompt and tools until a new query starts: a change made
	// between a tool call and its continuation, which still hit the cache, explains that query's miss.
	const toolUse = (cacheRead: number, cacheWrite: number): any => { const call: any = reply(cacheRead, cacheWrite); call.message.stopReason = "toolUse"; return call; };
	const result = () => entry({ type: "message", message: { role: "toolResult" } });
	const propose = { name: "pinote_propose", description: "Propose a task" };
	const base = [system({ sections: { rules: "old" }, toolsAdded: [propose] }), first];
	const swap = system({ sections: { rules: "new" }, toolsAdded: [{ name: "pinote_add_prs" }], toolsRemoved: [{ name: "pinote_propose" }] });
	const late = ["prompt section changed: rules (applied late by the bridge)\n- old\n+ new", "tools changed: +pinote_add_prs, -pinote_propose (applied late by the bridge)"];
	assert.deepEqual(explain([...base, toolUse(60_000, 500), result(), swap, reply(60_500, 500), user(), reply(8_000, 53_000)])!.causes, late);
	// A change after that query ended is not late; an edit to the pending tool result does not end it.
	const pending = result();
	assert.deepEqual(explain([
		...base, toolUse(60_000, 500), pending, entry({ type: "context_edit", targetId: pending.id }), swap, reply(60_500, 500),
		system({ toolsAdded: [{ name: "browser" }] }), reply(8_000, 53_000),
	])!.causes, [late[0], "tools changed: +pinote_add_prs, -pinote_propose (applied late by the bridge)", "tools changed: +browser"]);
	// Neither does one that drops the result: the next request starts a query and is sent the change.
	const omitted = result();
	assert.deepEqual(explain([...base, toolUse(60_000, 500), omitted, entry({ type: "context_edit", targetId: omitted.id, replacement: null }), swap, user(), reply(8_000, 53_000)])!.causes,
		[late[0].replace(" (applied late by the bridge)", ""), "tools changed: +pinote_add_prs, -pinote_propose"]);
	// A continuation keeps the running query's prompt: a change before it explains no miss.
	assert.match(explain([...base, toolUse(60_000, 500), result(), swap, reply(8_000, 53_000)])!.causes[0], /^unknown/);
	// Compaction ends the running query too, so its first reply is the one that pays.
	assert.deepEqual(explain([...base, toolUse(60_000, 500), result(), swap, toolUse(60_500, 500), result(), entry({ type: "compaction" }), reply(8_000, 30_000)])!.causes,
		[...late, "compaction rewrote the history"]);
	// Not late: a change that took effect at a new query (first reply, after compaction or tree
	// navigation, other provider), or one undone before the next query began.
	const unknown = (branch: any[]) => assert.match(explain([...base, ...branch, reply(8_000, 53_000)])!.causes[0], /^unknown/);
	unknown([swap, reply(8_000, 52_000), user()]);
	unknown([toolUse(60_000, 500), result(), entry({ type: "compaction" }), swap, reply(8_000, 30_000), user()]);
	unknown([toolUse(60_000, 500), result(), entry({ type: "branch_summary" }), swap, reply(8_000, 30_000), user()]);
	const other = toolUse(60_000, 500);
	other.message.provider = "openai-codex";
	unknown([other, result(), swap, reply(60_500, 500), user()]);
	const undo = system({ sections: { rules: "old" }, toolsAdded: [propose], toolsRemoved: ["pinote_add_prs"] });
	unknown([toolUse(60_000, 500), result(), swap, reply(60_500, 500), user(), undo]);
	// The bridge applies a new thinking level like a prompt change, and resends the history after a cut-off run.
	const at = (thinkingLevel: string, message: any) => { message.message.thinkingLevel = thinkingLevel; return message; };
	assert.deepEqual(explain([head, at("medium", reply(0, 60_000)), at("high", reply(8_000, 53_000))])!.causes, ["thinking level changed: medium → high"]);
	assert.deepEqual(explain([head, at("medium", toolUse(0, 60_000)), result(), at("high", reply(60_000, 500)), user(), at("high", reply(8_000, 53_000))])!.causes,
		["thinking level changed: medium → high (applied late by the bridge)"]);
	const cut = toolUse(60_000, 500);
	cut.message.content = [{ type: "toolCall", id: "1" }];
	assert.deepEqual(explain([...base, cut, user(), reply(8_000, 53_000)])!.causes, ["the previous run was cut off during a tool call"]);
	// Removing a section and restoring it moves it to the end of the prompt.
	const order = [system({ sections: { rules: "old", docs: "same" } }), first, toolUse(60_000, 500), result(), system({ sections: { rules: null } })];
	assert.deepEqual(explain([...order, reply(60_500, 500), system({ sections: { rules: "old" } }), reply(8_000, 53_000)])!.causes, ["prompt sections reordered (applied late by the bridge)"]);
});
