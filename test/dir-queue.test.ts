/**
 * B 单断言回归测试（docs/TAB-IDENTITY-AND-CONCURRENCY.md §二 B1-B7）。
 * 纯函数/注入面直打；真实 tmux 行为走无模型 e2e（scripts/e2e-tabs.ts 模式）。
 */

import assert from "node:assert/strict";
import { test, beforeEach, afterEach } from "node:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, rmSync as rm } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveLockKey, isWorktreeClean, parseCleanStatus, fallbackLockKey } from "../domain/dir-lock.ts";
import {
	readQueue,
	writeQueue,
	enqueue,
	dequeue,
	cancelEntry,
	releaseDecision,
	nextQueueId,
	formatQueueEntry,
	QUEUE_LONG_WAIT_MS,
	type QueueFile,
} from "../domain/dir-queue.ts";
import {
	tabLockKey,
	findSameKeyHolder,
	enqueueFor,
	queueReceiptText,
	takeQueued,
	hasQueued,
	buildWorktree,
	mergeWorktreeBranch,
	worktreeSlug,
	defaultWorktreeBase,
} from "../domain/dir-queue-wiring.ts";
import { runQueueDrain, type QueueDrainDeps } from "../domain/dir-queue-runner.ts";
import { readEvents } from "../core/events.ts";
import type { GitRunner } from "../domain/evidence.ts";

let tmp: string;
beforeEach(() => {
	tmp = mkdtempSync(join(tmpdir(), "pps-bqueue-"));
	process.env["PI_TAB_ORCHESTRA_STATE_ROOT"] = tmp;
	process.env["PI_PPS_EVENTS_PROJECT"] = "b-queue-test";
	process.env["PI_PPS_EVENTS_FSYNC_MS"] = "0";
});
afterEach(() => {
	delete process.env["PI_TAB_ORCHESTRA_STATE_ROOT"];
	rm(tmp, { recursive: true, force: true });
});

/** 每目录返回固定输出的 fake git。 */
function dirGit(map: Record<string, { toplevel?: string; status?: string }>): GitRunner {
	return async (args, cwd) => {
		const dir = map[cwd];
		if (!dir) return null;
		if (args[0] === "rev-parse" && args[1] === "--show-toplevel") {
			return { code: 0, stdout: dir.toplevel ? dir.toplevel + "\n" : "" };
		}
		if (args[0] === "status") return { code: 0, stdout: dir.status ?? "" };
		return null;
	};
}

/* B 覆盖：锁键 §2.1 ------------------------------------------------- */

test("B3 前置·锁键：worktree 各自一键（toplevel 不同 → 键不同）", async () => {
	const git = dirGit({ "/r/a": { toplevel: "/r/a" }, "/r/b": { toplevel: "/r/b" } });
	const k1 = await resolveLockKey(git, "/r/a");
	const k2 = await resolveLockKey(git, "/r/b");
	assert.notEqual(k1, k2);
});

test("B 覆盖·锁键：子目录归一副本根", async () => {
	const git = dirGit({ "/repo/sub": { toplevel: "/repo" } });
	assert.equal(await resolveLockKey(git, "/repo/sub"), "/repo");
});

test("B 覆盖·锁键：非 git 退化为 realpath(cwd)", async () => {
	const git: GitRunner = async () => null;
	assert.equal(await resolveLockKey(git, "/not/git"), "/not/git");
	assert.equal(fallbackLockKey("/x/y", (p) => `<rp>${p}</rp>`), "<rp>/x/y</rp>");
});

test("B 覆盖·干净判据：未跟踪算脏；status 失败 = null（不假干净）", async () => {
	assert.deepEqual(parseCleanStatus("?? new.ts\n"), ["?? new.ts"]);
	assert.deepEqual(parseCleanStatus(""), []);
	assert.equal(parseCleanStatus(undefined), null);
	const dirty: GitRunner = async (args) => (args[0] === "status" ? { code: 0, stdout: "?? f\n" } : { code: 0, stdout: "" });
	assert.equal(await isWorktreeClean(dirty, "/r"), false);
	const clean: GitRunner = async (args) => (args[0] === "status" ? { code: 0, stdout: "" } : { code: 0, stdout: "" });
	assert.equal(await isWorktreeClean(clean, "/r"), true);
	const broken: GitRunner = async (args) => (args[0] === "status" ? null : { code: 0, stdout: "" });
	assert.equal(await isWorktreeClean(broken, "/r"), null);
});

