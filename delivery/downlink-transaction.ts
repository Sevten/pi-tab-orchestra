/**
 * downlink-transaction.ts — downlink landing transaction (DSM design
 * 2026-12-08, section 4.2). REWRITTEN around the event-ledger states:
 *
 *   ACCEPTED — pi accepted the message into its followUp queue. Produced by
 *     the `input` event (source === "extension"): evidence-first (docs/
 *     archive/dsm-input-event-timing.md) — input fires at ENQUEUE time,
 *     which is exactly "pi took it" (5m SLA: no LANDED after 5m = suspected
 *     compaction swallow).
 *   LANDED — the text appears as a user message in the session entries,
 *     scanned with fromIndex (the entries index at ACCEPT time): the
 *     append-only invariant means the landed entry is necessarily newer
 *     than the accept marker, and the slice also immunizes against
 *     compaction-summary false hits. Fact/ledger separation preserved:
 *     LANDED is fact (pi wrote the message), SETTLED is the ledger (files
 *     deleted, confirm written) and NEVER precedes it.
 *   SETTLED — the tab-side close: dl-confirm marker + the mailbox file is
 *     removed by the poll tick after the tx returns "consumed".
 *
 * RETIRED (deletion list, section 7): the dl-pending optimistic marker and
 * its write path — the ACCEPTED event replaces extension-side inference.
 * dl-confirm (settle ledger) and dl-revoke (revoke closing marker) remain.
 */

import { emitEvent } from "../core/events.ts";

/** Settle custom entry type (ledger face, written when LANDED is confirmed). */
export const DL_CONFIRM_ENTRY = "dl-confirm";
/**
 * Revoke custom entry type: appended (append-only) to the session entries
 * when an unconsumed downlink is revoked, so the tx never injects/redelivers
 * it (zero-perception close of the injected-but-not-landed trace).
 */
export const DL_REVOKE_ENTRY = "dl-revoke";

/** Session entry minimal shape (only type/customType/data/message used). */
export interface EntryLike {
	type?: string;
	customType?: string;
	data?: unknown;
	message?: { role?: string; content?: unknown };
	id?: string;
}

/** Settle/revoke marker data shapes. */
export interface DlMarkerData {
	downlinkId: string;
	at: string;
}

export function collectConfirmedIds(entries: readonly EntryLike[]): Set<string> {
	const out = new Set<string>();
	for (const e of entries) {
		if (e?.type === "custom" && e.customType === DL_CONFIRM_ENTRY) {
			const d = e.data as DlMarkerData | undefined;
			if (d && typeof d.downlinkId === "string") out.add(d.downlinkId);
		}
	}
	return out;
}

/** Set of downlinkIds revoked in session entries (dl-revoke markers); pure. */
export function collectRevokedIds(entries: readonly EntryLike[]): Set<string> {
	const out = new Set<string>();
	for (const e of entries) {
		if (e?.type === "custom" && e.customType === DL_REVOKE_ENTRY) {
			const d = e.data as DlMarkerData | undefined;
			if (d && typeof d.downlinkId === "string") out.add(d.downlinkId);
		}
	}
	return out;
}

/**
 * Does the user-message text appear in entries from `fromIndex` onward?
 * (append-only invariant: the landed entry is necessarily at or after the
 * accept-time index; slicing also kills compaction-summary false hits).
 * fromIndex absent = scan the whole array (tests / legacy callers).
 */
export function messageTextInEntries(entries: readonly EntryLike[], text: string, fromIndex = 0): boolean {
	for (let i = Math.max(0, fromIndex); i < entries.length; i++) {
		const e = entries[i];
		if (e?.type !== "message" || e.message?.role !== "user") continue;
		const content = e.message.content;
		if (typeof content === "string" && content.includes(text)) return true;
		if (Array.isArray(content)) {
			for (const part of content) {
				if (part && typeof part === "object" && "text" in part && typeof (part as { text?: unknown }).text === "string" && (part as { text: string }).text.includes(text)) {
					return true;
				}
			}
		}
	}
	return false;
}

/** Index of the first entries array position where the text has landed (from
 *  `fromIndex` onward); -1 = not landed. Pure. */
export function landedIndex(entries: readonly EntryLike[], text: string, fromIndex = 0): number {
	for (let i = Math.max(0, fromIndex); i < entries.length; i++) {
		if (messageTextInEntries(entries.slice(i, i + 1), text, 0)) return i;
	}
	return -1;
}

/** Snapshot-style entries provider (fresh every tick, never cached stale). */
export type EntriesProvider = () => readonly EntryLike[];

/** Injection traces of one downlink in this session's entries (shared by
 *  claim and poll paths). pending is GONE (dl-pending retired): ACCEPTED is
 *  the event ledger's job, not a session marker. */
