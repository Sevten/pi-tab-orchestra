/**
 * inject-judge leg 1.6 locks — restore the S1 substantive-change gate
 * (changeKey comparison instead of rendered-vs-baseline-text byte compare).
 *
 * The lesion being locked against: wallclock drift (steps / runtime / context
 * percent columns) used to flip the byte-compare gate and re-push the board on
 * every message. Those columns are excluded from the stable segment set, so
 * wallclock-only drift must judge no-change. User ruling (verbatim): change =
 * substantive change of the board visible to the current project; other-project
 * workers' changes we cannot see do not count; small changes (step count /
 * runtime / context %) do not count.
 */
import "./setup-guard.ts";
import test from "node:test";
import assert from "node:assert/strict";
import type { TabRecord } from "../domain/board/board-render.ts";
import type { OwnershipSummary } from "../domain/reconcile-core.ts";
import { boardChangeSegments, changeKeyHash, diffChangeSegments } from "../domain/board/board-render.ts";
import { judgeBoardInject, type BoardBaseline } from "../domain/board/inject-judge.ts";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const homeProject = "/opt/workspace/projects/pi-tab-orchestra";
// Test registry file for slim foreign-PM-row identification (isPmRoleRow reads it
// via boardChangeSegments opts.registryPath): one unreleased pm row with a sessionId.
const REG = {
	tabs: [{ windowId: "%9", label: "12·foreign-pm", project: "/opt/workspace/projects/other", sessionId: "s-pm", role: "pm", createdAt: new Date().toISOString() }],
};
// isPmRoleRow reads via PI_TAB_ORCHESTRA_REGISTRY (test isolation path); set once
// per process so both frames see the same registry.
const regPath = (): string => {
	const g = globalThis as { __regPath16?: string };
	if (!g.__regPath16) {
		const dir = mkdtempSync(join(tmpdir(), "reg16-"));
		writeFileSync(join(dir, "tabs.json"), JSON.stringify(REG));
		g.__regPath16 = join(dir, "tabs.json");
		process.env.PI_TAB_ORCHESTRA_REGISTRY = g.__regPath16;
		// Declare test env (this file may run standalone with plain `node --test`),
		// otherwise isPmRoleRow refuses to read the registry in test env.
		process.env.PI_PPS_TEST = "1";
	}
	return g.__regPath16;
};
const segOpts = { homeProject, registryPath: regPath() };

const row = (over: Partial<TabRecord>): TabRecord => ({
	label: "worker-1",
	project: homeProject,
	status: "running",
	lastAt: new Date().toISOString(),
	...over,
});

const ownership = (labels: string[]): OwnershipSummary => ({
	available: true,
	window: labels.length,
	fresh: labels.length,
	unknown: 0,
	orphaned: 0,
	orphanLabels: [],
	windowLabels: labels,
	unknownLabels: [],
	deadInferred: 0,
});

const inject = (rendered: string, changeKey: string, last: BoardBaseline | undefined, over: Partial<typeof flags> = {}) =>
	judgeBoardInject({ rendered, changeKey, last, flags: { ...flags, ...over } });

const flags = { sameTurnPushed: false, postCompact: false, evidence: false };

const baselineOf = (segs: ReturnType<typeof boardChangeSegments>, changeKey: string): BoardBaseline => ({
	text: "whatever was rendered last",
	changeKey,
	segs,
	at: new Date().toISOString(),
});

/** Judge against a baseline built from the previous frame's segments (caller-side I2 flow). */
const judge = (prevSegs: ReturnType<typeof boardChangeSegments>, records: TabRecord[], own?: OwnershipSummary, opts: { homeProject?: string; registryPath?: string } = { homeProject }) => {
	const nextSegs = boardChangeSegments(records, own, opts);
	const verdict = judgeBoardInject({
		rendered: "current frame text",
		changeKey: changeKeyHash(nextSegs),
		last: baselineOf(prevSegs, changeKeyHash(prevSegs)),
		flags,
	});
	return { verdict, nextSegs, diff: diffChangeSegments(prevSegs, nextSegs) };
};

test("lock 1: wallclock-only drift (steps/runtime/context%) → no-change, no injection", () => {
	const prev = boardChangeSegments(
		[row({ label: "worker-1", status: "running" })],
		ownership(["worker-1"]),
		{ homeProject },
	);
	// Same stable columns; only the wallclock-derived fields moved.
	const drifted = boardChangeSegments(
		[
			row({
				label: "worker-1",
				status: "running",
				live: { phase: "running", turns: 42, segmentTurns: 41, ctxPercent: 0.83, startedAt: new Date(Date.now() - 3600_000).toISOString() },
			}),
		],
		ownership(["worker-1"]),
		{ homeProject },
	);
	assert.equal(changeKeyHash(prev), changeKeyHash(drifted), "stable segments ignore wallclock columns");
	const verdict = judgeBoardInject({
		rendered: "rendered text differs only in wallclock columns",
		changeKey: changeKeyHash(drifted),
		last: baselineOf(prev, changeKeyHash(prev)),
		flags,
	});
	assert.equal(verdict.inject, false);
	assert.equal(verdict.reason, "no-change");
});

