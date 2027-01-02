import assert from "node:assert/strict";
import { test } from "node:test";
import { formatTokens, parseConfig, parseTokens } from "../src/config.ts";
import { type BranchEntry, predictMiss } from "../src/predict.ts";

const MINUTE = 60_000;
const NOW = Date.parse("2026-01-01T12:00:00Z");
const model = { provider: "anthropic", id: "claude-fable-5-2" };
const user: BranchEntry = { type: "message", message: { role: "user" } };
const reply = (minutesAgo: number, extra = {}): BranchEntry =>
	({ type: "message", message: { role: "assistant", ...model, model: model.id, timestamp: NOW - minutesAgo * MINUTE, stopReason: "stop", ...extra } });
const warm = (minutesAgo: number): BranchEntry =>
	({ type: "usage", kind: "cache_warm", provider: model.provider, model: model.id, timestamp: new Date(NOW - minutesAgo * MINUTE).toISOString() });
const predict = (...branch: BranchEntry[]) => predictMiss(branch, model, 5 * MINUTE, NOW);

test("a recent response on the same model is a cache hit", () => {
	assert.equal(predict(user, reply(4)), undefined);
});

test("a branch without a completed response has nothing cached", () => {
	assert.equal(predict(user), "no completed response on this branch");
	assert.equal(predict(user, reply(1, { stopReason: "error" })), "no completed response on this branch");
});

test("idle time beyond the cache lifetime is a miss unless Pi kept the cache warm", () => {
	assert.equal(predict(user, reply(12)), "idle for 12m, cache lifetime 5m");
	assert.equal(predict(user, reply(12), warm(8), warm(4)), undefined);
	assert.equal(predict(user, reply(90), warm(70)), "idle for 1h 10m, cache lifetime 5m");
	// A refresh sent while the response streamed is recorded before it.
	assert.equal(predict(user, warm(4), reply(8)), undefined);
	// Other usage entries and refreshes for another model do not touch this cache.
	assert.equal(predict(user, reply(12), { ...warm(1), kind: "other" }), "idle for 12m, cache lifetime 5m");
	assert.equal(predict(user, reply(12), { ...warm(1), model: "other" }), "idle for 12m, cache lifetime 5m");
	// Pi records a refresh under the name the provider answered with, which can be an alias.
	assert.equal(predict(user, reply(12, { responseModel: "fable-dated" }), { ...warm(1), model: "fable-dated" }), undefined);
});

test("a failed request does not count as a cache write", () => {
	assert.equal(predict(user, reply(12), user, reply(1, { stopReason: "error" })), "idle for 12m, cache lifetime 5m");
	assert.equal(predict(user, reply(2), user, reply(1, { stopReason: "aborted" })), undefined);
});

test("a model switch or context edit since the last response is a miss", () => {
	assert.equal(predict(user, reply(1, { provider: "openai", model: "gpt-5" })), "the last response came from openai/gpt-5");
	assert.equal(predict(user, reply(1, { provider: "bridge" })), "the last response came from bridge/claude-fable-5-2");
	const select = (provider: string, modelId: string): BranchEntry => ({ type: "model_change", provider, modelId });
	assert.equal(predict(select("openai", "gpt-5"), user, reply(1, { provider: "openai", model: "gpt-5" }), select(model.provider, model.id)), "the last response came from openai/gpt-5");
	// Pi does not record a model given when resuming; the response itself shows it.
	assert.equal(predict(select("openai", "gpt-5"), user, reply(1)), undefined);
	assert.equal(predict(select(model.provider, model.id), user, reply(1, { provider: "openai", model: "gpt-5" })), "the last response came from openai/gpt-5");
	// A virtual model stays selected while other models answer; switching away and back sends nothing.
	const virtual = { provider: "router", id: "auto", api: "pi-virtual" };
	assert.equal(predictMiss([select("router", "auto"), user, reply(1)], virtual, 5 * MINUTE, NOW), undefined);
	assert.equal(predictMiss([select("router", "other"), user, reply(1)], virtual, 5 * MINUTE, NOW), "the last response came from anthropic/claude-fable-5-2");
	assert.equal(predict(select(model.provider, model.id), user, reply(1), select("openai", "gpt-5"), select(model.provider, model.id)), undefined);
	const withFallback = { ...model, compat: { allowedFallbackModels: [{ provider: "anthropic", model: "claude-opus-5" }] } };
	assert.equal(predictMiss([user, reply(1, { responseModel: "claude-opus-5" })], withFallback, 5 * MINUTE, NOW),
		"the last response came from the fallback anthropic/claude-opus-5");
	const edit: BranchEntry = { type: "context_edit", targetId: "edited" };
	assert.equal(predict({ ...user, id: "edited" }, reply(1), edit), "earlier context was edited");
	// Pi drops a failed reply, which the last response did not include, before it compacts or retries.
	assert.equal(predict(user, reply(1), user, { ...reply(0, { stopReason: "error" }), id: "edited" }, edit), undefined);
	// Older ones are already part of the cached prefix.
	assert.equal(predict({ type: "compaction" }, { type: "context_edit" }, user, reply(1)), undefined);
});

