/**
 * Self-caused change exclusion (supplementary taskbook 2026-12-08/09): the
 * change key for a PM seat ignores rows dispatched BY that seat — a worker row
 * appearing or flipping is the dispatch's own consequence, zero news for the
 * PM. NOT a blanket mute (the 11-17 ruling B stays: anomaly signals, pending
 * obligations and ⚑ questions keep waking). Rows stay rendered; only the
 * change key ignores them.
 *
 * Locks:
 *  ① PM dispatches a worker -> the worker row's appearance/flips do not move
 *     the change key (primary lock);
 *  ② worker anomaly (⚠), pending obligation, ⚑ question still move the key
 *     (negative lock: real changes wake);
 *  ③ seatExcludeSessionIds: seat-lineage sourcing — caller sid + workers whose
 *     reportTarget points at any session of the same PM seat (covers reload);
 *     registry blind -> caller-only set (fail-closed).
 */
import "./setup-guard.ts";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildBoardModel, type BoardModelInput } from "../domain/board/model.ts";
import { changeKeyHash } from "../domain/board/board-render.ts";
import type { TabRecord } from "../domain/board/board-render.ts";
import { seatExcludeSessionIds } from "../core/self-tab.ts";

const PM_SID = "11111111-1111-4111-8111-111111111111";
const PM_SID_B = "44444444-4444-4444-8444-444444444444"; // same seat after reload
const W1_SID = "22222222-2222-4222-8222-222222222222";
const W2_SID = "33333333-3333-4333-8333-333333333333";
const FOREIGN_SID = "55555555-5555-5555-8555-555555555555";

const row = (over: Partial<TabRecord> & { label: string }): TabRecord =>
	({ project: "p", status: "running", lastAt: "", ...over }) as TabRecord;

// NOTE: no helper taking the exclusion set — a multi-arg arrow lost its Set
// argument in an earlier draft (arg arrived undefined at the callee; observed
// 2026-12-09). Inline the whole input per call instead; `mkIn` is single-arg.
const mkIn = (records: TabRecord[], exclude: ReadonlySet<string>): BoardModelInput => {
	const o: BoardModelInput = {} as BoardModelInput;
	o.records = records;
	o.ownership = { available: true, window: records.length, fresh: 0, unknown: 0, orphaned: 0, orphanLabels: [], windowLabels: records.map((r) => r.sessionId ?? r.label), unknownLabels: [], deadInferred: 0 };
	o.excludeChangeSessionIds = exclude;
	return o;
};

