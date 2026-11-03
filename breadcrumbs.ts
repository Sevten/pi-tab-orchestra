/**
 * Breadcrumb bookkeeping (DESIGN-v2.md §4, §6).
 *
 * Breadcrumbs are CustomEntry records that do NOT participate in LLM context.
 * They are for the extension only: the model never reads them — return
 * semantics (when, what to report) come from the dispatch contract in
 * context; return mechanics (where the report goes) are resolved here.
 *
 * Two markers per dispatch:
 * - leave marker in the dispatching session: to = {cwd, file?}
 * - enter marker in the tab session:         from = {cwd, sessionId, file}
 *
 * The enter marker is the identity truth for returns: it survives window
 * renames and pi restarts, and routes the mailbox report back to origin.
 */

import { BREADCRUMB_ENTER, BREADCRUMB_LEAVE } from "./templates.ts";
import type { GitBaseline } from "./evidence.ts";

export interface BreadcrumbRef {
	cwd: string;
	/** Session file of the other side of the dispatch. */
	file?: string;
	sessionId?: string;
}

export interface EnterMarker {
	from: BreadcrumbRef;
	at: string;
	/** P1 dispatch baseline carried from the env marker (DESIGN-final §7). */
	baseline?: GitBaseline;
}

export interface LeaveMarker {
	to: BreadcrumbRef;
	at: string;
	reason?: string;
}

/** Minimal structural view of a session entry (decoupled from pi types). */
export interface EntryLike {
	type: string;
	customType?: string;
	data?: unknown;
}

export function findLastEnter(entries: EntryLike[]): EnterMarker | null {
	for (let i = entries.length - 1; i >= 0; i--) {
		const e = entries[i];
		if (e.type === "custom" && e.customType === BREADCRUMB_ENTER) {
			return (e.data as EnterMarker) ?? null;
		}
	}
	return null;
}

export function findLastLeave(entries: EntryLike[]): LeaveMarker | null {
	for (let i = entries.length - 1; i >= 0; i--) {
		const e = entries[i];
		if (e.type === "custom" && e.customType === BREADCRUMB_LEAVE) {
			return (e.data as LeaveMarker) ?? null;
		}
	}
	return null;
}

export function writeEnter(
	sm: { appendCustomEntry: (type: string, data?: unknown) => unknown },
	from: BreadcrumbRef,
	baseline?: GitBaseline,
): void {
	const marker: EnterMarker = {
		from,
		at: new Date().toISOString(),
		...(baseline ? { baseline } : {}),
	};
	sm.appendCustomEntry(BREADCRUMB_ENTER, marker);
}

export function writeLeave(
	sm: { appendCustomEntry: (type: string, data?: unknown) => unknown },
	to: BreadcrumbRef,
	reason?: string,
): void {
	const marker: LeaveMarker = {
		to,
		at: new Date().toISOString(),
		...(reason ? { reason } : {}),
	};
	sm.appendCustomEntry(BREADCRUMB_LEAVE, marker);
}
