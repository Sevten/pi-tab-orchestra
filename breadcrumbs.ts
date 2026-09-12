/**
 * Breadcrumb bookkeeping (DESIGN.md §7).
 *
 * Breadcrumbs are CustomEntry records that do NOT participate in LLM context.
 * They are for the extension only: the model never reads them — return
 * semantics (when, what to report) come from the dispatch contract in
 * context; return mechanics (where to go, how to switch) are resolved here.
 *
 * Two markers per switch, stack semantics:
 * - leave marker in the departing session: to = {cwd, file?}
 * - enter marker in the entered session:  from = {cwd, sessionId, file}
 */

import {
	BREADCRUMB_ENTER,
	BREADCRUMB_LEAVE,
} from "./templates.ts";

export interface BreadcrumbRef {
	cwd: string;
	/** Session file of the other side of the switch. */
	file?: string;
	sessionId?: string;
}

export interface EnterMarker {
	from: BreadcrumbRef;
	at: string;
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
): void {
	const marker: EnterMarker = { from, at: new Date().toISOString() };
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

/* ------------------------------------------------------------------ */
/* Lineage pruning                                                     */
/* ------------------------------------------------------------------ */

/** Tools that count as real work; any use makes a dispatched session worth keeping. */
const RELAY_ONLY_TOOLS = new Set(["switch_project", "return_project", "list_sessions"]);

/** Index of the last enter marker, or -1. */
function lastEnterIndex(entries: EntryLike[]): number {
	for (let i = entries.length - 1; i >= 0; i--) {
		const e = entries[i];
		if (e.type === "custom" && e.customType === BREADCRUMB_ENTER) return i;
	}
	return -1;
}

/**
 * True when a dispatched session did nothing beyond relaying: after its
 * enter marker it has at most one user message (the injected kickoff) and
 * the model only used relay tools (no writes, no shell, no research).
 * Such intermediate sessions are safe to delete on return-to-root.
 */
export function isPrunableRelay(entries: EntryLike[]): boolean {
	const idx = lastEnterIndex(entries);
	if (idx < 0) return false;
	let userMessages = 0;
	for (let i = idx + 1; i < entries.length; i++) {
		const e = entries[i];
		if (e.type !== "message") continue;
		const msg = e.message as
			| { role?: string; content?: { type?: string; name?: string }[] }
			| undefined;
		if (!msg) continue;
		if (msg.role === "user") {
			userMessages++;
			if (userMessages > 1) return false;
		}
		if (msg.role === "assistant" && Array.isArray(msg.content)) {
			for (const c of msg.content) {
				if (c?.type === "toolCall" && !RELAY_ONLY_TOOLS.has(String(c.name))) {
					return false;
				}
			}
		}
	}
	return true;
}

/* ------------------------------------------------------------------ */
/* Chain resolution (root return)                                      */
/* ------------------------------------------------------------------ */

/** Session opener injected for testability: file -> entries. */
export type EntryLoader = (file: string) => EntryLike[] | Promise<EntryLike[]>;

export interface ChainLink {
	file: string;
	from: BreadcrumbRef;
}

/**
 * Walk the dispatch chain from `entries` toward the root.
 * Returns the links beyond the immediate origin, oldest first.
 * The immediate origin is links[0]; the root is links[links.length - 1].
 * Stops when a session has no enter marker or a file cannot be loaded.
 */
export async function resolveChain(
	entries: EntryLike[],
	loadEntries: EntryLoader,
	depthLimit = 10,
): Promise<ChainLink[]> {
	const links: ChainLink[] = [];
	let enter = findLastEnter(entries);
	const seen = new Set<string>();

	while (enter && enter.from.file && links.length < depthLimit) {
		if (seen.has(enter.from.file)) break; // cycle guard
		seen.add(enter.from.file);
		links.push({ file: enter.from.file, from: enter.from });
		try {
			const parentEntries = await loadEntries(enter.from.file);
			enter = findLastEnter(parentEntries);
		} catch {
			break; // unreadable origin: chain ends here
		}
	}

	return links;
}
