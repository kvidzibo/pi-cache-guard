import { setImmediate } from "node:timers/promises";
import { getPromptCacheTtlMs } from "@earendil-works/pi-ai";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { canCompact, createCompactor, keepUnsent, recoversFromOverflow } from "./src/compact.ts";
import { type Config, formatTokens, loadConfig, modelKey, splitModelKey } from "./src/config.ts";
import { registerDebug } from "./src/debug.ts";
import { type CacheMiss, changedSections, explainCacheMiss, KEEPS_PROMPT } from "./src/explain.ts";
import { cause, errorType, log } from "./src/log.ts";
import { showMenu, visible } from "./src/menu.ts";
import { predictMiss, VIRTUAL_MODEL_API } from "./src/predict.ts";

/** Used when neither the config nor Pi's model catalog gives a lifetime; the shortest common provider default. */
const DEFAULT_LIFETIME_MS = 300_000;
const COMPACT = "Compact and send";
const SEND = "Send anyway";
const CANCEL = "Cancel";
const INDICATOR_INTERVAL_MS = 1000;
const lifetimeMs = (config: Config, model: Parameters<typeof getPromptCacheTtlMs>[0] | undefined) =>
	config.cacheLifetimeSeconds !== undefined ? config.cacheLifetimeSeconds * 1000 : (model && getPromptCacheTtlMs(model)) ?? DEFAULT_LIFETIME_MS;
/** An extension that weighed a cache miss itself says so in the details of the message that starts its run. */
const senderDecided = (details: unknown) => (details as { cacheMissDecided?: unknown } | undefined)?.cacheMissDecided === true;
const message = (error: unknown) => visible(`pi-cache-guard: ${error instanceof Error ? error.message : String(error)}`).replaceAll("\n", " ");

/** Gives a prompt back instead of dropping it, below anything already there. */
function returnToEditor(ctx: ExtensionContext, text: string) {
	const present = ctx.ui.getEditorText();
	ctx.ui.setEditorText(present ? `${present}\n\n${text}` : text);
}

function notSent(ctx: ExtensionContext) {
	log(ctx, "prompt returned", { reason: "Pi became busy" });
	ctx.ui.notify("pi-cache-guard: Pi became busy while you were answering; prompt not sent", "warning");
}