describe("self-caused change exclusion (seat-level)", () => {
	it("① worker row appearance/flips do not move the PM change key", () => {
		const exclude = new Set([PM_SID, W1_SID, W2_SID]);
		// Before dispatch: only the PM row. After: PM row + worker row (alive).
		const before = changeKeyHash(buildBoardModel(mkIn([row({ label: "pm", sessionId: PM_SID })], exclude)).changeSegs);
		const after = changeKeyHash(
			buildBoardModel(
				mkIn([row({ label: "pm", sessionId: PM_SID }), row({ label: "w1", sessionId: W1_SID, live: { phase: "idle" } })], exclude),
			).changeSegs,
		);
		assert.equal(after, before, "worker row appearing is the dispatch's own consequence: no change");
		// Worker status flip (idle -> streaming) also excluded.
		const flipped = changeKeyHash(
			buildBoardModel(
				mkIn([row({ label: "pm", sessionId: PM_SID }), row({ label: "w1", sessionId: W1_SID, live: { phase: "streaming" } })], exclude),
			).changeSegs,
		);
		assert.equal(flipped, before, "worker status flip excluded too");
		// Rows still rendered: zones keep them.
		const m = buildBoardModel(mkIn([row({ label: "pm", sessionId: PM_SID }), row({ label: "w1", sessionId: W1_SID })], exclude));
		assert.equal(m.rows.length, 2, "excluded rows stay rendered");
	});

	it("② real changes still move the key: anomaly, pending obligation, foreign worker", () => {
		const exclude = new Set([PM_SID, W1_SID, W2_SID]);
		const base = [row({ label: "pm", sessionId: PM_SID }), row({ label: "w1", sessionId: W1_SID })];
		const before = changeKeyHash(buildBoardModel(mkIn(base, exclude)).changeSegs);
		// ②a worker goes anomalous -> key moves (real change wakes the PM).
		const anomalyInput = mkIn(base, exclude);
		anomalyInput.anomalyLabels = new Set(["w1"]);
		const anomalous = changeKeyHash(buildBoardModel(anomalyInput).changeSegs);
		assert.notEqual(anomalous, before, "worker anomaly (abn-turn-end face) keeps waking: not excluded");
		// ②b worker carries a pending obligation (deliver back to PM) -> key moves.
		const withDebt = changeKeyHash(
			buildBoardModel(
				mkIn([...base, row({ label: "w2", sessionId: W2_SID, counts: { inCount: 1, inQuestions: 0, outCount: 0, unread: 0 } })], exclude),
			).changeSegs,
		);
		assert.notEqual(withDebt, before, "pending obligation is a real change: not excluded");
		// ②c a FOREIGN worker row (not seat-owned) appears -> key moves.
		const foreign = changeKeyHash(
			buildBoardModel(
				mkIn([...base, row({ label: "other", sessionId: FOREIGN_SID })], exclude),
			).changeSegs,
		);
		assert.notEqual(foreign, before, "non-seat rows keep waking (no blanket mute)");
		// ②d ⚑ question on a seat worker moves the key (question phase on the row).
		const flagged = changeKeyHash(
			buildBoardModel(
				mkIn([...base, row({ label: "w1", sessionId: W1_SID, pendingQuestions: 1 })], exclude),
			).changeSegs,
		);
		assert.notEqual(flagged, before, "⚑ question keeps waking: not excluded");
	});

	it("③ seatExcludeSessionIds: seat sourcing covers PM reload; foreign targets excluded; registry blind = caller-only", () => {
		const root = mkdtempSync(join(tmpdir(), "pps-seatexcl-"));
		try {
			// Event-sourced seat anchors: the OLD PM session A dispatched a worker
			// into /proj (spawn event with originSessionId = A) — the registry no
			// longer carries A after the reload, but spawn events do.
			mkdirSync(join(root, "events", "proj"), { recursive: true });
			writeFileSync(join(root, "events", "proj", "events.jsonl"), JSON.stringify({
				v: 1, id: "e1", at: "2026-12-08T00:00:00Z", type: "spawn", tab: "w1",
				sessionId: W1_SID, project: "/proj", originSessionId: PM_SID,
			}) + "\n");
			process.env.PI_TAB_ORCHESTRA_STATE_ROOT = root;
			writeFileSync(join(root, "tabs.json"), JSON.stringify({ tabs: [
				// Current PM seat row (session B after reload).
				{ windowId: "@1", label: "pm", project: "/proj", sessionId: PM_SID_B, role: "pm" },
				// Worker dispatched by the OLD PM session (A): reportTarget = PM_SID.
				{ windowId: "@2", label: "w1", project: "/proj", sessionId: W1_SID, role: "worker", reportTarget: PM_SID },
				// Worker dispatched by the NEW PM session (B).
				{ windowId: "@3", label: "w2", project: "/proj", sessionId: W2_SID, role: "worker", reportTarget: PM_SID_B },
				// Another project's worker: reportTarget = someone else's session.
				{ windowId: "@4", label: "other", project: "/other", sessionId: FOREIGN_SID, role: "worker", reportTarget: "99999999-9999-4999-8999-999999999999" },
			] }, null, "\t"));
			process.env.PI_TAB_ORCHESTRA_REGISTRY = join(root, "tabs.json");
			try {
				// Caller = NEW PM session B: seat set covers both workers (reportTarget
				// anchors include the seat's current PM row session) but not foreign.
				const set = seatExcludeSessionIds(PM_SID_B);
				assert.ok(set.has(PM_SID_B), "caller sid in set");
				assert.ok(set.has(W1_SID), "old-seat worker covered (reload case)");
				assert.ok(set.has(W2_SID), "current-seat worker covered");
				assert.ok(!set.has(FOREIGN_SID), "foreign worker not excluded");
				// Caller = a worker: caller-only set (no seat inheritance downstream).
				const workerSet = seatExcludeSessionIds(W1_SID);
				assert.deepEqual([...workerSet].sort(), [W1_SID].sort(), "worker caller gets a caller-only set");
			} finally {
				delete process.env.PI_TAB_ORCHESTRA_REGISTRY;
				delete process.env.PI_TAB_ORCHESTRA_STATE_ROOT;
			}
			// Registry blind (unreachable path): caller-only, no throw.
			process.env.PI_TAB_ORCHESTRA_REGISTRY = join(root, "missing.json");
			try {
				const blind = seatExcludeSessionIds(PM_SID_B);
				assert.deepEqual([...blind], [PM_SID_B], "registry blind -> caller-only (fail-closed to 11-22 behavior)");
			} finally {
				delete process.env.PI_TAB_ORCHESTRA_REGISTRY;
				delete process.env.PI_TAB_ORCHESTRA_STATE_ROOT;
			}
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