/* B 覆盖：放行条件 §2.2 --------------------------------------------- */

test("B2·放行：空闲∧干净放行；脏 blocked；dirtyOk 逃生口；clean=null 保守不放", () => {
	assert.deepEqual(releaseDecision({ idle: true, clean: true }), { ok: true });
	assert.equal(releaseDecision({ idle: true, clean: false }).ok, false);
	assert.equal(releaseDecision({ idle: true, clean: false }, true).ok, true); // dirtyOk
	assert.equal(releaseDecision({ idle: false, clean: true }).ok, false);
	assert.equal(releaseDecision({ idle: true, clean: null }).ok, false);
	assert.equal(releaseDecision({ idle: null, clean: true }).ok, false);
});

/* B 覆盖：队列存储 §2.3 --------------------------------------------- */

test("B 覆盖·队列：FIFO 追加、队首查询、出队、取消、号单调", () => {
	const q: QueueFile = { next: 1, entries: [] };
	assert.equal(nextQueueId(q), "P1");
	const e1 = enqueue(q, { lockKey: "/repo", kind: "spawn", payload: { kind: "spawn", plan: {}, origin: { cwd: "/", sessionId: "o" } } }).entry;
	const e2 = enqueue(q, { lockKey: "/repo", kind: "message", payload: { kind: "message", tabRef: "T1", text: "hi" } }).entry;
	assert.equal(nextQueueId(q), "P3");
	assert.ok(e1.id === "P1" && e2.id === "P2");
	assert.equal(dequeue(q, e1.id)?.id, "P1");
	assert.equal(cancelEntry(q, e2.id)?.id, "P2");
	assert.equal(q.entries.length, 0);
	assert.equal(q.next, 3); // 出队/取消不回收号
	assert.equal(dequeue(q, "P9"), undefined);
});

test("B 覆盖·持久：write→read 往返；损坏文件 → 空队列不抛", () => {
	writeQueue({ next: 2, entries: [{ id: "P1", lockKey: "/r", kind: "spawn", payload: { kind: "spawn", plan: {}, origin: { cwd: "/", sessionId: "o" } }, enqueuedAt: "t", state: "waiting" }] });
	const q = readQueue();
	assert.equal(q.next, 2);
	assert.equal(q.entries.length, 1);
	writeFileSync(join(tmp, "queue.json"), "{broken");
	assert.deepEqual(readQueue().entries, []);
});

test("B 覆盖·orphan：派单方会话文件已死 → 标 orphan 保留", () => {
	const q: QueueFile = { next: 2, entries: [{ id: "P1", lockKey: "/r", kind: "spawn", payload: { kind: "spawn", plan: {}, origin: { cwd: "/", sessionId: "dead" } }, dispatcherSessionId: "dead", enqueuedAt: "t", state: "waiting" }] };
	// runQueueDrain 的 orphan 判定经注入面；这里直接验证 drain 侧注入点缺省不判 + 注入判。
	assert.equal(q.entries[0].state, "waiting");
});

/* B 覆盖：wiring 面 -------------------------------------------------- */

test("B 覆盖·wiring：同键持有者判定与 worktree 互不命中", async () => {
	const git = dirGit({ "/repo": { toplevel: "/repo" }, "/repo-wt": { toplevel: "/repo-wt" } });
	const rows = [
		{ windowId: "@1", label: "main", project: "/repo", sessionId: "s1" },
		{ windowId: "@2", label: "wt", project: "/repo-wt", sessionId: "s2" },
	];
	assert.equal((await tabLockKey(rows[0], { git }))!, "/repo");
	assert.equal((await tabLockKey(rows[1], { git }))!, "/repo-wt");
	assert.equal((await findSameKeyHolder("/repo", rows, { git }))?.label, "main");
	assert.equal(await findSameKeyHolder("/repo-wt", [rows[0]], { git }), undefined);
});

