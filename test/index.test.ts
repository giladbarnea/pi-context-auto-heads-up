import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import contextAutoHeadsUp from "../index.ts";

const previousAgentDirectory = process.env.PI_CODING_AGENT_DIR;
let agentDirectory: string;
beforeEach(() => {
	agentDirectory = mkdtempSync(join(tmpdir(), "context-heads-up-events-"));
	process.env.PI_CODING_AGENT_DIR = agentDirectory;
});
afterEach(() => {
	rmSync(agentDirectory, { recursive: true, force: true });
	if (previousAgentDirectory === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgentDirectory;
});

type EventHandler = (
	event: Record<string, unknown>,
	context: ExtensionContext,
) => unknown | Promise<unknown>;

type HeadsUpMessage = {
	customType: string;
	content: string;
	display: boolean;
};

type BeforeAgentStartResult = { message: HeadsUpMessage };
type CommandHandler = (args: string, context: ExtensionContext) => unknown | Promise<unknown>;
type TestMenu<T> = (
	tui: { terminal: { rows: number }; requestRender(): void },
	theme: { fg(color: string, text: string): string; bold(text: string): string },
	keybindings: { matches(key: string, binding: string): boolean },
	done: (value: T) => void,
) => { handleInput(key: string): void; render(width: number): string[] };

type BranchEntry = { type: string; customType?: string; data?: unknown; content?: string; message?: unknown };

function measuredResponse(contextPercent: number | null): BranchEntry {
	return { type: "message", message: { role: "assistant", stopReason: "stop", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: contextPercent ?? 0 } } };
}

function response(contextPercent: number | null) {
	return { role: "assistant", stopReason: "stop", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: contextPercent ?? 0 } };
}

function createHarness(initialContextPercent: number | null, branch: BranchEntry[] = [], mode = "tui") {
	let contextPercent = initialContextPercent;
	let pendingMessages = false;
	const handlers = new Map<string, EventHandler[]>();
	const commands = new Map<string, CommandHandler>();
	let menuKeys: string[] = [];
	const frames: string[] = [];
	let newMessage: string | undefined;
	const notifications: string[] = [];
	const queuedMessages: Array<{ message: HeadsUpMessage; options: { triggerTurn?: boolean } }> = [];
	let questions = 0;
	const model = { api: "anthropic-messages", contextWindow: 100 };
	const extensionContext = {
		getContextUsage: () => { questions++; return { tokens: contextPercent, contextWindow: model.contextWindow, percent: contextPercent }; },
		model,
		mode,
		hasPendingMessages: () => pendingMessages,
		// Pi measures a reading only from a response newer than every context edit and compaction; the harness's readings are such measurements.
		sessionManager: { getBranch: () => { questions++; return [...branch, measuredResponse(contextPercent)]; } },
		ui: {
			notify(message: string) { notifications.push(message); },
			async editor() { return newMessage; },
			async confirm() { return true; },
			custom<T>(factory: TestMenu<T>): Promise<T> {
				return new Promise((resolve) => {
					let closed = false;
					const menu = factory({ terminal: { rows: 29 }, requestRender() {} }, { fg: (_color, text) => text, bold: (text) => text },
						{ matches: (key, binding) => binding === `tui.select.${key}` }, (value) => { closed = true; resolve(value); });
					while (!closed) {
						const key = menuKeys.shift();
						if (!key) throw new Error("Unexpected settings prompt");
						menu.handleInput(key);
						if (!closed) frames.push(menu.render(102).join("\n"));
					}
				});
			},
		},
	} as unknown as ExtensionContext;
	const pi = {
		registerCommand(name: string, command: { handler: CommandHandler }) { commands.set(name, command.handler); },
		on(eventName: string, handler: EventHandler) {
			handlers.set(eventName, [...handlers.get(eventName) ?? [], handler]);
			return () => handlers.set(eventName, handlers.get(eventName)!.filter((registered) => registered !== handler));
		},
		sendMessage(message: HeadsUpMessage, options: { triggerTurn?: boolean }) {
			queuedMessages.push({ message, options });
			branch.push({ type: "custom_message", customType: message.customType, content: message.content });
		},
		appendEntry(customType: string, data: unknown) {
			branch.push({ type: "custom", customType, data });
		},
	} as unknown as ExtensionAPI;
	contextAutoHeadsUp(pi);

	return {
		branch,
		notifications,
		queuedMessages,
		async editFirstStopMessage(message: string) {
			menuKeys = ["confirm", "cancel"];
			newMessage = message;
			await commands.get("context-heads-up")!("", extensionContext);
		},
		async removeFirstStop() {
			menuKeys = ["d", "cancel"];
			await commands.get("context-heads-up")!("", extensionContext);
			return frames.join("\n");
		},
		setContextPercent(value: number | null) { contextPercent = value; },
		setContextWindow(value: number) { model.contextWindow = value; },
		setPendingMessages(value: boolean) { pendingMessages = value; },
		/** How often the extension has asked Pi for the branch or the context size. */
		questions: () => questions,
		listensForTurnEnd: () => handlers.get("turn_end")!.length > 0,
		async emit(eventName: string, event: Record<string, unknown> = eventName === "turn_end" ? { toolResults: [{}] } : {}) {
			// Pi ends the response's message before the turn, and calls only the turn_end handlers registered by then.
			const withMessage = eventName === "turn_end" ? { message: response(contextPercent), ...event } : event;
			if (eventName === "turn_end") await this.emit("message_end", { message: withMessage.message });
			const eventHandlers = handlers.get(eventName) ?? (["message_end", "model_select", "session_tree"].includes(eventName) ? [] : undefined);
			if (!eventHandlers) throw new Error(`Missing ${eventName} handler`);
			const results: Array<{ message?: HeadsUpMessage } | undefined> = [];
			for (const handler of eventHandlers) {
				const result = await handler(withMessage, extensionContext) as { message?: HeadsUpMessage } | undefined;
				// Pi persists each before_agent_start message as a custom message entry, in handler order.
				if (result?.message) branch.push({ type: "custom_message", customType: result.message.customType, content: result.message.content });
				results.push(result);
			}
			return results.find((result) => result !== undefined);
		},
	};
}

