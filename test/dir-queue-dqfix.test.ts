/**
 * dqfix locks (2026-12-08 dir-queue merge-fix unit):
 * 1. drain wiring - enqueue then one production drainQueues tick dequeues and
 *    emits dir-queue events; an unreachable/broken adapter is observable via a
 *    dir-queue `drain-error` event (never silent).
 * 2. unified lock key - lockKeyOfRow single definition (cwd ?? project), used
 *    by tabLockKey; resolveLockKey direct callers structurally locked.
 * 3. blockReason refreshed on the isIdle=false path (P17 placeholder case).
 * 4. exited-row pending ghost - terminal rows render no pending count.
 */

import assert from "node:assert/strict";
import { test, beforeEach, afterEach } from "node:test";
import { mkdtempSync, writeFileSync, rmSync, mkdirSync, readdirSync, existsSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readQueue, writeQueue } from "../domain/dir-queue.ts";
import { drainQueues } from "../delivery/dir-queue-drain.ts";
import { runQueueDrain, type QueueDrainDeps } from "../domain/dir-queue-runner.ts";
import { lockKeyOfRow, tabLockKey, findSameKeyHolder, type LockableTab } from "../domain/dir-queue-wiring.ts";
import { readEvents } from "../core/events.ts";
import { pendingCol, type TabRecord as BoardTabRecord } from "../domain/board/board-render.ts";

let tmp: string;
beforeEach(() => {
	tmp = mkdtempSync(join(tmpdir(), "pps-dqfix-"));
	process.env["PI_TAB_ORCHESTRA_STATE_ROOT"] = tmp;
	process.env["PI_PPS_EVENTS_PROJECT"] = "dqfix-test";
	process.env["PI_PPS_EVENTS_FSYNC_MS"] = "0";
});
afterEach(() => {
	delete process.env["PI_TAB_ORCHESTRA_STATE_ROOT"];
	delete process.env["PI_TAB_ORCHESTRA_MAILBOX"];
	delete process.env["PI_TAB_ORCHESTRA_REGISTRY"];
	rmSync(tmp, { recursive: true, force: true });
});

function evRoot(): string {
	return join(tmp, "events", "dqfix-test");
}

function dirQueueEvents(): { action?: string; queueId?: string; note?: string }[] {
	// emitEvent routes by tab project (registry hit -> events/<project-slug>/),
	// falling back to PI_PPS_EVENTS_PROJECT only when no registry entry matches;
	// scan every slug dir instead of guessing one.
	const eventsDir = join(tmp, "events");
	const out: { action?: string; queueId?: string; note?: string }[] = [];
	for (const slug of existsSync(eventsDir) ? readdirSync(eventsDir) : []) {
		for (const e of readEvents(join(eventsDir, slug))) {
			if (e.type === "system" && (e as { subtype?: string }).subtype === "dir-queue") {
				out.push(e as { action?: string; queueId?: string; note?: string });
			}
		}
	}
	return out;
}

/* 1. drain wiring ---------------------------------------------------- */

test("dqfix·wiring: enqueue -> one production drainQueues tick dequeues + dir-queue event present", async () => {
	// Full production deps face: live registry row (PI_TAB_ORCHESTRA_REGISTRY) +
	// live ctl socket answering getState(isIdle=true) + isolated mailbox.
	const reg = join(tmp, "tabs.json");
	writeFileSync(reg, JSON.stringify({ tabs: [{ windowId: "@1", label: "t1", project: "/repo", sessionId: "s1", createdAt: "t" }] }));
	process.env["PI_TAB_ORCHESTRA_REGISTRY"] = reg;
	const mailbox = join(tmp, "mailbox");
	mkdirSync(mailbox, { recursive: true });
	process.env["PI_TAB_ORCHESTRA_MAILBOX"] = mailbox;
	const { ctlSocketPath } = await import("../domain/snapshot.ts");
	const net = await import("node:net");
	const sockPath = ctlSocketPath("s1");
	// create the CTL dir (STATE_ROOT-captured at import time, may differ from tmp
	// under the suite runner) - listen on a missing dir fails hard.
	mkdirSync(dirname(sockPath), { recursive: true });
	try { rmSync(sockPath, { force: true }); } catch { /* not present */ }
	const srv = net.createServer((sock) => {
		sock.on("data", () => {
			sock.write(JSON.stringify({ type: "response", command: "getState", success: true, data: { isIdle: true } }) + "\n");
		});
	});
	await new Promise<void>((r) => srv.listen(sockPath, () => r()));
	try {
		writeQueue({
			next: 2,
			entries: [
				{ id: "P1", lockKey: "/repo", kind: "message", payload: { kind: "message", tabRef: "t1", text: "hi" }, enqueuedAt: new Date().toISOString(), state: "waiting" },
			],
		});
		const res = await drainQueues(async () => {
			assert.fail("dispatch must not be called for message entries");
			return { ok: true, message: "" };
		});
		assert.equal(res.dequeued, 1);
		assert.deepEqual(readQueue().entries, []);
		const evs = dirQueueEvents();
		assert.ok(evs.some((e) => e.action === "dequeued" && e.queueId === "P1"), "dir-queue dequeued event emitted");
		assert.ok(readdirSync(mailbox).length > 0, "downlink written to mailbox");
	} finally {
		srv.close();
	}
});

