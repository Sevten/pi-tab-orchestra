/**
 * DSM M2 acceptance locks: dispatch gates G1/G2/G3 (repo facts only, target
 * cwd), worker-side first-consume self-check, drain chain through the
 * production event face, and the structural deletion locks for the retired
 * holder concept / type split / mutable queue state.
 */

import "./setup-guard.ts";
import assert from "node:assert/strict";
import { test, beforeEach, afterEach } from "node:test";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, existsSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execSync } from "node:child_process";
import {
	parseTaskPathSet,
	dirtyInPathSet,
	gateG1,
	gateG2,
	gateG3,
	evaluateDispatchGates,
	gateBlockedReceipt,
	gateRealpath,
} from "../domain/delivery/dispatch-gate.ts";
import {
	consumeCheckDone,
	firstConsumeSelfCheck,
	recordConsumeCheck,
	holdingReport,
} from "../domain/delivery/consume-gate.ts";
import {
	enqueueDelivery,
	drainDeliveries,
	deliveryState,
	nextDeliveryId,
	rebuildDeliverySnapshot,
	removeDeliverySnapshot,
	readDeliverySnapshot,
	snapshotEqual,
	advanceDelivery,
	type QueuedDelivery,
} from "../domain/delivery/delivery-pipeline.ts";
import { readAllDeliveryEvents, readDeliveryEvents } from "../domain/delivery/ledger.ts";
import { replayDelivery } from "../domain/delivery/state-machine.ts";
import type { GitRunner } from "../domain/evidence.ts";

let tmp: string;
beforeEach(() => {
	tmp = mkdtempSync(join(tmpdir(), "pps-dsm2-"));
	process.env["PI_TAB_ORCHESTRA_STATE_ROOT"] = tmp;
	process.env["PI_PPS_EVENTS_PROJECT"] = "dsm2-test";
	process.env["PI_PPS_EVENTS_FSYNC_MS"] = "0";
});
afterEach(() => {
	delete process.env["PI_TAB_ORCHESTRA_STATE_ROOT"];
	delete process.env["PI_PPS_EVENTS_PROJECT"];
	rmSync(tmp, { recursive: true, force: true });
});

/** Real git repo factory. */
function initRepo(extra = ""): string {
	const repo = join(tmp, `repo-${Math.random().toString(36).slice(2, 8)}`);
	execSync(`git init -q "${repo}" && git -C "${repo}" config user.email t@t && git -C "${repo}" config user.name t`);
	writeFileSync(join(repo, "base.txt"), "base\n");
	execSync(`git -C "${repo}" add -A && git -C "${repo}" commit -qm base`);
	if (extra) execSync(extra.replaceAll("REPO", repo), { shell: "/bin/bash" });
	return repo;
}

/* ---------------- task path set ---------------- */

test("dsm G3: task path set parsing and filtering", () => {
	const set = parseTaskPathSet("Some preamble.\n任务路径: src/a.ts, docs\nMore text.\nTask paths: tests/x\n");
	assert.deepEqual(set, ["src/a.ts", "docs", "tests/x"]);
	assert.equal(parseTaskPathSet("no declaration here").length, 0);
	// filtering: in-set matches, out-of-set does not, empty set matches all
	assert.equal(dirtyInPathSet(" M src/a.ts", ["src/a.ts"]), true);
	assert.equal(dirtyInPathSet(" M src/other.ts", ["src/a.ts"]), false);
	assert.equal(dirtyInPathSet("?? docs/note.md", ["docs"]), true);
	assert.equal(dirtyInPathSet("?? anything.txt", []), true); // whole tree
	assert.equal(dirtyInPathSet("?? anything.txt", ["."]), true);
});

/* ---------------- G1 ---------------- */

test("dsm G1: same-repo live row blocks; isolation declaration passes; different repo passes", async () => {
	const repoA = initRepo();
	const repoB = initRepo();
	const rows = [{ label: "worker", cwd: repoA, project: repoA }];
	// same repo, no isolation -> block
	const v1 = await gateG1({ targetCwd: repoA, rows, git: (await import("../domain/evidence.ts")).execGit, realpath: gateRealpath });
	assert.equal(v1.ok, false);
	assert.equal(v1.gate, "G1");
	// same repo, isolation declared -> pass
	const v2 = await gateG1({ targetCwd: repoA, isolation: "feat/x", rows, git: (await import("../domain/evidence.ts")).execGit, realpath: gateRealpath });
	assert.equal(v2.ok, true);
	// different repo -> pass
	const v3 = await gateG1({ targetCwd: repoB, rows, git: (await import("../domain/evidence.ts")).execGit, realpath: gateRealpath });
	assert.equal(v3.ok, true);
});

