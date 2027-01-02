import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test, type TestContext } from "node:test";
import { setImmediate, setTimeout } from "node:timers/promises";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, type ExtensionAPI, ModelRuntime, SessionManager } from "@earendil-works/pi-coding-agent";

/** A real session on a guarded model whose cache has expired. `dialogs` collects the questions, `answer` settles them. */
async function guardedSession(t: TestContext, select: (title: string, signal?: AbortSignal, options?: string[]) => Promise<string | undefined>, provider = "faux", keepRecentTokens = 1) {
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
	writeFileSync(join(home, "pi-cache-guard.json"), JSON.stringify({ models: [`${provider}/a`], thresholdTokens: 1, fallback: [`${provider}/b`] }));
	writeFileSync(join(home, "settings.json"), JSON.stringify({ compaction: { keepRecentTokens } }));

	const faux = fauxProvider({ provider, models: [{ id: "a" }, { id: "b" }] });
	const requests: string[] = [];
	faux.setResponses(Array.from({ length: 10 }, () => async (context: unknown, options: any, _state: unknown, model: any) => {
		// Like real providers, so that the guard can stop a request here.
		await options?.onPayload?.(context, model);
		options?.signal?.throwIfAborted();
		requests.push(`${model.id} ${JSON.stringify(context)}`);
		return fauxAssistantMessage("ok");
	}));
	let api!: ExtensionAPI;
	const resourceLoader = new DefaultResourceLoader({
		cwd: home,
		agentDir: home,
		additionalExtensionPaths: [fileURLToPath(new URL("../index.ts", import.meta.url))],
		extensionFactories: [(pi) => {
			api = pi;
			pi.registerProvider(faux.provider);
			// Another extension that trims messages must not undo a cancellation.
			pi.on("context_with_system", ({ messages }) => ({ messages: messages.slice(0, 50) }));
		}],
	});
	await resourceLoader.reload();
	const sessionManager = SessionManager.inMemory(home);
	const timestamp = Date.now() - 12 * 60_000;
	const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
	sessionManager.appendMessage({ role: "user", content: "hello", timestamp });
	sessionManager.appendMessage({ ...fauxAssistantMessage("hi"), provider, model: "a", timestamp, usage: { input: 9000, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 9005, cost } });
	const { session } = await createAgentSession({
		cwd: home, agentDir: home, resourceLoader, sessionManager, tools: [], model: faux.getModel("a"),
		modelRuntime: await ModelRuntime.create({ authPath: join(home, "auth.json"), modelsPath: null }),
	});
	t.after(() => session.dispose());
	const editor = { text: "" };
	const notices: string[] = [];
	const status: { text?: string } = {};
	const uiContext = {
		theme: { fg: (_color: string, text: string) => text }, setStatus: (_key: string, text?: string) => { status.text = text; },
		select: (title: string, choices: string[], options?: { signal?: AbortSignal }) => select(title, options?.signal, choices),
		notify: (text: string) => { notices.push(text); }, getEditorText: () => editor.text, setEditorText: (text: string) => { editor.text = text; },
	};
	await session.bindExtensions({
		uiContext: uiContext as any,
		mode: "tui",
		// As in Pi's terminal UI, where an extension's abort also clears the queues.
		abortHandler: () => { session.clearQueue(); void session.abort(); },
	});
	const settled = async (start: () => void | Promise<void>) => {
		const done = Promise.withResolvers<void>();
		const off = session.subscribe((event) => { if (event.type === "agent_settled") done.resolve(); });
		await start();
		await done.promise;
		off();
	};
	const kept = (text: string) => sessionManager.getBranch().filter((entry) => JSON.stringify(entry).includes(text)).length;
	const alert = (content: string, deliverAs?: "followUp") => api.sendMessage({ customType: "watcher", content, display: true }, { triggerTurn: true, deliverAs });
	return { api, session, requests, settled, kept, alert, editor, notices, status, model: (id: string) => faux.getModel(id)! };
}

