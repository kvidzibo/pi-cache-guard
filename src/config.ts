import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

export interface Config {
	enabled: boolean;
	debug?: "off" | "fingerprints" | "full";
	debugModels?: "guarded" | "all";
	/** Guarded models as `provider/model-id`. */
	models: string[];
	thresholdTokens: number;
	/** Models offered instead of a cache miss, as `provider/model-id`, in dialog order. The file may hold a single string. */
	fallback: string[];
	/** Overrides the cache lifetime Pi knows for the model. */
	cacheLifetimeSeconds?: number;
}

export const DEFAULTS: Config = { enabled: true, models: [], thresholdTokens: 100_000, fallback: [] };

export const configPath = (agentDir: string) => join(agentDir, "pi-cache-guard.json");
export const modelKey = (model: { provider: string; id: string }) => `${model.provider}/${model.id}`;

/** Split `provider/model-id`; model IDs may contain slashes, provider IDs do not. */
export function splitModelKey(key: string): { provider: string; id: string } | undefined {
	const slash = key.indexOf("/");
	return slash > 0 && slash < key.length - 1 ? { provider: key.slice(0, slash), id: key.slice(slash + 1) } : undefined;
}

const positive = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value > 0;

/** Control characters are dropped on display, which would make two different keys look the same. */
const isModelKeys = (value: unknown): value is string[] =>
	Array.isArray(value) && value.every((key) => typeof key === "string" && splitModelKey(key) && !/[\u0000-\u001f\u007f-\u009f]/.test(key));

export function parseConfig(value: unknown): Config | undefined {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
	const { enabled = DEFAULTS.enabled, models = [], thresholdTokens = DEFAULTS.thresholdTokens, debug, debugModels, fallback = [], cacheLifetimeSeconds } =
		value as Record<string, unknown>;
	if (typeof enabled !== "boolean" || !positive(thresholdTokens)) return undefined;
	const fallbacks = typeof fallback === "string" ? [fallback] : fallback;
	if (!isModelKeys(models) || !isModelKeys(fallbacks)) return undefined;
	if (cacheLifetimeSeconds !== undefined && !positive(cacheLifetimeSeconds)) return undefined;
	if (debug !== undefined && debug !== "off" && debug !== "fingerprints" && debug !== "full") return undefined;
	if (debugModels !== undefined && debugModels !== "guarded" && debugModels !== "all") return undefined;
	return { enabled, ...(debug && { debug }), ...(debugModels && { debugModels }), models: [...new Set(models)], thresholdTokens, fallback: [...new Set(fallbacks)], cacheLifetimeSeconds };
}

/** A missing file means defaults; an unreadable or invalid one is an error, never silently replaced. */
export async function loadConfig(agentDir: string): Promise<Config> {
	const path = configPath(agentDir);
	let text: string;
	try {
		text = await readFile(path, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { ...DEFAULTS };
		throw error;
	}
	let value: unknown;
	try { value = JSON.parse(text); } catch { value = undefined; }
	const config = parseConfig(value);
	if (!config) throw new Error(`Invalid config at ${path}`);
	return config;
}

export async function saveConfig(agentDir: string, config: Config): Promise<void> {
	const path = configPath(agentDir);
	await mkdir(agentDir, { recursive: true });
	const temp = `${path}.${process.pid}.tmp`;
	await writeFile(temp, `${JSON.stringify(config, null, 2)}\n`);
	await rename(temp, path);
}

/** Accepts `100000`, `100k` and `1.5m`. */
export function parseTokens(input: string): number | undefined {
	const match = /^(\d+(?:\.\d+)?)\s*([km]?)$/i.exec(input.trim().replaceAll(/[,_ ]/g, ""));
	if (!match) return undefined;
	const tokens = Math.round(Number(match[1]) * ({ k: 1e3, m: 1e6 }[match[2].toLowerCase()] ?? 1));
	return tokens > 0 && Number.isSafeInteger(tokens) ? tokens : undefined;
}

export function formatTokens(tokens: number): string {
	if (tokens >= 1e6) return `${+(tokens / 1e6).toFixed(2)}m`;
	return tokens >= 1e3 ? `${+(tokens / 1e3).toFixed(1)}k` : String(tokens);
}
