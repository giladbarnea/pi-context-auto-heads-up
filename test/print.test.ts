import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const extensionDirectory = resolve(import.meta.dir, "..");
const piBinary = process.env.PI_BINARY ?? join(extensionDirectory, "node_modules", ".bin", "pi");

type WireRequest = { system: unknown; tools: unknown; messages: unknown[] };
type RunOptions = { mode?: "json"; compaction?: Record<string, unknown>; promptPadding?: string; settingsAtPrompt?: Array<string | Uint8Array | undefined> };
const settingsFilename = "pi-context-auto-heads-up.json";

function textResponse(text: string, inputTokens: number): Response {
	const events: Array<[string, Record<string, unknown>]> = [
		["message_start", { message: {
			id: `msg_${text}`, type: "message", role: "assistant", model: "fixture-model", content: [],
			stop_reason: null, stop_sequence: null, usage: { input_tokens: inputTokens, output_tokens: 1 },
		} }],
		["content_block_start", { index: 0, content_block: { type: "text", text: "" } }],
		["content_block_delta", { index: 0, delta: { type: "text_delta", text } }],
		["content_block_stop", { index: 0 }],
		["message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 4 } }],
		["message_stop", {}],
	];
	const body = events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify({ type: event, ...data })}\n\n`).join("");
	return new Response(body, { headers: { "content-type": "text/event-stream" } });
}

/** Run the real `pi -p` CLI with this extension against a synthetic Anthropic endpoint. */
async function runPrint(answers: Array<{ text: string; inputTokens: number }>, options: RunOptions = {}) {
	const home = mkdtempSync(join(tmpdir(), "context-heads-up-print-"));
	const agentDirectory = join(home, "agent");
	const workDirectory = join(home, "work");
	mkdirSync(agentDirectory, { recursive: true });
	mkdirSync(workDirectory, { recursive: true });
	const requests: WireRequest[] = [];
	let summaries = 0;
	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		async fetch(request) {
			const body = await request.json() as WireRequest;
			if (JSON.stringify(body.system).includes("summarization")) return textResponse(`SUMMARY_${++summaries}`, 1000);
			const answer = answers[requests.length];
			requests.push(body);
			if (!answer) return new Response(JSON.stringify({ type: "error", error: { type: "api_error", message: "unexpected extra model call" } }), { status: 500 });
			return textResponse(answer.text, answer.inputTokens);
		},
	});
	writeFileSync(join(agentDirectory, "models.json"), JSON.stringify({ providers: { fixture: {
		baseUrl: `http://127.0.0.1:${server.port}`, api: "anthropic-messages", apiKey: "fixture-not-a-key",
		models: [{ id: "fixture-model", name: "Synthetic fixture", reasoning: false, input: ["text"], contextWindow: 100_000, maxTokens: 8000,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
	} } }));
	writeFileSync(join(agentDirectory, "settings.json"), JSON.stringify({ compaction: options.compaction ?? { enabled: false }, retry: { enabled: false }, quietStartup: true }));
	const environment = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, PI_CODING_AGENT_DIR: agentDirectory, PI_OFFLINE: "1", NO_UPDATE_NOTIFIER: "1" };
	const invocations: Array<{ exitCode: number; stdout: string; stderr: string }> = [];
	try {
		for (const [index] of answers.entries()) {
			const settings = options.settingsAtPrompt?.[index];
			if (settings !== undefined) writeFileSync(join(agentDirectory, settingsFilename), settings);
			const process = Bun.spawn([piBinary, "-p", "--offline", "--no-extensions", "--no-skills", "--no-prompt-templates", "--no-themes", "--no-context-files",
				"-e", extensionDirectory, "--model", "fixture/fixture-model", ...(options.mode ? ["--mode", options.mode] : []), ...(index > 0 ? ["-c"] : []), `Synthetic prompt ${index + 1}.${index < 2 ? options.promptPadding ?? "" : ""}`],
				{ cwd: workDirectory, env: environment, stdout: "pipe", stderr: "pipe" });
			const [stdout, stderr, exitCode] = await Promise.all([new Response(process.stdout).text(), new Response(process.stderr).text(), process.exited]);
			invocations.push({ exitCode, stdout, stderr });
		}
		const sessionsDirectory = join(agentDirectory, "sessions");
		const sessionFile = readdirSync(sessionsDirectory, { recursive: true }).map(String).find((name) => name.endsWith(".jsonl"));
		const entries = readFileSync(join(sessionsDirectory, sessionFile!), "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
		const settingsPath = join(agentDirectory, settingsFilename);
		const savedBytes = existsSync(settingsPath) ? readFileSync(settingsPath) : undefined;
		return { invocations, requests, entries, summaries, savedBytes, savedSettings: savedBytes?.toString("utf8") };
	} finally {
		server.stop(true);
		rmSync(home, { recursive: true, force: true });
	}
}

