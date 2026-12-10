/**
 * state-machine — delivery state machine (DSM delivery-loop design 2026-12-09,
 * section 5; U2 closeout).
 *
 * One delivery (task book / message / steer / spawn, either direction) is an
 * entity with a globally unique id (the P-number, or the bus id for direct
 * downlink births). Final set: 4 live states + 1 clean terminal + 3 dirty
 * terminals:
 *
 *   QUEUED → WRITTEN → ACCEPTED → LANDED → SETTLED   (clean terminal:
 *      │          │           │          │          consumption confirmed + carrier removed)
 *      │          │           │          └─ REVOKED (revoked before consumption)
 *      │          └─ FAILED (write failure)
 *      └─ EXPIRED (queue timeout)
 *
 * ADMITTED and CLAIMED are RETIRED (2026-12-09): the gate pass and the file
 * write are one act, and the claim and the injection are one act - neither
 * has an observable stay (design P4). Historical events carrying them are
 * classified corrupt by the replayer (tolerance below), never crash it.
 *
 * Every transition is one line in the event stream (`delivery` family):
 * { type:"delivery", deliveryId, from, to, at, by, reason? }.
 * The event stream is the ONLY source of truth; state at any moment = replay
 * of that id's events. This module is the pure heart: states, the legal
 * transition table, and the reducer. Zero IO.
 */

/** Live states (4) + clean terminal (1) + dirty terminals (3). */
export const DELIVERY_STATES = [
	"QUEUED",
	"WRITTEN",
	"ACCEPTED",
	"LANDED",
	"SETTLED",
	"REVOKED",
	"EXPIRED",
	"FAILED",
] as const;

export type DeliveryState = (typeof DELIVERY_STATES)[number];

export const TERMINAL_DELIVERY_STATES: readonly DeliveryState[] = ["SETTLED", "REVOKED", "EXPIRED", "FAILED"];

export function isTerminalDeliveryState(s: DeliveryState): boolean {
	return TERMINAL_DELIVERY_STATES.includes(s);
}

/**
 * The legal transition table (design 5.2). Key = from-state, values = legal
 * to-states. Anything not in this table is illegal and MUST be rejected by
 * the reducer (a ledger that accepted illegal transitions would be corrupt).
 * Retired state names (historical events) are absent from the table: the
 * reducer classifies such chains corrupt (see replayDeliveries).
 *
 * Self-transitions (to === from) are always legal: same-state re-entry. The
 * generalized birth rule (design 5.3) subsumes the honest-fix case: a birth
 * that reached QUEUED is exactly the historical QUEUED -> QUEUED event.
 */
export const DELIVERY_TRANSITIONS: Readonly<Record<DeliveryState, readonly DeliveryState[]>> = {
	QUEUED: ["WRITTEN", "REVOKED", "EXPIRED"],
	WRITTEN: ["ACCEPTED", "REVOKED"],
	ACCEPTED: ["LANDED", "REVOKED"],
	LANDED: ["SETTLED"],
	SETTLED: [],
	REVOKED: [],
	EXPIRED: [],
	FAILED: [],
};

export function isLegalTransition(from: DeliveryState, to: DeliveryState): boolean {
	// Unknown from-state (retired name replayed from history) = illegal, not a crash.
	return DELIVERY_TRANSITIONS[from]?.includes(to) ?? false;
}

/**
 * A terminal seal on a corrupt chain: `to` in {REVOKED, FAILED} AND a
 * non-empty reason (the seal must state why). Accepted from any `by` —
 * the shape is the contract, not the actor.
 */
export function isTerminalSeal(to: DeliveryState, reason: unknown): boolean {
	if (to !== "REVOKED" && to !== "FAILED") return false;
	return typeof reason === "string" && reason.trim().length > 0;
}

/* ------------------------------------------------------------------ */
/* Event shape                                                         */
/* ------------------------------------------------------------------ */

/** One transition line as appended to the event stream (delivery family). */
export interface DeliveryEvent {
	/** Globally unique delivery id (P-number or bus id for uplink). */
	deliveryId: string;
	from: DeliveryState;
	to: DeliveryState;
	at: string;
	/** Actor producing the transition (e.g. "agent:dispatch-gate", "worker:tick"). */
	by: string;
	/** Machine-readable reason (gate name, revoke cause, stall expiry...). */
	reason?: string;
	/** Human-readable detail (dirty files list, gate message...). */
	note?: string;
	/** Direction: "down" (origin→tab, default) or "up" (tab→origin report). */
	direction?: "down" | "up";
	/** Delivery kind (spawn/message/steer/report/urgent...). */
	kind?: string;
	/** Free payload projections (lockKey, tabRef, dirtyOk...) stay additive. */
	[k: string]: unknown;
}

/** Minimal event-stream entry the reducer reads (TabEvent-compatible). */
export interface DeliveryEventEntry {
	type?: string;
	at?: string;
	[k: string]: unknown;
}

export function isDeliveryEventEntry(e: DeliveryEventEntry | undefined | null): e is DeliveryEventEntry {
	return Boolean(e && e.type === "delivery" && typeof e.deliveryId === "string");
}

/* ------------------------------------------------------------------ */
/* Reducer                                                             */
/* ------------------------------------------------------------------ */