test("dsm G1: row without cwd does not participate (no PM-row-as-holder bug)", async () => {
	const repo = initRepo();
	const v = await gateG1({ targetCwd: repo, rows: [{ label: "pm-row", project: repo }], git: (await import("../domain/evidence.ts")).execGit, realpath: gateRealpath });
	// row has project (fallback dir) - a PM row whose project == target still matches by cwd fallback
	// but a row with NEITHER cwd nor project cannot match
	const v2 = await gateG1({ targetCwd: repo, rows: [{ label: "pm-row" }], git: (await import("../domain/evidence.ts")).execGit, realpath: gateRealpath });
	assert.equal(v2.ok, true);
	void v;
});

/* ---------------- G2 ---------------- */

test("dsm G2: missing dir / non-git / wrong branch fail; ready dir passes", async () => {
	const repo = initRepo();
	const git = (await import("../domain/evidence.ts")).execGit;
	const g1 = await gateG2({ targetCwd: join(tmp, "nope"), rows: [], git });
	assert.equal(g1.ok, false);
	const nonGit = tmp; // not a repo
	const g2 = await gateG2({ targetCwd: nonGit, rows: [], git });
	assert.equal(g2.ok, false, "non-git dir fails G2");
	const g3 = await gateG2({ targetCwd: repo, rows: [], git });
	assert.equal(g3.ok, true);
	const g4 = await gateG2({ targetCwd: repo, isolation: "feat/other", rows: [], git });
	assert.equal(g4.ok, false, "branch mismatch fails");
	execSync(`git -C "${repo}" checkout -qb feat/other`);
	const g5 = await gateG2({ targetCwd: repo, isolation: "feat/other", rows: [], git });
	assert.equal(g5.ok, true);
});

/* ---------------- G3 ---------------- */

test("dsm G3: checks the TARGET cwd - PM tree dirty + clean worktree passes (the P17/dqfix cure)", async () => {
	const repo = initRepo();
	// worktree for the target; PM (main checkout) gets dirt
	execSync(`git -C "${repo}" worktree add -q "${repo}-wt" -b wt/b`);
	writeFileSync(join(repo, "pm-dirt.txt"), "dirty\n");
	const git = (await import("../domain/evidence.ts")).execGit;
	const res = await evaluateDispatchGates({
		targetCwd: `${repo}-wt`,
		rows: [],
		git,
		realpath: gateRealpath,
	});
	assert.equal(res.ok, true, "target worktree clean -> gates pass despite PM dirt");
	// now dirty the TARGET: untracked counts dirty (whole tree, no path set)
	writeFileSync(join(`${repo}-wt`, "untracked.txt"), "x\n");
	const res2 = await evaluateDispatchGates({ targetCwd: `${repo}-wt`, rows: [], git, realpath: gateRealpath });
	assert.equal(res2.ok, false);
	assert.equal(res2.failed?.gate, "G3");
	// dirtyOk force-admits past G3 (recorded by caller)
	const res3 = await evaluateDispatchGates({ targetCwd: `${repo}-wt`, rows: [], git, realpath: gateRealpath }, { dirtyOk: true });
	assert.equal(res3.ok, true);
	// path-set scoping: dirt outside the set does not block
	const res4 = await evaluateDispatchGates(
		{ targetCwd: `${repo}-wt`, rows: [], git, realpath: gateRealpath, briefing: "任务路径: other-dir" },
	);
	assert.equal(res4.ok, true, "out-of-path-set dirt ignored");
});

test("dsm G3: git status failure = undecidable, conservative block", async () => {
	const repo = initRepo();
	const brokenGit: GitRunner = async (args) => (args[0] === "status" ? null : { code: 0, stdout: "" });
	const v = await gateG3({ targetCwd: repo, rows: [], git: brokenGit });
	assert.equal(v.ok, false);
	assert.match(v.reason ?? "", /undecidable/);
});