test("a configured decimal stop supplies the exact custom warning when a print session resumes", async () => {
	const message = "Write a handoff if you’re still working.\nKeep it brief.";
	const settings = JSON.stringify({ stops: [{ percent: 82, message: "Higher" }, { percent: 60.5, message }, { percent: 35, message: "Lower" }] });
	const { invocations, requests, entries, savedSettings } = await runPrint([
		{ text: "FIRST_ANSWER", inputTokens: 76_000 },
		{ text: "SECOND_ANSWER", inputTokens: 77_000 },
	], { settingsAtPrompt: [settings] });
	expect(savedSettings).toBe(settings);
	expect(invocations.map(({ stdout }) => stdout)).toEqual(["FIRST_ANSWER\n", "SECOND_ANSWER\n"]);
	expect(requests).toHaveLength(2);
	expect(entries.filter((entry) => entry.customType === "context-auto-heads-up").map(({ content, display }) => ({ content, display })))
		.toEqual([{ content: `[Automatic] ${message}`, display: false }]);
	expect(JSON.stringify(requests[1]!.messages)).toContain(JSON.stringify(`[Automatic] ${message}`));
});

const BUILT_INS = [
	{ percent: 50, message: "Automatic heads-up: context usage just crossed 50%. If more than half the expected work remains, tell your human or leader: “About half my context window remains, but more than half the work is still ahead.” Consider delegating high-noise read-only tasks to sub-agents/teams. You still have lots of headroom left." },
	{ percent: 75, message: "Automatic heads up: you just crossed 75% context window usage. Unless less than a quarter of the work is left, inform your human or your leader, and lower the threshold for what you delegate to dispatched sub-agents/teams: besides read-only scouting, delegate file writing and editing to context-inheriting clones of yourself." },
	{ percent: 90, message: "Automatic heads up: you just crossed 90% context window usage. Unless you have completed all work, inform your human or leader of this. If you are managing other AIs, inform them too. They need to know before your session caps out. If you are running unattended, write a handoff doc. Switch gears to hands-off, my-fingers-are-other-AIs mode. Don’t CRUD files and Bash yourself. Dispatch non context-inheriting sub-agents and teams to get you the stuff you need done. Use terse and dense communication style (you to them and them to you) for token eco." },
];

test.each([
	["empty stops list", '{"stops":[]}', "The stops list is empty."],
	["malformed JSON", '{"stops": [', "JSON"],
	["duplicate percentages", '{"stops":[{"percent":12,"message":"Do not use"},{"percent":12,"message":"Duplicate"}]}', "repeats 12%"],
])("%s warns without overwriting the file or preventing the built-in warning", async (_name, settings, problem) => {
	const { invocations, entries, savedSettings } = await runPrint([{ text: "ANSWER", inputTokens: 76_000 }], { mode: "json", settingsAtPrompt: [settings] });
	expect(invocations[0]!.exitCode).toBe(0);
	expect(invocations[0]!.stdout).toContain("ANSWER");
	expect(invocations[0]!.stderr).toContain("using built-in stops");
	expect(invocations[0]!.stderr).toContain(settingsFilename);
	expect(invocations[0]!.stderr).toContain(problem);
	expect(entries.filter((entry) => entry.customType === "context-auto-heads-up").map(({ content }) => content)).toEqual([`[Automatic] ${BUILT_INS[1]!.message}`]);
	expect(savedSettings).toBe(settings);
});

test("invalid UTF-8 falls back to built-ins without modifying any bytes", async () => {
	const corrupt = Buffer.concat([Buffer.from('{"stops":[{"percent":60,"message":"'), Buffer.of(0xff), Buffer.from('"}]}')]);
	const { invocations, entries, savedBytes } = await runPrint([{ text: "ANSWER", inputTokens: 76_000 }], { mode: "json", settingsAtPrompt: [corrupt] });
	expect(invocations[0]!.exitCode).toBe(0);
	expect(invocations[0]!.stdout).toContain("ANSWER");
	expect(savedBytes).toEqual(corrupt);
	expect(entries.filter((entry) => entry.customType === "context-auto-heads-up").map(({ content }) => content)).toEqual([`[Automatic] ${BUILT_INS[1]!.message}`]);
	expect(invocations[0]!.stderr).toContain("using built-in stops");
	expect(invocations[0]!.stderr).toContain("UTF-8");
});

test("a correctly encoded replacement character is preserved as custom text", async () => {
	const settings = '{"stops":[{"percent":60,"message":"�"}]}';
	const { invocations, entries } = await runPrint([{ text: "ANSWER", inputTokens: 76_000 }], { mode: "json", settingsAtPrompt: [settings] });
	expect(invocations[0]!.stderr).toBe("");
	expect(entries.filter((entry) => entry.customType === "context-auto-heads-up").map(({ content }) => content)).toEqual(["[Automatic] �"]);
});

