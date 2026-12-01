import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Input, Key, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { isStopPercent, type Stop } from "./settings.ts";

type Action = "message" | "percent" | "add" | "remove";
type Selection = { action: Action; index: number };

/** Render file text as plain terminal text, while retaining the original wording for the model. */
function plainText(text: string): string {
	return text.replace(/\r\n/g, "\n").replace(/\t/g, "    ").replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g, "�");
}

function chooseAction(ui: ExtensionContext["ui"], stops: readonly Stop[], initialIndex: number, settingsError?: string): Promise<Selection | undefined> {
	return ui.custom<Selection | undefined>((tui, theme, keybindings, done) => {
		let index = initialIndex;
		let previewOffset = 0;
		let previewLimit = 0;
		let previewPage = 1;
		let showLastStopError = false;
		const stopLabels = stops.map(({ percent }) => `${percent}%`);
		const leftWidth = stopLabels.reduce((columns, label) => Math.max(columns, label.length + 10), 15);
		const rows = settingsError ? stopLabels : [...stopLabels, "Add a stop +"];
		const keys = settingsError ? "↑↓ Move   Esc Close" : "↑↓ Move   Enter Edit/Add   P Change %   A Add   D Remove   Esc Close";
		return {
			capturesViewportInput: true,
			invalidate() {},
			render(width: number): string[] {
				const stacked = width < 54;
				const header = [theme.fg("accent", theme.bold("Context heads-up")), theme.fg("dim", "Send a message to the agent when context usage crosses a stop."), ""];
				if (settingsError) header.push(...wrapTextWithAnsi(theme.fg("error", plainText(`Using built-in stops. Fix the settings file and /reload to edit. ${settingsError}`)), width), "");
				const footer = wrapTextWithAnsi(theme.fg("dim", keys), width);
				if (showLastStopError) footer.unshift(...wrapTextWithAnsi(theme.fg("error", "Cannot remove the last stop. Disable the extension to turn off heads-ups."), width), "");
				const bodyHeight = Math.max(5, tui.terminal.rows - header.length - footer.length - 7);
				const listHeight = stacked ? Math.min(5, Math.floor(bodyHeight / 2)) : bodyHeight - 1;
				const start = Math.max(0, Math.min(index, rows.length - listHeight));
				const list = [theme.fg("dim", "Stops"), ...rows.slice(start, start + listHeight).map((label, position) => {
					if (start + position !== index) return `  ${label}`;
					const edit = index < stops.length && !settingsError ? "  Edit ›" : "";
					return theme.fg("accent", theme.bold(`› ${label}${edit}`));
				})];
				const stop = stops[index];
				const previewWidth = stacked ? width : width - leftWidth - 3;
				const preview = stop ? plainText(stop.message) : "Set a percentage and a message for a new stop.";
				const lines = wrapTextWithAnsi(preview, previewWidth);
				previewPage = Math.max(1, bodyHeight - (stacked ? list.length + 2 : 1));
				previewLimit = Math.max(0, lines.length - previewPage);
				previewOffset = Math.min(previewOffset, previewLimit);
				const title = stop ? `Message at ${stop.percent}%` : "New stop";
				const right = [theme.fg("dim", `${title}${previewLimit ? " · PgUp/PgDn" : ""}`), ...lines.slice(previewOffset, previewOffset + previewPage)];
				const body = stacked ? [...list, "", ...right] : Array.from({ length: Math.max(list.length, right.length) }, (_, line) => {
					const left = list[line] ?? "";
					return `${left}${" ".repeat(leftWidth - visibleWidth(left))} ${theme.fg("borderMuted", "│")} ${right[line] ?? ""}`;
				});
				return [...header, ...body, "", ...footer].map((line) => truncateToWidth(line, width));
			},
			handleInput(data: string): void {
				if (keybindings.matches(data, "tui.select.cancel")) return done(undefined);
				const last = rows.length - 1;
				const removeSelected = index < stops.length && data.toLowerCase() === "d";
				if (keybindings.matches(data, "tui.select.up")) { index = Math.max(0, index - 1); previewOffset = 0; }
				else if (keybindings.matches(data, "tui.select.down")) { index = Math.min(last, index + 1); previewOffset = 0; }
				else if (matchesKey(data, Key.pageUp)) previewOffset = Math.max(0, previewOffset - previewPage);
				else if (matchesKey(data, Key.pageDown)) previewOffset = Math.min(previewLimit, previewOffset + previewPage);
				else if (settingsError) return;
				else if (keybindings.matches(data, "tui.select.confirm")) return done({ action: index === stops.length ? "add" : "message", index });
				else if (data.toLowerCase() === "a") return done({ action: "add", index });
				else if (index < stops.length && data.toLowerCase() === "p") return done({ action: "percent", index });
				else if (removeSelected && stops.length > 1) return done({ action: "remove", index });
				else if (removeSelected) showLastStopError = true;
				else return;
				tui.requestRender();
			},
		};
	});
}

