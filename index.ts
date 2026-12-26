/** Give the agent a hidden heads-up at configured context stops and after each compaction. */
import { join } from "node:path";
import { calculateContextTokens, estimateTokens, getAgentDir, getLastAssistantUsage, type ExtensionAPI, type ExtensionContext, type SessionEntry, type TurnEndEvent } from "@earendil-works/pi-coding-agent";
import { openSettings } from "./settings-screen.ts";
import { DEFAULT_STOPS, loadStops, saveStopEdit, type Stop } from "./settings.ts";

/** Opens every message, so the agent does not take it for the user's. */
const TAG = "[Automatic] ";

function headsUpMessage(text: string): { customType: "context-auto-heads-up"; content: string; display: false } {
	return { customType: "context-auto-heads-up", content: TAG + text, display: false };
}

const CROSSING_ENTRY_TYPE = "context-auto-heads-up-crossing";
const COMPACTION_ENTRY_TYPE = "context-auto-heads-up-compaction";
const COMPACTION_NOTICE_TYPE = "context-auto-heads-up-compaction-notice";

type CompactionNotice = {
	readonly customType: typeof COMPACTION_NOTICE_TYPE;
	readonly content: string;
	readonly display: false;
};

/** @example compactionNotice(21.4).content.startsWith("[Automatic] Your context window was just compacted and is now at 21% usage.") → true */
function compactionNotice(contextPercent: number): CompactionNotice {
	return {
		customType: COMPACTION_NOTICE_TYPE,
		content: `${TAG}Your context window was just compacted and is now at ${Math.round(contextPercent)}% usage. Ignore context usage measurements from before this compaction. You will receive context usage notifications as usual for your current context window.`,
		display: false,
	};
}

/** The branch entries after the latest entry of one of these types; the whole branch if there is none. */
function branchAfterLatest(ctx: ExtensionContext, types: ReadonlyArray<SessionEntry["type"]>): SessionEntry[] {
	const branch = ctx.sessionManager.getBranch();
	const latestFromEnd = [...branch].reverse().findIndex((entry) => types.includes(entry.type));
	return latestFromEnd < 0 ? branch : branch.slice(branch.length - latestFromEnd);
}

/** Pi's reading, only when measured: like Pi's estimateProjectedContextTokens, it trusts usage only from a response newer than every context edit and compaction, and otherwise reports a chars/4 estimate. */
function getContextPercent(ctx: ExtensionContext): number | null {
	return getLastAssistantUsage(branchAfterLatest(ctx, ["context_edit", "compaction"])) ? ctx.getContextUsage()?.percent ?? null : null;
}

/** The latest response's measured usage, for resuming where Pi now estimates. None once a compaction follows it: it measured the pre-compaction context. */
function getLastMeasuredContextPercent(ctx: ExtensionContext): number | null {
	const usage = getLastAssistantUsage(branchAfterLatest(ctx, ["compaction"]));
	const contextWindow = ctx.getContextUsage()?.contextWindow;
	return usage && contextWindow ? (calculateContextTokens(usage) / contextWindow) * 100 : null;
}

/** Context usage when the turn's response was requested: after context edits committed at the previous turn end, before this turn's tool results. */
function getRequestContextPercent(message: TurnEndEvent["message"], ctx: ExtensionContext): number | null {
	const requestTokens = message.role === "assistant" ? calculateContextTokens(message.usage) : 0;
	const contextWindow = ctx.getContextUsage()?.contextWindow;
	return requestTokens > 0 && contextWindow ? (requestTokens / contextWindow) * 100 : null;
}

