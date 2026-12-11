/**
 * obligations — the one read point for "the worker produced something I have
 * not disposed" (design DESIGN-DELIVERY-LOOP.md §3, unit U3).
 *
 * Facts: every tab writes `report-ready` at every turn end (unconditional,
 * no role/origin judgment at write time); `tab_ack` writes `report-acked`.
 * Pending obligations = ready minus acked, deduped by turnId (first ready
 * wins). The §3.3 classification table lives HERE and nowhere else:
 *
 *   origin=injected + kind conclusion/question -> obligation
 *   origin=injected + kind narration -> shown, not an obligation
 *   origin=injected + kind no-reply -> obligation (needs follow-up)
 *   origin=user    + any kind        -> not an obligation (user-driven)
 *
 * Age is computed at query time; rows older than the stale threshold
 * (2h, user decision 2026-12-11; env PI_PPS_OBLIGATION_STALE_MS) carry
 * `overdue`. Zero compat, zero version checks.
 */

import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { readEvents, DEGRADED_DIR_NAME, UNKNOWN_PROJECT_SLUG, type TabEvent } from "../core/events.ts";

/** Reply-tail kinds that can arrive on a report-ready event. */
export type ObligationKind = "结论" | "提问" | "中间叙述" | "无回复";

/** One pending obligation row (query output; age/overdue computed at query time). */
export interface Obligation {
	sessionId: string;
	/** Dedup key: the turn id bound by tab_ack (first ready wins). */
	turnId: string;
	/** The delivery id that started the turn (null = user/injected without a dl). */
	dlId?: string;
	/** Turn driving origin (§3.3 classification dimension). */
	origin: "injected" | "user";
	kind: ObligationKind;
	/** Final assistant entry id (content anchor). */
	entryId?: string;
	/** When the ready was written. */
	at: string;
	/** Label / project from the event (display only). */
	label?: string;
	project?: string;
	/** Age in milliseconds at query time. */
	ageMs: number;
	/** Over the stale threshold (2h default). */
	overdue: boolean;
}

/** The single stale threshold (2h, user decision 2026-12-11). */
export const DEFAULT_OBLIGATION_STALE_MS = 2 * 3600 * 1000;
export const OBLIGATION_STALE_ENV_VAR = "PI_PPS_OBLIGATION_STALE_MS";

export function resolveObligationStaleMs(env: Record<string, string | undefined> = process.env): number {
	const n = Number(env[OBLIGATION_STALE_ENV_VAR]);
	return Number.isFinite(n) && n >= 0 ? n : DEFAULT_OBLIGATION_STALE_MS;
}

/** All slugs' event files, merged (same shape as collectDeliverEvents).
 *  F2 scope (2026-12-11): obligations are the DISPATCHER's reading face, so the
 *  merged read is filtered by originSessionId (the session that dispatched the
 *  turn — the `sender.sessionId` recorded on the downlink event = the delivery's
 *  origin session). dlId-less events belong to nobody but their own session's
 *  project PM scope: they are accepted only when the reading session OWNS the
 *  row (its own session id, or the event's project == the reader's own project).
 *  Rule, stated once: an obligation is visible to
 *   ① the origin session recorded on its dlId's downlink event (dispatch chain),
 *   ② otherwise only the reading session that owns it by identity (self) or by
 *     its own project's PM scope (dlId-less turns: nobody else's business).
 */
function readAllEventsRoots(stateRoot: string): { root: string; err: unknown }[] {
	const dir = join(stateRoot, "events");
	if (!existsSync(dir)) return [];
	const out: { root: string; err: unknown }[] = [];
	for (const d of readdirSync(dir, { withFileTypes: true })) {
		if (!d.isDirectory() || d.name === DEGRADED_DIR_NAME || d.name === UNKNOWN_PROJECT_SLUG) continue;
		out.push({ root: join(dir, d.name), err: undefined });
	}
	return out;
}

function readAllReportEvents(stateRoot: string): TabEvent[] {
	const out: TabEvent[] = [];
	for (const { root } of readAllEventsRoots(stateRoot)) {
		try {
			for (const e of readEvents(root)) {
				if (e.type === "report-ready" || e.type === "report-acked") out.push(e);
			}
		} catch {
			/* one broken slug: skip (prefer absence over fabrication) */
		}
	}
	return out.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.id < b.id ? -1 : 1));
}

/** §3.3 classification: does this ready row count as an obligation? */
export function isObligation(origin: string, kind: string): boolean {
	if (origin === "user") return false; // user-driven: user already saw it
	return kind === "结论" || kind === "提问" || kind === "无回复";
}

/**
 * F1 read-side tolerance (2026-12-11): the write-side source fix (rpc input
 * counts as user-driven, handlers.ts) cannot distinguish the ALREADY-WRITTEN
 * wrong events in production (17 PM self-obligations classified injected that
 * were user-typed replies). The ONLY mechanical anchor available on the read
 * side: those events carry NO dlId (a dispatched turn carries the delivery id
 * that started it; a user-typed turn never does) AND the session is a
 * self-owning one — the reader's own session id (a PM's report to itself is
 * zero-information by the self-suppression rule, delivery.ts).
 * Scope is deliberately narrow: a worker's dlId-less injected turns (real
 * obligations) are unaffected; only the reader session's own dlId-less rows
 * are tolerated away. Production events are never rewritten (append-only).
 */