test("saving an existing stop from a stale session preserves a stop added on disk and adopts it live", async () => {
	const settingsPath = join(agentDirectory, "pi-context-auto-heads-up.json");
	const first = { percent: 50, message: "Initial 50% message" };
	const added = { percent: 25, message: "Another Pi added this stop" };
	writeFileSync(settingsPath, JSON.stringify({ stops: [first] }));
	const session = createHarness(10);
	await session.emit("session_start");
	writeFileSync(settingsPath, JSON.stringify({ stops: [added, first] }));

	await session.editFirstStopMessage("Updated 50% message");
	expect(JSON.parse(readFileSync(settingsPath, "utf8"))).toEqual({ stops: [added, { percent: 50, message: "Updated 50% message" }] });
	session.setContextPercent(26);
	await session.emit("turn_end");
	expect(session.queuedMessages.map(({ message }) => message.content)).toEqual([`[Automatic] ${added.message}`]);
});

test("D on the last stop keeps its settings and shows an inline error", async () => {
	const settingsPath = join(agentDirectory, "pi-context-auto-heads-up.json");
	const settings = JSON.stringify({ stops: [{ percent: 50, message: "Keep this stop" }] });
	writeFileSync(settingsPath, settings);
	const session = createHarness(10);
	await session.emit("session_start");

	const frame = await session.removeFirstStop();
	expect(readFileSync(settingsPath, "utf8")).toBe(settings);
	expect(frame).toContain("Cannot remove the last stop.");
	expect(frame).toContain("Disable the extension to turn off heads-ups.");
	expect(frame).toContain("Keep this stop");
	expect(session.notifications).toEqual([]);
});

