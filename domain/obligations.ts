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

/** All slugs' event files, merged (same shape as collectDeliverEvents). */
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

/** Raw report-ready/report-acked events for one slug-merged root (wiring tests). */
export function collectReportEvents(stateRoot: string): TabEvent[] {
	return readAllReportEvents(stateRoot);
}

/**
 * THE one read point: pending obligations = report-ready minus report-acked
 * by turnId (first ready wins), cross-slug, classified here per §3.3.
 * Narration rows (the narration kind) are excluded: they are information, not work;
 * they stay visible on the session file via tab_history.
 */
export function pendingObligations(
	stateRoot: string,
	opts: { now?: number; staleMs?: number } = {},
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
		const atMs = Date.parse(e.at);
		const ageMs = Number.isFinite(atMs) ? Math.max(0, nowMs - atMs) : 0;
		out.push({
			sessionId: typeof e.sessionId === "string" ? e.sessionId : "",
			turnId,
			...(typeof e.dlId === "string" && e.dlId ? { dlId: e.dlId } : {}),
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
