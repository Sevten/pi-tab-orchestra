/**
 * 台账对账 GC + tab_note（补录十六）单测：reconcile-core 纯逻辑、
 * reconcile 磁盘接线（注入存活集合）、writeTabNote、渲染 detail 显示。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, mkdirSync, existsSync, readFileSync, rmSync, writeFileSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	applyDeadRows,
	buildNotePatch,
	deadRowsInLedger,
	isTabAliveByLabel,
	staleSnapshotFiles,
	DEAD_REASON_DEFAULT,
} from "../reconcile-core.ts";
import { renderBoard, noteStale, type TabRecord } from "../board-core.ts";

const NOW = "2026-11-09T02:00:00.000Z";
const NOW_MS = Date.parse(NOW);

function rec(partial: Partial<TabRecord> & { label: string }): TabRecord {
	return { project: "p", status: "running", lastAt: NOW, ...partial };
}

/* ------------------------------------------------------------------ */
/* B 纯逻辑：消亡判定与标记                                              */
/* ------------------------------------------------------------------ */

test("isTabAliveByLabel：映射缺失保守存活；windowId 不在存活集=消亡", () => {
	const byLabel = new Map([["a", "@1"], ["b", "@2"]]);
	const alive = new Set(["@1"]);
	assert.equal(isTabAliveByLabel("a", byLabel, alive), true);
	assert.equal(isTabAliveByLabel("b", byLabel, alive), false);
	// 未知 label（无映射）：保守存活，宁可漏杀不误杀
	assert.equal(isTabAliveByLabel("zzz", byLabel, alive), true);
});

test("deadRowsInLedger：只扫 running；已回执/已自退/已关闭/已消亡不动", () => {
	const tabs = {
		run: rec({ label: "run" }),
		rep: rec({ label: "rep", status: "reported" }),
		ext: rec({ label: "ext", status: "exited" }),
		cls: rec({ label: "cls", status: "closed" }),
		dead: rec({ label: "dead", status: "dead-inferred" }),
	};
	const byLabel = new Map([
		["run", "@9"],
		["rep", "@9"],
		["ext", "@9"],
		["cls", "@9"],
		["dead", "@9"],
	]);
	const dead = deadRowsInLedger(tabs, byLabel, new Set()); // 存活集合空
	assert.deepEqual(dead, ["run"]);
});

test("applyDeadRows：标记 running 行 → dead-inferred + 时间 + 理由；行保留；空集返回原引用", () => {
	const tabs = { a: rec({ label: "a" }), b: rec({ label: "b", status: "reported" }) };
	const next = applyDeadRows(tabs, ["a", "b"], NOW); // b 非 running：不动
	assert.equal(next.a.status, "dead-inferred");
	assert.equal(next.a.deadAt, NOW);
	assert.equal(next.a.deadReason, DEAD_REASON_DEFAULT);
	assert.equal(next.b.status, "reported");
	assert.ok(next !== tabs);
	// 行保留：键还在
	assert.ok("b" in next);
	assert.equal(applyDeadRows(tabs, [], NOW), tabs);
});

test("staleSnapshotFiles：只挑过期 .status.json", () => {
	const now = NOW_MS;
	const entries = [
		{ name: "a.status.json", mtimeMs: now - 25 * 3600 * 1000 },
		{ name: "b.status.json", mtimeMs: now - 1000 },
		{ name: "c.json", mtimeMs: now - 99 * 3600 * 1000 },
	];
	assert.deepEqual(staleSnapshotFiles(entries, 24 * 3600 * 1000, now), ["a.status.json"]);
});

/* ------------------------------------------------------------------ */
/* A tab_note：补丁组装 + 写入 + 渲染                                    */
/* ------------------------------------------------------------------ */

test("buildNotePatch：覆盖写与空串清除", () => {
	const set = buildNotePatch("old", " 新笔记 ", "origin", NOW);
	assert.equal(set.cleared, false);
	assert.equal(set.patch.note, " 新笔记 "); // 纯存原文（只 trim 判空，不改正文）
	assert.equal(set.patch.noteUpdatedAt, NOW);
	assert.equal(set.patch.noteAuthor, "origin");
	const clear = buildNotePatch("old", "  ", "origin", NOW);
	assert.equal(clear.cleared, true);
	assert.equal(clear.patch.note, undefined);
});

