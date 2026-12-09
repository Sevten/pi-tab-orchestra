/**
 * Snapshot GC unit tests (U1 rewrite): one rule - a snapshot moves to trash
 * iff its (pid, startedTicks) is dead per the four-step check. planSnapshotGc
 * pure planning + gcOrphanSnapshots disk wiring + auto switch.
 */
import "./setup-guard.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, mkdirSync, existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { planSnapshotGc, type SnapshotGcFile, type OwnershipContext } from "../domain/reconcile-core.ts";
import { livenessFixture, type LivenessFixture } from "./u1-fixture.ts";
import {
	gcOrphanSnapshots,
	maybeAutoGcSnapshots,
	snapshotGcAutoEnabled,
	SNAPSHOT_GC_AUTO_ENV_VAR,
} from "../infra/gc-snapshots.ts";

const NOW = "2026-11-09T02:00:00.000Z";
const NOW_MS = Date.parse(NOW);

function snap(name: string, label: string): SnapshotGcFile {
	// snapshot file name = sessionId (mechanical fact)
	return { name, sessionId: name.replace(".status.json", ""), label, mtimeMs: NOW_MS - 10 * 3600 * 1000 };
}

const ctxOf = (fx: LivenessFixture): OwnershipContext => ({ available: true, stateRoot: fx.stateRoot, procRoot: fx.procRoot });

/* --------------------------- sweep reasons (per step) --------------------------- */

// U1 follow-up (2026-12-10): each snapshot-gc event names the EXACT failing step
// and fact - the blanket reason could not tell which step killed live old-code
// windows during the first reload sweep. One test per step locks the wording.
import { deadReasonOf } from "../domain/reconcile-core.ts";
test("sweep reason step=1: snapshot without a pid declaration", () => {
	const fx = livenessFixture();
	writeFileSync(join(fx.stateRoot, "ctl", "s1.status.json"), JSON.stringify({ v: 1, sessionId: "s1", label: "pre-u1" }));
	const p = planSnapshotGc([snap("s1.status.json", "pre-u1")], new Set(), ctxOf(fx));
	assert.equal(p.candidates.length, 1);
	assert.match(p.candidates[0].reason, /step=1 no-pid-declared/);
});

test("sweep reason step=2: pid gone from the process table", () => {
	const fx = livenessFixture();
	fx.dead("s2");
	const p = planSnapshotGc([snap("s2.status.json", "gone")], new Set(), ctxOf(fx));
	assert.equal(p.candidates.length, 1);
	assert.match(p.candidates[0].reason, /step=2 pid-not-in-table/);
});

test("sweep reason step=2 zombie: pid exists but is a zombie", () => {
	const fx = livenessFixture();
	// declare a pid then turn its proc entry into a zombie
	const declare = (sessionId: string, pid: number) => {
		writeFileSync(join(fx.stateRoot, "ctl", `${sessionId}.status.json`), JSON.stringify({ v: 1, sessionId, pid, startedTicks: fx.ticks }));
		writeFileSync(join(fx.procRoot, `${pid}.json`), JSON.stringify({ pid, startedAt: "t0", startedTicks: fx.ticks, currentSession: sessionId }));
	};
	declare("s2z", 77001);
	fx.zombie(77001);
	const p = planSnapshotGc([snap("s2z.status.json", "zomb")], new Set(), ctxOf(fx));
	assert.equal(p.candidates.length, 1);
	assert.match(p.candidates[0].reason, /step=2 zombie/);
});

test("sweep reason step=3: start ticks mismatch names have/want", () => {
	const fx = livenessFixture();
	fx.reused("s3", 77002);
	const p = planSnapshotGc([snap("s3.status.json", "reused")], new Set(), ctxOf(fx));
	assert.equal(p.candidates.length, 1);
	assert.match(p.candidates[0].reason, /step=3 start-ticks-mismatch have=99999999 want=54321/);
});