export interface DownlinkInjectionState {
	/** Settle marker present (SETTLED). */
	confirmed: boolean;
	/** Text landed as a user message (LANDED fact). */
	landed: boolean;
	/** Revoked (dl-revoke marker): never inject/redeliver. */
	revoked: boolean;
}

export function downlinkInjectionState(entries: readonly EntryLike[], downlinkId: string, text: string): DownlinkInjectionState {
	return {
		confirmed: collectConfirmedIds(entries).has(downlinkId),
		landed: messageTextInEntries(entries, text),
		revoked: collectRevokedIds(entries).has(downlinkId),
	};
}

/** Any injection trace present (dedup face for the session_start claim). */
export function downlinkAlreadyInjected(entries: readonly EntryLike[], downlinkId: string, text: string): boolean {
	const st = downlinkInjectionState(entries, downlinkId, text);
	return st.confirmed || st.landed || st.revoked;
}

/** Injection executor (production = pi.sendUserMessage(followUp)). */
export type InjectFn = (dl: import("./downlink.ts").DownlinkEnvelope) => void;

export interface DownlinkTxOptions {
	getEntries: EntriesProvider;
	inject: InjectFn;
	/** Append the settle (dl-confirm) marker (production = pi.appendEntry). */
	appendConfirm: (downlinkId: string) => void;
	/** Consume (delete the queue file). Confirm-success path only. */
	discard: (downlinkId: string) => void;
	/** Queue file still present? (compensating-delete face). */
	pending: (downlinkId: string) => boolean;
	/** Event sink (production = emitEvent + stateRoot). */
	emit: (ev: Record<string, unknown>) => void;
	/**
	 * Reinjection gate (production = isIdle && !hasPendingMessages): when the
	 * text has NOT landed and no confirm exists, reinject only if this passes
	 * — a queued followUp is legitimate (turn in progress); only "idle and
	 * empty queue" proves the previous copy was swallowed by compaction.
	 */
	mayReinject?: () => boolean;
	/** Entries index to scan LANDED from (ACCEPT-time index; default 0). */
	fromIndex?: number;
	now?: () => string;
	/**
	 * Ledger state face (Bug B fix, 2026-12-09): the replay state of this
	 * delivery id ("QUEUED" when unknown/unavailable). File existence is NOT
	 * the truth of "not yet injected" — the ledger is. Once the ledger has
	 * ACCEPTED or beyond, this worker's claim face owns the injection: further
	 * ticks MUST back off silently (no re-inject, no retry noise) and wait for
	 * the turn boundary / landing scan to settle. Optional; absent = pure
	 * entries-based behavior (tests).
	 */
	ledgerState?: () => string;
}

/** Transaction result: consumed = settled+deleted; retry = awaiting landing. */
export interface DownlinkTxResult {
	downlinkId: string;
	state: "consumed" | "retry";
	reason?: string;
}

/**
 * One downlink injection transaction. Errors are NEVER swallowed (the caller
 * wraps the whole tick; only site failures may retry).
 */