test("writeTabNote：覆盖写→更新→清除；行不存在时最小行创建", async () => {
	const root = mkdtempSync(join(tmpdir(), "pps-note-"));
	process.env.PI_PROJECT_SWITCHER_STATE_ROOT = root;
	process.env.PI_PROJECT_SWITCHER_BOARD_DIR = join(root, "board");
	const { writeTabNote } = await import("../board.ts");
	const sid = "s-note";
	try {
		const r1 = writeTabNote(sid, "tab-a", "第一版", "origin", NOW);
		assert.deepEqual(r1, { ok: true, cleared: false });
		let ledger = JSON.parse(readFileSync(join(root, "board", `${sid}.json`), "utf8"));
		assert.equal(ledger.tabs["tab-a"].note, "第一版");
		assert.equal(ledger.tabs["tab-a"].status, "running");
		// 覆盖写
		writeTabNote(sid, "tab-a", "第二版", "origin", "2026-11-09T03:00:00.000Z");
		ledger = JSON.parse(readFileSync(join(root, "board", `${sid}.json`), "utf8"));
		assert.equal(ledger.tabs["tab-a"].note, "第二版");
		// 空串清除
		const r3 = writeTabNote(sid, "tab-a", "", "origin");
		assert.deepEqual(r3, { ok: true, cleared: true });
		ledger = JSON.parse(readFileSync(join(root, "board", `${sid}.json`), "utf8"));
		assert.ok(!("note" in ledger.tabs["tab-a"]) || ledger.tabs["tab-a"].note === undefined);
	} finally {
		delete process.env.PI_PROJECT_SWITCHER_STATE_ROOT;
		delete process.env.PI_PROJECT_SWITCHER_BOARD_DIR;
		rmSync(root, { recursive: true, force: true });
	}
});

test("renderBoard --detail：笔记仅 detail 显示；超 7 天标灰提示；主表不占位", () => {
	const fresh = rec({ label: "f", note: "观察用备注", noteUpdatedAt: NOW, noteAuthor: "origin" });
	const stale = rec({ label: "s", note: "旧备注", noteUpdatedAt: new Date(NOW_MS - 8 * 24 * 3600 * 1000).toISOString(), noteAuthor: "origin" });
	assert.equal(noteStale(fresh.noteUpdatedAt, NOW_MS), false);
	assert.equal(noteStale(stale.noteUpdatedAt, NOW_MS), true);

	const main = renderBoard([fresh], { nowMs: NOW_MS, dedupeDebt: false });
	assert.ok(!main.includes("观察用备注"), "主表不占位");
	const detail = renderBoard([fresh], { nowMs: NOW_MS, detail: true });
	assert.ok(detail.includes("Note: 观察用备注"));
	assert.ok(!detail.includes("可能过期"));
	const detailStale = renderBoard([stale], { nowMs: NOW_MS, detail: true });
	assert.ok(detailStale.includes("已超 7 天未更新，可能过期"));
});

/* ------------------------------------------------------------------ */
/* B 磁盘接线：reconcileLedgers（注入存活集合，不依赖 tmux）              */
/* ------------------------------------------------------------------ */

