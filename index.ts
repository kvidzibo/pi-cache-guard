import { getPromptCacheTtlMs } from "@earendil-works/pi-ai";
import { getAgentDir, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { formatTokens, loadConfig, modelKey, splitModelKey } from "./src/config.ts";
import { showMenu, visible } from "./src/menu.ts";
import { predictMiss } from "./src/predict.ts";

/** Used when neither the config nor Pi's model catalog gives a lifetime; the shortest common provider default. */
const DEFAULT_LIFETIME_MS = 300_000;
const SEND = "Send anyway";
const CANCEL = "Cancel";
const message = (error: unknown) => visible(`pi-cache-guard: ${error instanceof Error ? error.message : String(error)}`).replaceAll("\n", " ");

export default function (pi: ExtensionAPI) {
	let reported: string | undefined;

	pi.on("input", async (event, ctx) => {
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
		const ttlMs = config.cacheLifetimeSeconds !== undefined
			? config.cacheLifetimeSeconds * 1000
			: getPromptCacheTtlMs(ctx.model) ?? DEFAULT_LIFETIME_MS;
		const reason = predictMiss(ctx.sessionManager.getBranch(), ctx.model, ttlMs, Date.now());
		if (!reason) return;

		// Switching misses the cache too, but at the fallback model's price.
		const fallback = config.fallback && config.fallback !== current ? config.fallback : undefined;
		const switchTo = fallback && `Switch to ${visible(fallback)} and send`;
		const choice = await ctx.ui.select(
			visible(`Cache guard: this request is likely to miss the prompt cache\n${current} · ${formatTokens(tokens)} tokens of context · ${reason}`),
			[SEND, ...(switchTo ? [switchTo] : []), CANCEL],
			{ blockedKind: "permission" },
		);
		if (choice === SEND) return;
		// Another prompt may have started a run while this dialog was open; do not change its model.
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
		// Give the prompt back instead of dropping it.
		ctx.ui.setEditorText(event.text);
		return { action: "handled" };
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