test("dqfix·wiring: broken drain is OBSERVABLE - drainQueues emits dir-queue drain-error (never silent)", async () => {
	// writeQueue now throws on failure (silent face removed): pre-create
	// queue.json.tmp as a directory so the rename inside writeQueue fails ->
	// the old code swallowed this completely; the fixed code must surface a
	// dir-queue drain-error event.
	const ro = join(tmp, "ro");
	mkdirSync(ro, { recursive: true });
	writeFileSync(join(ro, "queue.json"), JSON.stringify({ next: 2, entries: [{ id: "P1", lockKey: "/r", kind: "spawn", payload: { kind: "spawn", plan: {}, origin: { cwd: "/", sessionId: "o" } }, enqueuedAt: new Date().toISOString(), state: "waiting" }] }));
	mkdirSync(join(ro, "queue.json.tmp"), { recursive: true });
	const realRoot = process.env["PI_TAB_ORCHESTRA_STATE_ROOT"];
	process.env["PI_TAB_ORCHESTRA_STATE_ROOT"] = ro;
	try {
		await drainQueues(async () => ({ ok: true, message: "" }));
	} finally {
		process.env["PI_TAB_ORCHESTRA_STATE_ROOT"] = realRoot;
	}
	// the drain-error event is written under the state root active at emit time (ro)
	const evs = readEvents(join(ro, "events", "dqfix-test"));
	assert.ok(evs.some((e) => (e as { action?: string }).action === "drain-error"), "drain-error event emitted when the tick fails");
});

test("dqfix·wiring: drain never invoked (tick absent) -> entries stay (wiring, not runner, is the fix face)", async () => {
	writeQueue({
		next: 2,
		entries: [
			{ id: "P1", lockKey: "/repo", kind: "message", payload: { kind: "message", tabRef: "t1", text: "hi" }, enqueuedAt: new Date().toISOString(), state: "waiting" },
		],
	});
	// no drainQueues call at all: queue untouched, no dequeued event
	assert.equal(readQueue().entries.length, 1);
	assert.ok(!dirQueueEvents().some((e) => e.action === "dequeued"), "no drain = no dequeue event");
});

/* 2. unified key definition ------------------------------------------ */

test("dqfix·lockKeyOfRow: cwd ?? project -> resolveLockKey; tabLockKey delegates to it", async () => {
	const git = async (args: string[], cwd?: string) => {
		const map: Record<string, string> = { "/main": "/main", "/wt": "/wt", "/hub": "/hub" };
		if (args[0] === "rev-parse" && args[1] === "--show-toplevel" && cwd && map[cwd]) return { code: 0, stdout: map[cwd] + "\n" };
		return null;
	};
	const pm: LockableTab = { windowId: "@1", label: "pm", project: "/hub", sessionId: "s1" };
	const worker: LockableTab = { windowId: "@2", label: "w", project: "/hub", cwd: "/wt", sessionId: "s2" };
	assert.equal(await lockKeyOfRow(worker, { git }), "/wt", "worker key from cwd");
	assert.equal(await lockKeyOfRow(pm, { git }), "/hub", "no-cwd row falls back to project");
	assert.equal(await tabLockKey(worker, { git }), await lockKeyOfRow(worker, { git }), "tabLockKey delegates");
	// P17 shape: PM row without cwd + worker row cwd=worktree -> different keys,
	// holder of the enqueue key (worktree) resolves to the WORKER, not the PM.
	const rows = [pm, worker];
	assert.equal((await findSameKeyHolder("/wt", rows, { git }))?.label, "w");
	assert.equal(await findSameKeyHolder("/wt", [pm], { git }), undefined);
});

