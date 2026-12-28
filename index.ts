import { setImmediate } from "node:timers/promises";
import { getPromptCacheTtlMs } from "@earendil-works/pi-ai";
import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { canCompact, createCompactor } from "./src/compact.ts";
import { type Config, formatTokens, loadConfig, modelKey, splitModelKey } from "./src/config.ts";
import { registerDebug } from "./src/debug.ts";
import { type CacheMiss, explainCacheMiss } from "./src/explain.ts";
import { showMenu, visible } from "./src/menu.ts";
import { predictMiss, VIRTUAL_MODEL_API } from "./src/predict.ts";

/** Used when neither the config nor Pi's model catalog gives a lifetime; the shortest common provider default. */
const DEFAULT_LIFETIME_MS = 300_000;
const COMPACT = "Compact and send";
const SEND = "Send anyway";
const CANCEL = "Cancel";
const lifetimeMs = (config: Config, model: Parameters<typeof getPromptCacheTtlMs>[0] | undefined) =>
	config.cacheLifetimeSeconds !== undefined ? config.cacheLifetimeSeconds * 1000 : (model && getPromptCacheTtlMs(model)) ?? DEFAULT_LIFETIME_MS;
const message = (error: unknown) => visible(`pi-cache-guard: ${error instanceof Error ? error.message : String(error)}`).replaceAll("\n", " ");

/** Gives a prompt back instead of dropping it, below anything already there. */
function returnToEditor(ctx: ExtensionContext, text: string) {
	const present = ctx.ui.getEditorText();
	ctx.ui.setEditorText(present ? `${present}\n\n${text}` : text);
}

export default function (pi: ExtensionAPI) {
	registerDebug(pi, getAgentDir());
	const compactor = createCompactor(pi);
	let reported: string | undefined;

	pi.on("input", async (event, ctx) => {
		const compacted = await compactor.hold(ctx);
		// A prompt queued during a successful compaction follows the one that asked for it, without a check of its own
		// that could let a later one overtake it.
		if (compacted) return;
		if (compacted === false && event.source !== "extension") {
			// The prompt that asked goes back to the editor first.
			await setImmediate();
			returnToEditor(ctx, event.text);
			return { action: "handled" };
		}
		// Extension messages cannot be handed back to the user, and a prompt that arrives while the agent runs follows a
		// request that has just used the cache.
		if (event.source === "extension" || !ctx.isIdle() || !ctx.hasUI || !ctx.model) return;
		let config;
		try {
			config = await loadConfig(getAgentDir());
			reported = undefined;
		} catch (error) {
			const warning = `${message(error)} — cache guard is off`;
			if (warning !== reported) ctx.ui.notify(warning, "warning");
			reported = warning;
			return;
		}
		const current = modelKey(ctx.model);
		if (!config.enabled || !config.models.includes(current)) return;
		const tokens = ctx.getContextUsage()?.tokens;
		if (tokens == null || tokens < config.thresholdTokens) return;
		const reason = predictMiss(ctx.sessionManager.getBranch(), ctx.model, lifetimeMs(config, ctx.model), Date.now());
		if (!reason) return;

		// Switching misses the cache too, but at the fallback model's price.
		const fallback = config.fallback && config.fallback !== current ? config.fallback : undefined;
		const switchTo = fallback && `Switch to ${visible(fallback)} and send`;
		const choice = await ctx.ui.select(
			visible(`Cache guard: this request is likely to miss the prompt cache\n${current} · ${formatTokens(tokens)} tokens of context · ${reason}`),
			[...(canCompact(pi, ctx) ? [COMPACT] : []), SEND, ...(switchTo ? [switchTo] : []), CANCEL],
			{ blockedKind: "permission" },
		);
		if (choice === SEND) return;
		// Another prompt may have started a run while this dialog was open; compacting would abort it.
		if (choice === COMPACT && ctx.isIdle()) {
			try {
				await compactor.compact(ctx);
				return;
			} catch (error) {
				ctx.ui.notify(`${message(error)}; prompt not sent`, "error");
			}
		}
		// Nor change the model of such a run.
		if (fallback && choice === switchTo && ctx.isIdle()) {
			const key = splitModelKey(fallback);
			const model = key && ctx.modelRegistry.find(key.provider, key.id);
			let switched = false;
			try {
				switched = !!model && await pi.setModel(model);
			} catch {
				// Reported below with the same message as a missing model.
			}
			if (switched) return;
			ctx.ui.notify(visible(`pi-cache-guard: cannot switch to ${fallback}; prompt not sent`), "error");
		}
		returnToEditor(ctx, event.text);
		return { action: "handled" };
	});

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
		if (miss) return { entries: [...event.entries, { type: "custom", customType: "cache-miss", data: miss }] };
	});

	pi.registerCommand("pi-cache-guard", {
		description: "Choose guarded models, the context threshold and the fallback model",
		handler: async (_args, ctx) => {
			if (ctx.mode !== "tui") {
				if (ctx.hasUI) ctx.ui.notify("/pi-cache-guard requires TUI mode", "warning");
				return;
			}
			try {
				await showMenu(ctx, getAgentDir());
			} catch (error) {
				ctx.ui.notify(message(error), "error");
			}
		},
	});
}