export default function (pi: ExtensionAPI) {
	registerDebug(pi, getAgentDir());
	const compactor = createCompactor(pi);
	let reported: string | undefined;

	/** An extension prompt that passed the input handler and has not started its run yet. */
	let uncheckedPrompt = false;
	/** What started the run that is about to begin, when that was an extension. */
	let starting: string | undefined;
	/** The sender of the message that started the last run decided about a cache miss. */
	let decided = false;
	/** None of the current run's requests may be sent: the user cancelled it, or Pi has to compact first. */
	let stopped: "cancelled" | "compact" | undefined;
	/** The last entry ahead of the messages of a run that Pi has to compact first. */
	let beforeRun: string | null = null;
	/** Pi is compacting, for any reason. */
	let compacting = false;
	/** Pi's recovery from an overflow failed. It tries again only after a user message or a response. */
	let recoveryFailed = false;
	/** The user answered a question for the run that is about to begin; its prompt sections need no second one. */
	let approved = false;
	/** The current run has not been checked for changed prompt sections yet. */
	let sectionsUnchecked = false;
	/** The check in progress, including its question and compaction. */
	let checking: Promise<boolean> | undefined;

	/** Why the next request on a guarded model is expected to miss the cache, or why there is nothing to ask about. */
	function assess(ctx: ExtensionContext, config: Config, model: NonNullable<ExtensionContext["model"]>, lifetime: number, sections?: string):
		{ tokens?: number | null; skip: string; reason?: undefined } | { tokens: number; skip?: undefined; reason: string } {
		const tokens = ctx.getContextUsage()?.tokens;
		if (!config.enabled) return { tokens, skip: "guard is off" };
		if (tokens == null) return { tokens, skip: "context size unknown" };
		if (tokens < config.thresholdTokens) return { tokens, skip: "below threshold" };
		const reason = sections ?? predictMiss(ctx.sessionManager.getBranch(), model, lifetime, Date.now(), pi.getThinkingLevel());
		return reason ? { tokens, reason } : { tokens, skip: "cache hit expected" };
	}

	/** Runs one check at a time, so that questions never cover each other. Returns whether to send. */
	async function confirm(ctx: ExtensionContext, startedBy?: string, sections?: string): Promise<boolean> {
		// Pi waits for the run when it exits, so the run must not wait for an answer then.
		const { signal } = ctx;
		const aborted = new Promise<false>((resolve) => signal?.addEventListener("abort", () => resolve(false), { once: true }));
		while (checking && !signal?.aborted) {
			// Permission to send covers what arrived meanwhile: it joins the same request or follows it.
			if (await Promise.race([checking.catch(() => false), aborted])) {
				log(ctx, "not asked", { reason: "covered by the previous check", startedBy });
				return true;
			}
		}
		if (signal?.aborted) return false;
		checking = check(ctx, startedBy, sections);
		try {
			return await checking;
		} finally {
			checking = undefined;
		}
	}

	/**
	 * Asks when a miss is predicted. Returns whether to send. `startedBy` names the extension that started an already
	 * starting run, `sections` the prompt sections found changed in one. Such a run is compacted after this returns.
	 */
	async function check(ctx: ExtensionContext, startedBy?: string, sections?: string): Promise<boolean> {
		approved = false;
		const running = !!(startedBy || sections);
		if (!ctx.hasUI || !ctx.model) return true;
		let config;
		try {
			config = await loadConfig(getAgentDir());
			reported = undefined;
		} catch (error) {
			const warning = `${message(error)} — cache guard is off`;
			if (warning !== reported) {
				ctx.ui.notify(warning, "warning");
				log(ctx, "config error", { error: cause(error) });
			}
			reported = warning;
			return true;
		}
		const current = modelKey(ctx.model);
		if (!config.models.includes(current)) return true;
		const lifetime = lifetimeMs(config, ctx.model);
		const { tokens, skip, reason } = assess(ctx, config, ctx.model, lifetime, sections);
		const inputs = { model: current, tokens, threshold: config.thresholdTokens, lifetimeSeconds: lifetime / 1000, ...(startedBy && { startedBy }) };
		if (skip !== undefined) {
			log(ctx, "not asked", { reason: skip, ...inputs });
			return true;
		}
		if (running && decided) {
			log(ctx, "not asked", { reason: "the sender already decided", miss: reason, ...inputs });
			return true;
		}

		// Switching misses the cache too, but at the fallback model's price.
		const switches = new Map(config.fallback.filter((key) => key !== current).map((key) => [`Switch to ${visible(key)} and send`, key]));
		log(ctx, "asked", { reason, ...inputs });
		const choice = await ctx.ui.select(
			visible(`Cache guard: this request is likely to miss the prompt cache\n${current} · ${formatTokens(tokens)} tokens of context · ${reason}${startedBy ? `\nstarted by ${startedBy}` : ""}`),
			[...((!running || (!compacting && !recoveryFailed && recoversFromOverflow(pi, ctx))) && canCompact(pi, ctx) ? [COMPACT] : []), SEND, ...switches.keys(), CANCEL],
			{ blockedKind: "permission", signal: ctx.signal },
		);
		log(ctx, "answered", { choice: choice ?? "dismissed", idle: ctx.isIdle() });
		if (choice === SEND) return approved = true;
		// Another run may have started while this dialog was open; compacting would abort it, switching change its model.
		if (choice && choice !== CANCEL && !running && !ctx.isIdle()) {
			notSent(ctx);
			return false;
		}
		// ctx.compact() would abort a run that is already starting; let Pi do it, as after a context overflow.
		if (choice === COMPACT && running) {
			stopped = "compact";
			// Pi records each message only after its handlers.
			beforeRun = ctx.sessionManager.getLeafId();
			ctx.ui.notify("pi-cache-guard: compacting because the cache is lost, not because the context is full; your message is sent afterwards", "info");
			return true;
		}
		if (choice === COMPACT) {
			try {
				await compactor.compact(ctx);
				log(ctx, "compacted");
				return approved = true;
			} catch (error) {
				const cancelled = error instanceof Error && error.message === "Compaction cancelled";
				log(ctx, cancelled ? "compaction cancelled" : "compaction failed", cancelled ? {} : errorType(error));
				ctx.ui.notify(`${message(error)}; prompt not sent`, "error");
			}
		}
		const fallback = choice && switches.get(choice);
		if (fallback) {
			const key = splitModelKey(fallback);
			const model = key && ctx.modelRegistry.find(key.provider, key.id);
			let switched = false;
			let error = model ? "no credentials for the model" : "model not found";
			try {
				switched = !!model && await pi.setModel(model);
			} catch (thrown) {
				// Shown below with the same message as a missing model.
				error = cause(thrown);
			}
			log(ctx, switched ? "switched" : "switch failed", { from: current, to: fallback, ...(!switched && { error }) });
			if (switched) return approved = true;
			ctx.ui.notify(visible(`pi-cache-guard: cannot switch to ${fallback}; prompt not sent`), "error");
		}
		return false;
	}

	pi.on("input", async (event, ctx) => {
		const compacted = await compactor.hold(ctx);
		// The prompt that asked for the compaction goes first, into its run or back to the editor.
		if (compacted !== undefined) await setImmediate();
		// A prompt queued during a successful compaction follows the one that asked for it, without a check of its own
		// that could let a later one overtake it.
		if (compacted) return;
		if (compacted === false && event.source !== "extension") {
			log(ctx, "queued prompt returned", { reason: "compaction did not finish" });
			returnToEditor(ctx, event.text);
			return { action: "handled" };
		}
		if (!ctx.isIdle()) return;
		// Checked in before_agent_start: the text of an extension does not belong in the editor.
		if (event.source === "extension") {
			uncheckedPrompt = true;
			return;
		}
		if (await confirm(ctx)) {
			if (ctx.isIdle()) {
				// This prompt starts the next run; a returned one leaves an extension prompt that is still on its way unchecked.
				uncheckedPrompt = false;
				return;
			}
			// An extension started a run meanwhile. Pi rejects a prompt that was submitted while idle, so queue it.
			if (ctx.signal) {
				log(ctx, "prompt queued", { reason: "another run started" });
				pi.sendUserMessage([{ type: "text", text: event.text }, ...event.images ?? []], { deliverAs: "steer", expandPromptTemplates: true });
				return { action: "handled" };
			}
			notSent(ctx);
		}
		returnToEditor(ctx, event.text);
		return { action: "handled" };
	});

	// Runs started by other extensions: their messages skip the input handler, and their prompts are left for here.
	pi.on("before_agent_start", (event) => {
		sectionsUnchecked = true;
		starting = event.messageType === "custom" ? event.message.customType : uncheckedPrompt ? "an extension prompt" : undefined;
		decided = event.messageType === "custom" && senderDecided(event.message.details);
		if (event.messageType === "user") uncheckedPrompt = recoveryFailed = false;
	});
	// Asked only here because the run now has an abort signal, which closes the question when Pi exits.
	pi.on("agent_start", async (_event, ctx) => {
		if (starting && !await confirm(ctx, starting)) stopped = "cancelled";
	});
	// Pi compares the prompt sections only once a run starts, and records a change ahead of the message that started
	// it. Asked at that message, because the model is fixed right after it: a switch still applies to the first request.
	pi.on("message_end", async (event, ctx) => {
		if (event.message.role === "user" || (event.message.role === "assistant" && event.message.stopReason !== "error" && event.message.stopReason !== "length")) recoveryFailed = false;
		if (!sectionsUnchecked || event.message.role === "system") return;
		sectionsUnchecked = false;
		const startedBy = starting;
		starting = undefined;
		if (approved || stopped || ctx.model?.provider !== KEEPS_PROMPT) {
			approved = false;
			return;
		}
		const sections = changedSections(ctx.sessionManager.getBranch());
		if (sections && !await confirm(ctx, startedBy, sections)) stopped = "cancelled";
	});
	// ctx.abort() would drop messages that other extensions queued meanwhile and cancel a running compaction. A request
	// that fails while it is prepared does neither: Pi records the message that started the run, then takes each queued
	// one into the transcript the same way. Pi ignores errors thrown by handlers, so throw when anything reads the list.
	// A later handler that trims or filters it fails too and leaves it in place.
	// To compact first, the error reads like a context overflow: Pi then drops the failed reply, compacts and retries.
	pi.on("context_with_system", (event) => {
		if (!stopped) return;
		const messages = new Proxy(event.messages, {
			get(target, key) {
				// Pi checks right away that the system message is still first.
				if (key === "0") return target[0];
				throw new Error(stopped === "compact" ? "pi-cache-guard: prompt is too long to send without the cache, compacting first" : "pi-cache-guard: cancelled, no request sent");
			},
		});
		return { messages };
	});
	// A later handler may have replaced the list unread; not sending matters more than what ctx.abort() drops.
	pi.on("before_provider_request", (_event, ctx) => {
		// The summary is a request too.
		if (!stopped || (stopped === "compact" && compacting)) return;
		log(ctx, "aborted", { reason: "a stopped request was about to be sent" });
		ctx.abort();
	});
	function compactionFailed(ctx: ExtensionContext, aborted: boolean, details: Record<string, unknown>) {
		const result = aborted ? "compaction cancelled" : "compaction failed";
		log(ctx, result, details);
		ctx.ui.notify(`pi-cache-guard: ${result}; message not sent, it stays in the transcript`, aborted ? "warning" : "error");
	}
	pi.on("session_before_compact", (event, ctx) => {
		compacting = true;
		if (stopped === "compact" && keepUnsent(ctx, event, beforeRun)) log(ctx, "unsent messages kept out of the summary");
	});
	pi.on("session_compact", (_event, ctx) => {
		compacting = false;
		if (stopped !== "compact") return;
		stopped = undefined;
		log(ctx, "compacted");
	});
	pi.on("session_compact_failed", (event, ctx) => {
		compacting = false;
		if (event.reason === "overflow") recoveryFailed = true;
		if (stopped !== "compact") return;
		// Messages that arrived meanwhile still get their turn.
		stopped = "cancelled";
		compactionFailed(ctx, event.aborted, event.aborted ? {} : errorType(new Error(event.errorMessage)));
	});
	pi.on("agent_settled", (_event, ctx) => {
		if (stopped === "compact") compactionFailed(ctx, !!ctx.signal?.aborted, { reason: "the run ended first" });
		stopped = undefined;
	});

	// While Pi is idle, the footer shows that the next prompt would be asked about. Polled, because the lifetime ends and
	// Pi refreshes the cache without an event.
	let indicator: NodeJS.Timeout | undefined;
	let indicated: string | undefined;
	async function updateIndicator(ctx: ExtensionContext) {
		try {
			// The input gate reports a broken config.
			const config = await loadConfig(getAgentDir()).catch(() => undefined);
			const { model } = ctx;
			const reason = config && model && config.models.includes(modelKey(model)) && ctx.isIdle()
				? assess(ctx, config, model, lifetimeMs(config, model)).reason : undefined;
			if (!reason !== !indicated) {
				ctx.ui.setStatus("pi-cache-guard", reason && ctx.ui.theme.fg("warning", "⚠ cache gone"));
				if (reason) log(ctx, "cache gone shown", { reason, model: model && modelKey(model) });
			}
			indicated = reason;
		} catch (error) {
			// A replaced session invalidates its context; nothing is logged then.
			clearInterval(indicator);
			log(ctx, "indicator stopped", { error: cause(error) });
		}
	}
	pi.on("session_start", (_event, ctx) => {
		if (!ctx.hasUI) return;
		indicator = setInterval(() => void updateIndicator(ctx), INDICATOR_INTERVAL_MS);
		indicator.unref();
	});
	pi.on("session_shutdown", () => clearInterval(indicator));

	// After a miss, say why: a transcript notice that is never sent to the model.
	pi.registerEntryRenderer<CacheMiss>("cache-miss", (entry, _options, theme) => {
		const miss = entry.data;
		if (!miss) return undefined;
		// The entry comes from the session file and its excerpts from prompt files: print numbers as numbers and
		// keep terminal control characters out of the transcript.
		const count = (tokens: unknown) => Number(tokens).toLocaleString("en-US");
		const cost = Number(miss.cost) ? ` ($${Number(miss.cost).toFixed(2)})` : "";
		return new Text([
			theme.fg("warning", `Cache miss: ${count(miss.rewritten)} tokens rewritten${cost}, ${count(miss.read)} read`),
			...[miss.causes].flat().flatMap((cause) => String(cause).split("\n")).map((line) => theme.fg("muted", `  ${visible(line)}`)),
		].join("\n"), 1, 0);
	});
	pi.on("turn_end", async (event, ctx) => {
		// The input gate reports a broken config.
		const config = await loadConfig(getAgentDir()).catch(() => undefined);
		if (!config?.enabled) return;
		const branch = ctx.sessionManager.getBranch();
		const reply = branch.find((entry) => entry.id === event.messageEntryId);
		const answered = reply?.type === "message" && reply.message.role === "assistant" ? reply.message : undefined;
		if (!answered) return;
		// Guarded is the model that was asked, as for the confirmation: a virtual model stays selected while the
		// physical model it routed to answers. Unguarded models stay quiet: providers that cache on a best-effort
		// basis miss often, with nothing to name.
		const selection = branch.slice(0, branch.indexOf(reply)).findLast((entry) => entry.type === "model_change");
		const virtual = selection && ctx.modelRegistry.find(selection.provider, selection.modelId)?.api === VIRTUAL_MODEL_API;
		if (!config.models.includes(virtual ? `${selection.provider}/${selection.modelId}` : `${answered.provider}/${answered.model}`)) return;
		// The lifetime is that of the model that answered, which a server-side fallback makes a different one.
		const model = (answered.responseModel && ctx.modelRegistry.find(answered.provider, answered.responseModel)) || ctx.modelRegistry.find(answered.provider, answered.model);
		const miss = explainCacheMiss(branch, event.messageEntryId, lifetimeMs(config, model));
		if (!miss) return;
		// Below its first line a cause can quote prompt text, which stays in the session file.
		log(ctx, "cache miss", { model: `${answered.provider}/${answered.model}`, rewritten: miss.rewritten, read: miss.read, cost: miss.cost, causes: miss.causes.map((cause) => cause.split("\n")[0]) });
		return { entries: [...event.entries, { type: "custom", customType: "cache-miss", data: miss }] };
	});

	pi.registerCommand("pi-cache-guard", {
		description: "Choose guarded models, the context threshold and fallback models",
		handler: async (_args, ctx) => {
			if (ctx.mode !== "tui") {
				if (ctx.hasUI) ctx.ui.notify("/pi-cache-guard requires TUI mode", "warning");
				return;
			}
			try {
				await showMenu(ctx, getAgentDir());
			} catch (error) {
				log(ctx, "menu failed", { error: cause(error) });
				ctx.ui.notify(message(error), "error");
			}
		},
	});
}
