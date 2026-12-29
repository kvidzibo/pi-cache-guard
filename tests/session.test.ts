import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, type ExtensionAPI, ModelRuntime, SessionManager } from "@earendil-works/pi-coding-agent";

test("cancelling a run that an extension starts sends no request and keeps its message", async (t) => {
	const home = mkdtempSync(join(tmpdir(), "pi-cache-guard-session-"));
	const previous = { PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR, XDG_STATE_HOME: process.env.XDG_STATE_HOME };
	process.env.PI_CODING_AGENT_DIR = process.env.XDG_STATE_HOME = home;
	t.after(() => {
		for (const [name, value] of Object.entries(previous)) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
		rmSync(home, { recursive: true, force: true });
	});
	writeFileSync(join(home, "pi-cache-guard.json"), JSON.stringify({ models: ["faux/a"], thresholdTokens: 1 }));

	const faux = fauxProvider({ provider: "faux", models: [{ id: "a" }] });
	let requests = 0;
	faux.setResponses([() => { requests++; return fauxAssistantMessage("ok"); }]);
	let api!: ExtensionAPI;
	const resourceLoader = new DefaultResourceLoader({
		cwd: home,
		agentDir: home,
		additionalExtensionPaths: [fileURLToPath(new URL("../index.ts", import.meta.url))],
		extensionFactories: [(pi) => { api = pi; pi.registerProvider(faux.provider); }],
	});
	await resourceLoader.reload();
	const sessionManager = SessionManager.inMemory(home);
	const timestamp = Date.now() - 12 * 60_000;
	const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
	sessionManager.appendMessage({ role: "user", content: "hello", timestamp });
	sessionManager.appendMessage({ ...fauxAssistantMessage("hi"), provider: "faux", model: "a", timestamp, usage: { input: 9000, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 9005, cost } });
	const { session } = await createAgentSession({
		cwd: home, agentDir: home, resourceLoader, sessionManager, tools: [], model: faux.getModel("a"),
		modelRuntime: await ModelRuntime.create({ authPath: join(home, "auth.json"), modelsPath: null }),
	});
	t.after(() => session.dispose());
	const dialogs: string[] = [];
	let answer = "Cancel";
	const uiContext = { select: async (title: string) => { dialogs.push(title); return answer; }, notify: () => {} };
	await session.bindExtensions({ uiContext: uiContext as any, mode: "tui" });
	const settled = async (start: () => void) => {
		const done = Promise.withResolvers<void>();
		const off = session.subscribe((event) => { if (event.type === "agent_settled") done.resolve(); });
		start();
		await done.promise;
		off();
	};
	const kept = (text: string) => sessionManager.getBranch().some((entry) => JSON.stringify(entry).includes(text));

	await settled(() => api.sendMessage({ customType: "watcher", content: "the alert", display: true }, { triggerTurn: true }));
	assert.match(dialogs[0], /started by watcher$/);
	assert.deepEqual([requests, kept("the alert")], [0, true]);

	await settled(() => api.sendUserMessage("the prompt"));
	assert.match(dialogs[1], /started by an extension prompt$/);
	assert.deepEqual([requests, kept("the prompt")], [0, true]);

	answer = "Send anyway";
	await settled(() => api.sendMessage({ customType: "watcher", content: "again", display: true }, { triggerTurn: true }));
	assert.deepEqual([requests, dialogs.length], [1, 3]);
});
