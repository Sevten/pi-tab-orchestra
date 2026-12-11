/**
 * stale-settle — LANDED/SETTLED derivation from durable facts only.
 *
 * Root cause (2026-12-10, closeout 0d): the tick-driven settle face
 * (handlers.settleLandedInTick) is keyed to the DOWNLINK POLL: it only runs
 * while the carrier file is still in the mailbox. Once the file is consumed
 * (SETTLED never written, e.g. after a crash or on the very tick that
 * consumed), no code path ever re-derives LANDED/SETTLED from durable facts —
 * chains stall in ACCEPTED forever (production: dl-mxgxe10v-00c1c1,
 * dl-mxgxi0ck-008853; e2e: the smoke stalled in the same shape).
 *
 * Post-u4 unit (2026-12-11): a chain that was CONSUMED (ACCEPTED from a real
 * claim face) but whose target session is DEAD (no live pid declaration, no
 * ctl status snapshot — the U1 liveness primitive) can never advance through
 * the live settle faces, which all need a live target. Two dead-session
 * branches terminate it instead, never re-queueing and never sealing:
 *   - the landed text is IN the session file -> normal derivation (below);
 *   - the text is NOT in the file (or the file is unreadable) and the session
 *     is dead -> SETTLED with reason `consumed-then-ended` (the session wrote
 *     a report-ready bound to this delivery: it ended its turn normally) or
 *     `target-gone` (consumed into a session that vanished without landing).
 *
 * This module closes that gap at the source: it re-derives the LANDED fact
 * from two durable artifacts that survive every process death:
 *   1. the `downlink` event's blob (the exact injected payload + the
 *      `[delivery accept:<id>]` marker),
 *   2. the target session file (append-only jsonl; the landed text inside it
 *      IS the fact that pi accepted and landed the message).
 * The ledger transition always follows the fact, never ahead (design
 * DELIVERY-LOOP §2). A chain is only advanced when BOTH artifacts agree;
 * anything less leaves the chain untouched for diagnosis.
 */

import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { readAllDownlinkEvents, textOf } from "./taskbook.ts";
import { readDeliveryEvents, deriveDeliverySnapshot, recordDeliveryTransition } from "./delivery/ledger.ts";
import { messageTextInEntries, type EntryLike } from "../delivery/downlink-transaction.ts";
import { debugLog } from "../core/debug.ts";
import { sessionIdFromSessionFile } from "./snapshot.ts";
import { openRegistry } from "./registry.ts";
import { isSessionAlive } from "./proc-liveness.ts";
import { collectReportEvents } from "./obligations.ts";

/** One chain the sweep advanced (report face). */
export interface StaleSettleOutcome {
	id: string;
	from: string;
	to: "LANDED" | "SETTLED";
	/** Machine-readable reason stamped on the transition (post-u4 unit). */
	reason?: string;
}

/**
 * Parse the session file's jsonl entries into the EntryLike shape the tx
 * helpers understand (append-only file = the durable mirror of the entries).
 */
function parseSessionEntries(file: string): EntryLike[] {
	try {
		const raw = readFileSync(file, "utf8");
		const out: EntryLike[] = [];
		for (const line of raw.split("\n")) {
			if (!line.trim()) continue;
			try {
				const e = JSON.parse(line) as EntryLike;
				if (e?.type === "message") out.push(e);
			} catch {
				/* half line: skip */
			}
		}
		return out;
	} catch {
		return [];
	}
}

/**
 * Resolve the target session file for a downlink id from durable facts:
 * the `consume` event carries the consuming sessionId; the registry row for
 * that session carries the session file. Both are on-disk artifacts.
 */
function targetSessionFile(id: string, stateRoot: string, sessionsRoot: string): string | undefined {
	// 0. The registry row's sessionFile (the authoritative on-disk artifact —
	// the tab itself declared it at session_start). Production stale chains
	// (dl-mxgxe10v etc.) live in project-encoded session dirs that the bare
	// sessions-root scan misses; the row carries the exact file.
	try {
		for (const row of openRegistry().load()) {
			const rowSid = row.sessionId ?? (row.sessionFile ? sessionIdFromSessionFile(row.sessionFile) : undefined);
			if (!rowSid || !row.sessionFile) continue;
			if (eventSessionIds(id, stateRoot).has(rowSid)) return row.sessionFile;
		}
	} catch { /* registry unavailable: fall through to the sessions-root scan */ }
	// 1. The consume event's sessionId (written by the tab-side claim face).
	for (const e of readDeliveryEvents(id, { stateRoot })) {
		if (typeof e.sessionId === "string" && e.sessionId) {
			const hit = findSessionFile(sessionsRoot, e.sessionId);
			if (hit) return hit;
		}
	}
	// 2. The downlink event's sessionId (the dispatch address, same id space).
	for (const e of readAllDownlinkEvents(stateRoot)) {
		if (e.downlinkId !== id) continue;
		const sid = typeof e.sessionId === "string" ? e.sessionId : undefined;
		if (sid) {
			const hit = findSessionFile(sessionsRoot, sid);
			if (hit) return hit;
		}
	}
	return undefined;
}