test("reconcileLedgers：registry 有行但 tmux 无窗 → 台账 running 行标已消亡(推断)，行保留；reported 不动；过期快照缓存可删", async () => {
	const root = mkdtempSync(join(tmpdir(), "pps-rec-"));
	const boardDir = join(root, "board");
	const ctl = join(root, "ctl");
	mkdirSync(boardDir, { recursive: true });
	mkdirSync(ctl, { recursive: true });
	process.env.PI_PROJECT_SWITCHER_STATE_ROOT = root;
	process.env.PI_PROJECT_SWITCHER_BOARD_DIR = boardDir;
	try {
		// 台账：一行 running（窗口 @9 已消亡）、一行 reported（不动）
		const ledgerPath = join(boardDir, "s-origin.json");
		writeFileSync(ledgerPath, JSON.stringify({
			v: 1,
			updatedAt: NOW,
			tabs: {
				gone: rec({ label: "gone" }),
				done: rec({ label: "done", status: "reported", outcome: "ok" }),
			},
		}, null, "\t"));
		// registry：label→windowId 映射（@9 不在存活集合）
		const registryFile = join(root, "tabs.json");
		writeFileSync(registryFile, JSON.stringify({ tabs: [
			{ windowId: "@9", label: "gone", project: "p" },
			{ windowId: "@8", label: "done", project: "p" },
		] }, null, "\t"));
		// 快照缓存：一过期一新鲜
		const oldSnap = join(ctl, "old.status.json");
		const newSnap = join(ctl, "new.status.json");
		writeFileSync(oldSnap, "{}");
		writeFileSync(newSnap, "{}");
		const oldT = (NOW_MS - 48 * 3600 * 1000) / 1000;
		utimesSync(oldSnap, oldT, oldT);

		const { reconcileLedgers } = await import("../reconcile.ts");
		const res = await reconcileLedgers({
			boardDir,
			registryFile,
			aliveWindowIds: new Set(["@8"]), // @9 已消亡
		});
		assert.deepEqual(res.marked, ["gone"]);
		assert.deepEqual(res.prunedSnapshots.sort(), ["old.status.json"]);
		assert.ok(!existsSync(oldSnap));
		assert.ok(existsSync(newSnap));

		const after = JSON.parse(readFileSync(ledgerPath, "utf8"));
		assert.equal(after.tabs.gone.status, "dead-inferred");
		assert.equal(after.tabs.gone.deadReason, DEAD_REASON_DEFAULT);
		assert.ok(after.tabs.gone.deadAt); // 时间记录在案
		assert.equal(after.tabs.done.status, "reported", "已回执相位不得改写");

		// 幂等：再跑一轮不再改
		const res2 = await reconcileLedgers({ boardDir, registryFile, aliveWindowIds: new Set() });
		assert.deepEqual(res2.marked, []);
	} finally {
		delete process.env.PI_PROJECT_SWITCHER_STATE_ROOT;
		delete process.env.PI_PROJECT_SWITCHER_BOARD_DIR;
		rmSync(root, { recursive: true, force: true });
	}
});

/* ------------------------------------------------------------------ */
/* C watchdog 存活核对                                                   */
/* ------------------------------------------------------------------ */

test("watchdog 存活核对：窗口已关的 tab 不再 overdue 告警；已消亡相位行不进扫描", async () => {
	const { evaluateSignals } = await import("../watchdog-core.ts");
	const { filterDeadSignals } = await import("../watchdog.ts");
	const th = { questionMin: 30, silentMin: 45, cmdMin: 10, overdueMin: 60, idleMin: 30, errBurst: 3, cooldownMin: 60, globalCooldownMin: 0 };
	const now = NOW_MS;
	const ledgers = [{
		originSessionId: "s-origin",
		updatedAt: NOW,
		tabs: {
			gone: { label: "gone", project: "p", status: "running", lastAt: new Date(now - 120 * 60000).toISOString() },
		},
	}];
	const overdue = evaluateSignals(ledgers, [], th, now).filter((s) => s.kind === "overdue");
	assert.equal(overdue.length, 1);
	// 窗口不在存活集合 → 过滤（filterDeadSignals，与 GC 共享 isTabAliveByLabel）
	const byLabel = new Map([["gone", "@9"]]);
	const filtered = filterDeadSignals(overdue, byLabel, new Set(["@8"]));
	assert.deepEqual(filtered, []);
	// 窗口存活 → 保留
	assert.equal(filterDeadSignals(overdue, byLabel, new Set(["@9"])).length, 1);
	// deps 缺省（无存活信息）→ 退回旧行为，不过滤
	assert.equal(filterDeadSignals(overdue, undefined, undefined).length, 1);
	// 已消亡相位行：evaluateSignals 入口即不产 overdue/未答
	const deadLedgers = [{ originSessionId: "s", updatedAt: NOW, tabs: { gone: { label: "gone", project: "p", status: "dead-inferred", lastAt: new Date(now - 120 * 60000).toISOString(), pendingQuestions: 2 } } }];
	assert.deepEqual(evaluateSignals(deadLedgers, [], th, now), []);
});
