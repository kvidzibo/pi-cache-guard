import { DynamicBorder, getSettingsListTheme, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { Container, type SettingItem, SettingsList, Text } from "@earendil-works/pi-tui";
import { type Config, DEFAULTS, formatTokens, loadConfig, modelKey, parseTokens, saveConfig } from "./config.ts";
import { captureStats } from "./debug.ts";
import { cause, log } from "./log.ts";

/** Model names and config values are shown in dialogs; drop terminal control characters, keep tabs and newlines. */
export const visible = (text: string) => text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");

const NONE = "none";
const LIFETIMES: Record<string, number | undefined> = { auto: undefined, "5 minutes": 300, "1 hour": 3600 };
const lifetimeLabel = (seconds: number | undefined) =>
	Object.keys(LIFETIMES).find((label) => LIFETIMES[label] === seconds) ?? `${seconds} seconds`;

/**
 * A bordered settings list, as in Pi's own /settings. `onChange` gets every activated row; `done(id)` closes the list
 * and resolves with that id, Escape and `open.close()` resolve with undefined.
 */
function showList(
	ctx: ExtensionCommandContext,
	open: { close?: () => void },
	title: string,
	items: SettingItem[],
	selected: string | undefined,
	onChange: (id: string, value: string, done: (id: string) => void) => void,
	search = false,
): Promise<string | undefined> {
	return ctx.ui.custom<string | undefined>((tui, theme, _keybindings, done) => {
		const list = new SettingsList(items, Math.min(items.length, 10), getSettingsListTheme(),
			(id, value) => onChange(id, value, done), () => done(undefined), { enableSearch: search });
		if (selected !== undefined) list.selectItem(selected);
		open.close = () => done(undefined);
		const container = new Container();
		container.addChild(new DynamicBorder());
		container.addChild(new Text(theme.bold(theme.fg("accent", title)), 2, 0));
		container.addChild(list);
		container.addChild(new DynamicBorder());
		return Object.assign(container, {
			capturesViewportInput: true,
			handleInput(data: string) { list.handleInput(data); tui.requestRender(); },
		});
	});
}

/** Every available model, plus `chosen` ones that are no longer available so they can be removed. */
const modelKeys = (ctx: ExtensionCommandContext, chosen: string[]) =>
	[...new Set([...ctx.modelRegistry.getAvailable().map(modelKey), ...chosen])].sort();

export async function showMenu(ctx: ExtensionCommandContext, agentDir: string): Promise<void> {
	let config: Config;
	try {
		config = await loadConfig(agentDir);
	} catch (error) {
		const reset = await ctx.ui.confirm("pi-cache-guard", visible(`${error instanceof Error ? error.message : String(error)}\nReplace it with the defaults?`));
		if (!reset) return;
		// The file may have been repaired while the question was open.
		const repaired = await loadConfig(agentDir).catch(() => undefined);
		config = repaired ?? { ...DEFAULTS };
		if (!repaired) {
			await saveConfig(agentDir, config);
			log(ctx, "settings reset", { error: cause(error) });
		}
	}
	// Each change is applied to the file as it is now, so a menu open in another session keeps its changes, and a file
	// that became invalid meanwhile is not overwritten. Saves run in order and report their own failures: nothing
	// awaits them while a list is open. A failure closes the menu, whose rows would show changes that were lost.
	const open: { close?: () => void } = {};
	let failed = false;
	let saving = Promise.resolve();
	const change = (apply: (config: Config) => void) => {
		apply(config);
		saving = saving.then(async () => {
			const latest = await loadConfig(agentDir);
			const before: Config = { ...latest };
			apply(latest);
			await saveConfig(agentDir, latest);
			const changed = (Object.keys({ ...before, ...latest }) as (keyof Config)[]).filter((key) => before[key] !== latest[key]);
			log(ctx, "settings changed", Object.fromEntries(changed.map((key) => [key, { from: before[key] ?? null, to: latest[key] ?? null }])));
			config = latest;
		}).catch((error) => {
			log(ctx, "settings not saved", { error: cause(error) });
			if (!failed) ctx.ui.notify(visible(`pi-cache-guard: not saved, menu closed: ${error instanceof Error ? error.message : String(error)}`), "error");
			failed = true;
			open.close?.();
		});
	};
	const current = ctx.model ? modelKey(ctx.model) : undefined;
	const marked = (key: string) => visible(key === current ? `${key} (current)` : key);
	const action = (id: string, label: string, value: string, description?: string): SettingItem =>
		({ id, label, currentValue: visible(value), values: [visible(value)], description });

	const stats = await captureStats(agentDir).catch(() => undefined);
	let selected = "enabled";
	for (;;) {
		// A lifetime set by hand in the file stays in the cycle until the menu is redrawn.
		const lifetime = config.cacheLifetimeSeconds;
		const choice = await showList(ctx, open, "Cache guard", [
			{ id: "enabled", label: "Guard", currentValue: config.enabled ? "on" : "off", values: ["on", "off"],
				description: "Ask before a request on a guarded model is likely to miss the prompt cache." },
			action("models", "Guarded models", config.models.length ? config.models.join(", ") : NONE,
				"Models to ask about. Other models are never interrupted."),
			action("threshold", "Context threshold", `${formatTokens(config.thresholdTokens)} tokens`,
				"Ask only when the context is at least this large."),
			action("fallback", "Fallback models", config.fallback.length ? config.fallback.join(", ") : NONE,
				"Offered in the dialog as models to switch to before sending."),
			{ id: "lifetime", label: "Cache lifetime", currentValue: lifetimeLabel(lifetime),
				values: [...new Set([lifetimeLabel(lifetime), ...Object.keys(LIFETIMES)])],
				description: "Idle time after which the cache counts as lost. auto: the lifetime Pi knows for the model, else 5 minutes." },
			action("debug", "Debug cache misses", config.debug ?? "off",
				"Independent of Guard. Full saves both requests, including secrets and images. No automatic deletion."),
			{ id: "debugModels", label: "Debug models", currentValue: config.debugModels ?? "guarded", values: ["guarded", "all"],
				description: "Capture misses for guarded models only or for all models." },
			action("captures", "Saved captures", stats ? `${stats.count} (${(stats.bytes / 1024).toFixed(1)} KiB)` : "unavailable",
				stats ? visible(stats.path) : "Could not read the capture directory."),
		], selected, (id, value, done) => {
			if (id === "enabled") change((config) => { config.enabled = value === "on"; });
			else if (id === "lifetime") change((config) => { config.cacheLifetimeSeconds = value in LIFETIMES ? LIFETIMES[value] : lifetime; });
			else if (id === "debugModels") change((config) => { config.debugModels = value === "all" ? "all" : "guarded"; });
			else if (id !== "captures") done(id);
		});
		await saving;
		if (choice === undefined || failed) return;
		selected = choice;
		if (choice === "debug") {
			const modes = ["off", "fingerprints", "full"] as const;
			const active = config.debug ?? "off";
			const picked = await showList(ctx, open, "Debug cache misses", modes.map((mode) =>
				action(mode, `${mode === active ? "(x)" : "( )"} ${mode}`, "")), active, (id, _value, done) => done(id));
			const next = modes.find((mode) => mode === picked);
			if (next && next !== active && (next !== "full" || await ctx.ui.confirm("Save full request pairs?",
				"Requests can include secrets, code and images. Captures stay on disk until you delete them."))) {
				change((config) => { config.debug = next; });
			}
		} else if (choice === "models" || choice === "fallback") {
			const [title, on] = choice === "models" ? ["Guarded models", "guarded"] : ["Fallback models", "offered"];
			const keys = modelKeys(ctx, config[choice]);
			// A long model ID pushes the value off the row, so the label carries the state too; the list keeps the item
			// objects, which lets a toggle update its label.
			const label = (key: string) => `${config[choice].includes(key) ? "[x]" : "[ ]"} ${marked(key)}`;
			const items = keys.map((key): SettingItem => ({
				id: key, label: label(key), currentValue: config[choice].includes(key) ? on : "off", values: [on, "off"],
				description: marked(key),
			}));
			await showList(ctx, open, title, items, keys.find((key) => config[choice].includes(key)) ?? current, (id, value) => {
				change((config) => {
					const next = [...config[choice].filter((key) => key !== id), ...(value === on ? [id] : [])];
					// Fallbacks keep the order they were picked in: the dialog lists them that way.
					config[choice] = choice === "models" ? next.sort() : next;
				});
				items.find((item) => item.id === id)!.label = label(id);
			}, true);
		} else {
			const input = await ctx.ui.input("Context threshold in tokens, e.g. 100k", formatTokens(config.thresholdTokens));
			const tokens = input?.trim() ? parseTokens(input) : undefined;
			if (tokens) change((config) => { config.thresholdTokens = tokens; });
			else if (input?.trim()) ctx.ui.notify("Enter a token count such as 100000 or 100k", "error");
		}
		await saving;
		if (failed) return;
	}
}
