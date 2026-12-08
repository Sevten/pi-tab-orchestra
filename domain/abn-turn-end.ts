/**
 * abn-turn-end — abnormal turn termination detector (pure agent health,
 * watchdog-abn-turn-end taskbook 2026-12-08).
 *
 * Twin of turn-hung: turn-hung covers "never finished"; this signal covers
 * "finished, but finished wrongly". The last completed turn on the active
 * path ended with an abnormal stop reason and the agent settled into idle —
 * where turn-hung never applies (its gate is phase !== "idle") and where
 * silent-idle stays retired (never alerts). Result: a structurally blind
 * window until idle self-exit.
 *
 * Fact base (T8010 incident, 2026-12-02, pi-deferred-toolresult worker
 * session 01a237d9; wd-forensics report T8018): the final assistant message
 * wrote 59,991 chars of plan narration with a 1443-char block repeated 17
 * times, stopReason = "length" (OUTPUT token cap truncation — not context
 * overflow; the working hypothesis "long output hit the context ceiling"
 * was corrected during fact-checking), then agent_settled landed phase=idle
 * at 18:01:27Z. No watchdog signal fired for 4.5h until a human noticed and
 * force-closed. That incident is the sole evidenced criterion below.
 *
 * Criteria closed-set discipline: criteria are an extensible array; a new
 * criterion must cite incident evidence (or an existing recorded incident)
 * before being added. (a) ctx-usage threshold and (b) empty finish were
 * evaluated and DROPPED — no incident evidence supports them (T8260's
 * ctx-97.8% abort is the compaction pre-abort mechanism, stopReason=aborted
 * is a normal abort family, not evidence that "high ctx = abnormal").
 *
 * Detector is pure: input is a SessionReading (same reader as pending.ts).
 * It NEVER consults contracts, pending, deliveries, or anything
 * business-side — watchdog judges agent health only. Detection targets the
 * LAST completed turn: a mid-turn shape (last meaningful message is a
 * toolResult or a tool-calling assistant message) is never flagged.
 */

import type { SessionReading } from "./session-reader.ts";

/** Stop reasons that mean the model output was cut off by a token cap. */
export const TRUNCATION_STOP_REASONS: ReadonlySet<string> = new Set(["length"]);

/** One detector criterion: name + evidence citation + predicate. */
export interface AbnTurnCriterion {
	/** Stable machine name (appears in the alert reason). */
	name: string;
	/** Incident citation that justifies this criterion's existence. */
	evidence: string;
	/** Predicate over the last completed assistant message. */
	test(msg: LastAssistantFrame): boolean;
}

/** Minimal view of the final assistant message of the last completed turn. */
export interface LastAssistantFrame {
	/** Provider stop reason of that message ("" when absent). */
	stopReason: string;
	/** Whether the message carried any text block. */
	hasText: boolean;
	/** Whether the message carried any tool call. */
	hasToolCall: boolean;
}

export interface AbnTurnHit {
	abnormal: true;
	/** Machine reason (criterion name). */
	reason: string;
	/** Human-readable evidence line (incident citation + mechanical fact). */
	evidence: string;
}

/** Truncation-family stop reason (criterion c; T8010: stopReason=length). */
const truncationCriterion: AbnTurnCriterion = {
	name: "truncation-stop",
	evidence: "T8010 (2026-12-02, wd-forensics T8018): final assistant message stopReason=length, 60K-char output, then 4.5h idle blind window",
	test: (msg) => TRUNCATION_STOP_REASONS.has(msg.stopReason),
};

/**
 * Criteria closed-set (each entry must cite evidence or is removed).
 * Currently one criterion; extend ONLY with an incident-backed entry.
 */
export const ABN_TURN_CRITERIA: readonly AbnTurnCriterion[] = [truncationCriterion];

/**
 * Last completed turn's final assistant message frame, or null when the
 * session is empty / the last turn is still mid-flight (see turnInProgress
 * semantics in pending.ts): last meaningful message is a toolResult or a
 * tool-calling assistant message => the agent loop is still running.
 */
export function lastCompletedAssistantFrame(reading: SessionReading): LastAssistantFrame | null {
	const last = reading.turns[reading.turns.length - 1];
	if (!last) return null;
	for (let i = last.messages.length - 1; i >= 0; i--) {
		const m = last.messages[i];
		if (m.role === "compaction") continue;
		// Mid-turn guard (mirrors pending.ts): tool result or tool-calling
		// assistant as the last meaningful message => turn not closed yet.
		if (m.role === "toolResult") return null;
		if (m.role === "assistant") {
			if ((m.toolCalls?.length ?? 0) > 0) return null;
			return {
				stopReason: m.stopReason ?? "",
				hasText: m.text.trim().length > 0,
				hasToolCall: false,
			};
		}
		if (m.role === "user") return null; // turn with no assistant reply yet
	}
	return null;
}

/**
 * Detect an abnormal turn termination. Returns the hit (criterion name +
 * evidence line) or null when the last turn ended normally (or is still
 * in progress / the session is empty).
 */
export function detectAbnormalTurnEnd(reading: SessionReading): AbnTurnHit | null {
	const frame = lastCompletedAssistantFrame(reading);
	if (!frame) return null;
	for (const c of ABN_TURN_CRITERIA) {
		if (c.test(frame)) {
			return {
				abnormal: true,
				reason: c.name,
				evidence: `${c.evidence}; last assistant stopReason=${frame.stopReason || "(none)"}`,
			};
		}
	}
	return null;
}
