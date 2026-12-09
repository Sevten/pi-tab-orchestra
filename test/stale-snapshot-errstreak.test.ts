/**
 * 补录四十一 单测——陈旧快照 errStreak 外溢致活窗假 ⚠ 的修复。
 *
 * 验收判据（用户拍板口径）：
 *  ① 陈旧快照 errStreak>0 但无窗 → 活窗行不出 ⚠；
 *  ② tmux 不可用（无归属信息）→ 保守回退旧行为（照标），不因本次修复而静默；
 *  ③ 既有异常标记语义不破（信号面命中仍标；真持有窗口的 errStreak 仍标）。
 */

import "./setup-guard.ts";
import { test } from "node:test";
import assert from "node:assert/strict";

const { renderBoard, errStreakHighWaterMark, mergeSnapshots } = await import(
	"../domain/board/board-render.ts"
);
import type { AnomalyWindowContext } from "../domain/board/board-render.ts";

const NOW = Date.parse("2026-11-18T01:00:00Z");
// identity-key-closure 单：判定键 = sessionId；测试行以 label 同值充当 sessionId。
const row = (over: Record<string, unknown> = {}) => ({
	label: "steward",
	sessionId: "steward",
	project: "p",
	status: "running" as const,
	lastAt: "t",
	...over,
});

/** 一个活窗口的判定上下文：@9 存活，label→windowId 映射由用例自定。 */
const winCtx = (mapping: Record<string, string>, alive = ["@9"]): AnomalyWindowContext => ({
	windowIdBySessionId: new Map(Object.entries(mapping)),
	aliveWindowIds: new Set(alive),
});

/* ------------------------------------------------------------------ */
/* ① 核心病灶：陈旧快照 errStreak 外溢                                     */
/* ------------------------------------------------------------------ */

test("① 陈旧快照 errStreak>0 但无窗 → 活窗行不出 ⚠（steward 假告警场景）", () => {
	// 复制实证形态：行是 running（活窗区），errStreak 来自一份窗口早已不在的陈旧快照，
	// registry 里该 label 的 windowId 已不在存活集合 → 不算窗口持有。
	const records = [row({ live: { errStreak: 3 } })];
	const ctx = winCtx({ steward: "@3" }, ["@9"]); // @3 已死
	const line = renderBoard(records, { nowMs: NOW, anomalyWindows: ctx });
	assert.ok(!line.includes("⚠异常"), `陈旧快照不得外溢 ⚠：\n${line}`);
	assert.match(line, /\| steward \|/m, "行本身仍在（修的是标记不是行集；2026-11-24 表格形态）");
});

test("① 缺省上下文（旧调用点）保持旧行为：errStreak>0 照标（零回归）", () => {
	const line = renderBoard([row({ live: { errStreak: 3 } })], { nowMs: NOW });
	assert.match(line, /⚠异常/, "未接入窗口上下文的调用点行为不变");
});

test("① 无主快照行（orphan-snapshot）errStreak>0 不标 ⚠（进程已不在，残留不告警）", () => {
	const records = [row({ status: "orphan-snapshot" as const, live: { errStreak: 5 } })];
	const line = renderBoard(records, { nowMs: NOW, anomalyWindows: winCtx({}) });
	assert.ok(!line.includes("⚠异常"), line);
});

test("① 已退/已关闭行 errStreak>0 不标 ⚠", () => {
	for (const status of ["exited", "closed", "dead-inferred"] as const) {
		const records = [{ label: "gone", sessionId: "gone", project: "p", status, lastAt: "t", live: { errStreak: 4 } }];
		const line = renderBoard(records, { nowMs: NOW, anomalyWindows: winCtx({ gone: "@9" }) });
		assert.ok(!line.includes("⚠异常"), `${status} 行不得标 ⚠：${line}`);
	}
});

/* ------------------------------------------------------------------ */
/* ② 保守回退                                                          */
/* ------------------------------------------------------------------ */

test("② tmux 不可用（无窗口上下文）→ 保守照标，不因修复而静默", () => {
	const r = row({ live: { errStreak: 3 } });
	assert.equal(errStreakHighWaterMark(r, undefined), true, "无上下文 = 全认（行为同旧版）");
	const line = renderBoard([r], { nowMs: NOW, anomalyWindows: undefined });
	assert.match(line, /⚠异常/, line);
});

