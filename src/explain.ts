// Explains a prompt-cache miss from what the session already records: no model calls, nothing added to the
// model's context.

/** A notable miss: smaller rewrites are not worth a notice. */
const MIN_REWRITTEN = 20_000;
/**
 * pi-claude-bridge feeds a tool result to its running Claude Code query, which keeps the prompt and tools it
 * started with. Other providers are sent the current prompt with every request.
 */
export const KEEPS_PROMPT = "claude-bridge";
const SNIPPET = 80;

export interface CacheMiss {
	rewritten: number;
	read: number;
	cost: number;
	causes: string[];
}

const promptTokens = (usage: any): number => usage.input + usage.cacheRead + usage.cacheWrite;
// Failed and aborted requests report no usage: they are neither a miss nor a baseline.
const isReply = (entry: any): boolean =>
	entry?.type === "message" && entry.message.role === "assistant" && !!entry.message.usage && promptTokens(entry.message.usage) > 0;

/** The first line that differs, cut to the part that changed. */
function firstChange(old: string, value: string): string {
	const before = old.split("\n"), after = value.split("\n");
	let line = 0;
	while (line < before.length && before[line] === after[line]) line++;
	const a = before[line], b = after[line];
	let column = 0;
	while (a !== undefined && column < a.length && a[column] === b?.[column]) column++;
	const from = Math.max(0, column - 20);
	const cut = (sign: string, text: string | undefined) => text === undefined ? [] :
		[`${sign} ${from ? "…" : ""}${text.slice(from, from + SNIPPET)}${text.length > from + SNIPPET ? "…" : ""}`];
	return [...cut("-", a), ...cut("+", b)].join("\n");
}

/** The prompt sections, tools and appended instructions in effect before the entry at `end`, replayed as Pi does. */
function promptBefore(branch: any[], end: number) {
	const sections = new Map<string, string>(), tools = new Map<string, string>();
	let content = "";
	for (const { type, message } of branch.slice(0, end)) {
		if (type !== "message" || message.role !== "system") continue;
		if (message.content?.length) content += JSON.stringify(message.content);
		for (const [name, value] of Object.entries<string | null>(message.sections ?? {})) value === null ? sections.delete(name) : sections.set(name, value);
		for (const tool of message.toolsRemoved ?? []) tools.delete(typeof tool === "string" ? tool : tool.name);
		for (const tool of message.toolsAdded ?? []) tools.set(tool.name, JSON.stringify(tool));
	}
	return { sections, tools, content };
}

type Prompt = ReturnType<typeof promptBefore>;

const TOOL = "tool ";

/** What differs between two prompts, as causes keyed by the part that changed: for a tool, its `+-~` mark and name. */
function promptChanges(old: Prompt, now: Prompt): Map<string, string> {
	const changes = new Map<string, string>();
	// Removing and restoring an entry moves it to the end; one that also changed is named as such.
	const moved = (before: Map<string, string>, after: Map<string, string>) => {
		const same = (names: Map<string, string>) => [...names.keys()].filter((name) => before.has(name) && before.get(name) === after.get(name)).join("\n");
		return same(before) !== same(after);
	};
	for (const [name, value] of now.sections) {
		const was = old.sections.get(name);
		if (was === undefined) changes.set(`section ${name}`, `prompt section added: ${name}`);
		else if (was !== value) changes.set(`section ${name}`, `prompt section changed: ${name}\n${firstChange(was, value)}`);
	}
	for (const name of old.sections.keys()) if (!now.sections.has(name)) changes.set(`section ${name}`, `prompt section removed: ${name}`);
	if (moved(old.sections, now.sections)) changes.set("sections", "prompt sections reordered");
	const tools = [
		...[...now.tools].filter(([name, tool]) => old.tools.has(name) && old.tools.get(name) !== tool).map(([name]) => `~${name}`),
		...[...now.tools.keys()].filter((name) => !old.tools.has(name)).map((name) => `+${name}`),
		...[...old.tools.keys()].filter((name) => !now.tools.has(name)).map((name) => `-${name}`),
	];
	for (const tool of tools) changes.set(`${TOOL}${tool.slice(1)}`, tool);
	if (moved(old.tools, now.tools)) changes.set("tools", "tools reordered");
	if (old.content !== now.content) changes.set("content", "system instructions appended");
	return changes;
}