test("a stale two-stop screen cannot save an empty list after another writer removes one", async () => {
	const settingsPath = join(agentDirectory, "pi-context-auto-heads-up.json");
	const remaining = { percent: 50, message: "Keep the last stop" };
	writeFileSync(settingsPath, JSON.stringify({ stops: [remaining, { percent: 75, message: "Removed elsewhere" }] }));
	const session = createHarness(10);
	await session.emit("session_start");
	const updated = JSON.stringify({ stops: [remaining] });
	writeFileSync(settingsPath, updated);

	await session.removeFirstStop();
	expect(readFileSync(settingsPath, "utf8")).toBe(updated);
	expect(session.notifications).toEqual([expect.stringContaining("The stops list is empty.")]);
});

test.each([
	{ label: "changed", stops: [{ percent: 50, message: "Another Pi changed this message" }] },
	{ label: "removed", stops: [{ percent: 30, message: "Another stop remains" }] },
])("settings refuses to save over a stop another writer $label", async ({ stops }) => {
	const settingsPath = join(agentDirectory, "pi-context-auto-heads-up.json");
	writeFileSync(settingsPath, JSON.stringify({ stops: [{ percent: 50, message: "Initial message" }] }));
	const session = createHarness(10);
	await session.emit("session_start");
	const updated = JSON.stringify({ stops });
	writeFileSync(settingsPath, updated);
	await session.editFirstStopMessage("Stale edit");
	expect(readFileSync(settingsPath, "utf8")).toBe(updated);
	expect(session.notifications).toEqual([expect.stringContaining("50% stop changed or was removed")]);
});

test("two overlapping saves cannot both replace the same stop", async () => {
	const settingsPath = join(agentDirectory, "pi-context-auto-heads-up.json");
	writeFileSync(settingsPath, JSON.stringify({ stops: [{ percent: 50, message: "Initial message" }] }));
	const sessions = [createHarness(10), createHarness(10)];
	await Promise.all(sessions.map((session) => session.emit("session_start")));
	await Promise.all(sessions.map((session, index) => session.editFirstStopMessage(`Session ${index} message`)));

	const saved = sessions.map(({ notifications }) => notifications.includes("Saved context heads-up settings."));
	expect(saved.filter(Boolean)).toHaveLength(1);
	expect(JSON.parse(readFileSync(settingsPath, "utf8"))).toEqual({ stops: [{ percent: 50, message: `Session ${saved.indexOf(true)} message` }] });
});

test("persists a hidden mid-run warning at crossing without requesting a continuation", async () => {
	const harness = createHarness(49);
	await harness.emit("session_start");
	harness.setContextPercent(51);
	await harness.emit("turn_end", { toolResults: [{}] });

	expect(harness.queuedMessages).toHaveLength(1);
	const queued = harness.queuedMessages[0]!;
	expect(queued.message.customType).toBe("context-auto-heads-up");
	expect(queued.message.content).toContain("crossed 50%");
	expect(queued.message.display).toBe(false);
	expect(queued.options).toEqual({ triggerTurn: false });
	expect(harness.notifications).toEqual(["Gave the agent a 50% context heads-up."]);
	expect(await harness.emit("before_agent_start")).toBeUndefined();
});

test("does not repeat above a threshold, but rearms after a real reduction", async () => {
	const harness = createHarness(49);
	await harness.emit("session_start");
	for (const percent of [51, 60, 48, 51]) {
		harness.setContextPercent(percent);
		await harness.emit("turn_end");
	}
	expect(harness.queuedMessages).toHaveLength(2);
	for (const { message } of harness.queuedMessages) expect(message.content).toContain("crossed 50%");
});

test("a jump emits only the highest newly crossed threshold", async () => {
	const harness = createHarness(49);
	await harness.emit("session_start");
	harness.setContextPercent(96);
	await harness.emit("turn_end");
	expect(harness.queuedMessages).toHaveLength(1);
	expect(harness.queuedMessages[0]?.message.content).toContain("crossed 90%");
});

test("compaction leaves a delivered warning historical and allows a later recrossing", async () => {
	const harness = createHarness(89);
	await harness.emit("session_start");
	harness.setContextPercent(96);
	await harness.emit("turn_end");
	await harness.emit("session_compact");
	harness.setContextPercent(null);
	expect(await harness.emit("before_agent_start")).toBeUndefined();
	harness.setContextPercent(35);
	await harness.emit("turn_end");
	harness.setContextPercent(51);
	await harness.emit("turn_end");

	expect(harness.queuedMessages.map(({ message }) => message.content.slice(0, 76))).toEqual([
		"[Automatic] Automatic heads up: you just crossed 90% context window usage. U",
		"[Automatic] Your context window was just compacted and is now at 35% usage. ",
		"[Automatic] Automatic heads-up: context usage just crossed 50%. If more than",
	]);
});

