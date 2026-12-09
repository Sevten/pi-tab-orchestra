/**
 * Stale-snapshot errStreak overflow unit - rewritten for the pid liveness
 * model (U1). The "window holding" premise is now the four-step pid check:
 * an errStreak from a snapshot whose (pid, startedTicks) fails verification
 * never marks the row; a verified row keeps marking. Context absence stays
 * conservative (mark, never silence).
 */
import "./setup-guard.ts";
import { test } from "node:test";
import assert from "node:assert/strict";

const { renderBoard, errStreakHighWaterMark, mergeSnapshots } = await import(
	"../domain/board/board-render.ts"
);
import type { AnomalyWindowContext } from "../domain/board/board-render.ts";
import { livenessFixture, type LivenessFixture } from "./u1-fixture.ts";

const NOW = Date.parse("2026-11-18T01:00:00Z");
let fx: LivenessFixture;
const row = (over: Record<string, unknown> = {}) => ({
	label: "steward",
	sessionId: "steward",
	project: "p",
	status: "running" as const,
	lastAt: "t",
	...over,
});

/** Anomaly window context wired to the pid fixture ("live"/"dead"/"absent"). */
const winCtx = (kind: "live" | "dead" | "absent" = "absent"): AnomalyWindowContext | undefined => {
	if (kind === "absent") return undefined;
	const ctx: AnomalyWindowContext = { windowIdBySessionId: new Map(), aliveWindowIds: new Set() };
	if (kind === "live") {
		fx.alive("steward");
		ctx.stateRoot = fx.stateRoot;
		ctx.procRoot = fx.procRoot;
	} else {
		fx.dead("steward");
		ctx.stateRoot = fx.stateRoot;
		ctx.procRoot = fx.procRoot;
	}
	return ctx;
};

/* ------------------------------------------------------------------ */
/* core defect: stale snapshot errStreak overflow                      */
/* ------------------------------------------------------------------ */

test("stale snapshot errStreak>0 with a dead owner -> no warning mark (forensic steward false-alarm shape)", () => {
	fx = livenessFixture();
	const records = [row({ live: { errStreak: 3 } })];
	const line = renderBoard(records, { nowMs: NOW, anomalyWindows: winCtx("dead") });
	assert.ok(!line.includes("⚠异常"), `dead-owner snapshot must not overflow ⚠:\n${line}`);
	assert.match(line, /\| steward \|/m, "the row itself stays (the mark is fixed, not the row set)");
});

test("no context (legacy call sites) keeps the conservative behavior: errStreak>0 marks", () => {
	const line = renderBoard([row({ live: { errStreak: 3 } })], { nowMs: NOW });
	assert.match(line, /⚠异常/, "call sites without a liveness context behave unchanged");
});

test("orphan-snapshot (retired state) errStreak>0 does not mark", () => {
	fx = livenessFixture();
	const records = [row({ status: "orphan-snapshot" as const, live: { errStreak: 5 } })];
	const line = renderBoard(records, { nowMs: NOW, anomalyWindows: { windowIdBySessionId: new Map(), aliveWindowIds: new Set() } });
	assert.ok(!line.includes("⚠异常"), line);
});

test("terminal rows (exited/closed/dead-inferred) errStreak>0 do not mark", () => {
	fx = livenessFixture();
	for (const status of ["exited", "closed", "dead-inferred"] as const) {
		const records = [{ label: "gone", sessionId: "gone", project: "p", status, lastAt: "t", live: { errStreak: 4 } }];
		const line = renderBoard(records, { nowMs: NOW, anomalyWindows: winCtx("live") });
		assert.ok(!line.includes("⚠异常"), `${status} row must not mark ⚠`);
	}
});

test("verified owner (pid alive) still marks - real anomalies are not killed", () => {
	fx = livenessFixture();
	const records = [row({ live: { errStreak: 3 } })];
	const line = renderBoard(records, { nowMs: NOW, anomalyWindows: winCtx("live") });
	assert.match(line, /⚠异常/, line);
});

test("anomalyLabels hit marks regardless of the owner check (the signal face has its own liveness gate)", () => {
	fx = livenessFixture();
	const records = [row({ label: "api-1", live: { errStreak: 0 } })];
	const line = renderBoard(records, {
		nowMs: NOW,
		anomalyLabels: new Set(["api-1"]),
		anomalyWindows: winCtx("dead"),
	});
	assert.match(line, /⚠异常/, "signal-face hits do not depend on this gate");
});

