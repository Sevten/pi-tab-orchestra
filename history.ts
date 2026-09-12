/**
 * Durable cooldown history.
 *
 * In-memory state does not survive ctx.switchSession: pi rebuilds the
 * extension runner on every session replacement, wiping closure variables.
 * The cooldown window (minutes) is longer than a dispatch round trip, so
 * the history lives in a small JSON file under the pi agent dir instead.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { SwitchRecord } from "./guards.ts";

const HISTORY_PATH = join(homedir(), ".pi", "agent", "pi-project-switcher-history.json");

interface HistoryFile {
	switches: SwitchRecord[];
}

function load(): HistoryFile {
	try {
		if (!existsSync(HISTORY_PATH)) return { switches: [] };
		const parsed = JSON.parse(readFileSync(HISTORY_PATH, "utf8")) as HistoryFile;
		return { switches: Array.isArray(parsed.switches) ? parsed.switches : [] };
	} catch {
		return { switches: [] }; // corrupt file: start fresh rather than block switches
	}
}

function save(state: HistoryFile): void {
	const dir = join(HISTORY_PATH, "..");
	if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
	const tmp = `${HISTORY_PATH}.${process.pid}.tmp`;
	writeFileSync(tmp, JSON.stringify(state));
	renameSync(tmp, HISTORY_PATH);
}

function prune(state: HistoryFile, windowMs: number): void {
	const cutoff = Date.now() - windowMs;
	state.switches = state.switches.filter((s) => s.at >= cutoff);
}

/** Switch records still inside the cooldown window. */
export function recentSwitches(windowMs: number): SwitchRecord[] {
	const state = load();
	prune(state, windowMs);
	return state.switches;
}

/** Record an executed switch and drop records older than the window. */
export function recordSwitchRecord(record: SwitchRecord, windowMs: number): void {
	const state = load();
	prune(state, windowMs);
	state.switches.push(record);
	save(state);
}