test("② 无从判定（registry 无该 label，但有 legacy 且未命中）→ 不标；verdict=unknown 时保守照标", () => {
	// 有 windowId 映射但已死 → none → 不标
	assert.equal(
		errStreakHighWaterMark(row({ live: { errStreak: 2 } }), winCtx({ steward: "@1" }, ["@9"])),
		false,
	);
	// 无 sessionId 行（考古）→ unknown（无从判定）→ 保守照标
	assert.equal(errStreakHighWaterMark({ label: "x", project: "p", status: "running" as const, lastAt: "t", live: { errStreak: 2 } }, winCtx({})), true);
	// legacy 第二判定路径命中（窗口名 / 会话新鲜）→ 视为持有 → 照标
	assert.equal(
		errStreakHighWaterMark(row({ live: { errStreak: 2 } }), {
			windowIdBySessionId: new Map(),
			aliveWindowIds: new Set(),
			fresh: { freshSessions: new Set(["steward"]) }, // 键 = sessionId
		}),
		true,
	);
});

/* ------------------------------------------------------------------ */
/* ③ 既有语义不破                                                       */
/* ------------------------------------------------------------------ */

test("③ 真持有窗口的 errStreak 仍标 ⚠（不误杀真异常）", () => {
	const records = [row({ live: { errStreak: 3 } })];
	const line = renderBoard(records, { nowMs: NOW, anomalyWindows: winCtx({ steward: "@9" }) });
	assert.match(line, /⚠异常/, line);
});

test("③ 信号面命中（watchdog 现扫活信号）不受窗口门禁影响，照标 ⚠", () => {
	const records = [row({ label: "api-1", live: { errStreak: 0 } })];
	const line = renderBoard(records, {
		nowMs: NOW,
		anomalyLabels: new Set(["api-1"]),
		anomalyWindows: winCtx({ "api-1": "@1" }, ["@9"]), // 窗口已死
	});
	assert.match(line, /⚠异常/, "信号面命中不看本门禁（信号自身已做存活核对）");
});

test("③ errStreak=0 的行永不标 ⚠（无异常）", () => {
	const line = renderBoard([row()], {
		nowMs: NOW,
		anomalyWindows: winCtx({ steward: "@9" }),
	});
	assert.ok(!line.includes("⚠异常"), line);
});

/* ------------------------------------------------------------------ */
/* ① 端到端形态：mergeSnapshots 的陈旧快照 → renderBoard 行             */
/* ------------------------------------------------------------------ */

test("① 端到端：陈旧快照经 mergeSnapshots 合入活窗行后，标记由窗口持有决定", () => {
	// 台账里有活行（reported = 窗口仍持），陈旧快照带 errStreak 但窗口已不在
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
	assert.equal(merged[0].live?.errStreak, 3, "合并层确实带上了 errStreak（病灶前提）");
	assert.equal(errStreakHighWaterMark(merged[0], winCtx({ steward: "@1" }, ["@9"])), false, "无窗 → 不计");
	assert.equal(errStreakHighWaterMark(merged[0], winCtx({ steward: "@9" })), true, "有窗 → 照计");
	// renderBoard：reported 行无义务 → 折进「历史」（三区口径），故用 --full 形态验证行仍在
	const board = renderBoard(merged as never, { nowMs: NOW, collapse: false });
	assert.match(board, /steward/, "行仍在（--full 全史展开）");
	const collapsed = renderBoard(merged as never, { nowMs: NOW, collapse: true });
	assert.match(collapsed, /…历史 1 单/, "默认视图折进历史计数行（三区口径不因本修复改变）");
});

/* ------------------------------------------------------------------ */
/* 实施要求 A 追加：fiveStateOf / --status 筛选 同源门禁                  */
/* ------------------------------------------------------------------ */

const { fiveStateOf } = await import("../domain/board/board-render.ts");
const { applyBoardFilter } = await import("../domain/board-filter.ts");

test("A① fiveStateOf：陈旧快照 errStreak 外溢的行不再判「异常」（窗口前提生效）", () => {
	// reported 行（有主，非 running）＋陈旧快照 errStreak，窗口已不在
	const r = { label: "steward", sessionId: "steward", project: "p", status: "reported" as const, lastAt: "t", live: { errStreak: 3 } };
	assert.equal(fiveStateOf(r, winCtx({ steward: "@1" }, ["@9"])), "已结束", "无窗 → 不判异常");
	assert.equal(fiveStateOf(r, winCtx({ steward: "@9" })), "异常", "真持有窗口 → 照判异常");
});

test("A① fiveStateOf：缺省第二参保持旧行为（旧调用点零回归）", () => {
	const r = { label: "steward", sessionId: "steward", project: "p", status: "reported" as const, lastAt: "t", live: { errStreak: 3 } };
	assert.equal(fiveStateOf(r), "异常");
});