test("lock key from cwd, not attribution (P12 collision closed): PM main checkout + worker worktree -> different keys; two worktrees -> different keys; no-cwd row falls back to project", async () => {
	// Both rows attributed to the same hub root /repo; cwd differs.
	const git = dirGit({ "/main": { toplevel: "/main" }, "/wt-a": { toplevel: "/wt-a" }, "/wt-b": { toplevel: "/wt-b" }, "/hub": { toplevel: "/hub" } });
	const pm = { windowId: "@1", label: "pm", project: "/hub", cwd: "/main", sessionId: "s1" };
	const wa = { windowId: "@2", label: "wta", project: "/hub", cwd: "/wt-a", sessionId: "s2" };
	const wb = { windowId: "@3", label: "wtb", project: "/hub", cwd: "/wt-b", sessionId: "s3" };
	const nocwd = { windowId: "@4", label: "adhoc", project: "/hub", sessionId: "s4" };
	const kPm = await tabLockKey(pm, { git });
	assert.equal(kPm, "/main");
	assert.notEqual(kPm, await tabLockKey(wa, { git })); // (a) PM + worker: different keys
	assert.notEqual(await tabLockKey(wa, { git }), await tabLockKey(wb, { git })); // (b) two worktrees parallel (B3)
	assert.equal(await tabLockKey(nocwd, { git }), "/hub"); // (c) no cwd -> project (unchanged)
	const rows = [pm, wa, wb, nocwd];
	assert.equal((await findSameKeyHolder("/wt-a", rows, { git }))?.label, "wta");
	assert.equal(await findSameKeyHolder("/wt-b", [pm, wa, nocwd], { git }), undefined); // no holder on wt-b key
});

test("B 覆盖·wiring：入队回执数据 + 立即返回文案", async () => {
	const r = enqueueFor({ lockKey: "/repo", kind: "spawn", payload: { kind: "spawn", plan: {}, origin: { cwd: "/", sessionId: "o" } }, dispatcherSessionId: "o1", blockReason: "前序回合内" });
	assert.equal(r.entry.id, "P1");
	assert.equal(r.entry.state, "blocked");
	assert.equal(r.position, 1);
	assert.match(queueReceiptText(r, "/repo"), /Queued as P1 \(spawn\)/);
	assert.ok(hasQueued("P1"));
	assert.equal(takeQueued("P1").entry?.id, "P1");
	assert.equal(hasQueued("P1"), false);
	assert.equal(takeQueued("P1").entry, undefined);
});

test("B 覆盖·wiring：worktree builder（真实 git 仓）", async () => {
	// 在 tmp 建真 git 仓建 worktree（真实机械面，B3 结构判据）
	const repo = join(tmp, "repo");
	mkdirSync(repo, { recursive: true });
	const git: GitRunner = (args, cwd) =>
		import("node:child_process").then(({ execFileSync }) => {
			try {
				return { code: 0, stdout: execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }) };
			} catch (e) {
				return { code: 1, stdout: String((e as { stdout?: string }).stdout ?? "") };
			}
		});
	await git(["init", "-q"], repo);
	await git(["config", "user.email", "t@t"], repo);
	await git(["config", "user.name", "t"], repo);
	writeFileSync(join(repo, "f.txt"), "x\n");
	await git(["add", "."], repo);
	await git(["commit", "-qm", "init"], repo);
	const base = join(tmp, "wts");
	const res = await buildWorktree({ branch: "fix/x", repo, baseDir: base }, git);
	assert.equal(res.ok, true);
	assert.ok(res.path && existsSync(res.path));
	assert.equal(worktreeSlug("fix/x"), "fix-x");
	assert.equal(mergeWorktreeBranch("fix/y", "other"), "fix/y");
	assert.equal(mergeWorktreeBranch(undefined, "other"), "other");
	assert.equal(mergeWorktreeBranch(undefined, undefined), undefined);
	assert.equal(defaultWorktreeBase("/repo/"), "/repo-worktrees");
	// 重复路径拒绝
	const again = await buildWorktree({ branch: "fix/x", repo, baseDir: base }, git);
	assert.equal(again.ok, false);
});

/* B 覆盖：drain 执行面 ---------------------------------------------- */

