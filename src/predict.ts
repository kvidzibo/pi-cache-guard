/** The parts of a Pi session entry the prediction reads. */
export interface BranchEntry {
	type: string;
	timestamp?: string;
	/** Usage entries: Pi records each cache refresh as `cache_warm`. */
	kind?: string;
	message?: { role?: string; provider?: string; model?: string; timestamp?: number; stopReason?: string };
}

export function formatDuration(ms: number): string {
	const minutes = Math.floor(ms / 60_000);
	if (minutes < 1) return `${Math.max(1, Math.round(ms / 1000))}s`;
	return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/**
 * Why the next request on `model` is expected to miss the prompt cache, or undefined when a hit is expected.
 * `branch` is the current session branch, root first. This is a prediction from session history: the provider
 * reports the real outcome only in the response.
 */
export function predictMiss(
	branch: readonly BranchEntry[],
	model: { provider: string; id: string },
	ttlMs: number,
	now: number,
): string | undefined {
	let warmedAt = 0;
	for (let index = branch.length - 1; index >= 0; index--) {
		const entry = branch[index];
		// Both rewrite the prefix that the last request cached.
		if (entry.type === "compaction") return "the conversation was compacted";
		if (entry.type === "context_edit") return "earlier context was edited";
		if (entry.type === "usage" && entry.kind === "cache_warm") {
			warmedAt = Math.max(warmedAt, Date.parse(entry.timestamp ?? "") || 0);
			continue;
		}
		const message = entry.type === "message" ? entry.message : undefined;
		// A failed request may never have reached the cache; rely on the last one that completed.
		if (message?.role !== "assistant" || message.stopReason === "error" || message.stopReason === "aborted") continue;
		if (message.provider !== model.provider || message.model !== model.id) {
			return `the last response came from ${message.provider}/${message.model}`;
		}
		// After /tree this is the last response on the new branch, whose cache entry was last used then.
		const idle = now - Math.max(message.timestamp ?? 0, warmedAt);
		return idle > ttlMs ? `idle for ${formatDuration(idle)}, cache lifetime ${formatDuration(ttlMs)}` : undefined;
	}
	// No completed request on this branch: nothing is cached, and there is no usage to measure the context by.
	return undefined;
}
