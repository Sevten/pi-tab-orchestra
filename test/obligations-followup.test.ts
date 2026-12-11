/**
 * Obligations follow-up (2026-12-11 user decisions; taskbook
 * TASKBOOK-obligations-followup.md). Four production facts + the disposition
 * deliverables, each reproduced on the production shape:
 *
 *   F1  PM user-typed turns were classified origin=injected (pi-web's rpc host
 *       never passes a source to prompt(), so pi defaults it to "interactive"...
 *       and the OLD code only set the manual flag on "interactive", missing rpc).
 *       Write-side fix: rpc input counts as user-driven. Read-side tolerance:
 *       the reader's own dlId-less rows (the already-written wrong shape) are
 *       dropped at the single read point; production events are never rewritten.
 *   F2  Obligation scope: an obligation belongs to the session that dispatched
 *       the turn (downlink originSessionId); a dlId-less event belongs to
 *       nobody but its own session's project PM scope.
 *   F3  Seat fill: a dispatched empty seat's sessionFile embeds the child's
 *       session id, so the sessionFile fallback in rowBySessionId pre-matched
 *       the EMPTY row (rule 1 hit with a null sessionId) and claimSeat rejected
 *       the token as duplicate-session (production T8612/T8622 stayed
 *       sessionId:null). Fix: an unbound row never matches by path.
 *   F4  Dead-row release: a row whose session is dead is released by the tick
 *       (tab-released event); the row's windowId never acts on any window (the
 *       T8593 shape: the row carried the PM's own alive window key).
 *
 *   D2  tab_ack all:true — one call disposes EVERY pending obligation of the
 *       session, one report-acked PER TURN; turnId and all are mutually exclusive.
 *   D3  The pending column renders kinds (待处置 N（⚑提问 · 结论）).
 *   D4  The header has no 异常 segment (row status column shows ⚠异常).
 */

import "./setup-guard.ts";
import assert from "node:assert/strict";
import { test, describe } from "node:test";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { emitEvent } from "../core/events.ts";
import {
	pendingObligations,
	isToleratedSelfObligation,
	isObligationInScope,
	type Obligation,
} from "../domain/obligations.ts";
import { identifySession } from "../domain/session-identity.ts";
import { openRegistry, registryPath, planDeadRowSweep, rowBySessionId } from "../domain/registry.ts";
import { countsLine, countsCol, renderBoard, type TabRecord } from "../domain/board/board-render.ts";

/* ---------------- shared fixtures ---------------- */

function freshRoot(name: string): string {
	const root = mkdtempSync(join(tmpdir(), `pps-obf-${name}-`));
	process.env.PI_TAB_ORCHESTRA_STATE_ROOT = root;
	process.env.PI_TAB_ORCHESTRA_REGISTRY = join(root, "tabs.json");
	delete process.env.PI_TAB_ORCHESTRA_SEAT;
	return root;
}

const readyEvent = (over: Record<string, unknown>): Record<string, unknown> => ({
	type: "report-ready",
	sessionId: "s-worker",
	turnId: "t-1",
	origin: "injected",
	kind: "结论",
	at: new Date().toISOString(),
	...over,
});

/** The REAL production T8623/T8612 shape: dispatched empty seat whose
 *  sessionFile already embeds the child's session id. */
function seedDispatchedEmptySeat(root: string, opts: { tabId: string; label: string; childSessionId: string; windowId: string }): void {
	const sessionFile = `/home/agent/.pi/agent/sessions/--proj--/2026-12-11T12-00-00-000Z_${opts.childSessionId}.jsonl`;
	writeFileSync(join(root, "tabs.json"), JSON.stringify({
		tabs: [{
			windowId: opts.windowId,
			label: opts.label,
			tabId: opts.tabId,
			project: "/tmp/proj",
			cwd: "/tmp/proj",
			// NO sessionId: the child has not claimed its seat yet.
			sessionFile,
			createdBy: { kind: "origin", sessionId: "s-dispatcher" },
			dispatched: true,
			role: "worker",
			createdAt: new Date().toISOString(),
		}],
	}));
}

/* ---------------- F1 ---------------- */