test("lock 2: stable column change (pending count rises) → changed with segment diff", () => {
	const own = ownership(["worker-1"]);
	const prev = boardChangeSegments([row({ label: "worker-1" })], own, { homeProject });
	const next = boardChangeSegments([row({ label: "worker-1", counts: { inCount: 2, unread: 0, inQuestions: 0, outCount: 0 } })], own, { homeProject });
	const verdict = judgeBoardInject({
		rendered: "rendered text",
		changeKey: changeKeyHash(next),
		last: baselineOf(prev, changeKeyHash(prev)),
		flags,
	});
	assert.equal(verdict.inject, true);
	assert.equal(verdict.reason, "changed");
	const diff = diffChangeSegments(prev, next);
	assert.ok(diff.some((s) => s.startsWith("+row:worker-1|")), `diff lists the changed row segment: ${diff.join(",")}`);
});

test("lock 2b: stable column change (new row) → changed, diff adds the row segment", () => {
	const own = ownership(["worker-1", "worker-2"]);
	const prev = boardChangeSegments([row({ label: "worker-1" })], own, { homeProject });
	const next = boardChangeSegments([row({ label: "worker-1" }), row({ label: "worker-2" })], own, { homeProject });
	const verdict = judgeBoardInject({
		rendered: "rendered text",
		changeKey: changeKeyHash(next),
		last: baselineOf(prev, changeKeyHash(prev)),
		flags,
	});
	assert.equal(verdict.inject, true);
	assert.equal(verdict.reason, "changed");
	assert.deepEqual(diffChangeSegments(prev, next), [`+row:worker-2|回合内|0|`, "+live:2", "-live:1"]);
});

test("lock 3: foreign-PM-row status unchanged → no-change (slim-row rule preserved)", () => {
	// Foreign PM row (different project) with only label|status in the key;
	// its work columns change but status stays → key must not flip.
	const foreign = (over: Partial<TabRecord>): TabRecord =>
		row({ label: "12·foreign-pm", project: "/opt/workspace/projects/other", status: "reported", ...over });
	const prev = boardChangeSegments(
		[row({ label: "worker-1" }), foreign({ sessionId: "s-pm", counts: { inCount: 3, unread: 2, inQuestions: 1, outCount: 5 }, lastDeliverSummary: "before text" })],
		ownership(["worker-1"]),
		segOpts,
	);
	const changedFrame = [
		row({ label: "worker-1" }),
		foreign({ sessionId: "s-pm", counts: { inCount: 5, unread: 4, inQuestions: 2, outCount: 9 }, lastDeliverSummary: "changed deliver text" }),
	];
	const next = boardChangeSegments(changedFrame, ownership(["worker-1"]), segOpts);
	assert.equal(changeKeyHash(prev), changeKeyHash(next), "slim foreign-PM row: work columns are not a change source");
	const { verdict } = judge(prev, changedFrame, ownership(["worker-1"]), segOpts);
	assert.equal(verdict.inject, false);
	assert.equal(verdict.reason, "no-change");
});

test("lock 3b: foreign-PM-row status changes → changed", () => {
	const foreign = (status: TabRecord["status"]): TabRecord =>
		row({ label: "12·foreign-pm", project: "/opt/workspace/projects/other", sessionId: "s-pm", status });
	const prev = boardChangeSegments([row({ label: "worker-1" }), foreign("reported")], ownership(["worker-1"]), segOpts);
	const changedFrame = [row({ label: "worker-1" }), foreign("running")];
	const next = boardChangeSegments(changedFrame, ownership(["worker-1"]), segOpts);
	const { verdict, diff } = judge(prev, changedFrame, ownership(["worker-1"]));
	assert.equal(verdict.inject, true);
	assert.equal(verdict.reason, "changed");
	assert.ok(diff.some((s) => s.includes("12·foreign-pm")), `diff names the foreign row: ${diff.join(",")}`);
});

test("lock 4: unchanged semantics — same-turn / evidence / blank / first-sight / post-compact", () => {
	const segs = boardChangeSegments([row({ label: "worker-1" })], ownership(["worker-1"]), { homeProject });
	const key = changeKeyHash(segs);
	const last = baselineOf(segs, key);
	// same-turn blocks even on change
	assert.deepEqual(inject("text A", key, last, { sameTurnPushed: true }), { inject: false, reason: "same-turn" });
	// evidence injects exempt, even with identical changeKey
	assert.deepEqual(inject("text B", key, last, { evidence: true }), { inject: true, reason: "evidence" });
	// blank board → no injection
	assert.deepEqual(inject("  ", key, last), { inject: false, reason: "blank" });
	// first sight → inject
	assert.deepEqual(inject("text C", key, undefined), { inject: true, reason: "first-sight" });
	// post-compact → inject despite matching changeKey
	assert.deepEqual(inject("text C", key, last, { postCompact: true }), { inject: true, reason: "post-compact" });
	// identical changeKey → no-change even though rendered text differs (wallclock columns)
	assert.deepEqual(inject("text C differs in wallclock cols only", key, last), { inject: false, reason: "no-change" });
	// changed changeKey → inject
	const segs2 = boardChangeSegments([row({ label: "worker-1", status: "reported" })], ownership(["worker-1"]), { homeProject });
	assert.notEqual(key, changeKeyHash(segs2));
	assert.deepEqual(inject("text D", changeKeyHash(segs2), last).reason, "changed");
});
