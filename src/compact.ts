import { setImmediate } from "node:timers/promises";
import { type ExtensionAPI, type ExtensionContext, findCutPoint, SettingsManager } from "@earendil-works/pi-coding-agent";

/** Whether Pi would find anything to summarize: messages older than the recent history it always keeps. */
export function canCompact(pi: ExtensionAPI, ctx: ExtensionContext): boolean {
	if (ctx.sessionManager.getLeafEntry()?.type === "compaction") return false;
	const keep = SettingsManager.inMemory({ compaction: pi.getSettings().compaction }).getCompactionKeepRecentTokens(ctx.model);
	const history = ctx.sessionManager.buildSessionProjection().entries.flatMap(({ sourceEntry, messages }) =>
		sourceEntry.type === "compaction" ? [] : messages.map((message) => ({ ...sourceEntry, type: "message" as const, message })));
	const { firstKeptEntryIndex } = findCutPoint(history, 0, history.length, keep);
	return history.slice(0, firstKeptEntryIndex).some((entry) => entry.message.role !== "system");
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