test("dqfix·structural lock: resolveLockKey direct non-test callers = lockKeyOfRow + spawn.ts targetCwd only", () => {
	// grep-face lock executed in-process: parse the sanctioned files.
	const wiringSrc = readFileSync(new URL("../domain/dir-queue-wiring.ts", import.meta.url), "utf8");
	const spawnSrc = readFileSync(new URL("../tools/spawn.ts", import.meta.url), "utf8");
	const codeLines = (src: string) => src.split("\n").filter((l) => l.includes("resolveLockKey(") && !l.trim().startsWith("//") && !l.includes("*") && !l.includes("import"));
	assert.equal(codeLines(wiringSrc).length, 1, "only lockKeyOfRow calls resolveLockKey in wiring");
	assert.equal(codeLines(spawnSrc).length, 1, "only the targetCwd computation calls resolveLockKey in spawn");
	// communication.ts must NOT call resolveLockKey directly anymore
	const commSrc = readFileSync(new URL("../tools/communication.ts", import.meta.url), "utf8");
	assert.equal(commSrc.split("\n").filter((l) => l.includes("resolveLockKey(")).length, 0, "enqueue side goes through lockKeyOfRow");
});

/* 3. blockReason refresh on isIdle=false ------------------------------ */

test("dqfix·blockReason: isIdle=false path refreshes the placeholder to the real cause after one tick", async () => {
	writeQueue({
		next: 2,
		entries: [
			{ id: "P1", lockKey: "/repo", kind: "message", payload: { kind: "message", tabRef: "T9", text: "x" }, enqueuedAt: new Date().toISOString(), state: "waiting", blockReason: "同键另一 tab 回合内" },
		],
	});
	const deps: QueueDrainDeps = {
		holderOf: async () => ({ sessionId: "s1", tmuxWindowId: "@1", label: "main", project: "/repo", cwd: "/repo" }),
		isIdle: () => false,
		dispatch: async () => ({ ok: true, message: "" }),
		sendMessage: async () => ({ ok: true, message: "" }),
		steer: async () => ({ ok: true, message: "" }),
		git: async () => ({ code: 0, stdout: "" }),
	};
	await runQueueDrain(deps);
	const e = readQueue().entries[0];
	assert.equal(e.state, "blocked");
	assert.equal(e.blockReason, "holder main in-turn", "P17 placeholder replaced by the real cause (in-turn path)");
});

/* 4. exited-row pending ghost ----------------------------------------- */

function rec(partial: Record<string, unknown>): BoardTabRecord {
	return {
		label: "t",
		status: "running",
		lastAt: "",
		...partial,
	} as unknown as BoardTabRecord;
}

test("dqfix·pending ghost: terminal (closed/exited) row renders no pending count", async () => {
	// production face: the snapshot-stage counter in board.ts (pure helper exported)
	const { pendingCountsForTerminalRow } = await import("../board/board.ts");
	for (const status of ["closed", "exited", "dead-inferred"]) {
		assert.deepEqual(pendingCountsForTerminalRow(status, { inCount: 1, inQuestions: 1 }), { inCount: 0, inQuestions: 0 }, `${status} row pending zeroed`);
	}
	// render face honors the zeroed counts
	const closed = rec({ status: "closed", dispatched: true, counts: { inCount: 0, inQuestions: 0, outCount: 0, unread: 0 } });
	assert.equal(pendingCol(closed), "0", "closed row renders no pending count");
	const exited = rec({ status: "exited", dispatched: true, counts: { inCount: 0, inQuestions: 0, outCount: 0, unread: 0 } });
	assert.equal(pendingCol(exited), "0");
	// running rows unchanged
	assert.deepEqual(pendingCountsForTerminalRow("running", { inCount: 1, inQuestions: 0 }), { inCount: 1, inQuestions: 0 });
	const live = rec({ status: "running", dispatched: true, counts: { inCount: 1, inQuestions: 0, outCount: 0, unread: 0 } });
	assert.equal(pendingCol(live), "待处置 1");
});