export interface DeliveryRecord {
	id: string;
	/** Current state = replay of the id's transition events. */
	state: DeliveryState;
	/** ISO time of the LAST transition (the "stuck-since" anchor for stall queries). */
	since: string;
	/** ISO time the delivery entered QUEUED (its birth). */
	enqueuedAt: string;
	/** Number of transitions replayed (0 = orphan id: QUEUED by construction below). */
	transitions: number;
	/** True if the event chain contains an illegal transition (data corruption). */
	corrupt: boolean;
	/** Direction/kind projections from the first event. */
	direction?: "down" | "up";
	kind?: string;
	/** Last transition's reason/note (gate reason, revoke cause). */
	reason?: string;
	note?: string;
}

export interface ReplayOutcome {
	/** Per-id replayed records (only ids with at least one event). */
	records: Map<string, DeliveryRecord>;
	/** Ids whose chain contained an illegal transition (data corruption flags). */
	corruptIds: Set<string>;
}

/**
 * Replay delivery events into per-id state (pure). Events must be given in
 * stream order (callers read the append-only files in order). Illegal
 * transitions do NOT advance state - they flag the id corrupt: the ledger
 * never lies forward, and corruption is surfaced, not papered over.
 */
export function replayDeliveries(events: readonly DeliveryEventEntry[]): ReplayOutcome {
	const records = new Map<string, DeliveryRecord>();
	const corruptIds = new Set<string>();
	for (const e of events) {
		if (!isDeliveryEventEntry(e)) continue;
		const id = e.deliveryId as string;
		const from = e.from as DeliveryState;
		const to = e.to as DeliveryState;
		const at = typeof e.at === "string" ? e.at : "";
		let rec = records.get(id);
		if (!rec) {
			rec = {
				id,
				state: "QUEUED",
				since: at,
				enqueuedAt: at,
				transitions: 0,
				corrupt: false,
			};
			records.set(id, rec);
		}
		// Generalized birth rule (design 5.3): the first event of a chain must
		// depart QUEUED; its `to` is the state the synchronous enqueue action
		// actually reached (queued path -> QUEUED, direct path -> WRITTEN).
		// Subsequent events chain from that state. Same-state re-entry stays
		// legal (a birth that reached QUEUED is the historical QUEUED->QUEUED).
		if (rec.transitions === 0) {
			// A birth departs QUEUED and arrives at the state the enqueue action
			// actually reached: QUEUED (queued path) or WRITTEN (direct path).
			// Anything else (retired names, terminal states) is not a birth — the
			// terminal-seal exit below is the only formal face for such chains.
			if (from !== "QUEUED" || (to !== "QUEUED" && to !== "WRITTEN")) {
				// Chain does not start at the birth: flag corrupt but still anchor the record.
				rec.corrupt = true;
				corruptIds.add(id);
				// Formal exit for corrupt chains: a terminal seal (REVOKED/FAILED with a
				// reason) is applied instead of swallowed, so an already-consumed chain
				// can be closed and stops lighting the stall alarm. corrupt stays true —
				// sealing does not launder the missing birth. Any other non-birth event
				// is still swallowed (behavior unchanged).
				if (isTerminalSeal(to, e.reason)) {
					rec.state = to;
					rec.since = at;
					rec.transitions = 1;
					if (typeof e.reason === "string") rec.reason = e.reason;
					if (typeof e.note === "string") rec.note = e.note;
				}
				continue;
			}
			rec.transitions = 1;
			rec.state = to;
			rec.since = at;
			rec.enqueuedAt = at;
			rec.direction = e.direction === "up" ? "up" : "down";
			if (typeof e.kind === "string") rec.kind = e.kind;
			if (typeof e.reason === "string") rec.reason = e.reason;
			if (typeof e.note === "string") rec.note = e.note;
			continue;
		}
		if (!isLegalTransition(rec.state, to) && to !== rec.state) {
			// U3 (D10/E2 root cause, production 2026-12-10): duplicate claim faces
			// (worker:poll-claim + worker:input-hook both writing WRITTEN->ACCEPTED
			// in the same second) are IDEMPOTENT duplicates when `to === rec.state`
			// and the event departs the state this `to` legally departs — not a
			// stray jump. Freezing them (the old shape) stalled six production
			// chains in ACCEPTED/WRITTEN past every SLA. Skip the duplicate, keep
			// the chain live; only a genuinely different departure stays corrupt.
			if (to === rec.state && isLegalTransition(from, to)) continue;
			rec.corrupt = true;
			corruptIds.add(id);
			continue;
		}
		rec.state = to;
		rec.since = at;
		rec.transitions += 1;
		if (typeof e.reason === "string") rec.reason = e.reason;
		if (typeof e.note === "string") rec.note = e.note;
	}
	return { records, corruptIds };
}

/** Single-id convenience wrapper. Returns undefined for an unknown id. */
export function replayDelivery(id: string, events: readonly DeliveryEventEntry[]): DeliveryRecord | undefined {
	return replayDeliveries(events).records.get(id);
}

/** Pure single-step application (used by callers that hold the current state). */
export function applyTransition(rec: DeliveryRecord, to: DeliveryState, at: string, by: string, extra?: { reason?: string; note?: string }): { ok: true; state: DeliveryState } | { ok: false; error: string } {
	if (!isLegalTransition(rec.state, to)) {
		return { ok: false, error: `illegal transition ${rec.state} -> ${to} for delivery ${rec.id}` };
	}
	return { ok: true, state: to };
}
