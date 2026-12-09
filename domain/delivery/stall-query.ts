/**
 * stall-query — "stuck too long" query per delivery-state SLA (DSM design
 * 2026-12-08, section 2.2). Reconcile's old four-ledger comparison is
 * absorbed here: anomaly discovery degrades to one query — the same id
 * sitting in the same state for longer than that state's SLA.
 *
 * Stall meanings are given by the states themselves:
 *   QUEUED  > queueStallMs   -> the dispatch gate never satisfied (gate problem, board row lights)
 *   WRITTEN > writtenStallMs -> nobody claimed (worker window/extension dead)
 *   ACCEPTED> acceptedStallMs-> pi took it but it never landed (suspected compaction swallow)
 *
 * Default SLAs: QUEUED 30m, WRITTEN 10m, ACCEPTED 5m; env-tunable via
 * PI_PPS_DSM_STALL_QUEUED_MS / _WRITTEN_MS / _ACCEPTED_MS. No watchdog
 * signals are added (red line) - the result is board-row presentation only.
 */

const MIN = 60_000;
export const DEFAULT_QUEUED_STALL_MS = 30 * MIN;
export const DEFAULT_WRITTEN_STALL_MS = 10 * MIN;
export const DEFAULT_ACCEPTED_STALL_MS = 5 * MIN;

function envMs(env: Record<string, string | undefined>, name: string, fallback: number): number {
	const n = Number(env[name]);
	return Number.isFinite(n) && n > 0 ? n : fallback;
}

export interface StallSlas {
	queuedMs: number;
	writtenMs: number;
	acceptedMs: number;
}

/** SLA resolution (env-tunable; defaults per design section 2.1 table). */
export function resolveStallSlas(env: Record<string, string | undefined> = process.env): StallSlas {
	return {
		queuedMs: envMs(env, "PI_PPS_DSM_STALL_QUEUED_MS", DEFAULT_QUEUED_STALL_MS),
		writtenMs: envMs(env, "PI_PPS_DSM_STALL_WRITTEN_MS", DEFAULT_WRITTEN_STALL_MS),
		acceptedMs: envMs(env, "PI_PPS_DSM_STALL_ACCEPTED_MS", DEFAULT_ACCEPTED_STALL_MS),
	};
}

/** One stalled delivery: stuck in `state` since `since`, over the SLA. */
export interface StalledDelivery {
	id: string;
	state: string;
	since: string;
	/** Milliseconds stuck (computed at query time). */
	stuckMs: number;
	/** SLA that was exceeded. */
	slaMs: number;
	direction?: "down" | "up";
	kind?: string;
	/** Last recorded reason/note (gate reason etc.) for the board row. */
	reason?: string;
	note?: string;
}

/** Input row face (the replayed DeliveryRecord). */
export interface StallQueryRow {
	id: string;
	state: string;
	since: string;
	direction?: "down" | "up";
	kind?: string;
	reason?: string;
	note?: string;
}

/**
 * Pure stall query: rows stuck in QUEUED / WRITTEN / ACCEPTED beyond their
 * SLA (only states with a meaningful "stuck" semantics are queried - the
 * transient states ADMITTED/CLAIMED are 1s by design and never stall-flagged;
 * LANDED > stale is a settle-debt handled by the settle face, not a stall).
 */
export function stalledDeliveries(
	rows: Iterable<StallQueryRow>,
	nowMs: number,
	slas: StallSlas = resolveStallSlas(),
): StalledDelivery[] {
	const out: StalledDelivery[] = [];
	for (const r of rows) {
		// Lock: a terminal row (including a sealed corrupt chain) is never
		// reported — the SLA table below would already skip it, this is the belt.
		if (r.state === "REVOKED" || r.state === "EXPIRED" || r.state === "FAILED") continue;
		const sla =
			r.state === "QUEUED" ? slas.queuedMs :
			r.state === "WRITTEN" ? slas.writtenMs :
			r.state === "ACCEPTED" ? slas.acceptedMs :
			null;
		if (sla === null) continue;
		const sinceMs = Date.parse(r.since);
		if (!Number.isFinite(sinceMs)) continue;
		const stuckMs = nowMs - sinceMs;
		if (stuckMs > sla) {
			out.push({
				id: r.id,
				state: r.state,
				since: r.since,
				stuckMs,
				slaMs: sla,
				...(r.direction ? { direction: r.direction } : {}),
				...(r.kind ? { kind: r.kind } : {}),
				...(r.reason ? { reason: r.reason } : {}),
				...(r.note ? { note: r.note } : {}),
			});
		}
	}
	return out.sort((a, b) => (a.since < b.since ? -1 : a.since > b.since ? 1 : 0));
}

function fmtDuration(ms: number): string {
	const m = Math.max(0, Math.round(ms / MIN));
	return m >= 60 ? `${Math.floor(m / 60)}h${m % 60}m` : `${m}m`;
}

/** One human-readable board line per stalled delivery (state name included). */
export function formatStallLine(s: StalledDelivery): string {
	const reason = s.reason ? `（${s.reason}${s.note ? `: ${s.note}` : ""}）` : "";
	return `⏳ ${s.id} 卡在 ${s.state} ${fmtDuration(s.stuckMs)}（SLA ${fmtDuration(s.slaMs)}）${reason}`;
}

/** Board block: empty array = nothing stalled (zero noise). */
export function formatStallLines(s: StalledDelivery[]): string[] {
	return s.map(formatStallLine);
}