/** Session ids recorded on the chain's events (consume + downlink faces). */
function eventSessionIds(id: string, stateRoot: string): Set<string> {
	const out = new Set<string>();
	for (const e of readDeliveryEvents(id, { stateRoot })) {
		if (typeof e.sessionId === "string" && e.sessionId) out.add(e.sessionId);
	}
	for (const e of readAllDownlinkEvents(stateRoot)) {
		if (e.downlinkId !== id) continue;
		if (typeof e.sessionId === "string" && e.sessionId) out.add(e.sessionId);
	}
	return out;
}

/**
 * Is the session behind a chain dead by the U1 liveness primitive (durable
 * facts only: no live pid declaration, no ctl status snapshot)? This is the
 * post-u4 settle gate: a consumed delivery whose target session is gone can
 * never advance through the poll/settle faces (they need a live target), so
 * the sweep derives the terminal state instead.
 */
function targetSessionDead(sessionId: string, stateRoot: string, procRoot?: string): boolean {
	return isSessionAlive(sessionId, stateRoot, ...(procRoot ? [{ procRoot }] : [])).alive === false;
}

/**
 * Did the session write a report-ready obligation bound to this delivery?
 * (readAllReportEvents is slug-merged; a matching dlId is a durable fact.)
 */
function sessionReported(dlId: string, sessionId: string, stateRoot: string): boolean {
	for (const e of collectReportEvents(stateRoot)) {
		if (e.type !== "report-ready") continue;
		if (typeof e.dlId === "string" && e.dlId === dlId) return true;
		// Fall back to session matching when the ready event carries no dlId.
		if (!e.dlId && e.sessionId === sessionId) return true;
	}
	return false;
}

function findSessionFile(sessionsRoot: string, sessionId: string): string | undefined {
	try {
		for (const dir of readdirSync(sessionsRoot)) {
			// Session file names embed the id after a timestamp prefix:
			// `<ISO>_<sessionId>.jsonl`. The plain `<sessionId>.jsonl` shape is
			// also accepted (session-manager's internal file face).
			const exact = join(sessionsRoot, dir, `${sessionId}.jsonl`);
			if (existsSync(exact)) return exact;
			for (const name of readdirSync(join(sessionsRoot, dir))) {
				if (name.endsWith(`_${sessionId}.jsonl`)) return join(sessionsRoot, dir, name);
			}
		}
	} catch {
		/* sessions root unreadable */
	}
	return undefined;
}

/**
 * One sweep pass: for every non-terminal downlink chain in ACCEPTED (or
 * LANDED), re-derive the landed/settled fact from the event blob + target
 * session file and advance the ledger. Idempotent: a chain already SETTLED
 * (or REVOKED/FAILED/EXPIRED) is never touched.
 */