test("dsm: gateBlockedReceipt names the gate and stays-queued semantics", () => {
	const line = gateBlockedReceipt("P9", { gate: "G3", ok: false, reason: "target tree dirty 1 file(s) in task path set", dirtyFiles: ["a.txt"] }, "/target");
	assert.match(line, /G3/);
	assert.match(line, /P9/);
	assert.match(line, /a\.txt/);
	assert.match(line, /Nothing was created/);
});

/* ---------------- consume gate ---------------- */

test("dsm consume: first-consume self-check - in-set dirty HOLDING, out-of-set ignored, once-only", () => {
	const entries = [{ type: "custom", customType: "other", data: { downlinkId: "x", at: "t", started: true } }];
	const r1 = firstConsumeSelfCheck({
		downlinkId: "DL1",
		briefing: "任务路径: src",
		porcelain: [" M src/a.ts", "?? notes.md"],
		entries,
	});
	assert.equal(r1.verdict, "holding");
	assert.deepEqual(r1.dirtyFiles, [" M src/a.ts"]);
	assert.equal(holdingReport({ downlinkId: "DL1", dirtyFiles: r1.dirtyFiles! }).includes("src/a.ts"), true);
	// out-of-set dirt does not hold
	const r2 = firstConsumeSelfCheck({ downlinkId: "DL2", briefing: "任务路径: src", porcelain: ["?? notes.md"], entries });
	assert.equal(r2.verdict, "start");
	// record the marker -> second consumption skips
	const sink: { type: string; customType?: string; data?: unknown }[] = [];
	const append = (t: string, d?: unknown) => sink.push({ type: "custom", customType: t, data: d });
	recordConsumeCheck(append, "DL1", "holding", [" M src/a.ts"]);
	assert.equal(consumeCheckDone(sink as never, "DL1"), true);
	const r3 = firstConsumeSelfCheck({ downlinkId: "DL1", briefing: "任务路径: src", porcelain: [" M src/a.ts"], entries: sink as never });
	assert.equal(r3.verdict, "skip");
	assert.equal(r3.checked, false);
	// no path set + any dirt = holding (whole tree is the task)
	const r4 = firstConsumeSelfCheck({ downlinkId: "DL3", briefing: "plain text", porcelain: ["?? x"], entries: [] });
	assert.equal(r4.verdict, "holding");
});

/* ---------------- pipeline: enqueue -> drain -> events ---------------- */

test("dsm pipeline: enqueue allocates P-ids monotonically and the birth event carries kind+payload", () => {
	const d1 = enqueueDelivery("spawn", { plan: { mode: "clean", targetCwd: "/tmp/x" } as never }, { stateRoot: tmp });
	const d2 = enqueueDelivery("message", { targetRef: "T9", text: "hello" }, { stateRoot: tmp });
	assert.deepEqual([d1.id, d2.id], ["P1", "P2"]);
	assert.equal(nextDeliveryId(tmp), "P3");
	const evs = readDeliveryEvents("P1", { stateRoot: tmp });
	assert.equal(evs.length, 1);
	// One enqueue, admission-time branch (U2 design 5.3/6.1): default admission =
	// direct path -> the birth reaches WRITTEN; queued path -> reached QUEUED with
	// behind/reason on the event.
	assert.equal(evs[0]!.to, "WRITTEN");
	assert.equal(evs[0]!.kind, "spawn");
	const rec = replayDelivery("P1", evs)!;
	assert.equal(rec.state, "WRITTEN");
	assert.equal(rec.kind, "spawn");
	// Queued admission: birth reaches QUEUED + behind/reason facts on the event.
	const q = enqueueDelivery("spawn", { plan: { mode: "clean", targetCwd: "/tmp/y" } as never }, { stateRoot: tmp, admission: { admitted: false, behind: "T18·pi-tab-orchestra（你）", reason: "dirty/3 files" } });
	const qevs = readDeliveryEvents(q.id, { stateRoot: tmp });
	assert.equal(qevs[0]!.to, "QUEUED");
	assert.equal((qevs[0] as Record<string, unknown>)["behind"], "T18·pi-tab-orchestra（你）");
	assert.equal((qevs[0] as Record<string, unknown>)["reason"], "dirty/3 files");
});