export function isToleratedSelfObligation(
	o: { sessionId: string; dlId?: string; origin: string },
	readerSessionId: string | undefined,
): boolean {
	if (!readerSessionId) return false;
	return o.sessionId === readerSessionId && !o.dlId;
}

/** Raw report-ready/report-acked events for one slug-merged root (wiring tests). */
export function collectReportEvents(stateRoot: string): TabEvent[] {
	return readAllReportEvents(stateRoot);
}

/**
 * F2 scope filter (2026-12-11 user decision + DESIGN-DELIVERY-LOOP §3): an
 * obligation belongs to the session that dispatched the turn. One rule:
 *
 *   - the ready row carries a dlId -> visible ONLY to the origin session of
 *     that delivery (the downlink event's originSessionId = sender.sessionId);
 *   - the ready row has NO dlId -> it belongs to nobody but the session's own
 *     project PM scope: visible to the reader when the reader IS that session
 *     (self) or reads its own project's rows (project == readerProject).
 *
 * Downlink origin map is built from the same cross-slug event stream (one
 * pass, dlId -> sender.sessionId). No map entry = undeliverable provenance =
 * keep it only under the dlId-less rule (never shown to foreign PMs).
 */
export function isObligationInScope(
	o: { sessionId: string; dlId?: string; project?: string },
	downlinkOrigin: (dlId: string) => string | undefined,
	reader: { sessionId?: string; project?: string },
): boolean {
	if (o.dlId) {
		const origin = downlinkOrigin(o.dlId);
		return Boolean(origin) && origin === reader.sessionId;
	}
	// dlId-less: nobody but the session's own project PM scope.
	if (reader.sessionId && o.sessionId === reader.sessionId) return true;
	return Boolean(reader.project) && Boolean(o.project) && o.project === reader.project;
}

/**
 * THE one read point: pending obligations = report-ready minus report-acked
 * by turnId (first ready wins), cross-slug, classified here per §3.3.
 * Narration rows (the narration kind) are excluded: they are information, not work;
 * they stay visible on the session file via tab_history.
 */
export function pendingObligations(
	stateRoot: string,
	opts: { now?: number; staleMs?: number; readerSessionId?: string } = {},
): Obligation[] {
	const nowMs = opts.now ?? Date.now();
	const staleMs = opts.staleMs ?? resolveObligationStaleMs();
	const ready = new Map<string, TabEvent>(); // key turnId, first wins
	const acked = new Set<string>();
	for (const e of readAllReportEvents(stateRoot)) {
		const turnId = typeof e.turnId === "string" ? e.turnId : "";
		if (!turnId) continue;
		if (e.type === "report-ready") {
			if (!ready.has(turnId)) ready.set(turnId, e);
		} else {
			acked.add(turnId);
		}
	}
	const out: Obligation[] = [];
	for (const [turnId, e] of ready) {
		if (acked.has(turnId)) continue;
		const origin = e.origin === "user" ? "user" : "injected";
		const kind = (typeof e.kind === "string" ? e.kind : "无回复") as ObligationKind;
		if (!isObligation(origin, kind)) continue;
		const sessionId = typeof e.sessionId === "string" ? e.sessionId : "";
		const dlId = typeof e.dlId === "string" && e.dlId ? e.dlId : undefined;
		// F1 read-side tolerance: the reader's own dlId-less rows are the
		// already-written wrong shape (user turns classified injected); see
		// isToleratedSelfObligation. Dropped at the single read point so every
		// consumer (row column, wake key, obligation lines) stays consistent.
		if (isToleratedSelfObligation({ sessionId, dlId, origin }, opts.readerSessionId)) continue;
		const atMs = Date.parse(e.at);
		const ageMs = Number.isFinite(atMs) ? Math.max(0, nowMs - atMs) : 0;
		out.push({
			sessionId,
			turnId,
			...(dlId ? { dlId } : {}),
			origin,
			kind,
			...(typeof e.entryId === "string" && e.entryId ? { entryId: e.entryId } : {}),
			at: e.at,
			...(typeof e.tab === "string" && e.tab ? { label: e.tab } : {}),
			...(typeof e.project === "string" && e.project ? { project: e.project } : {}),
			ageMs,
			overdue: ageMs > staleMs,
		});
	}
	return out.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
}

/**
 * Stable change-key segments for the obligation face (§3.6): one segment per
 * obligation WITHOUT age/duration — time passing never flips the key, only a
 * new/removed/changed obligation does.
 */
export function obligationChangeSegments(obligations: readonly Obligation[]): string[] {
	return obligations
		.map((o) =>
			`obl:${o.sessionId}|${o.turnId}|${o.kind}|${o.overdue ? "overdue" : "fresh"}|${o.dlId ?? "-"}`,
		)
		.sort();
}