/** Index of the entry a context edit replaced or removed, or -1 once the compaction before `index` dropped it. */
function edited(branch: any[], edit: any, index: number): number {
	const target = branch.findIndex((candidate) => candidate.id === edit.targetId);
	const compaction = branch.findLast((candidate, at) => at < index && candidate.type === "compaction");
	const kept = compaction ? branch.findIndex((candidate) => candidate.id === compaction.firstKeptEntryId) : 0;
	return target >= kept ? target : -1;
}

/** Whether the run ended, for example by a reboot, before every tool call of the reply at `index` got a result. */
export function cutOff(branch: readonly any[], index: number, end = branch.length): boolean {
	const { stopReason, content } = branch[index].message;
	if (stopReason !== "toolUse") return false;
	const answered = new Set(branch.slice(index + 1, end).map((entry) => entry.message?.toolCallId));
	return (content ?? []).some((part: any) => part.type === "toolCall" && !answered.has(part.id));
}

/**
 * Index of the tool-calling reply whose running bridge query the reply at `index` continued, else -1.
 * A history rewrite, failed reply or model change starts a new query instead.
 */
function continued(branch: any[], index: number): number {
	const reply = branch[index].message;
	let results = false;
	const edits: any[] = [];
	for (let i = index - 1; i >= 0; i--) {
		const entry = branch[i], message = entry.message;
		if (entry.type === "compaction" || entry.type === "branch_summary") return -1;
		if (entry.type === "context_edit") edits.push(entry);
		if (entry.type !== "message") continue;
		// A removed result is never delivered.
		if (message.role === "toolResult" && !edits.some((edit) => edit.targetId === entry.id && edit.replacement === null)) results = true;
		if (message.role !== "assistant") continue;
		const same = reply.provider === KEEPS_PROMPT && message.provider === KEEPS_PROMPT && message.model === reply.model;
		// An edit to a result not yet delivered leaves the history the query holds intact.
		const rewritten = edits.some((edit) => edited(branch, edit, i) >= 0 && edited(branch, edit, i) <= i);
		return results && same && !rewritten && isReply(entry) && message.stopReason === "toolUse" && !cutOff(branch, i, index) ? i : -1;
	}
	return -1;
}

/** Index of the reply that began the bridge query of the reply at `index`: its request set the prompt and thinking level. */
export function queryStart(branch: any[], index: number): number {
	let start = index;
	for (let before = index; before >= 0; before = continued(branch, before)) start = before;
	return start;
}

/** The prompt sections that differ from what the last completed bridge query was sent, without excerpts. */
export function changedSections(branch: any[]): string | undefined {
	const last = branch.findLastIndex(({ type, message }) =>
		type === "message" && message.role === "assistant" && message.stopReason !== "error" && message.stopReason !== "aborted");
	if (branch[last]?.message.provider !== KEEPS_PROMPT) return;
	const changes = promptChanges(promptBefore(branch, queryStart(branch, last)), promptBefore(branch, branch.length));
	return [...changes].filter(([part]) => part.startsWith("section")).map(([, cause]) => cause.split("\n")[0]).join(", ") || undefined;
}

/**
 * Why the assistant reply at `entryId` read little of the previous prompt from cache, if it did.
 * `ttlMs` is the cache lifetime of the model that answered.
 */
