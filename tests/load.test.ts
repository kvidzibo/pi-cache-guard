import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, statSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";

const root = fileURLToPath(new URL("../", import.meta.url));
const guarded = { provider: "anthropic", id: "claude-fable-5-2" };
const fallback = { provider: "anthropic", id: "claude-opus-5-5" };

test("manifest loads through Pi and the input gate asks before a predicted cache miss", async (t) => {
	const home = mkdtempSync(join(tmpdir(), "pi-cache-guard-load-"));
	const previous = process.env.PI_CODING_AGENT_DIR;
	const previousState = process.env.XDG_STATE_HOME;
	process.env.PI_CODING_AGENT_DIR = process.env.XDG_STATE_HOME = home;
	t.after(() => {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
		if (previousState === undefined) delete process.env.XDG_STATE_HOME;
		else process.env.XDG_STATE_HOME = previousState;
		rmSync(home, { recursive: true, force: true });
	});
	const configure = (config: unknown) =>
		writeFileSync(join(home, "pi-cache-guard.json"), typeof config === "string" ? config : JSON.stringify(config));

	const { loadExtensions } = await import(new URL("./core/extensions/loader.js", import.meta.resolve("@earendil-works/pi-coding-agent")).href);
	const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
	const result = await loadExtensions(manifest.pi.extensions.map((path: string) => join(root, path)), home);
	assert.deepEqual(result.errors, []);
	assert.equal(result.extensions.length, 1);
	const extension = result.extensions[0];
	assert.equal(extension.tools.size, 0);
	assert.deepEqual([...extension.commands.keys()], ["pi-cache-guard"]);

	// The loader's API stub cannot switch models; record the calls instead.
	const switched: unknown[] = [];
	let canSwitch = true;
	result.runtime.getSettings = () => ({ compaction: { keepRecentTokens: 10 } });
	result.runtime.getThinkingLevel = () => "medium";
	result.runtime.setModel = async (model: unknown) => { switched.push(model); return canSwitch; };

	const input = extension.handlers.get("input")[0];
	const dialogs: { title: string; options: string[] }[] = [];
	const notices: string[] = [];
	let editor: string | undefined;
	let history: string[] = [];
	let lastContext: any;
	const send = async (pick: (options: string[]) => string | undefined, overrides: Record<string, unknown> = {}, event: Record<string, unknown> = {}) => {
		editor = undefined;
		lastContext = {
			hasUI: true,
			isIdle: () => true,
			model: guarded,
			getContextUsage: () => ({ tokens: 143_000, contextWindow: 1_000_000, percent: 14.3 }),
			// Twelve minutes idle against the five-minute default lifetime.
			sessionManager: {
				getSessionId: () => "example",
				getBranch: () => [{ type: "message", message: { role: "assistant", provider: guarded.provider, model: guarded.id, timestamp: Date.now() - 12 * 60_000, stopReason: "stop" } }],
				getLeafEntry: () => undefined,
				buildSessionProjection: () => ({ entries: history.map((content) => ({ sourceEntry: { type: "message" }, messages: [{ role: "user", content }] })) }),
			},
			modelRegistry: { find: (provider: string, id: string) => provider === fallback.provider && id === fallback.id ? fallback : undefined },
			ui: {
				select: async (title: string, options: string[]) => { dialogs.push({ title, options }); return pick(options); },
				notify: (text: string) => notices.push(text),
				getEditorText: () => editor ?? "",
				setEditorText: (text: string) => { editor = text; },
			},
			...overrides,
		};
		const outcome = await input({ type: "input", text: "continue", source: "interactive", ...event }, lastContext);
		return outcome?.action ?? "continue";
	};
	const never = () => assert.fail("no dialog expected");
	const logged = () => readFileSync(join(home, "pi-cache-guard", readdirSync(join(home, "pi-cache-guard")).at(-1)!), "utf8").trimEnd().split("\n").map((line) => JSON.parse(line));

	// Nothing is guarded until models are chosen.
	assert.equal(await send(never), "continue");

	configure({ models: ["anthropic/claude-fable-5-2"], fallback: "anthropic/claude-opus-5-5" });
	assert.equal(await send((options) => options[0]), "continue");
	assert.match(dialogs[0].title, /likely to miss the prompt cache\nanthropic\/claude-fable-5-2 · 143k tokens of context · idle for 12m, cache lifetime 5m/);
	assert.deepEqual(dialogs[0].options, ["Send anyway", "Switch to anthropic/claude-opus-5-5 and send", "Cancel"]);
	assert.deepEqual([switched, editor], [[], undefined]);

	assert.equal(await send((options) => options[1]), "continue");
	assert.deepEqual([switched, editor], [[fallback], undefined]);

	// Several fallbacks are offered in order, without the current model.
	configure({ models: ["anthropic/claude-fable-5-2"], fallback: ["openai/other", "anthropic/claude-fable-5-2", "anthropic/claude-opus-5-5"] });
	assert.equal(await send((options) => options[2]), "continue");
	assert.deepEqual(dialogs.at(-1)!.options, ["Send anyway", "Switch to openai/other and send", "Switch to anthropic/claude-opus-5-5 and send", "Cancel"]);
	assert.deepEqual(switched, [fallback, fallback]);
	configure({ models: ["anthropic/claude-fable-5-2"], fallback: "anthropic/claude-opus-5-5" });

	// Cancel and Escape return the prompt to the editor.
	assert.equal(await send((options) => options[2]), "handled");
	assert.equal(editor, "continue");
	assert.equal(await send(() => undefined), "handled");
	assert.equal(editor, "continue");

	// A fallback that cannot be selected must not send the prompt on the guarded model.
	canSwitch = false;
	assert.equal(await send((options) => options[1]), "handled");
	assert.equal(editor, "continue");
	assert.match(notices.pop()!, /cannot switch to anthropic\/claude-opus-5-5; prompt not sent/);
	assert.equal(notices.length, 0);

	// The log says what was asked, the answer and its result, and why a prompt was not asked about, without its text.
	assert.equal(await send(never, { getContextUsage: () => ({ tokens: 42_000 }) }, { text: "private words" }), "continue");
	assert.deepEqual(logged().slice(-4).map(({ time, ...entry }) => entry), [
		{ session: "example", event: "asked", reason: "idle for 12m, cache lifetime 5m", model: "anthropic/claude-fable-5-2", tokens: 143_000, threshold: 100_000, lifetimeSeconds: 300 },
		{ session: "example", event: "answered", choice: "Switch to anthropic/claude-opus-5-5 and send", idle: true },
		{ session: "example", event: "switch failed", from: "anthropic/claude-fable-5-2", to: "anthropic/claude-opus-5-5", error: "no credentials for the model" },
		{ session: "example", event: "not asked", reason: "below threshold", model: "anthropic/claude-fable-5-2", tokens: 42_000, threshold: 100_000, lifetimeSeconds: 300 },
	]);

	// Compacting is offered first once there is history older than the part Pi keeps. The prompt waits for it, and
	// one queued meanwhile stays behind.
	history = ["old ".repeat(100), "recent ".repeat(100)];
	const order: string[] = [];
	let finish: { onComplete: () => void; onError: (error: Error) => void } | undefined;
	let started = Promise.withResolvers<void>();
	const offered = () => started.promise;
	const compact = (options: typeof finish) => { finish = options; started.resolve(); };
	const first = send((options) => options[0], { compact }).then((outcome) => order.push(`first ${outcome}`));
	await Promise.race([first, offered()]);
	assert.deepEqual(dialogs.at(-1)!.options, ["Compact and send", "Send anyway", "Switch to anthropic/claude-opus-5-5 and send", "Cancel"]);
	let raced: string[] = [];
	// Pi takes extra asynchronous steps to start the first queued prompt; a later one must not overtake it.
	const second = send(never).then(async (outcome) => {
		raced = [...order];
		for (let step = 0; step < 20; step++) await undefined;
		order.push(`second ${outcome}`);
	});
	const third = send(never).then((outcome) => order.push(`third ${outcome}`));
	await new Promise(setImmediate);
	assert.deepEqual(order, []);
	finish!.onComplete();
	await Promise.all([first, second, third]);
	assert.deepEqual([order, editor], [["first continue", "second continue", "third continue"], undefined]);
	assert.deepEqual(raced, ["first continue"]);
	assert.equal(extension.handlers.get("agent_start").length, 1);

	// A failed compaction must not send the prompt or one queued meanwhile, nor overwrite what was typed meanwhile.
	started = Promise.withResolvers<void>();
	const failed = send((options) => options[0], { compact });
	await Promise.race([failed, offered()]);
	const held = send(never, {}, { text: "queued" });
	const heldLater = send(never, {}, { text: "queued later" });
	editor = "typed";
	finish!.onError(new Error('400 invalid content: "private words"'));
	assert.deepEqual(await Promise.all([failed, held, heldLater]), ["handled", "handled", "handled"]);
	assert.equal(editor, "typed\n\ncontinue\n\nqueued\n\nqueued later");
	const { error, status } = logged().find((entry) => entry.event === "compaction failed");
	assert.deepEqual([error, status], ["Error", 400]);
	assert.doesNotMatch(JSON.stringify(logged()), /private|queued later/);
	assert.match(notices.pop()!, /400 invalid content.*; prompt not sent/);
	history = [];

	// No dialog: small context, unknown context, another model, a warm cache, no UI, a running agent.
	assert.equal(await send(never, { getContextUsage: () => ({ tokens: 99_999 }) }), "continue");
	assert.equal(await send(never, { getContextUsage: () => ({ tokens: null }) }), "continue");
	assert.equal(await send(never, { model: fallback }), "continue");
	assert.equal(await send(never, { sessionManager: { getBranch: () => [{ type: "message", message: { role: "assistant", provider: guarded.provider, model: guarded.id, timestamp: Date.now() - 60_000 } }] } }), "continue");
	assert.equal(await send(never, { hasUI: false }), "continue");
	assert.equal(await send(never, { isIdle: () => false }), "continue");

	// Runs that extensions start are asked about once they start; declining stops the run instead of using the editor.
	const start = async (pick: (options: string[]) => string | undefined, event: Record<string, unknown>) => {
		// Pi counts the session as busy by then.
		await send(() => undefined, { isIdle: () => false });
		await extension.handlers.get("before_agent_start")[0]({ type: "before_agent_start", ...event });
		await extension.handlers.get("agent_start")[0]({ type: "agent_start" }, { ...lastContext, isIdle: () => false,
			ui: { ...lastContext.ui, select: async (title: string, options: string[]) => { dialogs.push({ title, options }); return pick(options); } } });
		const stopped = !!extension.handlers.get("context_with_system")[0]({ type: "context_with_system", messages: [] });
		extension.handlers.get("agent_settled")[0]({ type: "agent_settled" });
		return stopped;
	};
	const alert = { messageType: "custom", message: { role: "custom", customType: "field-watcher", content: "alert" } };
	history = ["older history ".repeat(10), "recent history ".repeat(10)];
	canSwitch = true;
	switched.length = 0;
	// Compacting a started run relies on Pi's automatic compaction.
	result.runtime.getSettings = () => ({ compaction: { enabled: false, keepRecentTokens: 10 } });
	assert.equal(await start((options) => options[0], alert), false);
	assert.match(dialogs.at(-1)!.title, /idle for 12m, cache lifetime 5m\nstarted by field-watcher$/);
	assert.deepEqual(dialogs.at(-1)!.options, ["Send anyway", "Switch to anthropic/claude-opus-5-5 and send", "Cancel"]);
	assert.equal(await start((options) => options[1], alert), false);
	assert.deepEqual(switched, [fallback]);
	assert.equal(await start(() => undefined, alert), true);
	assert.equal(editor, undefined);
	history = [];
	// A prompt sent by an extension is asked about there too, but one that the input handler checked is not asked about twice.
	// A typed prompt cancelled meanwhile does not let it through.
	assert.equal(await send(never, {}, { source: "extension" }), "continue");
	assert.equal(await send(() => undefined), "handled");
	assert.equal(await start((options) => options.at(-1), { messageType: "user", prompt: "go" }), true);
	assert.match(dialogs.at(-1)!.title, /started by an extension prompt$/);
	assert.equal(await send((options) => options[0]), "continue");
	assert.equal(await start(never, { messageType: "user", prompt: "continue" }), false);

	// Settings: a longer lifetime, a higher threshold, the guard switched off, no fallback.
	configure({ models: ["anthropic/claude-fable-5-2"], cacheLifetimeSeconds: 3600 });
	assert.equal(await send(never), "continue");
	configure({ models: ["anthropic/claude-fable-5-2"], thresholdTokens: 200_000 });
	assert.equal(await send(never), "continue");
	configure({ models: ["anthropic/claude-fable-5-2"], enabled: false });
	assert.equal(await send(never), "continue");
	configure({ models: ["anthropic/claude-fable-5-2"] });
	assert.equal(await send((options) => options[1]), "handled");
	assert.deepEqual(dialogs.at(-1)!.options, ["Send anyway", "Cancel"]);

	// After a miss the transcript names the cause, with the configured lifetime, for guarded models while the guard is on.
	const at = Date.now();
	const answer = (id: string, minutesAgo: number) => ({
		id, type: "message", timestamp: new Date(at - minutesAgo * 60_000).toISOString(),
		message: { role: "assistant", provider: guarded.provider, model: guarded.id, timestamp: at - minutesAgo * 60_000, usage: { input: 2, cacheRead: 0, cacheWrite: 60_000, cost: { input: 0, cacheWrite: 0.3 } } },
	});
	const explain = async (...between: object[]) => (await extension.handlers.get("turn_end")[0](
		{ type: "turn_end", messageEntryId: "now", entries: [] },
		{ sessionManager: { getSessionId: () => "s", getBranch: () => [answer("before", 12), ...between, answer("now", 0)] }, modelRegistry: { find: () => guarded } },
	))?.entries;
	const models = ["anthropic/claude-fable-5-2"];
	configure({ models });
	assert.deepEqual(await explain(), [{ type: "custom", customType: "cache-miss", data: { rewritten: 60_002, read: 0, cost: 0.3, causes: ["idle 12 min: cache expired"] } }]);
	configure({ models, cacheLifetimeSeconds: 3600 });
	assert.match((await explain())[0].data.causes[0], /^unknown/);
	// The log names the causes; the changed prompt text stays in the transcript.
	const added = (text: string) => ({ type: "message", message: { role: "system", sections: { rules: text } } });
	assert.match((await explain(added("old"), answer("later", 1), added("confidential words")))[0].data.causes[0], /confidential/);
	assert.deepEqual(logged().at(-1).causes, ["prompt section changed: rules"]);
	configure({ models, enabled: false });
	assert.equal(await explain(), undefined);
	configure({});
	assert.equal(await explain(), undefined);
	// A guarded virtual model is explained under its own name, not that of the model it routed to.
	const routed = async (models: string[]) => {
		configure({ models });
		return (await extension.handlers.get("turn_end")[0]({ type: "turn_end", messageEntryId: "now", entries: [] }, {
			sessionManager: { getBranch: () => [{ id: "pick", type: "model_change", provider: "router", modelId: "auto" }, answer("before", 12), answer("now", 0)] },
			modelRegistry: { find: (provider: string) => provider === "router" ? { provider, id: "auto", api: "pi-virtual" } : guarded },
		}))?.entries?.length;
	};
	assert.deepEqual([await routed(["router/auto"]), await routed(models)], [1, undefined]);

	// Debugging works without the guard and writes only misses, retaining earlier captures.
	const dir = join(home, "cache-misses");
	const ctx = { model: guarded, sessionManager: { getSessionId: () => "example" } };
	const request = async (input: string[], cacheRead: number) => {
		await extension.handlers.get("turn_start")[0]();
		await extension.handlers.get("before_provider_request")[0]({ payload: { input } }, ctx);
		await extension.handlers.get("before_provider_request")[0]({ payload: { input, max_tokens: 1 } }, ctx);
		await extension.handlers.get("message_end")[0]({ message: {
			role: "assistant", timestamp: Date.now(), usage: { input: 5000 - cacheRead, cacheRead, cacheWrite: 0 },
		} }, ctx);
	};
	configure({ enabled: false, debug: "fingerprints", debugModels: "all" });
	await request(["private"], 0);
	await request(["private", "second"], 4900);
	assert.throws(() => readdirSync(dir), { code: "ENOENT" });
	await request(["private", "changed"], 0);
	const folder = join(dir, readdirSync(dir)[0]);
	assert.deepEqual(readdirSync(folder), ["diagnostics.json"]);
	const metadata = readFileSync(join(folder, "diagnostics.json"), "utf8");
	assert.equal(JSON.parse(metadata).firstChangedItem, 1);
	assert.doesNotMatch(metadata, /private|second/);
	configure({ debug: "full", models });
	await request(["private"], 4900);
	await request(["private", "next"], 0);
	assert.equal(readdirSync(dir).length, 2);
	const pair = join(dir, readdirSync(dir).find((name) => join(dir, name) !== folder)!);
	for (const [name, input] of [["previous", ["private"]], ["current", ["private", "next"]]] as const) {
		const file = join(pair, name + ".json.gz");
		assert.equal(statSync(file).mode & 0o777, 0o600);
		assert.deepEqual(JSON.parse(gunzipSync(readFileSync(file)).toString()), { input });
	}

	// A broken config warns once and never blocks a prompt.
	configure("not json");
	assert.equal(await send(never), "continue");
	assert.equal(await send(never), "continue");
	assert.equal(notices.length, 1);
	assert.match(notices[0], /Invalid config.*cache guard is off/);

	// The menu saves each change to the file as it is now, and leaves a file alone that became invalid meanwhile.
	const { initTheme } = await import("@earendil-works/pi-coding-agent");
	initTheme();
	type List = { handleInput(key: string): void; render(width: number): string[] };
	const [ENTER, ESCAPE, DOWN] = ["\r", "\x1b", "\x1b[B"];
	const text = (list: List) => list.render(80).join("\n");
	// Each step drives one list the menu opens; a list must be closed by its step or by the menu.
	const menu = async (steps: ((list: List) => void)[], confirm?: () => boolean) => {
		await extension.commands.get("pi-cache-guard").handler("", {
			mode: "tui", hasUI: true, model: guarded, sessionManager: { getSessionId: () => "example" }, modelRegistry: { getAvailable: () => [guarded, fallback] },
			ui: {
				notify: (text: string) => notices.push(text),
				confirm: async () => confirm!(),
				custom: (factory: Function) => new Promise((done) => {
					steps.shift()!(factory({ requestRender() {} }, { bold: (text: string) => text, fg: (_color: string, text: string) => text }, {}, done));
				}),
			},
		});
		assert.equal(steps.length, 0);
	};
	const saved = () => readFileSync(join(home, "pi-cache-guard.json"), "utf8");
	const toggleGuard = (edit: () => void) => (list: List) => { edit(); list.handleInput(ENTER); list.handleInput(ESCAPE); };

	configure({ models: ["anthropic/claude-fable-5-2"] });
	await menu([toggleGuard(() => configure({ models: ["anthropic/claude-opus-5-5"], thresholdTokens: 50_000 }))]);
	assert.deepEqual(JSON.parse(saved()), { enabled: false, models: ["anthropic/claude-opus-5-5"], thresholdTokens: 50_000, fallback: [] });

	assert.deepEqual(logged().at(-1).enabled, { from: true, to: false });

	// The pickers show the saved state in the label, which stays visible when a long model ID clips the value.
	await menu([
		(list) => { list.handleInput(DOWN); list.handleInput(ENTER); },
		(list) => {
			assert.match(text(list), /\[ \] anthropic\/claude-fable-5-2 \(current\)[^]*\[x\] anthropic\/claude-opus-5-5/);
			list.handleInput(ENTER);
			assert.match(text(list), /\[ \] anthropic\/claude-opus-5-5/);
			list.handleInput(ESCAPE);
		},
		(list) => { list.handleInput(DOWN); list.handleInput(DOWN); list.handleInput(ENTER); },
		(list) => {
			assert.match(text(list), /\[ \] anthropic\/claude-fable-5-2 \(current\)[^]*\[ \] anthropic\/claude-opus-5-5/);
			list.handleInput(ENTER);
			list.handleInput(DOWN);
			list.handleInput(ENTER);
			assert.match(text(list), /\[x\] anthropic\/claude-opus-5-5/);
			list.handleInput(ESCAPE);
		},
		(list) => list.handleInput(ESCAPE),
	]);
	assert.deepEqual(JSON.parse(saved()), { enabled: false, models: [], thresholdTokens: 50_000, fallback: ["anthropic/claude-fable-5-2", "anthropic/claude-opus-5-5"] });

	// A failed save closes the menu instead of showing a change that was lost.
	await menu([(list) => { configure("edited by hand, not json"); list.handleInput(ENTER); }]);
	assert.equal(saved(), "edited by hand, not json");
	assert.match(notices.at(-1)!, /not saved, menu closed: Invalid config/);

	// Resetting an invalid file must not discard a repair made while the question was open.
	await menu([(list) => list.handleInput(ESCAPE)], () => { configure({ thresholdTokens: 70_000 }); return true; });
	assert.deepEqual(JSON.parse(saved()), { thresholdTokens: 70_000 });
});