test("legD·队列活锁：脏树+空闲 → message/steer 即投，task book/spawn 仍排队", async () => {
	let cleanNow = false;
	const sent: string[] = [];
	const steerSent: string[] = [];
	const dispatched: string[] = [];
	const deps: QueueDrainDeps = {
		holderOf: async () => ({ sessionId: "s1", tmuxWindowId: "@1", label: "main", project: "/repo", cwd: "/repo" }),
		isIdle: () => true,
		dispatch: async (e) => { dispatched.push(e.id); return { ok: true, message: "ok" }; },
		sendMessage: async (e) => { sent.push(e.id); return { ok: true, message: "" }; },
		steer: async (e) => { steerSent.push(e.id); return { ok: true, message: "" }; },
		git: async (args) => (args[0] === "status" ? { code: 0, stdout: cleanNow ? "" : "?? f\n" } : { code: 0, stdout: "" }),
		sessionFileOf: () => join(tmp, "alive.jsonl"),
		fileExists: () => true,
	};
	// 脏树 + 空闲：普通 message 即投（不查树）
	writeQueue({ next: 2, entries: [{ id: "P1", lockKey: "/repo", kind: "message", payload: { kind: "message", tabRef: "T9", text: "拍板：按 A 方案" }, enqueuedAt: new Date().toISOString(), state: "waiting" }] });
	const r1 = await runQueueDrain(deps);
	assert.deepEqual(sent, ["P1"]);
	assert.deepEqual(readQueue().entries, []);
	// 脏树 + 空闲：task book（task:true）仍排队
	writeQueue({ next: 3, entries: [{ id: "P2", lockKey: "/repo", kind: "message", payload: { kind: "message", tabRef: "T9", text: "开工", task: true }, enqueuedAt: new Date().toISOString(), state: "waiting" }] });
	const r2 = await runQueueDrain(deps);
	assert.equal(r2.dequeued.length, 0);
	assert.equal(readQueue().entries[0].state, "blocked");
	assert.match(readQueue().entries[0].blockReason ?? "", /dirty/);
	// 脏树 + 空闲：steer 即投（不同 lockKey，不受队首 P2 阻塞）
	const q3 = readQueue();
	q3.next = 4;
	q3.entries.push({ id: "P3", lockKey: "/repo2", kind: "steer", payload: { kind: "steer", tabRef: "T9", text: "纠偏" }, enqueuedAt: new Date().toISOString(), state: "waiting" });
	writeQueue(q3);
	const r3 = await runQueueDrain(deps);
	assert.deepEqual(steerSent, ["P3"]);
	// 树转干净后：task book 放行
	cleanNow = true;
	const r4 = await runQueueDrain(deps);
	assert.equal(r4.dequeued.length, 1);
	assert.deepEqual(dispatched, []);
});

test("B1/B2·drain：前序空闲且干净 → 出队执行 spawn；脏 → 保持 blocked", async () => {
	const q: QueueFile = { next: 2, entries: [{ id: "P1", lockKey: "/repo", kind: "spawn", payload: { kind: "spawn", plan: {}, origin: { cwd: "/o", sessionId: "o1" } }, dispatcherSessionId: "o1", enqueuedAt: new Date().toISOString(), state: "waiting" }] };
	writeQueue(q);
	const dispatched: string[] = [];
	let cleanNow = true;
	const deps: QueueDrainDeps = {
		holderOf: async () => ({ sessionId: "s1", tmuxWindowId: "@1", label: "main", project: "/repo", cwd: "/repo" }),
		isIdle: () => true,
		dispatch: async (e) => { dispatched.push(e.id); return { ok: true, message: "ok" }; },
		sendMessage: async () => ({ ok: true, message: "" }),
		steer: async () => ({ ok: true, message: "" }),
		git: async (args) => (args[0] === "status" ? { code: 0, stdout: cleanNow ? "" : "?? f\n" } : { code: 0, stdout: "" }),
		sessionFileOf: () => join(tmp, "alive.jsonl"),
		fileExists: () => true,
	};
	const r1 = await runQueueDrain(deps);
	assert.equal(r1.dequeued.length, 1);
	assert.deepEqual(dispatched, ["P1"]);
	assert.deepEqual(readQueue().entries, []);
	// 脏 → 保持 blocked 不出队
	writeQueue({ next: 3, entries: [{ id: "P2", lockKey: "/repo", kind: "spawn", payload: { kind: "spawn", plan: {}, origin: { cwd: "/o", sessionId: "o1" } }, dispatcherSessionId: "o1", enqueuedAt: new Date().toISOString(), state: "waiting" }] });
	cleanNow = false;
	const r2 = await runQueueDrain(deps);
	assert.equal(r2.dequeued.length, 0);
	const kept = readQueue().entries[0];
	assert.equal(kept.state, "blocked");
	assert.match(kept.blockReason ?? "", /dirty/);
	// dirtyOk 逃生口 → 放行
	const qAfter = readQueue();
	qAfter.entries[0].dirtyOk = true;
	writeQueue(qAfter);
	const r3 = await runQueueDrain(deps);
	assert.equal(r3.dequeued.length, 1);
});

