/**
 * queue-line — board queue rows rendered from the delivery ledger (design 6.3,
 * U2 deliverable 6). Pure projection over replayed delivery records + the raw
 * events (behind/reason are read from the birth event — NEVER re-probed: no
 * git status, no tab busy check at render; the drain's admission is the next
 * real event and the line disappears when it fires).
 *
 * Fields: wait time = birth time vs render-time now; position = QUEUED rows
 * for the same directory key ordered by birth time; behind/reason = the
 * enqueue event; bypass hint always present (re-teaches the escape after
 * compaction).
 */
import type { DeliveryRecord, DeliveryEventEntry } from "../delivery/state-machine.ts";

/** Minimal event face with the queue facts (behind/reason on the birth). */
export interface QueueFactEvent extends DeliveryEventEntry {
	behind?: string;
	reason?: string;
	lockKey?: string;
	payload?: { plan?: { targetCwd?: string }; lockKey?: string };
}

/** Human duration (no seconds granularity needed for a queue wait). */
export function queueWaitLabel(ms: number): string {
	const m = Math.max(0, Math.floor(ms / 60_000));
	return m >= 60 ? `${Math.floor(m / 60)}h${m % 60}m` : `${m}m`;
}

/**
 * Reason label (design 6.2: "dirty/N files" | "busy"). E-fix (U2 follow-up
 * 2026-12-10): the fallback is the machine fact, not a copy of the blocker
 * text - the production birth event always carries a reason, so an undefined
 * one means the fact was lost upstream; showing "reason unknown" keeps the
 * two fields distinct (the old fallback duplicated the blocker label's
 * text, so a lost reason rendered the blocker copy twice on one line).
 */
function reasonLabel(reason: string | undefined): string {
	if (reason === "busy") return "忙";
	if (reason?.startsWith("dirty")) return `树脏${reason.startsWith("dirty/") ? `：${reason.slice("dirty/".length)}` : ""}`;
	return reason ?? "原因未知";
}

export interface QueueRowRender {
	id: string;
	/** The rendered line (Chinese user-facing, per design 6.3). */
	line: string;
	/** Change-key face (excludes durations): (id, state, position, behind). */
	changeKey: string;
}

/**
 * Render the queue lines for all QUEUED deliveries (design 6.3). `records` =
 * replayed DeliveryRecord map; `events` = raw delivery events (for
 * behind/reason/payload); `nowMs` = render-time clock (wait time is DISPLAY
 * only — it never enters the change key, P8).
 */
export function renderQueueLines(
	records: Iterable<DeliveryRecord>,
	events: readonly DeliveryEventEntry[],
	nowMs: number,
): QueueRowRender[] {
	const facts = new Map<string, QueueFactEvent>();
	for (const e of events) {
		if (typeof e.deliveryId === "string" && !facts.has(e.deliveryId)) facts.set(e.deliveryId, e as QueueFactEvent);
	}
	const queued = [...records].filter((r) => r.state === "QUEUED").sort((a, b) => (a.enqueuedAt < b.enqueuedAt ? -1 : a.enqueuedAt > b.enqueuedAt ? 1 : 0));
	// Position = birth-time order within the same directory key (payload plan
	// targetCwd is the key face; same-key entries share one queue order).
	const keyOf = (id: string): string => {
		const p = facts.get(id)?.payload as { plan?: { targetCwd?: string }; lockKey?: string } | undefined;
		return p?.plan?.targetCwd ?? p?.lockKey ?? (facts.get(id)?.lockKey as string | undefined) ?? "";
	};
const out: QueueRowRender[] = [];
	const kindLabel = (k: string | undefined): string => (k === "spawn" ? " (spawn)" : "");
	for (const r of queued) {
		const key = keyOf(r.id);
		const ahead = queued.filter((o) => o.id !== r.id && keyOf(o.id) === key && o.enqueuedAt < r.enqueuedAt).length;
		const fact = facts.get(r.id);
		// E-fix (U2 follow-up): `behind` is the blocker's tab reference from the
		// birth event; when the fact is missing the fallback must not duplicate
		// the reason text (production used to render the blocker copy twice on
		// one line). A lost blocker fact renders as the explicit unknown marker.
		const behind = typeof fact?.behind === "string" ? fact.behind : "未知阻挡者";
		const reason = typeof fact?.reason === "string" ? fact.reason : undefined;
		const bornMs = Date.parse(r.enqueuedAt);
		const waitMs = Number.isFinite(bornMs) ? nowMs - bornMs : 0;
		out.push({
			id: r.id,
			line:
				`⏳ ${r.id}${kindLabel(r.kind)} · 排队 ${queueWaitLabel(waitMs)} · 前面 ${ahead} 条 · 等 ${behind}（${reasonLabel(reason)}）· 绕过：worktree 重派`,
			// Change key excludes the wait duration (P8): only id/state/position/blocker.
			changeKey: `q:${r.id}|${r.state}|${ahead}|${behind}`,
		});
	}
	return out;
}

/**
 * Queue change segments: the stable change-key face of the queue lines
 * (excludes durations). Consumed by boardChangeSegments callers; empty when
 * nothing is QUEUED (the segment simply disappears → the key flips → wake).
 */
export function queueChangeSegments(rows: readonly QueueRowRender[]): string[] {
	return rows.map((r) => r.changeKey);
}