test("sweep reason step=4: currentSession mismatch names the holding session", () => {
	const fx = livenessFixture();
	// pid alive with ticks matching; the declaration points at another session
	const pid = 77003;
	const dir = join(fx.procRoot, String(pid));
	mkdirSync(dir, { recursive: true });
	const dummies = Array.from({ length: 18 }, (_, i) => String(100 + i));
	writeFileSync(join(dir, "stat"), `${pid} (pi test) S ${dummies.join(" ")} ${fx.ticks}\n`);
	writeFileSync(join(fx.stateRoot, "ctl", "s4.status.json"), JSON.stringify({ v: 1, sessionId: "s4", pid, startedTicks: fx.ticks }));
	writeFileSync(join(fx.procRoot, `${pid}.json`), JSON.stringify({ pid, startedAt: "t0", startedTicks: fx.ticks, currentSession: "other-session" }));
	const p = planSnapshotGc([snap("s4.status.json", "rotated")], new Set(), ctxOf(fx));
	assert.equal(p.candidates.length, 1);
	assert.match(p.candidates[0].reason, /step=4 currentSession-mismatch have=other-se/);
});

test("deadReasonOf: no proc declaration (declaration file missing) is step=1", () => {
	const fx = livenessFixture();
	// snapshot declares a live pid with matching ticks, but proc/<pid>.json is absent
	const pid = 77004;
	const dir = join(fx.procRoot, String(pid));
	mkdirSync(dir, { recursive: true });
	const dummies = Array.from({ length: 18 }, (_, i) => String(100 + i));
	writeFileSync(join(dir, "stat"), `${pid} (pi test) S ${dummies.join(" ")} ${fx.ticks}\n`);
	writeFileSync(join(fx.stateRoot, "ctl", "s5.status.json"), JSON.stringify({ v: 1, sessionId: "s5", pid, startedTicks: fx.ticks }));
	const p = planSnapshotGc([snap("s5.status.json", "undeclared")], new Set(), ctxOf(fx));
	assert.equal(p.candidates.length, 1);
	assert.match(p.candidates[0].reason, /step=1 no-pid-declared/);
});

/* ------------------------------ pure planning ------------------------------ */

test("planSnapshotGc 1: dead-owner snapshots -> candidates; planning is pure (repeatable)", () => {
	const fx = livenessFixture();
	fx.dead("a");
	fx.dead("b");
	const files = [snap("a.status.json", "orphan-1"), snap("b.status.json", "orphan-2")];
	const p1 = planSnapshotGc(files, new Set(), ctxOf(fx));
	assert.deepEqual(p1.candidates.map((c) => c.file), ["a.status.json", "b.status.json"]);
	assert.match(p1.candidates[0].reason, /step=2 pid-not-in-table/, "dead reason names the failing step (U1 follow-up)");
	assert.equal(p1.skipped.length, 0);
	const p2 = planSnapshotGc(files, new Set(), ctxOf(fx));
	assert.deepEqual(p2.candidates.map((c) => c.file), ["a.status.json", "b.status.json"], "pure function: same result on repeat");
});

test("planSnapshotGc 2: live owner never a candidate (by construction); stale-but-alive stays", () => {
	const fx = livenessFixture();
	fx.alive("w");
	const p = planSnapshotGc([snap("w.status.json", "held")], new Set(), ctxOf(fx));
	assert.deepEqual(p.candidates, []);
	assert.match(p.skipped[0].reason, /有主|四步核验通过/);
	const pOld = planSnapshotGc([{ name: "w.status.json", sessionId: "w", label: "held", mtimeMs: NOW_MS - 48 * 3600 * 1000 }], new Set(), ctxOf(fx));
	assert.deepEqual(pOld.candidates, [], "live pid + stale snapshot = alive, stale (freshness is not a criterion)");
	const pU = planSnapshotGc([{ name: "arch.status.json", label: "zzz", mtimeMs: NOW_MS }], new Set(), ctxOf(fx));
	assert.deepEqual(pU.candidates, [], "archaeological snapshot without sessionId is skipped");
	assert.equal(pU.skipped[0].reason, "快照缺 sessionId 字段，跳过");
});