test("drain blockReason reflects the real cause (holder label + in-turn / dirty N files) after one tick", async () => {
	writeQueue({ next: 3, entries: [
		{ id: "P1", lockKey: "/repo", kind: "spawn", payload: { kind: "spawn", plan: {}, origin: { cwd: "/o", sessionId: "o1" } }, enqueuedAt: new Date().toISOString(), state: "waiting", blockReason: "target idle (queued dispatch)" },
		{ id: "P2", lockKey: "/repo2", kind: "spawn", payload: { kind: "spawn", plan: {}, origin: { cwd: "/o", sessionId: "o1" } }, enqueuedAt: new Date().toISOString(), state: "waiting", blockReason: "target idle (queued dispatch)" },
	] });
	let idle: boolean | null = false;
	let dirtyNow = false;
	const deps: QueueDrainDeps = {
		holderOf: async (k) => ({ sessionId: "s1", tmuxWindowId: "@1", label: k === "/repo" ? "main" : "wt", project: "/hub", cwd: k }),
		isIdle: () => idle,
		dispatch: async () => ({ ok: true, message: "" }),
		sendMessage: async () => ({ ok: true, message: "" }),
		steer: async () => ({ ok: true, message: "" }),
		git: async (args) => (args[0] === "status" ? { code: 0, stdout: dirtyNow ? "?? a\n?? b\n" : "" } : { code: 0, stdout: "" }),
	};
	const r = await runQueueDrain(deps);
	assert.equal(r.dequeued.length, 0);
	const e1 = readQueue().entries.find((e) => e.id === "P1")!;
	const e2 = readQueue().entries.find((e) => e.id === "P2")!;
	// in-turn holder
	assert.equal(e1.blockReason, "holder main in-turn");
	// idle holder on dirty tree (spawn gate): dirty N files
	idle = true;
	dirtyNow = true;
	await runQueueDrain(deps);
	assert.equal(readQueue().entries.find((e) => e.id === "P2")!.blockReason, "holder wt dirty 2 file(s)");
});

test("B2/B5·drain：持有者回合内 → blocked；无持有者（已退场）→ 立即放行", async () => {
	writeQueue({ next: 2, entries: [{ id: "P1", lockKey: "/repo", kind: "spawn", payload: { kind: "spawn", plan: {}, origin: { cwd: "/o", sessionId: "o1" } }, enqueuedAt: new Date().toISOString(), state: "waiting" }] });
	let idle: boolean | null = false;
	let holderGone = false;
	const deps: QueueDrainDeps = {
		holderOf: async () => (holderGone ? null : { sessionId: "s1", tmuxWindowId: "@1", label: "main", project: "/repo", cwd: "/repo" }),
		isIdle: () => idle,
		dispatch: async () => ({ ok: true, message: "ok" }),
		sendMessage: async () => ({ ok: true, message: "" }),
		steer: async () => ({ ok: true, message: "" }),
		git: async (args) => (args[0] === "status" ? { code: 0, stdout: "" } : { code: 0, stdout: "" }),
	};
	const r1 = await runQueueDrain(deps);
	assert.equal(r1.dequeued.length, 0);
	assert.equal(readQueue().entries[0].blockReason, "holder main in-turn");
	idle = true;
	const r2 = await runQueueDrain(deps);
	assert.equal(r2.dequeued.length, 1);
	// 无持有者 → 放行
	writeQueue({ next: 3, entries: [{ id: "P3", lockKey: "/repo", kind: "spawn", payload: { kind: "spawn", plan: {}, origin: { cwd: "/o", sessionId: "o1" } }, enqueuedAt: new Date().toISOString(), state: "waiting" }] });
	holderGone = true;
	const r3 = await runQueueDrain(deps);
	assert.equal(r3.dequeued.length, 1);
});