export function explainCacheMiss(branch: any[], entryId: string, ttlMs: number): CacheMiss | undefined {
	const end = branch.findIndex((entry) => entry.id === entryId);
	const reply = branch[end];
	if (!isReply(reply)) return;
	let start = end - 1;
	while (start >= 0 && !isReply(branch[start])) start--;
	if (start < 0) return;
	const previous = branch[start].message, now = reply.message, usage = now.usage;
	const rewritten = usage.input + usage.cacheWrite;
	if (rewritten < MIN_REWRITTEN || usage.cacheRead >= promptTokens(previous.usage) / 2) return;
	// A provider that never reports caching, in a response or one of Pi's cache refreshes, has no misses to explain.
	const warmed = (entry: any) => entry.type === "usage" && entry.kind === "cache_warm" && entry.provider === now.provider;
	const cached = (entry: any) => {
		const reported = isReply(entry) && entry.message.provider === now.provider ? entry.message.usage : warmed(entry) ? entry.usage : undefined;
		return !!reported && reported.cacheRead + reported.cacheWrite > 0;
	};
	if (!branch.slice(0, end + 1).some(cached)) return;

	const causes: string[] = [];
	// A server-side fallback answers under the requested model's name; `responseModel` tells them apart.
	const answered = ({ provider, model, responseModel }: any) => `${provider}/${model}${responseModel && responseModel !== model ? ` (answered by ${responseModel})` : ""}`;
	if (previous.provider !== now.provider || previous.model !== now.model || previous.responseModel !== now.responseModel) causes.push(`model changed: ${answered(previous)} → ${answered(now)}`);
	// A reply continuing a query is sent no prompt change at all. One starting a query is sent
	// every change since the previous query began: those made mid-run reach the model, and
	// miss the cache, only now.
	if (continued(branch, end) < 0) {
		const query = queryStart(branch, start);
		const current = promptBefore(branch, end), recent = promptChanges(promptBefore(branch, start), current);
		const tools: Record<string, string[]> = {};
		for (const [part, cause] of promptChanges(promptBefore(branch, query), current)) {
			const note = recent.get(part) === cause ? "" : " (applied late by the bridge)";
			const [title, ...excerpt] = cause.split("\n");
			if (part.startsWith(TOOL)) (tools[note] ??= []).push(cause);
			else causes.push([title + note, ...excerpt].join("\n"));
		}
		for (const [note, changed] of Object.entries(tools)) causes.push(`tools changed: ${changed.join(", ")}${note}`);
		if (now.provider === KEEPS_PROMPT && previous.provider === KEEPS_PROMPT) {
			const level = branch[query].message.thinkingLevel;
			if (level && now.thinkingLevel && level !== now.thinkingLevel) {
				causes.push(`thinking level changed: ${level} → ${now.thinkingLevel}${previous.thinkingLevel === now.thinkingLevel ? " (applied late by the bridge)" : ""}`);
			}
			if (cutOff(branch, start, end)) causes.push("the previous run was cut off during a tool call");
		}
	}
	for (let i = start + 1; i < end; i++) {
		const entry = branch[i];
		if (entry.type === "compaction") causes.push("compaction rewrote the history");
		// Only an edit to what the previous request sent changes the cached prefix:
		// not a retry omitting a later failed reply, nor a target already compacted away.
		if (entry.type === "context_edit" && edited(branch, entry, start) >= 0 && edited(branch, entry, start) < start) causes.push("a context edit replaced or removed an earlier entry");
	}
	// A message carries the time its request began, which is when it used the cache. Pi's cache warming counts as
	// use too, recorded under the name the provider answered with: a refresh sent while the previous response
	// streamed is recorded before it, one sent while this response streamed came too late.
	const used = branch.slice(0, end).reduce((latest, entry) => {
		const at = warmed(entry) && entry.model === (now.responseModel ?? now.model) ? Date.parse(entry.timestamp) || 0 : 0;
		return at <= now.timestamp ? Math.max(latest, at) : latest;
	}, previous.timestamp);
	const idle = now.timestamp - used;
	if (idle > ttlMs) causes.push(`idle ${Math.round(idle / 60_000)} min: cache expired`);
	if (!causes.length) causes.push(`unknown: no prompt, tool or history change recorded${now.provider === KEEPS_PROMPT ? " (trace with CLAUDE_BRIDGE_TRACE_DIR)" : ""}`);
	return { rewritten, read: usage.cacheRead, cost: (usage.cost?.input ?? 0) + (usage.cost?.cacheWrite ?? 0), causes };
}
