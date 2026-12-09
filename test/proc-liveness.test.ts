/**
 * proc-liveness unit tests (U1 of DESIGN-DELIVERY-LOOP §4).
 *
 * Coverage map (taskbook acceptance):
 *  - four-step primitive: alive / missing snapshot / dead pid / zombie /
 *    pid reused with different start ticks / currentSession mismatch
 *  - lock-before-declare: refused claim -> zero files written
 *  - bystander: live holder -> refused + zero files + warning copy;
 *    dead holder -> takeover
 *  - GC plan: live never / dead yes / reused-pid yes
 *
 * /proc is never touched: every test injects a synthetic procRoot shaped like
 * the kernel table (proc/<pid>/stat with field-3 state and field-22 ticks).
 */
import "./setup-guard.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	isSessionAlive,
	readProcStat,
	procAlive,
	writeProcDeclare,
	readProcDeclare,
	removeProcDeclare,
	claimSessionLock,
	releaseSessionLock,
	sessionLockStealable,
	sessionHeldByLiveProcess,
	sessionLockHolderPid,
	bystanderWarning,
	type ProcDeclare,
} from "../domain/proc-liveness.ts";
import { planSnapshotGc } from "../domain/reconcile-core.ts";

let root = "";
const newRoot = (): string => {
	root = mkdtempSync(join(tmpdir(), "pps-u1-"));
	mkdirSync(join(root, "ctl"), { recursive: true });
	mkdirSync(join(root, "session-locks"), { recursive: true });
	return root;
};

/** Synthetic /proc: stat = "(pid) state ... starttime" (comm padded, field 22). */
function fakeProc(procRoot: string, pid: number, opts?: { state?: string; startTicks?: string }): void {
	const dir = join(procRoot, String(pid));
	mkdirSync(dir, { recursive: true });
	const state = opts?.state ?? "S";
	const ticks = opts?.startTicks ?? ALIVE_TICKS;
	// comm with spaces and parens to exercise the last-")" split; after comm:
	// token 0 = state (field 3), token 19 = starttime (field 22).
	const comm = `(pi (worker) test)`;
	const dummies = Array.from({ length: 18 }, (_, i) => String(100 + i));
	writeFileSync(join(dir, "stat"), `${pid} ${comm} ${state} ${dummies.join(" ")} ${ticks}\n`);
}

const ALIVE_TICKS = "7777";

function declareAlive(sessionId: string, pid: number, stateRoot: string, opts?: { ticks?: string; currentSession?: string }): void {
	writeFileSync(join(stateRoot, "ctl", `${sessionId}.status.json`), JSON.stringify({ v: 1, sessionId, pid, startedTicks: opts?.ticks ?? ALIVE_TICKS }, null, "\t"));
	const d: ProcDeclare = { pid, startedAt: "2026-12-09T00:00:00.000Z", startedTicks: opts?.ticks ?? ALIVE_TICKS, currentSession: opts?.currentSession ?? sessionId };
	writeProcDeclare(d, stateRoot);
}

/* ------------------------------------------------------------------ */
/* proc parsing                                                        */
/* ------------------------------------------------------------------ */

test("readProcStat splits on the last ) and returns state + field-22 ticks", () => {
	newRoot();
	const procRoot = join(root, "proc");
	fakeProc(procRoot, 4242, { startTicks: "999" });
	const st = readProcStat(4242, procRoot);
	assert.ok(st);
	assert.equal(st.state, "S");
	assert.equal(st.startTicks, "999");
	assert.equal(readProcStat(999999, procRoot), undefined, "absent pid = no fact");
	assert.equal(procAlive(999999, procRoot), false);
	assert.equal(procAlive(4242, procRoot), true);
});

test("procAlive: zombie is not alive", () => {
	newRoot();
	const procRoot = join(root, "proc");
	fakeProc(procRoot, 500, { state: "Z" });
	assert.equal(procAlive(500, procRoot), false);
});

/* ------------------------------------------------------------------ */
/* four-step primitive                                                 */
/* ------------------------------------------------------------------ */

test("primitive alive: all four steps true -> { alive: true, pid }", () => {
	newRoot();
	const procRoot = join(root, "proc");
	fakeProc(procRoot, 101);
	declareAlive("sid-alive", 101, root);
	const r = isSessionAlive("sid-alive", root, { procRoot });
	assert.equal(r.alive, true);
	if (r.alive) assert.equal(r.pid, 101);
});

test("primitive dead: missing snapshot", () => {
	newRoot();
	const r = isSessionAlive("sid-none", root, { procRoot: join(root, "proc") });
	assert.equal(r.alive, false);
	assert.match(r.reason, /no status snapshot/);
});

