import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

const MAX_BYTES = 1_000_000;

/** The cause of a failure, bounded: provider errors can carry long response bodies. */
export const cause = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 500);

/**
 * Appends one JSON line to `guard.jsonl` in the state folder, keeping one older file. Never pass prompt text or
 * excerpts of it. A log that cannot be written must not stop a prompt, so failures are ignored.
 */
export function log(ctx: Pick<ExtensionContext, "sessionManager">, event: string, data: Record<string, unknown> = {}) {
	try {
		const folder = join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "pi-cache-guard");
		const path = join(folder, "guard.jsonl");
		const line = JSON.stringify({ time: new Date().toISOString(), session: ctx.sessionManager.getSessionId(), event, ...data });
		mkdirSync(folder, { recursive: true, mode: 0o700 });
		if ((statSync(path, { throwIfNoEntry: false })?.size ?? 0) > MAX_BYTES) renameSync(path, `${path}.1`);
		appendFileSync(path, `${line}\n`, { mode: 0o600 });
	} catch {
		// See above.
	}
}
