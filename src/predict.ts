import { cutOff, KEEPS_PROMPT, queryStart } from "./explain.ts";

/** The parts of a Pi session entry the prediction reads. */
export interface BranchEntry {
	type: string;
	id?: string;
	/** Context edits: the entry they replace or remove. */
	targetId?: string;
	timestamp?: string;
	/** Usage entries: Pi records each cache refresh as `cache_warm`, with the model it refreshed. */
	kind?: string;
	provider?: string;
	model?: string;
	/** Model changes: the selected model, which a virtual model keeps apart from the one that answers. */
	modelId?: string;
	message?: { role?: string; provider?: string; model?: string; responseModel?: string; timestamp?: number; stopReason?: string; thinkingLevel?: string };
}

/** Pi's API name for virtual models, which route each request to a physical model. */
export const VIRTUAL_MODEL_API = "pi-virtual";

export function formatDuration(ms: number): string {
	const minutes = Math.floor(ms / 60_000);
	if (minutes < 1) return `${Math.max(1, Math.round(ms / 1000))}s`;
	return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/**
 * Why the next request on `model` is expected to miss the prompt cache, or undefined when a hit is expected.
 * `branch` is the current session branch, root first. This is a prediction from session history: the provider
 * reports the real outcome only in the response. `thinkingLevel` is the level the request would use.
 */
export function predictMiss(
	branch: BranchEntry[],
	model: { provider: string; id: string; api?: string; compat?: { allowedFallbackModels?: readonly { provider: string; model: string }[] } },
	ttlMs: number,
	now: number,
	thinkingLevel?: string,
): string | undefined {
	for (let index = branch.length - 1; index >= 0; index--) {
		const entry = branch[index];
		const message = entry.type === "message" ? entry.message : undefined;
		// A failed request may never have reached the cache; rely on the last one that completed.
		if (message?.role !== "assistant" || message.stopReason === "error" || message.stopReason === "aborted") continue;
		// Rewrites the prefix that the last request cached, unless Pi only dropped a failed reply that came later. So
		// does a compaction, but Pi then reports no context size until the next response, so the caller does not ask.
		if (branch.slice(index).some((edit) => edit.type === "context_edit" && branch.findIndex(({ id }) => id === edit.targetId) <= index)) return "earlier context was edited";
		// A virtual model stays selected while another model answers, so compare it with the selection recorded before
		// the response. Pi does not record every selection of a physical model, such as one given on resume; the
		// response itself names it.
		const answered = `${message.provider}/${message.model}`;
		const selection = branch.slice(0, index).findLast((earlier) => earlier.type === "model_change");
		const last = model.api === VIRTUAL_MODEL_API && selection ? `${selection.provider}/${selection.modelId}` : answered;
		if (last !== `${model.provider}/${model.id}`) return `the last response came from ${answered}`;
		// A server-side fallback that Pi knows as a separate model answered instead.
		const fallback = model.compat?.allowedFallbackModels?.find((allowed) => allowed.model === message.responseModel);
		if (fallback) return `the last response came from the fallback ${fallback.provider}/${fallback.model}`;
		// After /tree this is the last response on the new branch, whose cache entry was last used then. Pi can refresh
		// the cache while that response still streams, which puts the refresh before it in the branch, and records it
		// under the model name the provider answered with.
		const used = branch.reduce((latest, other) =>
			other.type === "usage" && other.kind === "cache_warm" && other.provider === message.provider &&
				(other.model === message.model || other.model === message.responseModel)
				? Math.max(latest, Date.parse(other.timestamp ?? "") || 0) : latest, message.timestamp ?? 0);
		const idle = now - used;
		if (idle > ttlMs) return `idle for ${formatDuration(idle)}, cache lifetime ${formatDuration(ttlMs)}`;
		// Other providers mostly still hit the cache after these. A virtual model picks its own thinking level.
		if (model.provider !== KEEPS_PROMPT) return undefined;
		if (cutOff(branch, index)) return "the last run was cut off during a tool call";
		// The bridge applies a level changed during a run only to the next query.
		const level = branch[queryStart(branch, index)].message?.thinkingLevel;
		return level && thinkingLevel && level !== thinkingLevel ? `thinking level changed: ${level} → ${thinkingLevel}` : undefined;
	}
	// Nothing is cached yet; the caller asks only when the context is already large.
	return "no completed response on this branch";
}