test("planSnapshotGc 3: pid reused with different start ticks -> candidate", () => {
	const fx = livenessFixture();
	fx.reused("r", 777);
	const p = planSnapshotGc([snap("r.status.json", "reused")], new Set(), ctxOf(fx));
	assert.deepEqual(p.candidates.map((c) => c.file), ["r.status.json"]);
});

test("planSnapshotGc 4: ledger member never a candidate (boundary discipline)", () => {
	const fx = livenessFixture();
	fx.dead("r");
	const p = planSnapshotGc([snap("r.status.json", "done-tab")], new Set(["r"]), ctxOf(fx));
	assert.deepEqual(p.candidates, []);
	assert.equal(p.skipped[0].reason, "台账有同名行（归补录十六/十八台账 GC 管，不越界）");
});

test("planSnapshotGc 5: unavailable context -> empty plan; maxAgeMs retired (ignored)", () => {
	const fx = livenessFixture();
	fx.dead("a");
	assert.deepEqual(planSnapshotGc([snap("a.status.json", "x")], new Set(), { available: false }), { candidates: [], skipped: [] });
	const young = planSnapshotGc([snap("a.status.json", "x")], new Set(), ctxOf(fx), { maxAgeMs: 7 * 24 * 3600 * 1000, nowMs: NOW_MS });
	assert.equal(young.candidates.length, 1, "dead is dead, regardless of age (the age criterion is retired)");
});

/* ------------------------------ disk wiring ------------------------------ */

interface GcFixture {
	root: string;
	boardDir: string;
	ctlDir: string;
	live: LivenessFixture;
}

function mkGcFixture(): GcFixture {
	const root = mkdtempSync(join(tmpdir(), "pps-gcsnap-"));
	const boardDir = join(root, "board");
	const ctl = join(root, "ctl");
	mkdirSync(boardDir, { recursive: true });
	mkdirSync(ctl, { recursive: true });
	process.env.PI_TAB_ORCHESTRA_STATE_ROOT = root;
	process.env.PI_TAB_ORCHESTRA_BOARD_DIR = boardDir;
	// ledger: done-tab reported row (protected); orphan-1 has no ledger row
	writeFileSync(join(boardDir, "origin.json"), JSON.stringify({
		v: 1, updatedAt: NOW,
		tabs: { "done-tab": { project: "p", status: "reported", outcome: "ok", lastAt: NOW, sessionId: "sess-done" } },
	}, null, "\t"));
	const fx = livenessFixture(root); // same root: snapshots and declarations colocated
	const mkSnap = (name: string, label: string, declare?: (sid: string) => void) => {
		writeFileSync(join(ctl, name), JSON.stringify({ v: 1, sessionId: name.replace(".status.json", ""), label, project: "p", dispatched: true, phase: "idle" }, null, "\t"));
		declare?.(name.replace(".status.json", ""));
	};
	mkSnap("sess-orphan-1.status.json", "orphan-1", (sid) => fx.dead(sid));
	mkSnap("sess-done.status.json", "done-tab", (sid) => fx.dead(sid));
	mkSnap("sess-live.status.json", "live-tab", (sid) => fx.alive(sid));
	return { root, boardDir, ctlDir: ctl, live: fx };
}

function rmGcFixture(f: GcFixture): void {
	delete process.env.PI_TAB_ORCHESTRA_STATE_ROOT;
	delete process.env.PI_TAB_ORCHESTRA_BOARD_DIR;
	rmSync(f.root, { recursive: true, force: true });
}

