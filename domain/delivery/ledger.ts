/**
 * ledger — delivery event ledger (DSM design 2026-12-08, section 2.1).
 *
 * The event stream is the single source of truth for delivery state; the
 * ledger module is the production IO face:
 *   - recordTransition: append one `delivery` transition line via the
 *     production emitEvent path (per-project events root, additive).
 *   - readDeliveryEvents: collect all `delivery` events for one id (all
 *     slugs merged; delivery ids are globally unique across slugs).
 *   - deriveDeliverySnapshot: replay all delivery events -> per-id records
 *     (the queue snapshot cache is DERIVED from this, delete-and-rebuild).
 *
 * Purity boundary: everything here is either pure (helpers) or thin IO with
 * injected clock/state-root; the event face itself stays the same
 * events.jsonl family (line format additive).
 */
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { emitEvent, fixedStateRoot, readEvents, resolveEventsRoot, DEGRADED_DIR_NAME, UNKNOWN_PROJECT_SLUG } from "../../core/events.ts";
import {
	isTerminalDeliveryState,
	replayDeliveries,
	type DeliveryEvent,
	type DeliveryEventEntry,
	type DeliveryRecord,
	type DeliveryState,
} from "./state-machine.ts";

export type { DeliveryEvent, DeliveryRecord, DeliveryState } from "./state-machine.ts";

/** Append one delivery transition event through the production event face. */
export function recordDeliveryTransition(
	ev: Omit<DeliveryEvent, "at"> & { at?: string },
	opts: { stateRoot?: string; project?: string; now?: () => string } = {},
): void {
	emitEvent(
		{
			type: "delivery",
			...ev,
			at: ev.at ?? (opts.now ? opts.now() : new Date().toISOString()),
		} as never,
		{ ...(opts.stateRoot ? { stateRoot: opts.stateRoot } : {}), ...(opts.project ? { project: opts.project } : {}) },
	);
}

/**
 * Birth writer: the single home of the birth event. Every production
 * `writeDownlink(` call site must be followed by exactly one recordBirth call
 * (structural lock) — "two delivery paths, two event disciplines" cannot
 * recur. Generalized birth rule (design 5.3, U2): the first event of a chain
 * departs QUEUED and arrives at the state the synchronous enqueue action
 * actually reached — direct paths pass `reached: "WRITTEN"` (the file was
 * written in the same act), the queued path passes `reached: "QUEUED"` (the
 * delivery genuinely waits for the drain). Swallows event-face failures on
 * purpose: the mailbox file is the delivery; a lost birth line degrades the
 * ledger, never the message.
 */
export function recordBirth(
	deliveryId: string,
	kind: string,
	by: string,
	opts: { stateRoot?: string; project?: string; aliasOf?: string; reached?: "QUEUED" | "WRITTEN" } = {},
): void {
	try {
		const to = opts.reached ?? "WRITTEN";
		recordDeliveryTransition(
			{
				deliveryId,
				from: "QUEUED",
				to,
				by,
				direction: "down",
				kind,
				...(opts.aliasOf ? { aliasOf: opts.aliasOf } : {}),
			},
			opts,
		);
	} catch {
		/* event face unavailable: the mailbox file still delivers */
	}
}

/** All slugs under the events root (skips degraded / unknown dirs). */
function eventSlugs(stateRoot: string): string[] {
	const eventsDir = join(resolveEventsRoot(undefined, stateRoot), "..");
	try {
		return readdirSync(eventsDir, { withFileTypes: true })
			.filter((d) => d.isDirectory() && d.name !== DEGRADED_DIR_NAME && d.name !== UNKNOWN_PROJECT_SLUG)
			.map((d) => d.name);
	} catch {
		return [];
	}
}

/**
 * Read every `delivery` event across all project slugs (stream order per
 * slug; slugs sorted for determinism). Delivery ids are globally unique, so
 * a cross-slug merge is safe; ordering across slugs only matters within one
 * id, and one id's events are all written by one dispatcher chain.
 */
export function readAllDeliveryEvents(opts: { stateRoot?: string } = {}): DeliveryEventEntry[] {
	const stateRoot = opts.stateRoot ?? fixedStateRoot();
	const out: DeliveryEventEntry[] = [];
	for (const slug of eventSlugs(stateRoot)) {
		try {
			for (const e of readEvents(join(stateRoot, "events", slug))) {
				if ((e as DeliveryEventEntry).type === "delivery") out.push(e as DeliveryEventEntry);
			}
		} catch {
			/* single slug unreadable: skip (better fewer than fake) */
		}
	}
	return out;
}

/** Read all delivery events for one id. */
export function readDeliveryEvents(id: string, opts: { stateRoot?: string } = {}): DeliveryEventEntry[] {
	return readAllDeliveryEvents(opts).filter((e) => e.deliveryId === id);
}

/** Snapshot record extended with the raw transition count face (derived only). */
export type DeliverySnapshot = DeliveryRecord;

/**
 * Derive the full snapshot from the event stream (pure projection of
 * readAllDeliveryEvents). This is the delete-and-rebuild source for the
 * queue cache: queue.json is a derived snapshot, never authoritative.
 */
export function deriveDeliverySnapshot(opts: { stateRoot?: string } = {}): Map<string, DeliverySnapshot> {
	return replayDeliveries(readAllDeliveryEvents(opts)).records;
}

/** Convenience: state of one id from the derived snapshot (undefined = unknown id). */
export function deliveryStateOf(id: string, opts: { stateRoot?: string } = {}): DeliverySnapshot | undefined {
	return deriveDeliverySnapshot(opts).get(id);
}

/**
 * Seal a corrupt delivery chain with a terminal state (formal exit, ruling
 * 2026-12-09). Writes one {from: QUEUED, to: REVOKED, by: "agent:seal"} line
 * via recordDeliveryTransition. REFUSES (writes nothing) when the chain is
 * not corrupt-and-open: a healthy chain is revoke's job, a corrupt chain
 * already terminal needs no second seal. Returns the record or an error.
 */
export function sealCorruptDelivery(
	id: string,
	reason: string,
	note?: string,
	opts: { stateRoot?: string } = {},
): { ok: true; record: DeliveryRecord } | { ok: false; error: string } {
	if (!reason || reason.trim().length === 0) return { ok: false, error: `seal of ${id} refused: reason is required` };
	const rec = deliveryStateOf(id, opts);
	if (!rec) return { ok: false, error: `seal of ${id} refused: unknown delivery id` };
	if (!rec.corrupt) return { ok: false, error: `seal of ${id} refused: chain is not corrupt (use revoke for healthy chains)` };
	if (isTerminalDeliveryState(rec.state)) return { ok: false, error: `seal of ${id} refused: chain already terminal (${rec.state})` };
	recordDeliveryTransition(
		{ deliveryId: id, from: rec.state, to: "REVOKED", by: "agent:seal", reason, ...(note ? { note } : {}) },
		opts,
	);
	return { ok: true, record: { ...rec, state: "REVOKED", reason } };
}