/** Questions that stay open until the test answers them. */
function openQuestions() {
	const open: { title: string; answer: (choice?: string) => void }[] = [];
	let most = 0;
	return {
		select: (title: string, signal?: AbortSignal) => new Promise<string | undefined>((resolve) => {
			const question = { title, answer: (choice?: string) => { open.splice(open.indexOf(question), 1); resolve(choice); } };
			signal?.addEventListener("abort", () => question.answer(), { once: true });
			most = Math.max(most, open.push(question));
		}),
		async next() {
			const deadline = Date.now() + 10_000;
			while (!open.length) {
				assert.ok(Date.now() < deadline, "no question appeared");
				await setImmediate();
			}
			return open[0];
		},
		get open() { return open.length; },
		get most() { return most; },
	};
}
const pause = () => setTimeout(50);

test("cancelling a run that an extension starts sends no request and keeps its message", async (t) => {
	const dialogs: string[] = [];
	let answer = "Cancel";
	const { api, requests, settled, kept, alert } = await guardedSession(t, async (title) => { dialogs.push(title); return answer; });

	await settled(() => alert("the alert"));
	assert.match(dialogs[0], /started by watcher$/);
	assert.deepEqual([requests.length, kept("the alert")], [0, 1]);

	await settled(() => api.sendUserMessage("the prompt"));
	assert.match(dialogs[1], /started by an extension prompt$/);
	assert.deepEqual([requests.length, kept("the prompt")], [0, 1]);

	answer = "Send anyway";
	await settled(() => alert("again"));
	assert.deepEqual([requests.length, dialogs.length], [1, 3]);
	assert.match(requests[0], /^a /);
});

test("cancelling keeps every message that arrived meanwhile and a running compaction", async (t) => {
	const questions = openQuestions();
	const { api, session, requests, settled, kept, alert } = await guardedSession(t, questions.select);
	const summary = Promise.withResolvers<void>();
	api.on("session_before_compact", async ({ preparation, signal }) => {
		await summary.promise;
		return signal.aborted ? { cancel: true } : { compaction: { summary: "the summary", firstKeptEntryId: preparation.firstKeptEntryId, tokensBefore: 9000 } };
	});

	await settled(async () => {
		// The first two arrive in the same tick, before the question opens.
		alert("alert one");
		alert("alert two");
		const question = await questions.next();
		alert("alert three");
		alert("alert four", "followUp");
		await pause();
		question.answer("Cancel");
	});
	assert.deepEqual(["alert one", "alert two", "alert three", "alert four"].map(kept), [1, 1, 1, 1]);
	assert.deepEqual([requests.length, questions.most, questions.open], [0, 1, 0]);

	const compacted = session.compact();
	await pause();
	await settled(async () => {
		alert("alert five");
		(await questions.next()).answer("Cancel");
	});
	summary.resolve();
	assert.equal((await compacted).summary, "the summary");
	assert.deepEqual([requests.length, kept("alert five")], [0, 1]);
});

test("a changed prompt section is asked about before the first request of claude-bridge only", async (t) => {
	for (const provider of ["claude-bridge", "faux"]) {
		const dialogs: string[] = [];
		let answer = "Send anyway", section = "old words";
		const { api, session, requests, settled, kept, alert } = await guardedSession(t, async (title) => { dialogs.push(title); return answer; }, provider);
		api.on("before_agent_start", ({ systemPromptOptions }) => { systemPromptOptions.sections.guidance = section; });
		// The first prompt asks once, about the idle time, although it also adds sections.
		await settled(() => session.prompt("first"));
		await settled(() => session.prompt("unchanged"));
		assert.deepEqual([dialogs.length, requests.length], [1, 2]);

		section = "new words";
		answer = "Cancel";
		await settled(() => session.prompt("cancelled prompt"));
		if (provider === "faux") {
			assert.deepEqual([dialogs.length, requests.length], [1, 3]);
			continue;
		}
		assert.match(dialogs[1], /prompt section changed: guidance$/);
		assert.deepEqual([requests.length, kept("cancelled prompt")], [2, 1]);
		// Not sent yet, so it still counts, also for a run that an extension starts.
		answer = "Switch to claude-bridge/b and send";
		await settled(() => alert("the alert"));
		assert.match(dialogs[2], /prompt section changed: guidance\nstarted by watcher$/);
		assert.equal(requests.length, 3);
		assert.match(requests[2], /^b .*the alert/);
		const folder = join(process.env.XDG_STATE_HOME!, "pi-cache-guard");
		const logged = readdirSync(folder).map((name) => readFileSync(join(folder, name), "utf8")).join("");
		assert.match(logged, /"asked","reason":"prompt section changed: guidance"/);
		assert.doesNotMatch(logged, /(old|new) words/);
	}
});