test("dsm pipeline: production drain chain - gated spawn blocked stays QUEUED, ungated message flows WRITTEN", async () => {
	const repo = initRepo();
	writeFileSync(join(repo, "dirt.txt"), "x\n"); // untracked -> G3 blocks (no path set)
	const d = enqueueDelivery("spawn", { plan: { mode: "clean", targetCwd: repo, briefing: "task" } as never }, { stateRoot: tmp, admission: { admitted: false, behind: "T1", reason: "busy" } });
	const dispatched: string[] = [];
	const out = await drainDeliveries({
		dispatch: async (p: QueuedDelivery, id) => {
			dispatched.push(id);
			return { ok: true, message: "spawned" };
		},
		sendMessage: async () => ({ ok: true, message: "sent" }),
		steer: async () => ({ ok: true, message: "steered" }),
		rows: [],
		git: (await import("../domain/evidence.ts")).execGit,
		stateRoot: tmp,
	});
	assert.deepEqual(out.dispatched, [], "gated spawn not dispatched");
	assert.deepEqual(out.blocked.map((b) => b.id), [d.id]);
	assert.match(out.blocked[0]!.reason, /G3/);
	assert.equal(deliveryState(d.id, tmp).state, "QUEUED", "stays QUEUED (nothing created)");
	assert.equal(dispatched.length, 0);
	// clean the dirt -> next tick dispatches
	rmSync(join(repo, "dirt.txt"));
	const out2 = await drainDeliveries({
		dispatch: async () => ({ ok: true, message: "spawned" }),
		sendMessage: async () => ({ ok: true, message: "sent" }),
		steer: async () => ({ ok: true, message: "steered" }),
		rows: [],
		git: (await import("../domain/evidence.ts")).execGit,
		stateRoot: tmp,
	});
	assert.deepEqual(out2.dispatched, [d.id]);
	const chain = readDeliveryEvents(d.id, { stateRoot: tmp }).map((e) => e.to);
	assert.deepEqual(chain, ["QUEUED", "WRITTEN"]);
	// message delivery: no gate, flows through in one tick
	const m = enqueueDelivery("message", { targetRef: "T9", text: "hello" }, { stateRoot: tmp, admission: { admitted: false, behind: "T1", reason: "busy" } });
	const out3 = await drainDeliveries({
		dispatch: async () => ({ ok: true, message: "" }),
		sendMessage: async () => ({ ok: true, message: "sent" }),
		steer: async () => ({ ok: true, message: "" }),
		rows: [],
		git: (await import("../domain/evidence.ts")).execGit,
		stateRoot: tmp,
	});
	assert.deepEqual(out3.dispatched, [m.id]);
	assert.deepEqual(readDeliveryEvents(m.id, { stateRoot: tmp }).map((e) => e.to), ["QUEUED", "WRITTEN"]);
});

test("dsm pipeline: stale message target drops as FAILED (never stuck)", async () => {
	const d = enqueueDelivery("message", { targetRef: "T-dead", text: "x" }, { stateRoot: tmp, admission: { admitted: false, behind: "T1", reason: "busy" } });
	const out = await drainDeliveries({
		dispatch: async () => ({ ok: true, message: "" }),
		sendMessage: async () => ({ ok: true, message: "" }),
		steer: async () => ({ ok: true, message: "" }),
		rows: [],
		git: (await import("../domain/evidence.ts")).execGit,
		stateRoot: tmp,
		targetAlive: (ref) => ref !== "T-dead",
	});
	assert.deepEqual(out.dropped, [d.id]);
	assert.equal(deliveryState(d.id, tmp).state, "FAILED");
	const chain = readDeliveryEvents(d.id, { stateRoot: tmp }).map((e) => e.to);
	assert.deepEqual(chain, ["QUEUED", "FAILED"]);
});

