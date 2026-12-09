/**
 * Snapshot-row ownership annotation (pid model, U1 of DESIGN-DELIVERY-LOOP §4):
 * a running row is alive iff its (pid, startedTicks) verifies via the four-step
 * check. tmux windows and snapshot freshness are never criteria.
 *
 * Coverage: ①dead snapshot row -> dead-inferred ②ledger-source dead row ③live
 * (verified) row stays running ④unavailable ctx conservative ⑤idempotence
 * ⑥counts/line consistency ⑦no-sessionId rows conservative.
 */
import "./setup-guard.ts";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { annotateSnapshotRunning, emptyOwnershipSummary, ORPHAN_REASON_DEFAULT, type OwnershipContext } from "../domain/reconcile-core.ts";
import { countsKey, countsLine, renderBoard } from "../domain/board/board-render.ts";
import type { TabRecord } from "../domain/board/board-render.ts";
import { livenessFixture, type LivenessFixture } from "./u1-fixture.ts";

let fx: LivenessFixture;

function ctx(overrides: Partial<OwnershipContext> = {}): OwnershipContext {
	return {
		...overrides,
		available: overrides.available ?? true,
		stateRoot: fx.stateRoot,
		procRoot: fx.procRoot,
	};
}

function snapRow(label: string, project = "p"): TabRecord {
	return { label, sessionId: label, project, status: "running", lastAt: "" };
}

describe("U1 snapshot-row ownership (pid model)", () => {
	it("①dead snapshot row: verification fails -> dead-inferred (no orphan-board state)", () => {
		fx = livenessFixture();
		fx.dead("stale-1");
		const { records, summary } = annotateSnapshotRunning([snapRow("stale-1")], new Set(["stale-1"]), ctx());
		assert.equal(records[0].status, "dead-inferred");
		assert.equal(records[0].orphanReason, ORPHAN_REASON_DEFAULT);
		assert.ok(records[0].orphanAt);
		assert.equal(summary.orphaned, 1);
		assert.deepEqual(summary.orphanLabels, ["stale-1"]);
		assert.equal(summary.window, 0);
		assert.equal(countsKey(records).split("|")[0], "0");
		assert.match(countsLine(records), /活窗 0/);
	});

	it("②b ledger/projection-source running row that fails verification -> dead-inferred, out of live counts", () => {
		fx = livenessFixture();
		fx.dead("e2e-fake");
		const fake = snapRow("e2e-fake");
		const { records, summary } = annotateSnapshotRunning(
			[fake, snapRow("e2e-fake2")],
			new Set(), // neither is snapshot-origin
			ctx(),
		);
		const byLabel = new Map(records.map((r) => [r.label, r]));
		assert.equal(byLabel.get("e2e-fake")!.status, "dead-inferred");
		assert.equal(byLabel.get("e2e-fake2")!.status, "dead-inferred");
		assert.equal(summary.deadInferred, 2);
		assert.equal(summary.orphaned, 0, "ledger-source rows are not orphans");
		assert.match(countsLine(records), /活窗 0/);
	});

	it("②c verified row (pid alive) stays running and counts live even without any tmux context", () => {
		fx = livenessFixture();
		fx.alive("real");
		const { records, summary } = annotateSnapshotRunning(
			[snapRow("real")],
			new Set(["real"]),
			ctx({ windowIdBySessionId: new Map(), aliveWindowIds: new Set() }), // empty tmux facts
		);
		assert.equal(records[0].status, "running", "tmux-blind: pid decides");
		assert.equal(summary.window, 1);
		assert.deepEqual(summary.windowLabels, ["real"]);
		assert.match(countsLine(records), /活窗 1/);
	});

	it("②b' stale snapshot with a live pid = alive, stale (freshness is not a criterion)", () => {
		fx = livenessFixture();
		fx.alive("real");
		const row = { ...snapRow("real"), live: { phase: "idle" as const, errStreak: 9 } };
		const { records } = annotateSnapshotRunning([row as TabRecord], new Set(["real"]), ctx());
		assert.equal(records[0].status, "running");
	});

	it("③unavailable context -> conservative: rows untouched", () => {
		fx = livenessFixture();
		const { records, summary } = annotateSnapshotRunning([snapRow("x")], new Set(["x"]), { available: false });
		assert.equal(records[0].status, "running");
		assert.equal(summary.window, 0);
		assert.deepEqual(summary, emptyOwnershipSummary(false));
	});

	it("④board render: verified-out rows leave the view; counts stay consistent", () => {
		fx = livenessFixture();
		fx.dead("dead-row");
		const { records } = annotateSnapshotRunning([snapRow("dead-row")], new Set(["dead-row"]), ctx());
		const text = renderBoard(records, { now: new Date().toISOString() });
		assert.match(text, /已结束|历史|dead-inferred|消亡|存活核对/);
		assert.match(countsLine(records), /活窗 0/);
	});

	it("⑤idempotence: repeated annotation does not flip; rows keep terminal phases", () => {
		fx = livenessFixture();
		fx.dead("dead-row");
		const first = annotateSnapshotRunning([snapRow("dead-row")], new Set(["dead-row"]), ctx());
		const second = annotateSnapshotRunning(first.records, new Set(["dead-row"]), ctx());
		assert.equal(second.records[0].status, "dead-inferred");
	});

	it("⑥rows without sessionId (archaeological) stay conservative", () => {
		fx = livenessFixture();
		const row = snapRow("no-sid");
		delete (row as { sessionId?: string }).sessionId;
		const { records, summary } = annotateSnapshotRunning([row], new Set(), ctx());
		assert.equal(records[0].status, "running");
		assert.equal(summary.unknown, 1);
	});
});