test("primitive dead: snapshot lacks pid/startedTicks declaration", () => {
	newRoot();
	writeFileSync(join(root, "ctl", "sid-old.status.json"), JSON.stringify({ v: 1, sessionId: "sid-old" }));
	const r = isSessionAlive("sid-old", root, { procRoot: join(root, "proc") });
	assert.equal(r.alive, false);
	assert.match(r.reason, /lacks pid\/startedTicks/);
});

test("primitive dead: pid gone from the process table", () => {
	newRoot();
	declareAlive("sid-gone", 31337, root);
	const r = isSessionAlive("sid-gone", root, { procRoot: join(root, "proc") });
	assert.equal(r.alive, false);
	assert.match(r.reason, /gone from the process table/);
});

test("primitive dead: zombie pid", () => {
	newRoot();
	const procRoot = join(root, "proc");
	fakeProc(procRoot, 55, { state: "Z" });
	declareAlive("sid-zombie", 55, root);
	const r = isSessionAlive("sid-zombie", root, { procRoot });
	assert.equal(r.alive, false);
	assert.match(r.reason, /zombie/);
});

test("primitive dead: pid reused with different start ticks", () => {
	newRoot();
	const procRoot = join(root, "proc");
	fakeProc(procRoot, 66, { startTicks: "888888" }); // reused: different ticks
	declareAlive("sid-reused", 66, root, { ticks: ALIVE_TICKS });
	const r = isSessionAlive("sid-reused", root, { procRoot });
	assert.equal(r.alive, false);
	assert.match(r.reason, /start ticks mismatch/);
});

test("primitive dead: proc declaration missing or rotated (/new)", () => {
	newRoot();
	const procRoot = join(root, "proc");
	fakeProc(procRoot, 77);
	// snapshot declares, but no proc/<pid>.json
	writeFileSync(join(root, "ctl", "sid-nodecl.status.json"), JSON.stringify({ v: 1, sessionId: "sid-nodecl", pid: 77, startedTicks: ALIVE_TICKS }));
	let r = isSessionAlive("sid-nodecl", root, { procRoot });
	assert.equal(r.alive, false);
	assert.match(r.reason, /no proc declaration/);
	// declaration rotated to another session
	declareAlive("sid-current", 77, root, { currentSession: "sid-current" });
	writeFileSync(join(root, "ctl", "sid-rotated.status.json"), JSON.stringify({ v: 1, sessionId: "sid-rotated", pid: 77, startedTicks: ALIVE_TICKS }));
	r = isSessionAlive("sid-rotated", root, { procRoot });
	assert.equal(r.alive, false);
	assert.match(r.reason, /rotated/);
});

test("primitive dead: no session id (cannot verify)", () => {
	newRoot();
	const r = isSessionAlive(undefined, root);
	assert.equal(r.alive, false);
	assert.match(r.reason, /no session id/);
});

test("proc declaration IO: write/read/remove round trip", () => {
	newRoot();
	const d: ProcDeclare = { pid: 42, startedAt: "t0", startedTicks: "1", currentSession: "s" };
	writeProcDeclare(d, root);
	assert.deepEqual(readProcDeclare(42, root), d);
	assert.equal(existsSync(join(root, "proc", "42.json")), true);
	removeProcDeclare(42, root);
	assert.equal(existsSync(join(root, "proc", "42.json")), false);
	assert.equal(readProcDeclare(42, root), undefined);
});

/* ------------------------------------------------------------------ */
/* lock-before-declare + bystander                                     */
/* ------------------------------------------------------------------ */

const io = () => ({
	mkdirRecursive: (dir: string) => mkdirSync(dir, { recursive: true }),
	readFile: (p: string) => (existsSync(p) ? readFileSync(p, "utf8") : undefined),
	statMtimeMs: (p: string) => {
		try { return rmUnused(p); } catch { return undefined; }
	},
	writeExclusive: (p: string, content: string) => {
		try { writeFileSync(p, content, { flag: "wx" }); return true; } catch { return false; }
	},
	unlink: (p: string) => { try { rmSync(p); } catch { /* gone */ } },
});

import { statSync } from "node:fs";
function rmUnused(p: string): number {
	return statSync(p).mtimeMs;
}