export function settleStaleAccepted(opts: {
	stateRoot?: string;
	sessionsRoot?: string;
	now?: () => string;
	/** Injected /proc root (tests point this at a synthetic directory). */
	procRoot?: string;
}): StaleSettleOutcome[] {
	const stateRoot = opts.stateRoot ?? process.env["PI_TAB_ORCHESTRA_STATE_ROOT"] ?? "";
	const sessionsRoot = opts.sessionsRoot ?? join(process.env["HOME"] ?? "", ".pi", "agent", "sessions");
	if (!stateRoot) return [];
	const out: StaleSettleOutcome[] = [];
	try {
		const snap = deriveDeliverySnapshot({ stateRoot });
		for (const row of snap.values()) {
			if (row.state !== "ACCEPTED" && row.state !== "LANDED") continue;
			if (row.kind !== "spawn" && row.kind !== "downlink" && row.kind !== "task" && row.kind !== "message") continue;
			// Durable fact 1: the downlink event's blob text (exact injected payload).
			const dlEvent = readAllDownlinkEvents(stateRoot).find((e) => e.downlinkId === row.id);
			const text = dlEvent ? textOf(stateRoot, dlEvent) : "";
			if (!text.trim()) continue;
			const rec = `${text}\n\n[delivery accept:${row.id}]`;
			const file = targetSessionFile(row.id, stateRoot, sessionsRoot);
			const sid = typeof dlEvent?.sessionId === "string" ? dlEvent.sessionId : undefined;
			if (!file) {
				// Post-u4 branch A: the text was consumed (the consume event above is
				// the fact) but the target session is dead and its session file is
				// unreadable/gone. Landed cannot be re-derived from the file, but the
				// chain must still terminate: settle with an accurate reason instead
				// of stalling in ACCEPTED forever. No retry, no re-queue, no seal.
				if (!sid || !targetSessionDead(sid, stateRoot, opts.procRoot)) continue;
				const cur = deriveDeliverySnapshot({ stateRoot }).get(row.id);
				if (!cur || (cur.state !== "ACCEPTED" && cur.state !== "LANDED")) continue;
				if (cur.state === "ACCEPTED") {
					recordDeliveryTransition(
						{ deliveryId: row.id, from: "ACCEPTED", to: "LANDED", by: "agent:stale-settle", direction: "down", kind: row.kind, reason: "target-gone" },
						{ stateRoot, ...(opts.now ? { now: opts.now } : {}) },
					);
					out.push({ id: row.id, from: "ACCEPTED", to: "LANDED", reason: "target-gone" });
				}
				recordDeliveryTransition(
					{ deliveryId: row.id, from: "LANDED", to: "SETTLED", by: "agent:stale-settle", direction: "down", kind: row.kind, reason: "target-gone" },
					{ stateRoot, ...(opts.now ? { now: opts.now } : {}) },
				);
				out.push({ id: row.id, from: "LANDED", to: "SETTLED", reason: "target-gone" });
				continue;
			}
			const entries = parseSessionEntries(file);
			if (!messageTextInEntries(entries, rec, 0)) {
				// Post-u4 branch B: consumed (ACCEPTED from a real claim face) + the
				// landed text is NOT in the target session file + the target session
				// is dead. The delivery was consumed by a sanctioned writer; a dead
				// session can never land it through the live faces, so the durable
				// facts are the whole story: settle, never re-queue. A session that
				// wrote a report-ready bound to this delivery settles as normally
				// delivered (consumed-then-ended); otherwise the text was consumed
				// into a session that ended without landing it (target-gone).
				if (!sid || !targetSessionDead(sid, stateRoot, opts.procRoot)) continue; // live target: leave for diagnosis
				const reason = sessionReported(row.id, sid, stateRoot) ? "consumed-then-ended" : "target-gone";
				const cur = deriveDeliverySnapshot({ stateRoot }).get(row.id);
				if (!cur || (cur.state !== "ACCEPTED" && cur.state !== "LANDED")) continue;
				if (cur.state === "ACCEPTED") {
					recordDeliveryTransition(
						{ deliveryId: row.id, from: "ACCEPTED", to: "LANDED", by: "agent:stale-settle", direction: "down", kind: row.kind, reason },
						{ stateRoot, ...(opts.now ? { now: opts.now } : {}) },
					);
					out.push({ id: row.id, from: "ACCEPTED", to: "LANDED", reason });
				}
				recordDeliveryTransition(
					{ deliveryId: row.id, from: "LANDED", to: "SETTLED", by: "agent:stale-settle", direction: "down", kind: row.kind, reason },
					{ stateRoot, ...(opts.now ? { now: opts.now } : {}) },
				);
				out.push({ id: row.id, from: "LANDED", to: "SETTLED", reason });
				continue;
			}
			// Both facts agree: advance, never ahead. The corrupt flag is not a gate
			// here: late-arriving idempotent-duplicate claim faces mark chains corrupt
			// in the replayer even after a legitimate settle (production
			// dl-mxgxe10v: the duplicate WRITTEN->ACCEPTED left corrupt=true forever),
			// and a settled-fact re-derivation from durable artifacts is exactly the
			// sanctioned-writer shape the corruption freeze wants. The state gate
			// above (ACCEPTED/LANDED only) already keeps terminal chains out.
			// Re-read the state at the write point (race guard): a concurrent sweep
			// may have settled the chain between the snapshot and this write; a
			// blind ACCEPTED->LANDED would then replay as a SETTLED->LANDED stray
			// jump (production dl-mxgxe10v double-settle, 2026-12-11 01:43).
			if (row.corrupt) debugLog("[pi-tab-orchestra stale-settle]", `advancing corrupt-flagged chain ${row.id} from ${row.state} (durable facts agree)`);
			const cur = deriveDeliverySnapshot({ stateRoot }).get(row.id);
			if (!cur || (cur.state !== "ACCEPTED" && cur.state !== "LANDED")) continue;
			if (cur.state === "ACCEPTED") {
				recordDeliveryTransition(
					{ deliveryId: row.id, from: "ACCEPTED", to: "LANDED", by: "agent:stale-settle", direction: "down", kind: row.kind },
					{ stateRoot, ...(opts.now ? { now: opts.now } : {}) },
				);
				out.push({ id: row.id, from: "ACCEPTED", to: "LANDED" });
			}
			recordDeliveryTransition(
				{ deliveryId: row.id, from: "LANDED", to: "SETTLED", by: "agent:stale-settle", direction: "down", kind: row.kind },
				{ stateRoot, ...(opts.now ? { now: opts.now } : {}) },
			);
			out.push({ id: row.id, from: "LANDED", to: "SETTLED" });
		}
	} catch (err) {
		debugLog("[pi-tab-orchestra stale-settle]", `sweep failed: ${err instanceof Error ? err.message : String(err)}`);
	}
	return out;
}