test("errStreak=0 rows never mark", () => {
	fx = livenessFixture();
	const line = renderBoard([row()], { nowMs: NOW, anomalyWindows: winCtx("live") });
	assert.ok(!line.includes("⚠异常"), line);
});

/* ------------------------------------------------------------------ */
/* end-to-end: mergeSnapshots stale snapshot -> renderBoard row        */
/* ------------------------------------------------------------------ */

test("end-to-end: stale snapshot merged via mergeSnapshots, the mark follows the pid check", () => {
	fx = livenessFixture();
	const records = [{ label: "steward", sessionId: "steward", project: "p", status: "reported" as const, lastAt: "t" }];
	const merged = mergeSnapshots(
		records as never,
		[
			{
				label: "steward",
				sessionId: "steward",
				project: "p",
				phase: "idle",
				lastEventAt: new Date(NOW - 60_000).toISOString(),
				errStreak: 3,
			},
		],
		{ now: NOW },
	);
	assert.equal(merged[0].live?.errStreak, 3, "the merge does carry errStreak (premise)");
	assert.equal(errStreakHighWaterMark(merged[0], winCtx("dead")), false, "dead owner -> no mark");
	assert.equal(errStreakHighWaterMark(merged[0], winCtx("live")), true, "verified owner -> mark");
	const board = renderBoard(merged as never, { nowMs: NOW, collapse: false });
	assert.match(board, /steward/, "the row stays (--full expansion)");
});

/* ------------------------------------------------------------------ */
/* fiveStateOf / --status filter same-gate                             */
/* ------------------------------------------------------------------ */

const { fiveStateOf } = await import("../domain/board/board-render.ts");
const { applyBoardFilter } = await import("../domain/board-filter.ts");

test("fiveStateOf: stale-owner errStreak rows are not anomalous; verified ones are", () => {
	fx = livenessFixture();
	const r = { label: "steward", sessionId: "steward", project: "p", status: "reported" as const, lastAt: "t", live: { errStreak: 3 } };
	assert.equal(fiveStateOf(r, winCtx("dead")), "已结束", "dead owner -> not anomalous");
	assert.equal(fiveStateOf(r, winCtx("live")), "异常", "verified owner -> anomalous");
});

test("fiveStateOf: no second arg keeps the old behavior (zero regression at legacy call sites)", () => {
	const r = { label: "steward", sessionId: "steward", project: "p", status: "reported" as const, lastAt: "t", live: { errStreak: 3 } };
	assert.equal(fiveStateOf(r), "异常");
});

test("orphan-snapshot special case stays retired (no anomaly branch)", () => {
	const r = { label: "ghost", project: "p", status: "orphan-snapshot" as const, lastAt: "t" };
	assert.equal(fiveStateOf(r), "已结束");
});

test("applyBoardFilter status=anomaly: dead-owner rows filtered out, verified rows kept", () => {
	fx = livenessFixture();
	const stale = { label: "steward", sessionId: "steward", project: "p", status: "reported" as const, lastAt: "t", live: { errStreak: 3 } };
	const live = { label: "api-1", sessionId: "api-1", project: "p", status: "reported" as const, lastAt: "t", live: { errStreak: 2 } };
	fx.dead("steward");
	fx.alive("api-1");
	// mixed fixture: build the ctx directly (winCtx("live") would re-declare steward)
	const hit = applyBoardFilter([stale, live], { status: "异常" }, { anomalyWindows: { windowIdBySessionId: new Map(), aliveWindowIds: new Set(), stateRoot: fx.stateRoot, procRoot: fx.procRoot } });
	assert.deepEqual(hit.rows.map((r) => r.label), ["api-1"], "only verified-anomaly rows pass");
	assert.equal(hit.total, 2, "total counts pre-filter rows");
});

test("acceptance recap: no context = conservative (mark + filter unchanged)", () => {
	const r = row({ live: { errStreak: 3 } });
	assert.match(renderBoard([r], { nowMs: NOW, anomalyWindows: undefined }), /⚠异常/);
	assert.equal(errStreakHighWaterMark(r, undefined), true);
	const reported = { label: "steward", project: "p", status: "reported" as const, lastAt: "t", live: { errStreak: 3 } };
	assert.equal(applyBoardFilter([reported], { status: "异常" }, { anomalyWindows: undefined }).rows.length, 1);
});