test("a run that has started is compacted first and then sends the same messages", async (t) => {
	const offers: boolean[] = [];
	let section = "old words", duringQuestion = () => {}, duringCompaction = () => {}, cancel = false;
	const { api, session, requests, settled, kept, alert, notices } = await guardedSession(t, async (_title, _signal, options) => {
		offers.push(options!.includes("Compact and send"));
		duringQuestion();
		return offers.at(-1) ? "Compact and send" : "Cancel";
	}, "claude-bridge", 8);
	api.on("before_agent_start", ({ systemPromptOptions }) => { systemPromptOptions.sections.guidance = section; });
	api.on("session_before_compact", () => { duringCompaction(); return { cancel }; });
	await settled(() => api.sendMessage({ customType: "watcher", content: "earlier", display: true, details: { cacheMissDecided: true } }, { triggerTurn: true }));

	section = "new words";
	duringQuestion = () => alert("alert one");
	duringCompaction = () => alert("alert two", "followUp");
	await settled(() => session.prompt("typed prompt"));
	// The summary, the prompt with the first alert, then the second alert.
	assert.deepEqual([offers, requests.length], [[true], 4]);
	assert.match(requests[2], /conversation history before this point was compacted.*typed prompt.*alert one/);
	assert.doesNotMatch(requests[2], /alert two|too long/);
	assert.match(requests[3], /alert two/);
	assert.deepEqual(["typed prompt", "alert one", "alert two"].map(kept), [1, 1, 1]);
	assert.match(notices.join(), /because the cache is lost/);

	// A cancelled compaction sends nothing. Pi then recovers again only after a user message, so it is not offered
	// before.
	duringQuestion = duringCompaction = () => {};
	cancel = true;
	section = "other words";
	await settled(() => alert("alert three"));
	await settled(() => alert("alert four"));
	await settled(() => session.prompt("last prompt"));
	assert.deepEqual([offers, requests.length], [[true, true, false, true], 4]);
	assert.deepEqual(["alert three", "alert four", "last prompt"].map(kept), [1, 1, 1]);
	assert.match(notices.at(-1)!, /compaction cancelled; message not sent/);
});

for (const [name, prompt, queued] of [["a large message queued meanwhile", "short prompt", "long alert ".repeat(10)], ["a long prompt", "long prompt ".repeat(10), ""]]) {
	test(`compacting a run that has started summarizes only what came before it, despite ${name}`, async (t) => {
		let choice = "Cancel";
		const { api, requests, settled, alert } = await guardedSession(t, async (_title, _signal, options) => {
			if (queued && choice !== "Cancel") alert(queued);
			return options!.find((option) => option === choice);
		}, "faux", 8);
		await settled(() => alert("earlier message ".repeat(3)));
		choice = "Compact and send";
		await settled(() => api.sendUserMessage(prompt));
		const [summary, request] = requests;
		assert.equal(requests.length, 2);
		assert.match(summary, /earlier message/);
		for (const text of [prompt, queued].filter(Boolean)) {
			assert.ok(!summary.includes(text), "summarized");
			assert.ok(request.includes(text), "not sent word for word");
		}
	});
}

test("after a cancelled compaction, compacting is offered again for a prompt but not for an alert", async (t) => {
	const offers: boolean[] = [];
	const { api, requests, settled, alert } = await guardedSession(t, async (_title, _signal, options) => {
		offers.push(options!.includes("Compact and send"));
		return offers.at(-1) ? "Compact and send" : "Cancel";
	}, "faux", 2);
	api.on("session_before_compact", () => ({ cancel: true }));
	// The first has nothing to compact yet.
	for (const content of ["a", "b", "c"]) await settled(() => alert(content));
	await settled(() => api.sendUserMessage("d"));
	assert.deepEqual([offers, requests.length], [[false, true, false, true], 0]);
});