/** The latest crossing recorded on the branch and not yet delivered. Any later compaction, observed by this extension or not, discards it: it measured the pre-compaction context. */
function findUndeliveredCrossing(ctx: ExtensionContext): number | null {
	for (const entry of [...ctx.sessionManager.getBranch()].reverse()) {
		if (entry.type === "custom" && entry.customType === CROSSING_ENTRY_TYPE) return (entry.data as { threshold: number | null }).threshold;
		if (entry.type === "custom_message" && entry.customType === "context-auto-heads-up") return null;
		if (entry.type === "compaction" || (entry.type === "custom" && entry.customType === COMPACTION_ENTRY_TYPE)) return null;
	}
	return null;
}

/** Whether a compaction recorded on the branch still awaits its notice. */
function hasUndeliveredCompaction(ctx: ExtensionContext): boolean {
	for (const entry of [...ctx.sessionManager.getBranch()].reverse()) {
		if (entry.type === "custom" && entry.customType === COMPACTION_ENTRY_TYPE) return true;
		if (entry.type === "custom_message" && entry.customType === COMPACTION_NOTICE_TYPE) return false;
	}
	return false;
}

/** Pi reports usage as unknown after compaction until a post-compaction response measures it; the notice waits for that reading. */
function takeCompactionNotice(ctx: ExtensionContext): CompactionNotice | undefined {
	const contextPercent = getContextPercent(ctx);
	return contextPercent !== null && hasUndeliveredCompaction(ctx) ? compactionNotice(contextPercent) : undefined;
}

/** Print mode outputs only a trailing assistant message, so nothing may be appended after its final answer. */
function mustKeepAnswerLast(event: TurnEndEvent, ctx: ExtensionContext): boolean {
	return ctx.mode === "print" && event.toolResults.length === 0 && !ctx.hasPendingMessages();
}

