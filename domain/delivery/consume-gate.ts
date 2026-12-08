/**
 * consume-gate — worker-side first-consume self-check (DSM design
 * 2026-12-08, section 3.2): once a task book has LANDED in the worker
 * session, whether to START work is the worker's own call, judged from
 * in-process facts only.
 *
 *   - in-turn / compaction  -> pi followUp semantics (native, zero code here)
 *   - first consumption of a TASK BOOK -> self-check `git status
 *     --porcelain` filtered to the TASK PATH SET; dirty -> HOLDING, do not
 *     start, report the files to the PM
 *   - any later turn / any appended message (steer / message / follow-up
 *     task) -> NO check, no gate, nothing (the tree is its own work state)
 *
 * The self-check runs ONCE per first consumption of a task book; the
 * marker (first-consume check done) is recorded in session entries.
 */

import type { GitRunner } from "../evidence.ts";
import { parseTaskPathSet, dirtyInPathSet, parseCleanStatus } from "./dispatch-gate.ts";

export const SELF_CHECK_ENTRY = "dsm-consume-check";

/** Entry data shape for the once-only marker. */
export interface ConsumeCheckData {
	downlinkId: string;
	at: string;
	/** true = checked and clean (started); false = HOLDING (dirty in path set). */
	started: boolean;
	/** Files that held the start (started=false only). */
	dirtyFiles?: string[];
}

export interface ConsumeCheckEntry {
	type?: string;
	customType?: string;
	data?: ConsumeCheckData;
	[k: string]: unknown;
}

/** Has this task book already had its first-consume self-check? (pure) */
export function consumeCheckDone(entries: readonly ConsumeCheckEntry[], downlinkId: string): boolean {
	return entries.some(
		(e) => e?.type === "custom" && e.customType === SELF_CHECK_ENTRY && e.data?.downlinkId === downlinkId,
	);
}

export interface SelfCheckResult {
	/** "start" = clean, go to work; "holding" = dirty in path set, report; "skip" = already checked once. */
	verdict: "start" | "holding" | "skip";
	dirtyFiles?: string[];
	/** Whether a check actually ran this time (skip = no). */
	checked: boolean;
}

/**
 * First-consume self-check (pure over injected facts): filter the dirty
 * entries to the task path set; anything in-set -> HOLDING; out-of-set
 * dirt does NOT hold (design: the tree may carry the worker's own prior
 * work; only files directly related to THIS task gate the start).
 */
export function firstConsumeSelfCheck(i: {
	downlinkId: string;
	/** Task book text (task path set source). */
	briefing: string;
	/** Current porcelain entries (caller ran git status in its own cwd). */
	porcelain: readonly string[];
	/** Session entries (once-only marker source). */
	entries: readonly ConsumeCheckEntry[];
}): SelfCheckResult {
	if (consumeCheckDone(i.entries, i.downlinkId)) return { verdict: "skip", checked: false };
	const pathSet = parseTaskPathSet(i.briefing);
	const dirty = i.porcelain.filter((l) => l.trim() && dirtyInPathSet(l, pathSet));
	if (dirty.length > 0) return { verdict: "holding", dirtyFiles: dirty, checked: true };
	return { verdict: "start", checked: true };
}

/** Append the once-only marker (caller wires pi.appendEntry). */
export function recordConsumeCheck(
	appendEntry: (customType: string, data?: unknown) => void,
	downlinkId: string,
	verdict: Exclude<SelfCheckResult["verdict"], "skip">,
	dirtyFiles?: string[],
	now: string = new Date().toISOString(),
): void {
	appendEntry(SELF_CHECK_ENTRY, {
		downlinkId,
		at: now,
		started: verdict === "start",
		...(dirtyFiles?.length ? { dirtyFiles } : {}),
	} satisfies ConsumeCheckData);
}

/**
 * Parse porcelain output into entries (thin wrapper over dir-lock's parser,
 * imported here so consumers need only this module).
 */
export function porcelainEntries(stdout: string | undefined | null): string[] | null {
	return parseCleanStatus(stdout);
}

/** HOLDING report body (final message when the self-check holds the start). */
export function holdingReport(i: { downlinkId: string; dirtyFiles: readonly string[]; taskHead?: string }): string {
	const head = i.taskHead ? ` Task head: ${i.taskHead.slice(0, 80)}` : "";
	return (
		`[dsm-consume-gate] Task book ${i.downlinkId} is HELD (not started): the task path set already contains dirty files ` +
		`(something directly related to this task is in progress on this tree): ${i.dirtyFiles.join(", ")}.${head} ` +
		"Decision belongs to the dispatcher: inspect the files, cancel/replace via tab_revoke + tab_message, " +
		"or explicitly tell me to proceed over them. I did not stash or touch anything."
	);
}