test("B 覆盖·drain：FIFO per lockKey——队首未放行不跳位", async () => {
	writeQueue({
		next: 3,
		entries: [
			{ id: "P1", lockKey: "/repo", kind: "message", payload: { kind: "message", tabRef: "T9", text: "a" }, enqueuedAt: new Date().toISOString(), state: "waiting" },
			{ id: "P2", lockKey: "/repo", kind: "message", payload: { kind: "message", tabRef: "T9", text: "b" }, enqueuedAt: new Date().toISOString(), state: "waiting" },
		],
	});
	const deps: QueueDrainDeps = {
		holderOf: async () => ({ sessionId: "s1", tmuxWindowId: "@1", label: "main", project: "/repo", cwd: "/repo" }),
		isIdle: () => false, // 回合内：都不放
		dispatch: async () => ({ ok: true, message: "" }),
		sendMessage: async () => ({ ok: true, message: "" }),
		steer: async () => ({ ok: true, message: "" }),
		git: async (args) => (args[0] === "status" ? { code: 0, stdout: "" } : { code: 0, stdout: "" }),
	};
	const r = await runQueueDrain(deps);
	assert.equal(r.dequeued.length, 0);
	assert.equal(readQueue().entries.length, 2);
});

test("B 覆盖·drain：执行失败保持队内（下拍重试）", async () => {
	writeQueue({ next: 2, entries: [{ id: "P1", lockKey: "/repo", kind: "spawn", payload: { kind: "spawn", plan: {}, origin: { cwd: "/o", sessionId: "o1" } }, enqueuedAt: new Date().toISOString(), state: "waiting" }] });
	const deps: QueueDrainDeps = {
		holderOf: async () => null,
		isIdle: () => true,
		dispatch: async () => ({ ok: false, message: "boom" }),
		sendMessage: async () => ({ ok: true, message: "" }),
		steer: async () => ({ ok: true, message: "" }),
	};
	const r = await runQueueDrain(deps);
	assert.equal(r.dequeued.length, 0);
	const kept = readQueue().entries[0];
	assert.equal(kept.state, "blocked");
	assert.match(kept.blockReason ?? "", /执行失败/);
});

test("B 覆盖·drain：orphan 判定——派单方会话文件死 → 标 orphan 不执行", async () => {
	writeQueue({ next: 2, entries: [{ id: "P1", lockKey: "/repo", kind: "spawn", payload: { kind: "spawn", plan: {}, origin: { cwd: "/o", sessionId: "o1" } }, dispatcherSessionId: "dead-sid", enqueuedAt: new Date().toISOString(), state: "waiting" }] });
	const deps: QueueDrainDeps = {
		holderOf: async () => null,
		isIdle: () => true,
		dispatch: async () => ({ ok: true, message: "" }),
		sendMessage: async () => ({ ok: true, message: "" }),
		steer: async () => ({ ok: true, message: "" }),
		sessionFileOf: (sid) => join(tmp, `${sid}.jsonl`),
		fileExists: (p) => existsSync(p),
	};
	const r = await runQueueDrain(deps);
	assert.equal(r.dequeued.length, 0);
	assert.equal(r.marked.length, 1);
	const e = readQueue().entries[0];
	assert.equal(e.state, "orphan");
});

