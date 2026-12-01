import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { link, mkdir, open, rename, rm, rmdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export type Stop = { readonly percent: number; readonly message: string };

export const DEFAULT_STOPS: readonly Stop[] = [
	{
		percent: 50,
		message: "Automatic heads-up: context usage just crossed 50%. If more than half the expected work remains, tell your human or leader: “About half my context window remains, but more than half the work is still ahead.” Consider delegating high-noise read-only tasks to sub-agents/teams. You still have lots of headroom left.",
	},
	{
		percent: 75,
		message: "Automatic heads up: you just crossed 75% context window usage. Unless less than a quarter of the work is left, inform your human or your leader, and lower the threshold for what you delegate to dispatched sub-agents/teams: besides read-only scouting, delegate file writing and editing to context-inheriting clones of yourself.",
	},
	{
		percent: 90,
		message: "Automatic heads up: you just crossed 90% context window usage. Unless you have completed all work, inform your human or leader of this. If you are managing other AIs, inform them too. They need to know before your session caps out. If you are running unattended, write a handoff doc. Switch gears to hands-off, my-fingers-are-other-AIs mode. Don’t CRUD files and Bash yourself. Dispatch non context-inheriting sub-agents and teams to get you the stuff you need done. Use terse and dense communication style (you to them and them to you) for token eco.",
	},
];

export function isStopPercent(percent: unknown): percent is number {
	return typeof percent === "number" && Number.isFinite(percent) && percent > 0 && percent <= 100;
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

/** Validate the whole file before activating any stop. */
function parseStops(value: unknown): Stop[] {
	if (!isObject(value) || !Array.isArray(value.stops)) throw new Error("Expected a stops array.");
	if (value.stops.length === 0) throw new Error("The stops list is empty.");
	const seen = new Set<number>();
	return value.stops.map((stop: unknown, index: number): Stop => {
		if (!isObject(stop) || !isStopPercent(stop.percent)) throw new Error(`stops[${index}].percent must be a number above 0 and at most 100.`);
		if (seen.has(stop.percent)) throw new Error(`stops[${index}] repeats ${stop.percent}%.`);
		if (typeof stop.message !== "string" || !stop.message.trim()) throw new Error(`stops[${index}].message must be a nonblank string.`);
		seen.add(stop.percent);
		return { percent: stop.percent, message: stop.message };
	}).sort((first, second) => first.percent - second.percent);
}

function hasErrorCode(error: unknown, code: string): boolean {
	return isObject(error) && error.code === code;
}

async function readStops(path: string): Promise<Stop[]> {
	// A FIFO also has a path but must not wait for a writer at startup.
	const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
	try {
		if (!(await file.stat()).isFile()) throw new Error("Expected a regular file.");
		const bytes = await file.readFile();
		let text: string;
		try {
			text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
		} catch (error) {
			throw new Error("Invalid UTF-8 in the settings file.", { cause: error });
		}
		return parseStops(JSON.parse(text));
	} finally {
		await file.close();
	}
}

async function writeStops(path: string, stops: readonly Stop[], publish: (temporary: string, path: string) => Promise<void>): Promise<void> {
	const temporary = `${path}.${randomUUID()}.tmp`;
	try {
		await writeFile(temporary, `${JSON.stringify({ stops }, null, 2)}\n`, { flag: "wx", mode: 0o600 });
		await publish(temporary, path);
	} finally {
		await rm(temporary, { force: true });
	}
}

/** Serialize Pi saves across processes so two edits cannot both merge against the old file. */
export async function saveStopEdit(path: string, original: Stop | undefined, replacement: Stop | null): Promise<Stop[]> {
	const lock = `${path}.lock`;
	try {
		await mkdir(lock);
	} catch (error) {
		if (!hasErrorCode(error, "EEXIST")) throw error;
		throw new Error(`Another Pi is saving these settings. Retry in a moment. If no Pi is saving, remove the stale lock at ${lock}.`);
	}
	try {
		const current = await readStops(path);
		if (original && current.find(({ percent }) => percent === original.percent)?.message !== original.message) {
			throw new Error(`The ${original.percent}% stop changed or was removed on disk. Run /reload before editing it.`);
		}
		const changed = current.filter(({ percent }) => percent !== original?.percent);
		if (replacement && changed.some(({ percent }) => percent === replacement.percent)) {
			throw new Error(`A ${replacement.percent}% stop already exists on disk. Run /reload before retrying.`);
		}
		if (replacement) changed.push(replacement);
		const next = parseStops({ stops: changed });
		await writeStops(path, next, rename);
		return next;
	} finally {
		await rmdir(lock);
	}
}

export async function loadStops(path: string): Promise<readonly Stop[]> {
	try {
		return await readStops(path);
	} catch (error) {
		if (!hasErrorCode(error, "ENOENT")) throw error;
	}
	// Publish a complete file without replacing a file created by another Pi.
	await mkdir(dirname(path), { recursive: true });
	try {
		await writeStops(path, DEFAULT_STOPS, link);
		return DEFAULT_STOPS;
	} catch (error) {
		if (!hasErrorCode(error, "EEXIST")) throw error;
		return readStops(path);
	}
}
