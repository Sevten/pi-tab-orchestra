/**
 * pending — pending-work derivation from the session file (pull-mode leg B).
 *
 * A worker's report is pulled, never pushed. Pending = the worker's LAST turn
 * whose reply kind marker is conclusion or question AND that turn has not been acked.
 * Narration never enters pending. Ack marks are bound to a turn id
 * (the assistant reply entry id) and stored as ack events; the delivery
 * ledger is not consulted.
 */

import { parseKindMarker } from "../delivery/delivery.ts";
import { readSessionReading, type SessionReading } from "./session-reader.ts";

export interface PendingTurn {
	sessionId: string;
	/** Stable turn id: the assistant reply entry id for that turn. */
	turnId: string;
	/** 1-based turn ordinal (label only). */
	turn: number;
	kind: "结论" | "提问";
	/** Mechanical summary: first non-empty line, clipped. */
	summary: string;
}

/** Last assistant reply on the active path (text or provider error). */
export function lastReplyOf(reading: SessionReading): { turn: number; turnId?: string; text: string } | null {
	for (let t = reading.turns.length - 1; t >= 0; t--) {
		const turn = reading.turns[t];
		for (let i = turn.messages.length - 1; i >= 0; i--) {
			const m = turn.messages[i];
			if (m.role !== "assistant") continue;
			if (m.text.trim()) return { turn: turn.turn, ...(m.entryId ? { turnId: m.entryId } : {}), text: m.text.trim() };
			if (m.errorMessage) return { turn: turn.turn, ...(m.entryId ? { turnId: m.entryId } : {}), text: m.errorMessage };
		}
	}
	return null;
}

export function oneLineSummary(text: string, max = 80): string {
	const first = text.split("\n").map((l) => l.trim()).find(Boolean) ?? "";
	const line = first.replace(/\s+/g, " ").trim();
	return line.length > max ? `${line.slice(0, max)}…` : line;
}

/**
 * Turn-in-progress guard (registry-project-truth steering item 5,
 * 2026-12-08): a session file whose LAST message is a mid-turn shape
 * (toolResult, or an assistant message carrying tool calls) means the agent
 * loop is still running this turn - no reply has landed yet. Such a turn must
 * not produce pending: the PM sees a fake "pending 1" for a worker that is
 * simply mid-turn (real-machine hit: the regproj row showed "待处置 1" while
 * the worker was still working).
 */
function turnInProgress(reading: SessionReading): boolean {
	const last = reading.turns[reading.turns.length - 1];
	if (!last) return false;
	for (let i = last.messages.length - 1; i >= 0; i--) {
		const m = last.messages[i];
		if (m.role === "compaction") continue;
		// Last meaningful message is a tool result or a tool-calling assistant
		// message => the turn has not been closed by an assistant text reply.
		if (m.role === "toolResult") return true;
		if (m.role === "assistant" && (m.toolCalls?.length ?? 0) > 0) return true;
		return false;
	}
	return false;
}

/**
 * Derive pending for one session. Returns null when the last turn is narration,
 * has no kind marker target, is still in progress (mid-turn guard above), or
 * has already been acked.
 */
export function derivePendingFromReading(
	sessionId: string,
	reading: SessionReading,
	ackedTurnIds: ReadonlySet<string> | undefined,
): PendingTurn | null {
	if (turnInProgress(reading)) return null;
	const reply = lastReplyOf(reading);
	if (!reply || !reply.turnId) return null;
	if (ackedTurnIds?.has(reply.turnId)) return null;
	const { kind } = parseKindMarker(reply.text);
	if (kind !== "结论" && kind !== "提问") return null;
	return {
		sessionId,
		turnId: reply.turnId,
		turn: reply.turn,
		kind,
		summary: oneLineSummary(reply.text),
	};
}

export function derivePending(
	session: { sessionId: string; sessionFile: string },
	ackedTurnIds: ReadonlySet<string> | undefined,
): PendingTurn | null {
	try {
		return derivePendingFromReading(session.sessionId, readSessionReading(session.sessionFile), ackedTurnIds);
	} catch {
		return null; // unreadable session file: honest absence, no guessing
	}
}