test("gc-snapshots disk: dry-run touches nothing; confirm moves to trash (recoverable); ledger rows untouched", async () => {
	const fx = mkGcFixture();
	try {
		const { gcOrphanSnapshots } = await import("../infra/gc-snapshots.ts");
		const dry = await gcOrphanSnapshots({ procRoot: fx.live.procRoot, now: new Date(NOW) });
		assert.equal(dry.written, false);
		assert.deepEqual(dry.candidates.map((c) => c.label), ["sess-orphan-1"], "only dead-without-ledger-row snapshots are candidates (display label = sessionId)");
		assert.equal(dry.skipped.find((s) => s.file === "sess-done.status.json")?.reason.includes("台账"), true);
		assert.equal(existsSync(join(fx.ctlDir, "sess-orphan-1.status.json")), true, "dry-run touches nothing");
		const wet = await gcOrphanSnapshots({ procRoot: fx.live.procRoot, confirm: true, now: new Date(NOW) });
		assert.equal(wet.written, true);
		assert.equal(wet.trashDir?.includes(join(fx.boardDir, ".trash")), true);
		assert.equal(existsSync(join(fx.ctlDir, "sess-orphan-1.status.json")), false, "ctl file moved out");
		const trashFiles = readdirSync(wet.trashDir!);
		assert.equal(trashFiles.includes("sess-orphan-1.status.json"), true, "trash keeps the original file");
		assert.equal(trashFiles.includes("manifest.jsonl"), true, "manifest records the destination");
		const manifest = JSON.parse(readFileSync(join(wet.trashDir!, "manifest.jsonl"), "utf8").trim());
		assert.equal(manifest.label, "sess-orphan-1");
		assert.equal(manifest.at, NOW);
		const ledger = JSON.parse(readFileSync(join(fx.boardDir, "origin.json"), "utf8"));
		assert.equal(ledger.tabs["done-tab"].status, "reported", "ledger history untouched");
		assert.equal(existsSync(join(fx.ctlDir, "sess-done.status.json")), true);
		assert.equal(existsSync(join(fx.ctlDir, "sess-live.status.json")), true, "live pid never moved");
	} finally {
		rmGcFixture(fx);
	}
});

test("gc-snapshots idempotence + restore drill", async () => {
	const fx = mkGcFixture();
	try {
		const { gcOrphanSnapshots } = await import("../infra/gc-snapshots.ts");
		const wet = await gcOrphanSnapshots({ procRoot: fx.live.procRoot, confirm: true });
		assert.equal(wet.written, true);
		const again = await gcOrphanSnapshots({ procRoot: fx.live.procRoot, confirm: true });
		assert.deepEqual(again.candidates, [], "moved files are gone from the scan (idempotent)");
		assert.equal(again.written, false);
		const trashDir = wet.trashDir!;
		for (const name of readdirSync(trashDir)) {
			if (name === "manifest.jsonl") continue;
			writeFileSync(join(fx.ctlDir, name), readFileSync(join(trashDir, name)));
		}
		const again2 = await gcOrphanSnapshots({ procRoot: fx.live.procRoot, confirm: true });
		assert.deepEqual(again2.candidates.map((c) => c.label), ["sess-orphan-1"], "restored file is re-identified");
		assert.equal(again2.written, true);
	} finally {
		rmGcFixture(fx);
	}
});

test("gc-snapshots auto switch: default on; env 0/false off; maybeAutoGcSnapshots never throws when off", () => {
	assert.equal(snapshotGcAutoEnabled({}), true);
	assert.equal(snapshotGcAutoEnabled({ [SNAPSHOT_GC_AUTO_ENV_VAR]: "1" }), true);
	assert.equal(snapshotGcAutoEnabled({ [SNAPSHOT_GC_AUTO_ENV_VAR]: "0" }), false);
	assert.equal(snapshotGcAutoEnabled({ [SNAPSHOT_GC_AUTO_ENV_VAR]: "false" }), false);
	maybeAutoGcSnapshots();
});