test("after compaction, the notice waits for a measured reading and is sent once, hidden, with the exact text", async () => {
	const harness = createHarness(60);
	await harness.emit("session_start");
	await harness.emit("session_compact");
	harness.setContextPercent(null);
	expect(await harness.emit("before_agent_start")).toBeUndefined();
	await harness.emit("turn_end");
	expect(harness.queuedMessages).toEqual([]);
	harness.setContextPercent(21.4);
	await harness.emit("turn_end");
	harness.setContextPercent(22);
	await harness.emit("turn_end");
	expect(await harness.emit("before_agent_start")).toBeUndefined();

	expect(harness.queuedMessages).toEqual([{
		message: {
			customType: "context-auto-heads-up-compaction-notice",
			content: "[Automatic] Your context window was just compacted and is now at 21% usage. Ignore context usage measurements from before this compaction. You will receive context usage notifications as usual for your current context window.",
			display: false,
		},
		options: { triggerTurn: false },
	}]);
});

test("each compaction gets its own notice", async () => {
	const harness = createHarness(60);
	await harness.emit("session_start");
	for (const percent of [30, 25]) {
		await harness.emit("session_compact");
		harness.setContextPercent(percent);
		await harness.emit("turn_end");
	}
	expect(harness.queuedMessages.map(({ message }) => /now at (\d+)%/.exec(message.content)![1])).toEqual(["30", "25"]);
});

test("in print mode, a final answer's notice waits for the next prompt, which delivers it once and drops the pre-compaction crossing", async () => {
	const harness = createHarness(70, [], "print");
	await harness.emit("session_start");
	harness.setContextPercent(80);
	await harness.emit("turn_end", { toolResults: [] });
	await harness.emit("session_compact");
	harness.setContextPercent(30);
	await harness.emit("turn_end", { toolResults: [] });
	expect(harness.queuedMessages).toEqual([]);

	harness.setContextPercent(31);
	await harness.emit("before_agent_start");
	await harness.emit("before_agent_start");
	const delivered = harness.branch.filter((entry) => entry.type === "custom_message").map((entry) => entry.content!.slice(0, 76));
	expect(delivered).toEqual(["[Automatic] Your context window was just compacted and is now at 31% usage. "]);
});

test("resuming a session compacted before this notice existed sends no retrospective notice", async () => {
	const harness = createHarness(30, [{ type: "compaction" }]);
	await harness.emit("session_start");
	expect(await harness.emit("before_agent_start")).toBeUndefined();
	await harness.emit("turn_end");
	expect(harness.queuedMessages).toEqual([]);
});

test("resuming above a threshold does not send a retrospective warning", async () => {
	const harness = createHarness(76);
	await harness.emit("session_start");
	expect(await harness.emit("before_agent_start")).toBeUndefined();
	await harness.emit("turn_end");
	expect(harness.queuedMessages).toEqual([]);
	expect(harness.notifications).toEqual([]);
});

test("retains persistent before-agent-start delivery when a user prompt crosses a threshold", async () => {
	const harness = createHarness(74);
	await harness.emit("session_start");
	harness.setContextPercent(76);
	const result = await harness.emit("before_agent_start") as BeforeAgentStartResult;
	expect(result.message.display).toBe(false);
	expect(result.message.content).toContain("crossed 75%");
	expect(harness.queuedMessages).toEqual([]);
	expect(await harness.emit("before_agent_start")).toBeUndefined();
});

