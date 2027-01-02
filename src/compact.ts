import { setImmediate } from "node:timers/promises";
import { type ExtensionAPI, type ExtensionContext, findCutPoint, SettingsManager } from "@earendil-works/pi-coding-agent";
import { VIRTUAL_MODEL_API } from "./predict.ts";

const settings = (pi: ExtensionAPI) => SettingsManager.inMemory({ compaction: pi.getSettings().compaction });

/** Whether Pi would find anything to summarize: messages older than the recent history it always keeps. */
export function canCompact(pi: ExtensionAPI, ctx: ExtensionContext): boolean {
	if (ctx.sessionManager.getLeafEntry()?.type === "compaction") return false;
	const keep = settings(pi).getCompactionKeepRecentTokens(ctx.model);
	const history = ctx.sessionManager.buildSessionProjection().entries.flatMap(({ sourceEntry, messages }) =>
		sourceEntry.type === "compaction" ? [] : messages.map((message) => ({ ...sourceEntry, type: "message" as const, message })));
	const { firstKeptEntryIndex } = findCutPoint(history, 0, history.length, keep);
	return history.slice(0, firstKeptEntryIndex).some((entry) => entry.message.role !== "system");
}

/**
 * Whether Pi compacts and retries the same prompt when its request fails as too long. It does not recognize the failure
 * on a virtual model, whose own name is on a request that failed before it was routed. It summarizes a prompt that alone
 * fills the recent history it keeps.
 */
export function recoversFromOverflow(pi: ExtensionAPI, ctx: ExtensionContext, promptTokens: number): boolean {
	const compaction = settings(pi).getCompactionSettings(ctx.model);
	return compaction.enabled && ctx.model?.api !== VIRTUAL_MODEL_API && promptTokens < compaction.keepRecentTokens;
}

/** Compacts while a prompt waits in its input handler, and keeps prompts typed meanwhile behind it. */
export function createCompactor(pi: ExtensionAPI) {
	let compacting: Promise<void> | undefined;
	let queued = false;
	return {
		async compact(ctx: ExtensionContext) {
			compacting = new Promise<void>((resolve, reject) => ctx.compact({ onComplete: () => resolve(), onError: reject }));
			try {
				await compacting;
			} finally {
				compacting = undefined;
				queued = false;
			}
		},
		/**
		 * Pi releases prompts queued during a compaction before it reports completion; hold them until then. Returns
		 * whether the compaction succeeded, or undefined when there was none to wait for.
		 */
		async hold(ctx: ExtensionContext): Promise<boolean | undefined> {
			if (!compacting || !ctx.isIdle()) return undefined;
			const subsequent = queued;
			queued = true;
			const compacted = await compacting.then(() => true, () => false);
			if (!subsequent) return compacted;
			// Pi sends the second queued prompt on a shorter path than the first; let the first start its run.
			const started = Promise.withResolvers<void>();
			const off = pi.on("agent_start", () => started.resolve());
			try {
				// The first prompt can be cancelled, so do not depend on a run starting.
				await Promise.race([started.promise, setImmediate()]);
			} finally {
				off();
			}
			return compacted;
		},
	};
}