test("lock-before-declare: refused claim (live holder) writes zero files", () => {
	newRoot();
	const procRoot = join(root, "proc");
	fakeProc(procRoot, 800); // holder 800 is alive
	// holder's lock (recorded by the holder): pid 800, its own ticks
	writeFileSync(join(root, "session-locks", "sess-L.lock"), `800 ${ALIVE_TICKS} 2026-12-09T00:00:00.000Z\n`);
	const before = new Set(fileSet(root));
	const r = claimSessionLock("sess-L", root, io(), { holderPid: 801, holderTicks: ALIVE_TICKS, procRoot });
	assert.equal(r.ok, false, "live holder -> refused");
	assert.equal(r.holder?.pid, 800, "refusal carries the holder pid");
	assert.deepEqual(new Set(fileSet(root)), before, "refused claim writes ZERO files");
	assert.match(bystanderWarning("sess-L", r.holder ?? {}), /本窗不受管/);
});

test("bystander dead holder -> takeover succeeds", () => {
	newRoot();
	writeFileSync(join(root, "session-locks", "sess-T.lock"), `999999999 ${ALIVE_TICKS} 2026-12-09T00:00:00.000Z\n`);
	const r = claimSessionLock("sess-T", root, io(), { holderPid: process.pid });
	assert.equal(r.ok, true, "dead holder -> takeover is claim logic");
	assert.equal(sessionLockHolderPid("sess-T", root), process.pid);
	releaseSessionLock("sess-T", root, io());
	assert.equal(existsSync(join(root, "session-locks", "sess-T.lock")), false);
});

test("sessionHeldByLiveProcess: live pid true / dead pid false", () => {
	newRoot();
	const procRoot = join(root, "proc");
	fakeProc(procRoot, 900);
	writeFileSync(join(root, "session-locks", "sess-H.lock"), `900 ${ALIVE_TICKS}\n`);
	assert.equal(sessionHeldByLiveProcess("sess-H", root, { procRoot }), true);
	writeFileSync(join(root, "session-locks", "sess-D.lock"), `999999999\n`);
	assert.equal(sessionHeldByLiveProcess("sess-D", root, { procRoot }), false);
});

test("sessionLockStealable: corrupt content stealable; live holder not", () => {
	newRoot();
	assert.equal(sessionLockStealable(undefined, 0, Date.now()), true, "no content = stealable");
	assert.equal(sessionLockStealable("garbage", 1, Date.now()), true, "corrupt = stealable (never deadlock)");
	const procRoot = join(root, "proc");
	fakeProc(procRoot, 910);
	assert.equal(sessionLockStealable(`910 ${ALIVE_TICKS}`, 1, Date.now(), undefined, { procRoot }), false, "live holder = not stealable");
});

/* ------------------------------------------------------------------ */
/* GC plan: one rule                                                   */
/* ------------------------------------------------------------------ */

test("planSnapshotGc: live never / dead yes / reused-pid yes", () => {
	const stateRoot = newRoot();
	const procRoot2 = join(stateRoot, "proc");
	fakeProc(procRoot2, 1001); // live
	declareAlive("sid-live", 1001, stateRoot);
	declareAlive("sid-dead", 1002, stateRoot); // no proc entry -> dead
	fakeProc(procRoot2, 1003, { startTicks: "424242" });
	declareAlive("sid-reused", 1003, stateRoot, { ticks: ALIVE_TICKS }); // ticks mismatch -> dead
	const files = [
		{ name: "sid-live.status.json", sessionId: "sid-live" },
		{ name: "sid-dead.status.json", sessionId: "sid-dead" },
		{ name: "sid-reused.status.json", sessionId: "sid-reused" },
	];
	const plan = planSnapshotGc(files, new Set(), { available: true, stateRoot, procRoot: procRoot2 });
	assert.deepEqual(plan.candidates.map((c) => c.file).sort(), ["sid-dead.status.json", "sid-reused.status.json"]);
	assert.deepEqual(plan.skipped.map((s) => s.file), ["sid-live.status.json"]);
	// ledger member is never a candidate (two GCs, no boundary crossing)
	const plan2 = planSnapshotGc(files, new Set(["sid-dead"]), { available: true, stateRoot, procRoot: procRoot2 });
	assert.deepEqual(plan2.candidates.map((c) => c.file), ["sid-reused.status.json"]);
	// unavailable context -> empty plan (conservative)
	assert.deepEqual(planSnapshotGc(files, new Set(), { available: false }), { candidates: [], skipped: [] });
});

function fileSet(dir: string): string[] {
	const out: string[] = [];
	for (const name of readdirSync(dir)) {
		const p = join(dir, name);
		if (name === "proc") continue;
		out.push(name);
		if (!name.includes(".")) for (const n of readdirSync(p)) out.push(`${name}/${n}`);
	}
	return out;
}
