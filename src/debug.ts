import { createHmac, randomBytes } from "node:crypto";
import { mkdir, mkdtemp, readdir, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type Config, loadConfig, modelKey } from "./config.ts";
import { cause, log } from "./log.ts";

const compress = promisify(gzip);
const directory = (agentDir: string) => join(agentDir, "cache-misses");

export async function captureStats(agentDir: string) {
	const path = directory(agentDir);
	let count = 0, bytes = 0;
	try {
		for (const dir of await readdir(path, { withFileTypes: true })) {
			if (!dir.isDirectory()) continue;
			const folder = join(path, dir.name);
			const files = await readdir(folder, { withFileTypes: true });
			// An interrupted save can leave a private request body without diagnostics.
			if (!files.some((file) => file.isFile())) continue;
			count++;
			for (const file of files) if (file.isFile()) bytes += (await stat(join(folder, file.name))).size;
		}
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
	}
	return { path, count, bytes };
}

// The key is never persisted. A saved fingerprint cannot be used to guess short prompts offline.
function snapshot(payload: unknown, key: Buffer, full: boolean) {
	const hash = (value: unknown) => createHmac("sha256", key).update(JSON.stringify(value) ?? "").digest("hex");
	const body = payload && typeof payload === "object" && !Array.isArray(payload)
		? payload as Record<string, unknown> : { payload } as Record<string, unknown>;
	const sequence = ["input", "messages", "contents"].find((name) => Array.isArray(body[name]));
	const items = sequence ? body[sequence] as unknown[] : [];
	const sections = ["instructions", "system", "systemInstruction", "tools", "prompt_cache_key", "reasoning", "thinking", "model"];
	const other = Object.entries(body).filter(([name]) => name !== sequence && !sections.includes(name));
	const fields = Object.fromEntries(sections.filter((name) => name in body).map((name) => [name, hash(body[name])]));
	return {
		fingerprints: { sequence, items: items.map(hash), fields: { ...fields, other: hash(other) } as Record<string, string> },
		json: full ? JSON.stringify(payload) : undefined,
	};
}

type Request = ReturnType<typeof snapshot> & { model: string; mode: Config["debug"] };
type Baseline = Request & { tokens: number; timestamp: number; read: number; written: number; reportedCache: boolean };

async function save(agentDir: string, sessionId: string, previous: Baseline, current: Baseline, missedTokens: number) {
	const a = previous.fingerprints, b = current.fingerprints;
	const changed = [...new Set([...Object.keys(a.fields), ...Object.keys(b.fields)])].filter((key) => a.fields[key] !== b.fields[key]);
	if (a.sequence !== b.sequence) changed.push("sequence");
	const first = a.items.findIndex((hash, i) => hash !== b.items[i]);
	const summary = ({ model, tokens, timestamp, read, written, fingerprints }: Baseline) => ({ model, tokens, timestamp, read, written, fingerprints });
	const diagnostics = {
		sessionId, mode: current.mode, missedTokens, requestGapMs: current.timestamp - previous.timestamp,
		changed, firstChangedItem: first === -1 ? null : first,
		previous: summary(previous), current: summary(current),
	};
	const root = directory(agentDir);
	await mkdir(root, { recursive: true, mode: 0o700 });
	const folder = await mkdtemp(join(root, `${new Date().toISOString().replaceAll(":", "-")}-`));
	const options = { mode: 0o600, flag: "wx" };
	for (const [name, request] of [["previous", previous], ["current", current]] as const) {
		if (request.json !== undefined) await writeFile(join(folder, `${name}.json.gz`), await compress(request.json), options);
	}
	await writeFile(join(folder, "diagnostics.json"), JSON.stringify(diagnostics, null, 2), options);
}

function mode(config: Config, model: string) {
	return config.debugModels === "all" || config.models.includes(model) ? config.debug ?? "off" : "off";
}

export function registerDebug(pi: ExtensionAPI, agentDir: string) {
	const key = randomBytes(32);
	let pending: Request | undefined, previous: Baseline | undefined;
	function reset() { pending = previous = undefined; }
	pi.on("session_start", reset);
	pi.on("session_tree", reset);
	pi.on("session_compact", reset);
	pi.on("turn_start", () => { pending = undefined; });
	const warn = (ctx: ExtensionContext, error: unknown) => {
		log(ctx, "capture failed", { error: cause(error) });
		ctx.ui.notify("pi-cache-guard: could not capture cache diagnostics", "warning");
	};
	pi.on("before_provider_request", async (event, ctx) => {
		// A warm replay can fire this hook mid-stream without its own message_end.
		if (pending) return;
		const config = await loadConfig(agentDir).catch(() => undefined);
		if (!ctx.model || !config) return reset();
		const model = modelKey(ctx.model);
		const debug = mode(config, model);
		if (debug === "off") return reset();
		if (previous && mode(config, previous.model) !== previous.mode) reset();
		try {
			pending = { model, mode: debug, ...snapshot(event.payload, key, debug === "full") };
		} catch (error) { reset(); warn(ctx, error); }
	});
	pi.on("message_end", async ({ message }, ctx) => {
		if (message.role !== "assistant") return;
		const request = pending;
		pending = undefined;
		if (!request || message.stopReason === "error" || message.stopReason === "aborted") return reset();
		const { input, cacheRead: read, cacheWrite: written } = message.usage;
		const tokens = input + read + written;
		if (!tokens) return reset();
		const config = await loadConfig(agentDir).catch(() => undefined);
		if (!config || mode(config, request.model) !== request.mode) return reset();
		if (previous && mode(config, previous.model) !== previous.mode) reset();
		const prior = previous;
		previous = { ...request, tokens, timestamp: message.timestamp, read, written, reportedCache: read + written > 0 || !!prior?.reportedCache };
		if (!prior || prior.mode !== request.mode || !previous.reportedCache) return;
		// Match Pi's noise floor, excluding new input even on a very large turn.
		const missed = Math.min(prior.tokens, tokens) - read;
		if (missed <= 1024) return;
		try { await save(agentDir, ctx.sessionManager.getSessionId(), prior, previous, missed); }
		catch (error) { warn(ctx, error); }
	});
}
