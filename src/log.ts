import { appendFileSync, existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

const MONTHS_KEPT = 3;

/** The cause of a local failure. Use `errorType` for errors that can quote a request. */
export const cause = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 500);

/** What can be said about an error whose message may quote the conversation, such as a provider's rejection. */
export function errorType(error: unknown) {
	const { name, code, status } = (error ?? {}) as { name?: unknown; code?: unknown; status?: unknown };
	const http = typeof status === "number" ? status : Number(/\b[45]\d\d\b/.exec(cause(error))?.[0]) || undefined;
	return { error: typeof name === "string" ? name : typeof error, ...(typeof code === "string" && { code }), ...(http && { status: http }) };
}

/**
 * Appends one JSON line to this month's file in the state folder. Files are per month because sessions share them:
 * renaming a full file could race with another session. Never pass prompt text or excerpts of it. A log that cannot
 * be written must not stop a prompt, so failures are ignored.
 */
export function log(ctx: Pick<ExtensionContext, "sessionManager">, event: string, data: Record<string, unknown> = {}) {
	try {
		const state = process.env.XDG_STATE_HOME;
		const folder = join(state && isAbsolute(state) ? state : join(homedir(), ".local", "state"), "pi-cache-guard");
		const time = new Date().toISOString();
		const path = join(folder, `guard-${time.slice(0, 7)}.jsonl`);
		const line = JSON.stringify({ time, session: ctx.sessionManager.getSessionId(), event, ...data });
		const started = existsSync(path);
		mkdirSync(folder, { recursive: true, mode: 0o700 });
		appendFileSync(path, `${line}\n`, { mode: 0o600 });
		if (started) return;
		const files = readdirSync(folder).filter((name) => /^guard-\d{4}-\d\d\.jsonl$/.test(name)).sort();
		for (const name of files.slice(0, -MONTHS_KEPT)) rmSync(join(folder, name), { force: true });
	} catch {
		// See above.
	}
}