export default function (pi: ExtensionAPI) {
	let previousContextPercent = 0;
	let pendingStop: Stop | undefined;
	let stops = DEFAULT_STOPS;
	let settingsError: string | undefined;
	let stopListening: (() => void) | undefined;
	/** The running turn's size as Pi counts it: the response's measured usage plus an estimate per tool result. 0 while only Pi can tell. */
	let turnTokens = 0;
	const settingsPath = join(getAgentDir(), "pi-context-auto-heads-up.json");

	function discardRemovedCrossing(ctx: ExtensionContext): void {
		const recordedThreshold = findUndeliveredCrossing(ctx);
		if (recordedThreshold !== null && !stops.some(({ percent }) => percent === recordedThreshold)) {
			// A later reload that re-adds this stop must not revive the old crossing.
			pi.appendEntry(CROSSING_ENTRY_TYPE, { threshold: null });
		}
	}

	// Pi builds the whole context for each question about its size, and again for each turn_end handler. So count per message, and listen for a turn's end only when needed.
	function listenForTurnEnd(): void {
		stopListening ??= pi.on("turn_end", endTurn);
	}

	/** The highest stop that this reading newly reaches. */
	function findCrossedStop(contextPercent: number): Stop | undefined {
		return stops.filter(({ percent }) => previousContextPercent < percent && contextPercent >= percent).at(-1);
	}

	function observeContextUsage(ctx: ExtensionContext, currentContextPercent = getContextPercent(ctx)): void {
		if (currentContextPercent === null) return;

		const crossedStop = findCrossedStop(currentContextPercent);
		previousContextPercent = currentContextPercent;
		if (pendingStop && currentContextPercent < pendingStop.percent) pendingStop = undefined;
		if (crossedStop) pendingStop = crossedStop;
	}

	pi.on("session_start", async (_event, ctx) => {
		previousContextPercent = getContextPercent(ctx) ?? getLastMeasuredContextPercent(ctx) ?? 0;
		pendingStop = undefined;
		settingsError = undefined;
		try {
			stops = await loadStops(settingsPath);
		} catch (error) {
			stops = DEFAULT_STOPS;
			settingsError = `${settingsPath}: ${error instanceof Error ? error.message : String(error)}`;
			const warning = `Context heads-up settings: using built-in stops. ${settingsError}`;
			if (ctx.hasUI) ctx.ui.notify(warning, "error");
			else console.error(warning);
		}
		discardRemovedCrossing(ctx);
	});

	pi.registerCommand("context-heads-up", {
		description: "Configure context heads-up stops and messages",
		async handler(_args, ctx) {
			if (ctx.mode !== "tui") return;
			await openSettings(ctx.ui, stops, async (original, replacement) => {
				stops = await saveStopEdit(settingsPath, original, replacement);
				pendingStop = stops.find(({ percent }) => percent === pendingStop?.percent);
				discardRemovedCrossing(ctx);
				return stops;
			}, settingsError);
		},
	});

	pi.on("session_compact", () => {
		pendingStop = undefined;
		pi.appendEntry(COMPACTION_ENTRY_TYPE, {});
		listenForTurnEnd();
	});

	// Either can leave something for the turn's end that counting cannot see: a notice owed on another branch, or another window.
	pi.on("session_tree", listenForTurnEnd);
	pi.on("model_select", listenForTurnEnd);

	pi.on("before_agent_start", (_event, ctx) => {
		observeContextUsage(ctx);
		const recordedThreshold = findUndeliveredCrossing(ctx);
		const recordedStop = stops.find(({ percent }) => percent === recordedThreshold);
		const stop = recordedStop ?? pendingStop;
		if (!stop) return;

		ctx.ui.notify(`Gave the agent a ${stop.percent}% context heads-up.`);
		if (!recordedStop) pendingStop = undefined;
		return { message: headsUpMessage(stop.message) };
	});

	// Registered after the crossing handler, so a notice delivered at the same prompt follows any earlier warning.
	pi.on("before_agent_start", (_event, ctx) => {
		const notice = takeCompactionNotice(ctx);
		return notice && { message: notice };
	});

	pi.on("message_end", ({ message }, ctx) => {
		if (message.role === "assistant") turnTokens = message.stopReason === "error" || message.stopReason === "aborted" ? 0 : calculateContextTokens(message.usage);
		else if (message.role !== "toolResult") return;
		else if (turnTokens > 0) turnTokens += estimateTokens(message);
		if (stopListening) return;
		// A model that only routes takes its window from the model that answered, which only Pi knows.
		const contextWindow = ctx.model && ctx.model.api !== "pi-virtual" ? ctx.model.contextWindow : 0;
		const contextPercent = contextWindow > 0 ? (turnTokens / contextWindow) * 100 : 0;
		// With something to say, or no size of our own, change nothing here: the turn's end asks Pi and decides.
		if (contextPercent > 0 && !pendingStop && !findCrossedStop(contextPercent)) previousContextPercent = contextPercent;
		else listenForTurnEnd();
	});

	// The first turn also asks Pi: a resumed session can owe a compaction notice.
	listenForTurnEnd();

	function endTurn(event: TurnEndEvent, ctx: ExtensionContext): void {
		stopListening?.();
		stopListening = undefined;
		observeContextUsage(ctx, getRequestContextPercent(event.message, ctx));
		observeContextUsage(ctx);
		const keepAnswerLast = mustKeepAnswerLast(event, ctx);
		const owesNotice = hasUndeliveredCompaction(ctx);
		const notice = owesNotice && !keepAnswerLast ? takeCompactionNotice(ctx) : undefined;
		if (notice) pi.sendMessage(notice, { triggerTurn: false });
		// A notice still owed waits for a later turn's end.
		else if (owesNotice) listenForTurnEnd();
		if (!pendingStop) return;

		const stop = pendingStop;
		pendingStop = undefined;
		// Record the crossing durably instead; the next prompt delivers it, even after resume.
		if (keepAnswerLast) {
			pi.appendEntry(CROSSING_ENTRY_TYPE, { threshold: stop.percent });
			return;
		}

		ctx.ui.notify(`Gave the agent a ${stop.percent}% context heads-up.`);
		pi.sendMessage(headsUpMessage(stop.message), { triggerTurn: false });
	}
}
