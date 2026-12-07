/**
 * inject-judge — the single pure change-judgment function for board injection.
 *
 * Design source: docs/DESIGN-BOARD-INJECT-JUDGE.md §3.1. One function answers
 * "is there anything worth putting into context" for every trigger line (S1
 * input hitchhike, S2 idle wake, evidence direct-push); the caller only decides
 * WHEN to ask and in WHICH delivery form. Zero I/O by contract.
 */
import type { BoardChangeSegments } from "./board-render.ts";

/**
 * Why (not) to inject. Fixed evaluation order in judgeBoardInject:
 * evidence → same-turn → blank → first-sight → post-compact → changed/no-change.
 */
export type InjectReason =
	| "changed" // stable segment-set hash differs from the last delivered baseline (with segment diff)
	| "first-sight" // baseline undefined (session first sight / after restart)
	| "post-compact" // context was compacted: the previously delivered card is gone from context
	| "evidence" // watchdog direct-push, exempt from all gates
	| "no-change" // changeKey identical to baseline → do not inject
	| "same-turn" // already injected this turn (avoid stacking duplicate cards)
	| "blank"; // no live windows and no debts → nothing to say

/** The verdict: inject or not, why, and the segment diff when changed. */
export interface InjectVerdict {
	inject: boolean;
	reason: InjectReason;
	/** Segment-level diff (added by the caller from current frame segs vs last.segs); not computed here because the pure function has no current segs. */
	diff?: string[];
}

/**
 * The single baseline object describing "what was delivered last".
 * Replaces the former lastPushedBoardText / lastPushedChangeKey / lastPushedSegs
 * triple; advanced at exactly one point: after a successful send.
 */
export interface BoardBaseline {
	/** Rendered board text as last delivered. */
	text: string;
	/** changeKey hash of the segment set at delivery time. */
	changeKey: string;
	/** Segment set at delivery time (source for the trace diff). */
	segs: BoardChangeSegments;
	/** ISO timestamp of the delivery. */
	at: string;
}

export interface JudgeBoardInjectInput {
	/** This frame's rendered board text (same source as the assembly line). */
	rendered: string;
	/** This frame's stable segment-set hash (caller computes changeKeyHash(boardChangeSegments(same frame)) — I2 same-source with the render). */
	changeKey: string;
	/** The unique baseline object; undefined = never delivered in this session. */
	last: BoardBaseline | undefined;
	/** Caller state flags. */
	flags: {
		/** Already injected during this turn (S1 resets on each user input). */
		sameTurnPushed: boolean;
		/** First message after context compaction. */
		postCompact: boolean;
		/** Watchdog evidence direct-push (exempt channel). */
		evidence: boolean;
	};
}

/**
 * Fixed evaluation order (design §3.1). Only step 6 is a semantic change gate;
 * 1/4/5 are "context invalidation" exceptions, 2/3 are "no information" exclusions.
 */
export function judgeBoardInject(input: JudgeBoardInjectInput): InjectVerdict {
	// 1. evidence direct-push is exempt from every gate.
	if (input.flags.evidence) return { inject: true, reason: "evidence" };
	// 2. already injected this turn → no duplicate card in the same turn.
	if (input.flags.sameTurnPushed) return { inject: false, reason: "same-turn" };
	// 3. blank board (no live windows, no debts) carries no information.
	if (input.rendered.trim().length === 0) return { inject: false, reason: "blank" };
	// 4. no baseline yet → first sight, always inject.
	if (input.last === undefined) return { inject: true, reason: "first-sight" };
	// 5. after compaction the previous card is no longer in context → re-inject
	//    even though the baseline matches (the real exception 72eab76 tried to keep).
	if (input.flags.postCompact) return { inject: true, reason: "post-compact" };
	// 6. semantic change gate: changeKey (stable segment-set hash) differs from the
	//    baseline → inject; identical → no injection. Wallclock drift (steps /
	//    runtime / context %) never enters the key, so it cannot re-push the board.
	if (input.changeKey !== input.last.changeKey) {
		// diff itself is computed by the caller (which holds the current segment set).
		return { inject: true, reason: "changed" };
	}
	return { inject: false, reason: "no-change" };
}