test("outside print mode, a final answer's crossing is delivered immediately and persistently", async () => {
	for (const mode of ["tui", "rpc", "json"]) {
		const harness = createHarness(74, [], mode);
		await harness.emit("session_start");
		harness.setContextPercent(76);
		await harness.emit("turn_end", { toolResults: [] });
		expect(harness.queuedMessages).toHaveLength(1);
		expect(harness.queuedMessages[0]!.message.content).toContain("crossed 75%");
		expect(harness.queuedMessages[0]!.options).toEqual({ triggerTurn: false });
		expect(harness.notifications).toEqual(["Gave the agent a 75% context heads-up."]);
		expect(harness.branch.filter((entry) => entry.type === "custom")).toEqual([]);
	}
});

test("in print mode, a final answer's crossing is recorded durably without a context message, then delivered on the next prompt", async () => {
	const harness = createHarness(74, [], "print");
	await harness.emit("session_start");
	harness.setContextPercent(76);
	await harness.emit("turn_end", { toolResults: [] });
	expect(harness.queuedMessages).toEqual([]);
	expect(harness.notifications).toEqual([]);
	expect(harness.branch).toEqual([{ type: "custom", customType: "context-auto-heads-up-crossing", data: { threshold: 75 } }]);

	const result = await harness.emit("before_agent_start") as BeforeAgentStartResult;
	expect(result.message.content).toContain("crossed 75%");
	expect(harness.notifications).toEqual(["Gave the agent a 75% context heads-up."]);
});

test("in print mode, a final turn followed by queued messages keeps immediate in-run delivery", async () => {
	const harness = createHarness(74, [], "print");
	await harness.emit("session_start");
	harness.setContextPercent(76);
	harness.setPendingMessages(true);
	await harness.emit("turn_end", { toolResults: [] });
	expect(harness.queuedMessages).toHaveLength(1);
	expect(harness.queuedMessages[0]!.message.content).toContain("crossed 75%");
});

test("resuming delivers a recorded but undelivered crossing exactly once", async () => {
	const harness = createHarness(76, [{ type: "custom", customType: "context-auto-heads-up-crossing", data: { threshold: 75 } }]);
	await harness.emit("session_start");
	const result = await harness.emit("before_agent_start") as BeforeAgentStartResult;
	expect(result.message.content).toContain("crossed 75%");
	expect(await harness.emit("before_agent_start")).toBeUndefined();
});

test("resuming does not redeliver a recorded crossing that was already delivered", async () => {
	const harness = createHarness(40, [{ type: "custom", customType: "context-auto-heads-up-crossing", data: { threshold: 75 } }, { type: "custom_message", customType: "context-auto-heads-up" }]);
	await harness.emit("session_start");
	expect(await harness.emit("before_agent_start")).toBeUndefined();
});

test("a warning and a compaction notice delivered before messages carried the [Automatic] tag are not delivered again", async () => {
	const harness = createHarness(80, [
		{ type: "custom", customType: "context-auto-heads-up-compaction", data: {} },
		{ type: "custom_message", customType: "context-auto-heads-up-compaction-notice", content: "Your context window was just compacted and is now at 21% usage." },
		{ type: "custom", customType: "context-auto-heads-up-crossing", data: { threshold: 75 } },
		{ type: "custom_message", customType: "context-auto-heads-up", content: "Automatic heads up: you just crossed 75% context window usage." },
	]);
	await harness.emit("session_start");
	expect(await harness.emit("before_agent_start")).toBeUndefined();
	await harness.emit("turn_end");
	expect(harness.queuedMessages).toEqual([]);
});

test("a recorded print-mode crossing is discarded by an intervening compaction, so only the compaction notice is delivered", async () => {
	const harness = createHarness(89, [], "print");
	await harness.emit("session_start");
	harness.setContextPercent(95);
	await harness.emit("turn_end", { toolResults: [] });
	await harness.emit("session_compact");
	harness.branch.push({ type: "compaction" });
	harness.setContextPercent(30);
	const result = await harness.emit("before_agent_start") as BeforeAgentStartResult;
	expect(result.message.customType).toBe("context-auto-heads-up-compaction-notice");
	expect(harness.branch.filter((entry) => entry.type === "custom_message").map((entry) => entry.customType)).toEqual(["context-auto-heads-up-compaction-notice"]);
	expect(await harness.emit("before_agent_start")).toBeUndefined();
});