test("a valid list without the pending stop drops it; re-adding the stop does not replay it", async () => {
	const custom = JSON.stringify({ stops: [{ percent: 60.5, message: "A removed stop" }] });
	const { invocations, entries, requests } = await runPrint([
		{ text: "RECORD_CROSSING", inputTokens: 76_000 },
		{ text: "REMOVED_STOP", inputTokens: 96_000 },
		{ text: "RE_ADDED_STOP", inputTokens: 96_000 },
	], { settingsAtPrompt: [custom, '{"stops":[{"percent":25,"message":"Still configured"}]}', custom] });
	expect(invocations.map(({ stdout }) => stdout)).toEqual(["RECORD_CROSSING\n", "REMOVED_STOP\n", "RE_ADDED_STOP\n"]);
	expect(invocations.every(({ stderr }) => stderr === "")).toBe(true);
	expect(requests).toHaveLength(3);
	expect(entries.some((entry) => entry.customType === "context-auto-heads-up-crossing")).toBe(true);
	expect(entries.filter((entry) => entry.customType === "context-auto-heads-up")).toEqual([]);
});

test("pi -p creates the exact built-ins and prints an answer that crosses a default threshold without another call", async () => {
	const { invocations, requests, entries, savedSettings } = await runPrint([{ text: "FINAL_ANSWER", inputTokens: 76_000 }]);
	expect(savedSettings && JSON.parse(savedSettings)).toEqual({ stops: BUILT_INS });
	expect(invocations[0]!.stderr).toBe("");
	expect(invocations[0]!.exitCode).toBe(0);
	expect(invocations[0]!.stdout).toBe("FINAL_ANSWER\n");
	expect(requests).toHaveLength(1);
	const crossings = entries.filter((entry) => entry.type === "custom" && entry.customType === "context-auto-heads-up-crossing");
	expect(crossings.map((entry) => entry.data)).toEqual([{ threshold: 75 }]);
});

test("a crossing recorded on a final answer reaches the next prompt's model call and survives process exit", async () => {
	const { invocations, requests } = await runPrint([
		{ text: "FIRST_ANSWER", inputTokens: 76_000 },
		{ text: "SECOND_ANSWER", inputTokens: 77_000 },
	]);
	expect(invocations.map(({ stdout }) => stdout)).toEqual(["FIRST_ANSWER\n", "SECOND_ANSWER\n"]);
	expect(requests).toHaveLength(2);
	expect(JSON.stringify(requests[0]!.messages)).not.toContain("crossed 75%");
	expect(JSON.stringify(requests[1]!.messages)).toContain(JSON.stringify(`[Automatic] ${BUILT_INS[1]!.message}`));
	expect(requests[1]!.system).toEqual(requests[0]!.system);
	expect(requests[1]!.tools).toEqual(requests[0]!.tools);
	const withoutCacheControl = (messages: unknown[]) => JSON.parse(JSON.stringify(messages, (key, value: unknown) => key === "cache_control" ? undefined : value)) as unknown[];
	expect(withoutCacheControl(requests[1]!.messages).slice(0, requests[0]!.messages.length)).toEqual(withoutCacheControl(requests[0]!.messages));
});

test("outside print mode, a final answer's crossing is persisted immediately after the answer, without another model call", async () => {
	const { invocations, requests, entries } = await runPrint([{ text: "JSON_ANSWER", inputTokens: 76_000 }], { mode: "json" });
	expect(invocations[0]!.exitCode).toBe(0);
	expect(invocations[0]!.stdout).toContain("JSON_ANSWER");
	expect(requests).toHaveLength(1);
	const messages = entries.filter((entry) => entry.type === "message" || entry.type === "custom_message" || entry.type === "custom");
	const last = messages.at(-1)!;
	expect(last.type).toBe("custom_message");
	expect(last.customType).toBe("context-auto-heads-up");
	expect(String(last.content)).toContain("crossed 75%");
	expect((messages.at(-2)!.message as { role: string }).role).toBe("assistant");
});

test("a print-mode crossing is dropped when the crossing answer triggers compaction before the next prompt", async () => {
	const { invocations, requests, summaries, entries } = await runPrint([
		{ text: "PADDED_ANSWER", inputTokens: 40_000 },
		{ text: "CROSSING_ANSWER", inputTokens: 95_000 },
		{ text: "AFTER_COMPACTION", inputTokens: 30_000 },
	], { compaction: { enabled: true, reserveTokens: 8000, keepRecentTokens: 1000 }, promptPadding: " synthetic padding".repeat(3000) });
	expect(invocations.map(({ stdout }) => stdout)).toEqual(["PADDED_ANSWER\n", "CROSSING_ANSWER\n", "AFTER_COMPACTION\n"]);
	expect(summaries).toBeGreaterThan(0);
	expect(requests).toHaveLength(3);
	expect(JSON.stringify(requests[1]!.messages)).not.toContain("crossed 90%");
	expect(JSON.stringify(requests[2]!.messages)).toContain("SUMMARY_");
	expect(entries.filter((entry) => entry.type === "custom" && entry.customType === "context-auto-heads-up-crossing").map((entry) => entry.data)).toEqual([{ threshold: 90 }]);
	expect(JSON.stringify(requests[2]!.messages)).not.toContain("crossed 90%");
});