test("A② orphan-snapshot 特判退役（机械对账拍板 C，2026-11-24）：历史残留行不再判「异常」", () => {
	// orphan-snapshot 状态已退役——无主快照行由 annotateSnapshotRunning 判死
	//（dead-inferred），fiveStateOf 不再有 orphan → 异常 分支
	const r = { label: "ghost", project: "p", status: "orphan-snapshot" as const, lastAt: "t" };
	assert.equal(fiveStateOf(r, winCtx({}, [])), "已结束");
	assert.equal(fiveStateOf(r), "已结束");
});

test("A③ tmux 不可用（无上下文）→ status=异常 保守照筛，不因修复而整块静默", () => {
	const rows = [{ label: "steward", sessionId: "steward", project: "p", status: "reported" as const, lastAt: "t", live: { errStreak: 3 } }];
	assert.equal(applyBoardFilter(rows, { status: "异常" }).rows.length, 1, "缺省 = 全认（旧行为）");
	assert.equal(
		applyBoardFilter(rows, { status: "异常" }, { anomalyWindows: undefined }).rows.length,
		1,
		"无上下文 = 全认",
	);
});

test("A④ applyBoardFilter：陈旧外溢行不出现在 status=异常，真持有行仍出", () => {
	const stale = { label: "steward", sessionId: "steward", project: "p", status: "reported" as const, lastAt: "t", live: { errStreak: 3 } };
	const live = { label: "api-1", sessionId: "api-1", project: "p", status: "reported" as const, lastAt: "t", live: { errStreak: 2 } };
	const ctx = winCtx({ steward: "@1", "api-1": "@9" }, ["@9"]); // steward 窗口已死，api-1 活
	const hit = applyBoardFilter([stale, live], { status: "异常" }, { anomalyWindows: ctx });
	assert.deepEqual(hit.rows.map((r) => r.label), ["api-1"], "只筛出真持有窗口的异常行");
	assert.equal(hit.total, 2, "total 仍是过滤前行数（口径不变）");
});

/* ------------------------------------------------------------------ */
/* 验收清单逐条对照（用户实施要求 4）——五个验收点各一条显式用例        */
/* ------------------------------------------------------------------ */

test("验收①：陈旧快照 errStreak>0 + 无窗 → 活窗行不出 ⚠", () => {
	const line = renderBoard(
		[row({ live: { errStreak: 3 } })],
		{ nowMs: NOW, anomalyWindows: winCtx({ steward: "@1" }, ["@9"]) }, // 映射指向已死窗口
	);
	assert.ok(!line.includes("⚠异常"), line);
});

test("验收②：窗口持有 + errStreak>0 → 出 ⚠", () => {
	const line = renderBoard(
		[row({ live: { errStreak: 3 } })],
		{ nowMs: NOW, anomalyWindows: winCtx({ steward: "@9" }) }, // @9 存活
	);
	assert.match(line, /⚠异常/, line);
});

test("验收③：anomalyLabels 命中仍出 ⚠（不受本改动影响）", () => {
	const line = renderBoard(
		[row({ label: "api-1" })],
		{
			nowMs: NOW,
			anomalyLabels: new Set(["api-1"]),
			anomalyWindows: winCtx({ "api-1": "@1" }, ["@9"]), // 即便窗口已死也照标
		},
	);
	assert.match(line, /⚠异常/, line);
});

test("验收④（拍板 C 修订）：orphan-snapshot 历史残留行不再判「异常」——无主快照无窗即死", () => {
	const orphan = { label: "ghost", project: "p", status: "orphan-snapshot" as const, lastAt: "t" };
	assert.equal(fiveStateOf(orphan), "已结束");
	assert.equal(fiveStateOf(orphan, winCtx({}, [])), "已结束");
	// 对照：同一 label 若状态是 reported 且 errStreak=0 → 不是异常
	assert.equal(fiveStateOf({ ...orphan, status: "reported" as const }), "已结束");
});

test("验收⑤：tmux 不可用 → 回退旧行为（⚠ 照标、status 照筛）", () => {
	const r = row({ live: { errStreak: 3 } });
	// 渲染面
	assert.match(renderBoard([r], { nowMs: NOW, anomalyWindows: undefined }), /⚠异常/);
	// 判定函数面
	assert.equal(errStreakHighWaterMark(r, undefined), true);
	// 筛选面（用 reported 行：running 会先命中「在跑」分支，与 errStreak 无关）
	const reported = { label: "steward", project: "p", status: "reported" as const, lastAt: "t", live: { errStreak: 3 } };
	assert.equal(applyBoardFilter([reported], { status: "异常" }, { anomalyWindows: undefined }).rows.length, 1);
});