test("a run whose sender already decided about the cache miss starts without a question, the next one does not", async (t) => {
	const dialogs: string[] = [];
	let section = "old words";
	const { api, requests, settled, alert } = await guardedSession(t, async (title) => { dialogs.push(title); return "Send anyway"; }, "claude-bridge");
	api.on("before_agent_start", ({ systemPromptOptions }) => { systemPromptOptions.sections.guidance = section; });
	const decided = () => api.sendMessage({ customType: "watcher", content: "the alert", display: true, details: { cacheMissDecided: true } }, { triggerTurn: true });
	await settled(decided); // Idle for too long.
	section = "new words";
	await settled(decided);
	assert.deepEqual([dialogs.length, requests.length], [0, 2]);
	const folder = join(process.env.XDG_STATE_HOME!, "pi-cache-guard");
	assert.match(readdirSync(folder).map((name) => readFileSync(join(folder, name), "utf8")).join(""), /"not asked","reason":"the sender already decided","miss":"idle for 12m.*"startedBy":"watcher"/);

	section = "other words";
	await settled(() => alert("undecided"));
	assert.match(dialogs[0], /prompt section changed: guidance\nstarted by watcher$/);
	assert.deepEqual([dialogs.length, requests.length], [1, 3]);
});

test("switching the model of a run that an extension starts applies to its first request", async (t) => {
	const { requests, settled, alert } = await guardedSession(t, async () => "Switch to faux/b and send");
	await settled(() => alert("the alert"));
	assert.equal(requests.length, 1);
	assert.match(requests[0], /^b .*the alert/);
});

test("a typed prompt and a run started meanwhile share one question, and both are sent", async (t) => {
	const questions = openQuestions();
	const { session, requests, settled, kept, alert } = await guardedSession(t, questions.select);
	await settled(async () => {
		const typed = session.prompt("typed prompt");
		const question = await questions.next();
		alert("the alert");
		await pause();
		question.answer("Send anyway");
		await typed;
	});
	assert.deepEqual([questions.most, questions.open, kept("typed prompt"), kept("the alert")], [1, 0, 1, 1]);
	assert.match(requests.at(-1)!, /typed prompt/);
	assert.match(requests.at(-1)!, /the alert/);
});

test("a typed prompt that is not sent returns to the editor, and the run started meanwhile gets its own question", async (t) => {
	for (const choice of ["Cancel", "Compact and send", "Switch to faux/b and send"]) {
		const questions = openQuestions();
		const { session, requests, settled, kept, alert, editor, notices } = await guardedSession(t, questions.select);
		await settled(async () => {
			const typed = session.prompt("typed prompt");
			const question = await questions.next();
			alert("the alert");
			await pause();
			question.answer(choice);
			await typed;
			assert.deepEqual([editor.text, notices.length], ["typed prompt", choice === "Cancel" ? 0 : 1]);
			const own = await questions.next();
			assert.match(own.title, /started by watcher$/);
			assert.equal(requests.length, 0);
			own.answer("Send anyway");
		});
		assert.deepEqual([questions.most, requests.length, kept("typed prompt"), kept("the alert")], [1, 1, 0, 1]);
		assert.match(requests[0], /^a .*the alert/);
	}
});

test("aborting the session, as Pi does on exit, ends a run that waits for an answer", async (t) => {
	const questions = openQuestions();
	const { session, requests, kept, alert } = await guardedSession(t, questions.select);
	alert("the alert");
	await questions.next();
	await session.abort();
	assert.deepEqual([requests.length, questions.open, kept("the alert")], [0, 0, 1]);

	// The same while the run waits behind the question of a typed prompt, which is not part of a run.
	const typed = session.prompt("typed prompt");
	const question = await questions.next();
	alert("another alert");
	await pause();
	await session.abort();
	assert.deepEqual([requests.length, questions.open, kept("another alert")], [0, 1, 1]);
	question.answer("Cancel");
	await typed;
});

test("the footer shows a lost cache while idle, until a response fills it again", async (t) => {
	const { api, session, settled, status, model } = await guardedSession(t, async () => "Send anyway");
	const shows = async (text: string | undefined) => {
		const deadline = Date.now() + 10_000;
		while (status.text !== text) {
			assert.ok(Date.now() < deadline, `status stayed ${status.text}`);
			await setTimeout(20);
		}
	};
	await shows("⚠ cache gone");
	// The other model would miss too, but it is not guarded.
	await api.setModel(model("b"));
	await shows(undefined);
	await api.setModel(model("a"));
	await shows("⚠ cache gone");
	await settled(() => session.prompt("continue"));
	await shows(undefined);
});