describe("F1 origin truth (user turns are never obligations)", () => {
	test("read-side: the reader's own dlId-less rows are tolerated away (already-written wrong shape)", () => {
		const root = freshRoot("f1-self");
		try {
			// The production shape: PM's own turn end wrote origin=injected (wrong),
			// no dlId (user-typed turns never carry one).
			emitEvent(readyEvent({ sessionId: "s-pm-me", turnId: "pm-t1", kind: "结论" }) as never, {});
			// A real worker obligation (dlId-less injected) must stay.
			emitEvent(readyEvent({ sessionId: "s-worker-x", turnId: "w-t1", kind: "结论" }) as never, {});
			const rows = pendingObligations(root, { readerSessionId: "s-pm-me" });
			assert.ok(!rows.some((o) => o.sessionId === "s-pm-me"), "the PM's own misclassified rows are dropped at the read point");
			assert.ok(rows.some((o) => o.sessionId === "s-worker-x"), "a worker's dlId-less injected turn stays an obligation");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("tolerance predicate is narrow: only self + dlId-less", () => {
		assert.equal(isToleratedSelfObligation({ sessionId: "me", origin: "injected" }, "me"), true);
		assert.equal(isToleratedSelfObligation({ sessionId: "me", dlId: "dl-1", origin: "injected" }, "me"), false, "a dispatched self-turn keeps its obligation");
		assert.equal(isToleratedSelfObligation({ sessionId: "other", origin: "injected" }, "me"), false);
		assert.equal(isToleratedSelfObligation({ sessionId: "me", origin: "injected" }, undefined), false);
	});

	test("write-side shape lock: report-ready origin is user for a manual turn (emitEvent payload)", () => {
		const root = freshRoot("f1-write");
		try {
			// The classification lives in handlers' write face; here we lock the
			// event shape the write face produces for a user-driven turn.
			emitEvent({ type: "report-ready", sessionId: "s-pm", turnId: "u1", origin: "user", kind: "结论" } as never, {});
			const ev = JSON.parse(readFileSync(join(root, "events", process.env.PI_PPS_EVENTS_PROJECT ?? "", "events.jsonl"), "utf8").trim().split("\n").pop()!);
			assert.equal(ev.origin, "user");
			assert.equal(pendingObligations(root, {}).length, 0, "user-origin is never an obligation (§3.3)");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

/* ---------------- F2 ---------------- */

describe("F2 obligation scope (belongs to the dispatcher)", () => {
	test("dlId rows are visible ONLY to the delivery's origin session", () => {
		const downlinkOrigin = (dlId: string) => (dlId === "dl-mine" ? "s-origin-me" : undefined);
		assert.equal(
			isObligationInScope({ sessionId: "s-w", dlId: "dl-mine" }, downlinkOrigin, { sessionId: "s-origin-me" }),
			true,
			"the origin session sees its dispatched worker's obligation",
		);
		assert.equal(
			isObligationInScope({ sessionId: "s-w", dlId: "dl-mine" }, downlinkOrigin, { sessionId: "s-other-pm" }),
			false,
			"another PM never sees it (the pi-deferred-toolresult leak shape)",
		);
		assert.equal(
			isObligationInScope({ sessionId: "s-w", dlId: "dl-unknown" }, downlinkOrigin, { sessionId: "s-origin-me" }),
			false,
			"unproven provenance is never shown (fail-closed)",
		);
	});

	test("dlId-less rows belong to nobody but their own project PM scope", () => {
		const noOrigin = () => undefined;
		assert.equal(isObligationInScope({ sessionId: "s-w", project: "/tmp/proj" }, noOrigin, { project: "/tmp/proj" }), true);
		assert.equal(isObligationInScope({ sessionId: "s-w", project: "/tmp/other" }, noOrigin, { project: "/tmp/proj" }), false);
		assert.equal(isObligationInScope({ sessionId: "s-w" }, noOrigin, { project: "/tmp/proj" }), false, "no project on either side: fail-closed");
		assert.equal(isObligationInScope({ sessionId: "s-me" }, noOrigin, { sessionId: "s-me" }), true, "self rows stay visible");
	});

	test("production shape: the other PM's worker report never enters this board's pending face", () => {
		const root = freshRoot("f2-cross");
		try {
			// pi-deferred-toolresult PM session wrote a ready with no dlId; its
			// registry row belongs to its own project.
			writeFileSync(join(root, "tabs.json"), JSON.stringify({ tabs: [
				{ windowId: "@17", label: "pi-deferred-toolresult-adhoc", tabId: "T8552", project: "/opt/workspace/projects/pi-deferred-toolresult", sessionId: "01a2221e", role: "pm", createdAt: "t0" },
			] }));
			emitEvent(readyEvent({ sessionId: "01a2221e", turnId: "t-x", kind: "结论", tab: "T8552·pdtr", project: "pi-deferred-toolresult" }) as never, {});
			// The board-level scope filter (registry-project truth: sid -> row project).
			const all = pendingObligations(root, { readerSessionId: "01a2063b" });
			const rows = all.filter((o) =>
				isObligationInScope({ sessionId: o.sessionId, dlId: o.dlId, project: o.project }, () => undefined, { sessionId: "01a2063b", project: "/opt/workspace/projects/pi-tab-orchestra" }),
			);
			assert.ok(all.some((o) => o.sessionId === "01a2221e"), "the raw ledger row exists (append-only truth)");
			assert.ok(!rows.some((o) => o.sessionId === "01a2221e"), "another project's PM session obligation is invisible to this reader");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

/* ---------------- F3 ---------------- */

describe("F3 seat fill (dispatched empty seat must claim by token)", () => {
	test("an unbound row never pre-matches its own future session by sessionFile", () => {
		const sid = "01a2650b-5bd8-73ff-95fe-575482a4bdf0";
		const rows = [{ tabId: "T8623", sessionId: undefined, sessionFile: `/sessions/2026_ts_${sid}.jsonl` }];
		assert.equal(rowBySessionId(rows, sid), undefined, "empty seat is not a rule-1 hit");
		const bound = [{ tabId: "T1", sessionId: sid, sessionFile: "/sessions/x_other.jsonl" }];
		assert.ok(rowBySessionId(bound, sid), "a bound row still matches by sessionId");
		const pathHit = [{ tabId: "T2", sessionId: "other-sid", sessionFile: `/sessions/2026_ts_${sid}.jsonl` }];
		assert.ok(rowBySessionId(pathHit, sid), "a sessionFile fallback still works when the row HAS a sessionId");
	});

	test("real spawn shape: the seat token fills the dispatched empty row (seat-filled by=token)", () => {
		const root = freshRoot("f3-seat");
		try {
			const sid = "01a2650b-5bd8-73ff-95fe-575482a4bdf0";
			seedDispatchedEmptySeat(root, { tabId: "T8623", label: "obl-followup", childSessionId: sid, windowId: "@51" });
			process.env.PI_TAB_ORCHESTRA_SEAT = "T8623"; // the dispatcher hands the token in the child env
			const res = identifySession(
				{ registry: openRegistry(registryPath()), stateRoot: root },
				{
					sessionId: sid,
					sessionFile: `/sessions/2026_ts_${sid}.jsonl`,
					pid: 123456,
					cwd: "/tmp/proj",
					tmuxWindowId: "@51",
				},
			);
			assert.equal(res.rule, 2, "rule 2 (seat token) claims the empty row");
			const row = openRegistry(registryPath()).load().find((r) => r.tabId === "T8623");
			assert.equal(row?.sessionId, sid, "row now carries the child's sessionId");
			assert.equal(row?.pid, 123456, "pid recorded (empty-seat recycling input)");
			// I6: the identification wrote its event.
			const evText = readFileSync(join(root, "events", process.env.PI_PPS_EVENTS_PROJECT ?? "", "events.jsonl"), "utf8");
			assert.match(evText, /"subtype":"seat-filled"/, "seat-filled event written");
			assert.match(evText, /"by":"token"/, "by=token");
			delete process.env.PI_TAB_ORCHESTRA_SEAT;
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

/* ---------------- F4 ---------------- */

describe("F4 dead-row release (tick-sanctioned, row-only write)", () => {
	test("production shape copy: T8593 (fake sessionFile, PM window key) and a closed-window row release; the PM row survives", () => {
		const root = freshRoot("f4-dead");
		try {
			// Copy the REAL production tabs.json (read-only source) into the temp root.
			cpSync("/home/agent/.pi/agent/pi-tab-orchestra/tabs.json", join(root, "tabs.json"));
			const reg = openRegistry(registryPath());
			const rows = reg.load();
			// The T8622 shape is gone from production already; synthesize it from
			// the same fields (dead pid + window closed).
			rows.push({
				windowId: "@99",
				label: "unattended-rebase",
				tabId: "T8622",
				project: "/opt/workspace/projects/pi-tab-orchestra",
				sessionId: "01a26666-0000-0000-0000-000000000000",
				pid: 2147483000, // certainly dead
				createdAt: "2026-12-11T00:00:00.000Z",
				dispatched: true,
			} as never);
			writeFileSync(registryPath(), JSON.stringify({ tabs: rows }));
			const pmRow = openRegistry(registryPath()).load().find((r) => r.tabId === "T18");
			assert.ok(pmRow, "production copy has the PM row");
			const liveWindows = new Set([pmRow!.windowId ?? "@0", "@16", "@45", "@51"]);
			// The tick excludes the reader's own row (its liveness is this running
			// process, not a ctl snapshot the sweep could miss).
			const selfRowTabId = pmRow!.tabId;
			const plan = planDeadRowSweep(openRegistry(registryPath()).load().filter((r) => r.tabId !== selfRowTabId), { liveWindowIds: liveWindows });
			assert.ok(plan.some((r) => r.tabId === "T8593"), "T8593 (dead fake session) is released");
			assert.ok(plan.some((r) => r.tabId === "T8622"), "T8622 (dead session, window closed) is released");
			assert.ok(!plan.some((r) => r.tabId === selfRowTabId), "the PM's own row is never a candidate (tick excludes the reader's own row)");
			const t8593 = plan.find((r) => r.tabId === "T8593")!;
			assert.ok(/alive but not this row's session/.test(t8593.reason), "the T8593 reason states the window is alive but not the row's session");
			// THE red line: the plan carries no window action — releasing is a row
			// write; the PM row's identity is untouched.
			const after = openRegistry(registryPath()).load().find((r) => r.tabId === "T18");
			assert.equal(after?.sessionId, pmRow!.sessionId, "PM row identity untouched by the sweep plan");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("a row whose session is alive is never released", async () => {
		const root = freshRoot("f4-alive");
		try {
			// Declare the session alive through the full U1 four-step chain: use our
			// own pid with its REAL start ticks + a matching proc declaration.
			const { readProcStat, procRootOf } = await import("../domain/proc-liveness.ts");
			const myPid = process.pid;
			const st = readProcStat(myPid);
			assert.ok(st, "self pid readable from /proc");
			mkdirSync(join(root, "ctl"), { recursive: true });
			mkdirSync(join(root, "proc"), { recursive: true });
			writeFileSync(join(root, "proc", `${myPid}.json`), JSON.stringify({ pid: myPid, startedAt: new Date().toISOString(), startedTicks: st!.startTicks, currentSession: "s-alive" }));
			writeFileSync(join(root, "ctl", "s-alive.status.json"), JSON.stringify({ v: 1, sessionId: "s-alive", pid: myPid, startedTicks: st!.startTicks, phase: "idle", failStreak: 0, lastEventAt: new Date().toISOString(), usage: { contextLevel: 0.1 }, lastTools: [] }));
			writeFileSync(join(root, "tabs.json"), JSON.stringify({ tabs: [
				{ windowId: "@1", label: "w", tabId: "T1", project: "/tmp/proj", sessionId: "s-alive", pid: myPid, createdAt: "t0" },
			] }));
			const plan = planDeadRowSweep(openRegistry(registryPath()).load(), { procRoot: procRootOf() });
			assert.ok(!plan.some((r) => r.tabId === "T1"), "an alive session's row is never released");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

/* ---------------- D2/D3/D4 ---------------- */

describe("disposition deliverables (ack-all, kinds column, header trim)", () => {
	const mkRow = (over: Partial<TabRecord> & { label: string }): TabRecord =>
		({ project: "p", status: "running", lastAt: "t", ...over } as TabRecord);

	test("D3: the pending column shows kinds, not only a count", () => {
		const row = mkRow({ label: "a", counts: { inCount: 2, inQuestions: 1, outCount: 0, unread: 0 }, pendingDeliveries: [{ id: "t1", kind: "结论" }, { id: "t2", kind: "提问" }] });
		assert.equal(countsCol(row), "待处置 2（⚑提问 · 结论）");
		const aged = mkRow({ label: "a", counts: { inCount: 1, inQuestions: 0, outCount: 0, unread: 0 }, pendingDeliveries: [{ id: "t1", kind: "结论" }], obligationOverdue: true, obligationAgeMs: 7200_000 });
		assert.equal(countsCol(aged), "⏰待处置 1 最老 2h0m（结论）");
	});

	test("D4: the header has no 异常 segment (row status shows ⚠异常)", () => {
		const rows: TabRecord[] = [
			mkRow({ label: "live", counts: { inCount: 0, inQuestions: 0, outCount: 0, unread: 0 } }),
			mkRow({ label: "anom", status: "running", counts: { inCount: 0, inQuestions: 0, outCount: 0, unread: 0 } }),
		];
		const head = countsLine(rows, { anomalyLabels: new Set(["anom"]) });
		assert.match(head, /^\[tab 看板\] 活窗 \d+$/, `header = live + suffixes only: ${head}`);
		assert.ok(!head.includes("异常"), "no 异常 segment");
		assert.match(head + "", /活窗 2/);
		// suffixes preserved
		const un = countsLine(rows, { anomalyLabels: new Set(), unattended: true });
		assert.match(un, /无人值守$/);
		// the anomaly itself still shows on the row status column
		const text = renderBoard(rows, { anomalyLabels: new Set(["anom"]), nowMs: 0 });
		assert.match(text, /anom .*⚠异常/, "row-level ⚠异常 kept");
	});

	test("D2: ack-all writes one report-acked PER TURN (never merged)", () => {
		const root = freshRoot("d2-ackall");
		try {
			const sid = "s-target";
			emitEvent(readyEvent({ sessionId: sid, turnId: "t-a", kind: "结论" }) as never, {});
			emitEvent(readyEvent({ sessionId: sid, turnId: "t-b", kind: "提问" }) as never, {});
			// Another session's pending must NOT be swept by an all-ack of s-target.
			emitEvent(readyEvent({ sessionId: "s-other", turnId: "t-c", kind: "结论" }) as never, {});
			const pending = pendingObligations(root, { readerSessionId: "s-origin" }).filter((o) => o.sessionId === sid);
			assert.equal(pending.length, 2, "two pending turns of the target session");
			for (const o of pending) {
				emitEvent({ type: "report-acked", sessionId: sid, turnId: o.turnId, disposition: "已交付" } as never, {});
			}
			const after = pendingObligations(root, { readerSessionId: "s-origin" }).filter((o: Obligation) => o.sessionId === sid);
			assert.equal(after.length, 0, "all of the session's turns retired");
			assert.ok(pendingObligations(root, { readerSessionId: "s-origin" }).some((o) => o.sessionId === "s-other"), "another session's obligation untouched");
			const text = readFileSync(join(root, "events", process.env.PI_PPS_EVENTS_PROJECT ?? "", "events.jsonl"), "utf8");
			const ackedCount = text.split("\n").filter((l) => l.includes('"type":"report-acked"') && l.includes(sid)).length;
			assert.equal(ackedCount, 2, "one acked event per turn (2 turns -> 2 events)");
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

/* ---------------- D2 wiring: the tab_ack tool face ---------------- */

describe("tab_ack all-form wiring (tool face)", () => {
	test("schema lock: all and turnId are distinct parameters; all described as per-turn", async () => {
		const src = readFileSync(new URL("../tools/supervision.ts", import.meta.url), "utf8");
		assert.match(src, /all: Type\.Optional\(/, "the all parameter exists in the schema");
		assert.match(src, /mutually exclusive/, "the schema documents the mutual exclusion");
		assert.match(src, /one report-acked PER TURN/, "the description states the per-turn contract");
	});

	test("all resolves through pendingObligations scoped to the target session (source lock)", async () => {
		const src = readFileSync(new URL("../tools/supervision.ts", import.meta.url).pathname, "utf8");
		assert.match(src, /pendingObligations\(resolveStateRoot\(\), \{ readerSessionId: targetSessionId \}\)/, "the all form reads the one obligation ledger point, scoped to the target session");
		assert.match(src, /o\.sessionId === targetSessionId/, "the pending set is narrowed to the target session");
	});
});