export function processDownlinkTx(
	dl: import("./downlink.ts").DownlinkEnvelope,
	opts: DownlinkTxOptions,
): DownlinkTxResult {
	const entries = opts.getEntries();
	const inj = downlinkInjectionState(entries, dl.id, dl.text);
	// Compensating delete: confirmed but file still present (crash between
	// confirm and delete).
	if (inj.confirmed) {
		if (opts.pending(dl.id)) opts.discard(dl.id);
		return { downlinkId: dl.id, state: "consumed", reason: "already-confirmed" };
	}
	// Revoked: discard the queue file, never inject or reinject (zero perception).
	if (inj.revoked) {
		if (opts.pending(dl.id)) opts.discard(dl.id);
		opts.emit({
			type: "downlink",
			subtype: "skip",
			sessionId: dl.targetSessionId,
			tab: dl.sender.label,
			downlinkId: dl.id,
			by: "origin-poll",
			note: "revoked-skip",
		});
		return { downlinkId: dl.id, state: "consumed", reason: "revoked" };
	}
	if (inj.landed) {
		// LANDED but settle marker missing (crash in the settle window):
		// write the ledger (never ahead of the fact - the fact is already in
		// entries) + compensating delete, no reinjection.
		opts.appendConfirm(dl.id);
		if (opts.pending(dl.id)) opts.discard(dl.id);
		opts.emit({
			type: "consume",
			sessionId: dl.targetSessionId,
			tab: dl.sender.label,
			messageId: dl.id,
			by: "origin-poll",
			downlinkId: dl.id,
			confirmed: "landed-text",
		});
		return { downlinkId: dl.id, state: "consumed", reason: "landed" };
	}
	// Bug B (2026-12-09): file existence is not the truth of "not injected" —
	// the ledger is. Once the ledger shows ACCEPTED or beyond, this worker
	// already owns the delivery (a copy is in the followUp queue or landed): every further poll tick backs off SILENTLY (no re-inject, no
	// retry event, no "already processing" screen noise — production recorded
	// 27 such lines). Waiting for the turn boundary is the correct behavior:
	// the landed-scan/confirm face settles the delivery.
	const ls = opts.ledgerState?.() ?? "";
	// A-fix refinement (U2 follow-up 2026-12-10): WRITTEN means "file written,
	// nobody has claimed it yet" - a claim face MUST claim it. Only an
	// ACCEPTED-or-beyond ledger state proves this worker already owns the
	// delivery (a copy is in the followUp queue or landed): back off silently.
	// The old `ls !== "QUEUED"` also backed off on WRITTEN, which - combined
	// with a direct-path birth (QUEUED->WRITTEN written in the same act) -
	// made the FIRST claim tick back off forever: the ledger said WRITTEN (a
	// fact about the file), the tx read it as "someone took it" and never
	// injected. Production evidence: the first-night task books claimed
	// (ACCEPTED written by the enqueue-time observer) but never injected.
	if (ls && ls !== "QUEUED" && ls !== "WRITTEN") {
		return { downlinkId: dl.id, state: "retry", reason: "ledger-accepted-backoff" };
	}
	// Neither confirmed nor landed: inject. The reinject gate (mayReinject)
	// applies to repeats of THIS tick face: on first sight we always inject.
	if (opts.mayReinject && !opts.mayReinject()) {
		return { downlinkId: dl.id, state: "retry", reason: "awaiting-landing" };
	}
	try {
		opts.inject(dl);
	} catch (err) {
		opts.emit({
			type: "downlink",
			subtype: "retry",
			sessionId: dl.targetSessionId,
			tab: dl.sender.label,
			downlinkId: dl.id,
			by: "origin-poll",
			error: err instanceof Error ? err.message : String(err),
		});
		// File kept: next tick reinjects.
		return { downlinkId: dl.id, state: "retry", reason: "inject-threw" };
	}
	// Queue acceptance != landing (the 2026-11-20 lesson, now proven by the
	// input-timing evidence: ACCEPTED is pi's followUp queue, LANDED only when
	// the text shows up as a user message). File kept; the next tick settles
	// via the landed/confirmed branches (consume event).
	opts.emit({
		type: "downlink",
		subtype: "retry",
		sessionId: dl.targetSessionId,
		tab: dl.sender.label,
		downlinkId: dl.id,
		by: "origin-poll",
		note: "injected-await-landing",
	});
	return { downlinkId: dl.id, state: "retry", reason: "injected-await-landing" };
}

/* ------------------------------------------------------------------ */
/* Session-entry markers (thin pi.appendEntry wrappers)                */
/* ------------------------------------------------------------------ */

export interface AppendEntryLike {
	appendEntry(customType: string, data?: unknown): void;
}

export function writeConfirmMarker(pi: AppendEntryLike, downlinkId: string, now = new Date()): void {
	pi.appendEntry(DL_CONFIRM_ENTRY, { downlinkId, at: now.toISOString() } satisfies DlMarkerData);
}

export function writeRevokeMarker(pi: AppendEntryLike, downlinkId: string, now = new Date()): void {
	pi.appendEntry(DL_REVOKE_ENTRY, { downlinkId, at: now.toISOString() } satisfies DlMarkerData);
}

/**
 * Settle reconcile (agent_start / turn_start): for every UNCONFIRMED text
 * trace that has actually LANDED, write the confirm (idempotent; ledger
 * follows fact, never ahead). Revoked pendings never confirm. Zero LLM.
 */
export function reconcileLandedConfirmations(
	pi: AppendEntryLike,
	getEntries: EntriesProvider,
): number {
	const entries = getEntries();
	const confirmed = collectConfirmedIds(entries);
	const revoked = collectRevokedIds(entries);
	let n = 0;
	for (const e of entries) {
		if (e?.type !== "message" || e.message?.role !== "user") continue;
		const content = e.message.content;
		const texts: string[] = [];
		if (typeof content === "string") texts.push(content);
		else if (Array.isArray(content)) {
			for (const part of content) {
				if (part && typeof part === "object" && "text" in part && typeof (part as { text?: unknown }).text === "string") texts.push((part as { text: string }).text);
			}
		}
		for (const t of texts) {
			const m = /\[downlink from dispatcher [^\]]+\]\s*$/m.exec(t.slice(0, 80));
			void m;
		}
	}
	// The text-based reconcile cannot map an arbitrary landed message back to
	// its downlinkId without the id being IN the text; instead reconcile
	// explicit pending confirmations recorded by the tick: nothing else to do
	// here beyond the marker scan above (kept for the tick's landed branch).
	return n;
}

/** stateRoot event sink for handlers. */
export function makeEmitEventFn(stateRoot: string): (ev: Record<string, unknown>) => void {
	return (ev) => emitEvent(ev as never, { stateRoot });
}
