import { setImmediate } from "node:timers/promises";
import { type ExtensionAPI, type ExtensionContext, findCutPoint, type SessionBeforeCompactEvent, SettingsManager } from "@earendil-works/pi-coding-agent";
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
 * on a virtual model, whose own name is on a request that failed before it was routed.
 */
export function recoversFromOverflow(pi: ExtensionAPI, ctx: ExtensionContext): boolean {
	return settings(pi).getCompactionEnabled() && ctx.model?.api !== VIRTUAL_MODEL_API;
}

/**
 * Keeps the messages of a run that has not sent a request yet out of the summary, however large they are: Pi would keep
 * only the newest ones that fit its recent history. Pi summarizes what `preparation` holds after the handlers ran.
 * `before` is the last entry ahead of the run. Returns whether anything had to change.
 */
export function keepUnsent(ctx: ExtensionContext, { preparation, branchEntries }: SessionBeforeCompactEvent, before: string | null): boolean {
	const first = branchEntries.slice(branchEntries.findIndex((entry) => entry.id === before) + 1)
		.find((entry) => entry.type === "custom_message" || (entry.type === "message" && entry.message.role !== "system"));
	const position = (id?: string) => branchEntries.findIndex((entry) => entry.id === id);
	if (!first || position(preparation.firstKeptEntryId) <= position(first.id)) return false;
	const history = ctx.sessionManager.buildSessionProjection().entries;
	Object.assign(preparation, {
		firstKeptEntryId: first.id,
		messagesToSummarize: history.slice(0, history.findIndex(({ sourceEntry }) => sourceEntry.id === first.id))
			.flatMap(({ sourceEntry, messages }) => sourceEntry.type === "compaction" ? [] : messages.filter((message) => message.role !== "system")),
		turnPrefixMessages: [],
		isSplitTurn: false,
	});
	return true;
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