async function askPercent(ui: ExtensionContext["ui"], stops: readonly Stop[], current?: number): Promise<number | undefined> {
	const value = await ui.custom<string | undefined>((tui, theme, _keybindings, done) => {
		const input = new Input();
		input.setValue(current === undefined ? "" : String(current));
		input.onSubmit = done;
		input.onEscape = () => done(undefined);
		return {
			get focused() { return input.focused; },
			set focused(focused: boolean) { input.focused = focused; },
			invalidate() { input.invalidate(); },
			render(width: number): string[] {
				return [truncateToWidth(theme.fg("accent", "Stop percentage (above 0, at most 100)"), width), ...input.render(width)];
			},
			handleInput(data: string): void { input.handleInput(data); tui.requestRender(); },
		};
	});
	if (value === undefined) return;
	const percent = Number(value);
	if (!isStopPercent(percent)) {
		ui.notify("Enter a percentage above 0 and at most 100.", "error");
		return;
	}
	if (percent !== current && stops.some((stop) => stop.percent === percent)) {
		ui.notify(`A stop at ${percent}% already exists.`, "error");
		return;
	}
	return percent;
}

async function askMessage(ui: ExtensionContext["ui"], percent: number, current = ""): Promise<string | undefined> {
	const message = await ui.editor(`Message at ${percent}%`, current);
	if (message !== undefined && !message.trim()) {
		ui.notify("Enter a nonblank message.", "error");
		return;
	}
	return message;
}

async function editStop(ui: ExtensionContext["ui"], stops: readonly Stop[], { action, index }: Selection): Promise<Stop | null | undefined> {
	if (action === "add") {
		const percent = await askPercent(ui, stops);
		if (percent === undefined) return;
		const message = await askMessage(ui, percent);
		return message === undefined ? undefined : { percent, message };
	}
	const stop = stops[index]!;
	if (action === "remove") return await ui.confirm("Remove context stop?", `Remove the ${stop.percent}% stop?`) ? null : undefined;
	if (action === "percent") {
		const percent = await askPercent(ui, stops, stop.percent);
		return percent === undefined || percent === stop.percent ? undefined : { ...stop, percent };
	}
	const message = await askMessage(ui, stop.percent, stop.message);
	return message === undefined || message === stop.message ? undefined : { ...stop, message };
}

export async function openSettings(ui: ExtensionContext["ui"], initialStops: readonly Stop[], save: (original: Stop | undefined, replacement: Stop | null) => Promise<readonly Stop[]>, settingsError?: string): Promise<void> {
	let stops = initialStops;
	let index = 0;
	for (;;) {
		const selection = await chooseAction(ui, stops, index, settingsError);
		if (!selection) return;
		index = selection.index;
		const replacement = await editStop(ui, stops, selection);
		if (replacement === undefined) continue;
		const original = selection.action === "add" ? undefined : stops[index];
		try {
			stops = await save(original, replacement);
		} catch (error) {
			ui.notify(`Could not save context heads-up settings: ${error instanceof Error ? error.message : String(error)}`, "error");
			continue;
		}
		index = replacement ? stops.findIndex(({ percent }) => percent === replacement.percent) : Math.min(index, stops.length);
		ui.notify("Saved context heads-up settings.");
	}
}