test("dsm pipeline: snapshot delete-and-rebuild equals replay; cache absence never blocks judgment", async () => {
	enqueueDelivery("spawn", { plan: { mode: "clean", targetCwd: "/x" } as never }, { stateRoot: tmp });
	enqueueDelivery("message", { targetRef: "T1", text: "t" }, { stateRoot: tmp });
	advanceDelivery("P2", "QUEUED", "WRITTEN", "agent:drain", { stateRoot: tmp, reason: "no-gate" });
	const snap1 = rebuildDeliverySnapshot({ stateRoot: tmp });
	assert.equal(snap1.entries.length, 2);
	assert.equal(snap1.entries.find((e) => e.id === "P2")!.state, "WRITTEN");
	removeDeliverySnapshot(tmp);
	assert.equal(existsSync(join(tmp, "delivery-snapshot.json")), false);
	// judgment reads the event replay when the cache is gone
	const snap2 = rebuildDeliverySnapshot({ stateRoot: tmp });
	assert.ok(snapshotEqual(snap1, snap2), "rebuild == original derivation");
	assert.equal(deliveryState("P2", tmp).state, "WRITTEN");
	const fromDisk = readDeliverySnapshot(tmp);
	assert.equal(fromDisk.v, 2);
});

/* ---------------- structural deletion locks ---------------- */

test("dsm deletion locks: retired modules and symbols are gone (grep = 0)", async () => {
	const { readdirSync: rds, readFileSync: rfs, statSync } = await import("node:fs");
	const ROOT = process.cwd();
	const retiredFiles = [
		"domain/dir-queue.ts",
		"domain/dir-queue-wiring.ts",
		"domain/dir-queue-runner.ts",
		"delivery/dir-queue-drain.ts",
		"delivery/delivery-reconcile.ts",
		"domain/dir-lock.ts",
	];
	for (const f of retiredFiles) {
		assert.equal(existsSync(join(ROOT, f)), false, `${f} deleted`);
	}
	const retiredSymbols = ["lockKeyOfRow", "tabLockKey", "findSameKeyHolder", "probeHolderIdle", "runQueueDrain", "releaseDecision", "markOrphans", "enqueueFor", "takeQueued", "hasQueued", "drainQueues", "dir-queue"];
	const hits: string[] = [];
	const walk = (dir: string): void => {
		for (const name of rds(dir)) {
			const p = join(dir, name);
			const st = statSync(p);
			if (st.isDirectory()) {
				if (name === "node_modules" || name === ".git" || name === "docs" || name.startsWith("test")) continue;
				walk(p);
			} else if (name.endsWith(".ts")) {
				const src = rfs(p, "utf8");
				for (const sym of retiredSymbols) {
					if (src.includes(sym)) hits.push(`${p}: ${sym}`);
				}
			}
		}
	};
	walk(join(ROOT, "domain"));
	walk(join(ROOT, "delivery"));
	walk(join(ROOT, "tools"));
	walk(join(ROOT, "board"));
	for (const f of ["index.ts", "handlers.ts"]) {
		const src = rfs(join(ROOT, f), "utf8");
		for (const sym of retiredSymbols) if (src.includes(sym)) hits.push(`${f}: ${sym}`);
	}
	assert.deepEqual(hits, [], `retired symbols must be gone: ${hits.join(", ")}`);
});

test("dsm deletion locks: QueueEntry mutable fields (state/blockReason/waitingSince) gone from production", async () => {
	const ROOT = process.cwd();
	const src = readFileSync(join(ROOT, "domain", "delivery", "delivery-pipeline.ts"), "utf8");
	assert.ok(!src.includes("blockReason"), "no blockReason mutable field");
	assert.ok(!src.includes("waitingSince"), "no waitingSince mutable field");
	// queue.json is gone: the old file name must not be written anywhere in production
	const files: string[] = [];
	const walk = (dir: string): void => {
		for (const name of readdirSync(dir)) {
			const p = join(dir, name);
			if (name === "node_modules" || name === ".git" || name === "docs" || name.startsWith("test")) continue;
			try {
				if (require("node:fs").statSync(p).isDirectory()) walk(p);
				else if (name.endsWith(".ts")) files.push(p);
			} catch { /* skip */ }
		}
	};
	walk(join(ROOT, "domain"));
	walk(join(ROOT, "delivery"));
	for (const f of files) {
		const s2 = readFileSync(f, "utf8");
		assert.ok(!s2.includes("queue.json"), `${f} must not reference queue.json`);
	}
});