test("a recorded crossing resumed across a compaction this extension did not observe is dropped without a notice, and a new crossing still follows in the run", async () => {
	const harness = createHarness(30, [{ type: "custom", customType: "context-auto-heads-up-crossing", data: { threshold: 90 } }, { type: "compaction" }]);
	await harness.emit("session_start");
	harness.setContextPercent(51);
	await harness.emit("before_agent_start");
	await harness.emit("turn_end");
	const delivered = harness.branch.filter((entry) => entry.type === "custom_message").map((entry) => entry.content!.slice(0, 63));
	expect(delivered).toEqual(["[Automatic] Automatic heads-up: context usage just crossed 50%."]);
});

/** A tool result of about `tokens` tokens by Pi's chars/4 estimate. */
function toolResult(tokens: number) {
	return { role: "toolResult", content: [{ type: "text", text: "x".repeat(tokens * 4) }] };
}

test("a tool round with nothing to say asks Pi nothing and leaves the turn's end unheard", async () => {
	const harness = createHarness(10);
	await harness.emit("session_start");
	await harness.emit("turn_end");
	const questions = harness.questions();
	await harness.emit("message_end", { message: response(20) });
	await harness.emit("message_end", { message: toolResult(10) });

	expect(harness.listensForTurnEnd()).toBe(false);
	expect(harness.questions()).toBe(questions);
});

test("a tool result that crosses a stop gets the warning at that turn's end", async () => {
	const harness = createHarness(10);
	await harness.emit("session_start");
	await harness.emit("turn_end");
	await harness.emit("message_end", { message: response(49) });
	await harness.emit("message_end", { message: toolResult(20) });
	harness.setContextPercent(69);
	await harness.emit("turn_end", { message: response(49), toolResults: [{}] });

	expect(harness.queuedMessages.map(({ message }) => message.content.slice(0, 63))).toEqual(["[Automatic] Automatic heads-up: context usage just crossed 50%."]);
});

test("a model switch during a turn is sized at that turn's end", async () => {
	const harness = createHarness(10);
	await harness.emit("session_start");
	await harness.emit("turn_end");
	await harness.emit("message_end", { message: response(40) });
	await harness.emit("model_select");
	harness.setContextPercent(80);
	await harness.emit("turn_end", { message: response(40), toolResults: [{}] });

	expect(harness.queuedMessages.map(({ message }) => message.content.slice(0, 67))).toEqual(["[Automatic] Automatic heads up: you just crossed 75% context window"]);
});

test("a compaction notice owed on the branch navigated to is sent at the next turn's end", async () => {
	const harness = createHarness(30);
	await harness.emit("session_start");
	await harness.emit("turn_end");
	harness.branch.push({ type: "custom", customType: "context-auto-heads-up-compaction" });
	await harness.emit("session_tree");
	await harness.emit("turn_end");

	expect(harness.queuedMessages.map(({ message }) => message.customType)).toEqual(["context-auto-heads-up-compaction-notice"]);
});

test("switching to a larger window during a tool round still warns about the stop crossed in that window", async () => {
	const harness = createHarness(10);
	await harness.emit("session_start");
	await harness.emit("turn_end");
	await harness.emit("message_end", { message: response(80) });
	harness.setContextWindow(120);
	await harness.emit("model_select");
	harness.setContextPercent((80 / 120) * 100);
	await harness.emit("turn_end", { message: response(80), toolResults: [{}] });

	expect(harness.queuedMessages.map(({ message }) => message.content.slice(0, 63))).toEqual(["[Automatic] Automatic heads-up: context usage just crossed 50%."]);
});

test("a warning still waiting after a prompt is sent at the next turn's end, even when that turn crosses nothing", async () => {
	const harness = createHarness(30, [{ type: "custom", customType: "context-auto-heads-up-crossing", data: { threshold: 50 } }]);
	await harness.emit("session_start");
	await harness.emit("turn_end");
	harness.setContextPercent(80);
	await harness.emit("before_agent_start");
	await harness.emit("turn_end");

	expect(harness.queuedMessages.map(({ message }) => message.content.slice(0, 67))).toEqual(["[Automatic] Automatic heads up: you just crossed 75% context window"]);
});