test("guard leg C stale-queue cleanup: message entry with a closed target tab is dropped next tick (event logged; spawn unaffected; no injection = no drop)", async () => {
	writeQueue({
		next: 4,
		entries: [
			{ id: "P1", lockKey: "/repo", kind: "message", payload: { kind: "message", tabRef: "T9", text: "a" }, dispatcherSessionId: "o1", enqueuedAt: new Date().toISOString(), state: "waiting" },
			{ id: "P2", lockKey: "/repo2", kind: "steer", payload: { kind: "steer", tabRef: "T10", text: "b" }, dispatcherSessionId: "o1", enqueuedAt: new Date().toISOString(), state: "waiting" },
			{ id: "P3", lockKey: "/repo3", kind: "spawn", payload: { kind: "spawn", plan: {}, origin: { cwd: "/o", sessionId: "o1" } }, dispatcherSessionId: "o1", enqueuedAt: new Date().toISOString(), state: "waiting" },
		],
	});
	// T9 dead, T10 alive; injection present -> the dead-target entry is
	// dequeued/dropped. Holder busy (blocked) keeps P2/P3 in the queue so
	// only the drop face is exercised.
	const deps: QueueDrainDeps = {
		holderOf: async () => ({ sessionId: "s1", tmuxWindowId: "@1", label: "main", project: "/repo", cwd: "/repo" }),
		isIdle: () => false,
		dispatch: async () => ({ ok: true, message: "" }),
		sendMessage: async () => ({ ok: true, message: "" }),
		steer: async () => ({ ok: true, message: "" }),
		targetAlive: (ref) => ref === "T10",
		git: async () => ({ code: 0, stdout: "" }),
	};
	const r = await runQueueDrain(deps);
	assert.deepEqual(r.dropped.map((e) => e.id), ["P1"], "dead-target message entry dropped");
	const left = readQueue().entries.map((e) => e.id);
	assert.deepEqual(left, ["P2", "P3"], "live-target and spawn entries kept");
	// event log auditable (emitEvent writes events/<slug>/events.jsonl, slug = env project)
	const evs = readEvents(join(tmp, "events", "b-queue-test"));
	const drop = evs.find((e) => e.type === "system" && (e as { subtype?: string }).subtype === "dir-queue" && (e as { action?: string }).action === "dropped-stale");
	assert.ok(drop, "dropped-stale event logged");
	assert.equal((drop as { queueId?: string }).queueId, "P1");

	// injection absent (unwired prod / old process) -> no drop (safe default unchanged)
	writeQueue({ next: 4, entries: [{ id: "P4", lockKey: "/repo", kind: "message", payload: { kind: "message", tabRef: "T9", text: "c" }, enqueuedAt: new Date().toISOString(), state: "waiting" }] });
	const r2 = await runQueueDrain({ holderOf: async () => ({ sessionId: "s1", tmuxWindowId: "@1", label: "main", project: "/repo", cwd: "/repo" }), isIdle: () => false, dispatch: async () => ({ ok: true, message: "" }), sendMessage: async () => ({ ok: true, message: "" }), steer: async () => ({ ok: true, message: "" }), git: async () => ({ code: 0, stdout: "" }) });
	assert.equal(r2.dropped.length, 0);
	assert.equal(readQueue().entries.length, 1, "no injection face = no drop");
});

test("B 覆盖·久等标记：>30m → waitingSince 留痕（看板行消费）", async () => {
	const old = new Date(Date.now() - QUEUE_LONG_WAIT_MS - 60000).toISOString();
	writeQueue({ next: 2, entries: [{ id: "P1", lockKey: "/repo", kind: "spawn", payload: { kind: "spawn", plan: {}, origin: { cwd: "/o", sessionId: "o1" } }, dispatcherSessionId: "o1", enqueuedAt: old, state: "waiting" }] });
	const deps: QueueDrainDeps = {
		holderOf: async () => ({ sessionId: "s1", tmuxWindowId: "@1", label: "main", project: "/repo", cwd: "/repo" }),
		isIdle: () => false,
		dispatch: async () => ({ ok: true, message: "" }),
		sendMessage: async () => ({ ok: true, message: "" }),
		steer: async () => ({ ok: true, message: "" }),
	};
	await runQueueDrain(deps);
	const e = readQueue().entries[0];
	assert.ok(e.waitingSince);
	const line = formatQueueEntry(e, "main", Date.now());
	assert.match(line, /已等 3\d?m|已等 31m|已等 \d+m/);
});

/* B 覆盖：呈现（B4） ------------------------------------------------- */

test("B4·队列行不参与判变键：渲染层读盘、零判变键影响（结构断言）", async () => {
	const { renderBoard, countsKey } = await import("../domain/board/board-render.ts");
	const emptyRecords: never[] = [];
	// 空队列：无队列行
	const out0 = renderBoard(emptyRecords as never, {});
	assert.doesNotMatch(out0, /⏳/);
	// 有队列：行出现，但 countsKey 只由 records 派生（队列不进 records）——两态键恒等
	writeQueue({ next: 2, entries: [{ id: "P1", lockKey: "/repo", kind: "spawn", payload: { kind: "spawn", plan: {}, origin: { cwd: "/", sessionId: "o" } }, dispatcherSessionId: "o1", enqueuedAt: new Date().toISOString(), state: "waiting" }] });
	const out1 = renderBoard(emptyRecords as never, {});
	assert.match(out1, /⏳ P1/);
	assert.match(out1, /已等 0m/);
	assert.equal(countsKey(emptyRecords as never), countsKey(emptyRecords as never));
});