test("on claude-bridge, a new thinking level or a run cut off during a tool call is a miss", () => {
	const bridge = { provider: "claude-bridge", id: "opus" };
	const usage = { input: 2, cacheRead: 60_000, cacheWrite: 0 };
	const at = (thinkingLevel: string, extra = {}) => reply(1, { provider: bridge.provider, model: bridge.id, usage, thinkingLevel, ...extra });
	const call = (thinkingLevel: string, ...ids: string[]) => at(thinkingLevel, { stopReason: "toolUse", content: ids.map((id) => ({ type: "toolCall", id })) });
	const result = (toolCallId: string): BranchEntry => ({ type: "message", message: { role: "toolResult", toolCallId } as any });
	const next = (level: string, ...branch: BranchEntry[]) => predictMiss(branch, bridge, 5 * MINUTE, NOW, level);
	assert.equal(next("high", user, at("medium")), "thinking level changed: medium → high");
	assert.equal(next("medium", user, at("medium")), undefined);
	assert.equal(predictMiss([user, reply(1, { thinkingLevel: "medium" })], model, 5 * MINUTE, NOW, "high"), undefined);
	// A level changed during a run reaches the model only with the next query.
	const midRun = [user, call("medium", "1"), result("1"), at("high")];
	assert.equal(next("high", ...midRun), "thinking level changed: medium → high");
	assert.equal(next("medium", ...midRun), undefined);

	const cut = "the last run was cut off during a tool call";
	assert.equal(next("medium", user, call("medium", "1")), cut);
	assert.equal(next("medium", user, call("medium", "1", "2"), result("1")), cut);
	assert.equal(next("medium", user, call("medium", "1", "2"), result("1"), user, at("medium")), undefined);
	// Escape records a result for every call, then an aborted reply.
	assert.equal(next("medium", user, call("medium", "1"), result("1"), at("medium", { stopReason: "aborted" })), undefined);
});

test("token counts and config", () => {
	assert.deepEqual(["100k", "100000", "1.5m", " 100,000 ", "250 K"].map(parseTokens), [100_000, 100_000, 1_500_000, 100_000, 250_000]);
	assert.deepEqual(["", "0", "k", "-5", "1e5", "ten", "9".repeat(309)].map(parseTokens), Array(7).fill(undefined));
	assert.deepEqual([999, 100_000, 150_500, 1_500_000].map(formatTokens), ["999", "100k", "150.5k", "1.5m"]);
	assert.deepEqual(parseConfig({}), { enabled: true, models: [], thresholdTokens: 100_000, fallback: [], cacheLifetimeSeconds: undefined });
	assert.deepEqual(parseConfig({ models: ["a/b", "a/b", "openrouter/x/y"] })?.models, ["a/b", "openrouter/x/y"]);
	for (const bad of [null, [], { enabled: "yes" }, { models: ["no-provider"] }, { thresholdTokens: 0 }, { fallback: "x" }, { fallback: ["a/b", "a/b\r"] }, { cacheLifetimeSeconds: -1 }]) {
		assert.equal(parseConfig(bad), undefined);
	}
});
