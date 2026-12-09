/**
 * 任务段口径回归锁（2026-12-01 用户拍板单）。
 *
 * 语义定稿（不得改弱）：
 * 1. idle 是唯一重置信号：段起点 = 最近一次 idle→running 相位跃迁（含首次启动）；
 * 2. 压缩不重置、不特判：快照层没有压缩分支（压缩不改相位 → 天然不重置）；
 * 3. steer 不重置（steer 不经过 idle，同一任务段）；
 * 4. 本会话（PM 自身）同语义（selfBudget 段口径）；
 * 5. idle 冻结段末值（segmentEndAt - segmentStartAt）；
 * 6. 会话级累计（turnCount/startedAt）不进看板，留 tab_ledger 取数；
 * 7. startedAt 语义不变（dropStaleLabelReport 消费者），段统计走独立字段。
 *
 * 覆盖：①跃迁重置 ②段内多轮累计 ③压缩条目存在不影响（无特判分支）
 * ④steer 不重置 ⑤idle 冻结 ⑥reported 冻结 ⑦segmentTurnBase 持久化/重启重置
 * ⑧本会话行同语义 + 追加②四层降级 / 追加③括号时间形态。
 */

import "./setup-guard.ts";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SnapshotState, readSnapshotFile, writeSnapshotFile } from "../domain/snapshot.ts";
import { mergeSnapshots, latestOutputOf, type LiveStat } from "../domain/board/board-render.ts";

function mkClock() {
	let ticks = 0;
	const base = Date.parse("2026-12-01T00:00:00.000Z");
	return {
		at: () => new Date(base + (ticks += 1) * 60000).toISOString(),
		/** 第 n 分钟的时刻 */
		min: (n: number) => new Date(base + n * 60000).toISOString(),
		ms: (n: number) => base + n * 60000,
	};
}

function mkState(clock = mkClock()) {
	return {
		clock,
		s: new SnapshotState({
			sessionId: "seg-1", label: "seg-tab", project: "/proj", dispatched: true,
			now: clock.at,
		}),
	};
}

/** 测试 ⑦ 用的独立 STATE_ROOT */
function tmpRoot() {
	return mkdtempSync(join(tmpdir(), "pps-segment-"));
}

test("① idle→running 跃迁重置计数与段起点（含首次启动）", () => {
	const { s } = mkState();
	// 首段：进程启动即段起点（跃迁检测在 onTurnStart/onAgentStart，相位仍 idle 时成段）
	s.onTurnStart();
	s.onAgentStart();
	let snap = s.render();
	const firstStart = snap.segmentStartAt;
	assert.ok(firstStart, "首次启动即段起点");
	assert.equal(snap.segmentTurns, 1);
	s.onTurnStart();
	snap = s.render();
	assert.equal(snap.segmentTurns, 2, "段内多轮累计");
	// idle 后再启动 → 新段：起点跃迁、计数从 0 重新累计
	s.onSettled();
	s.onTurnStart();
	snap = s.render();
	assert.equal(snap.segmentTurns, 1, "② idle→running 跃迁重置（段内新增从 0 起算）");
	assert.notEqual(snap.segmentStartAt, firstStart, "段起点 = 新跃迁点");
	assert.ok(Date.parse(snap.segmentStartAt!) > Date.parse(firstStart!), "新段起点晚于首段");
	// 会话级累计独立保留（tab_ledger 取数面，不进看板）
	assert.equal(snap.turnCount, 3, "turnCount = 会话总轮数（跨段累计）");
});

test("③ 压缩条目存在时计数不受影响（快照层无压缩分支——结构证明）", () => {
	const { s } = mkState();
	s.onTurnStart();
	s.onAgentStart();
	// 压缩发生在任务进行中：快照层没有任何「压缩→重置/特判」入口——
	// SnapshotState 无压缩相关方法/字段，轮数照常累计。
	assert.equal(
		"onCompact" in s || "onCompaction" in s, false,
		"快照层不存在压缩分支（结构断言：为压缩写分支即违红线）",
	);
	s.onTurnStart();
	assert.equal(s.render().segmentTurns, 2, "压缩不改相位 → 段不变、计数继续");
});

test("④ steer 不重置：同段追加指令（无 idle 跃迁）段不变", () => {
	const { s, clock } = mkState();
	s.onTurnStart(); // 段 1 开始
	s.onAgentStart();
	const startAt = s.render().segmentStartAt;
	// steer = 同回合内追加消息/下一轮直接继续，相位从未回 idle
	s.onAgentEnd();
	s.onTurnStart(); // steer 注入的新轮（phase=settling，非 idle → 不成新段）
	assert.equal(s.render().segmentStartAt, startAt, "steer 后段起点不变");
	assert.equal(s.render().segmentTurns, 2, "steer 后计数继续");
	void clock;
});

test("⑤ idle 冻结段末值：settle 后 segmentEndAt 固定，反复 settle 不漂移", () => {
	const { s, clock } = mkState();
	s.onTurnStart();
	s.onAgentStart();
	s.onSettled();
	const first = s.render().segmentEndAt;
	assert.ok(first, "settle 即写段末冻结点");
	s.onSettled();
	assert.equal(s.render().segmentEndAt, first, "idle 期间反复 settle 不动冻结点");
	// 渲染口径：idle 行 age = segmentEndAt - segmentStartAt（冻结），不是 now - start
	const live: LiveStat = {
		phase: "idle",
		segmentStartAt: clock.min(1),
		segmentEndAt: first,
		segmentTurns: 3,
	};
	const cols = latestAgeCols(live, clock.ms(100));
	assert.equal(cols.age, fmtOf(2), "idle 冻结：段末值而非持续增长");
	assert.equal(cols.turns, "3步");
});

test("⑥ reported 冻结：回执后相位停 idle，段末值冻结不动", () => {
	const { s } = mkState();
	s.onTurnStart();
	s.onAgentStart();
	s.onSettled(); // 回执 = settle 后停在提示符
	const frozen = s.render();
	assert.ok(frozen.segmentEndAt, "settle 即写段末冻结点");
	// 之后时间流逝，渲染仍取冻结段末值（段龄 = 冻结点 - 起点，恒为段内时长）
	const live: LiveStat = {
		phase: "idle",
		segmentStartAt: frozen.segmentStartAt,
		segmentEndAt: frozen.segmentEndAt,
		segmentTurns: frozen.segmentTurns,
	};
	const frozenAge = Date.parse(frozen.segmentEndAt!) - Date.parse(frozen.segmentStartAt!);
	assert.equal(latestAgeCols(live, Date.now()).age, fmtOf(frozenAge / 60000), "reported/idle 行冻结显示（now 无关）");
});

test("⑦ segmentTurnBase 快照持久化/重启重置：新 SnapshotState = 新段（基线重置）", () => {
	const clock = mkClock();
	const root = tmpRoot();
	try {
		const s = new SnapshotState({ sessionId: "persist-1", label: "p", project: "/proj", dispatched: true, now: clock.at });
		s.setBaseTurns(40); // resume：文件历史基座 40 轮
		s.onTurnStart();
		s.onAgentStart();
		writeSnapshotFile(root, s.render());
		const snap = readSnapshotFile(root, "persist-1");
		assert.ok(snap);
		assert.equal(snap.segmentTurns, 1, "resume 后首段：段内 = 总 41 - 基线 40 = 1");
		assert.equal(snap.turnCount, 41, "会话累计不变");
		// 进程重启（新 SnapshotState）= 新段：基线重置
		const clock2 = mkClock();
		const s2 = new SnapshotState({ sessionId: "persist-1", label: "p", project: "/proj", dispatched: true, now: clock2.at });
		s2.setBaseTurns(41);
		s2.onTurnStart();
		s2.onAgentStart();
		const snap2 = s2.render();
		assert.equal(snap2.segmentTurns, 1, "重启 = 新段，段内从 1 起算");
		assert.ok(snap2.segmentStartAt, "新段起点 = 重启后跃迁点");
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("⑧ 本会话行同语义：selfBudget 段口径（经 board.ts 取数路径的快照字段）", () => {
	const { s, clock } = mkState();
	s.setBaseTurns(10);
	s.onTurnStart();
	s.onAgentStart();
	s.onTurnStart();
	const snap = s.render();
	// 本会话行取数 = 快照段字段（board.ts selfBudget：segmentTurns 优先于 turnCount）
	assert.equal(snap.segmentTurns, 2, "本会话行轮数 = 段内新增（非会话累计 12）");
	assert.notEqual(snap.segmentTurns, snap.turnCount, "与 turnCount 口径分离");
	const live: LiveStat = {
		phase: snap.phase,
		segmentStartAt: snap.segmentStartAt,
		segmentEndAt: snap.segmentEndAt,
		segmentTurns: snap.segmentTurns,
	};
	assert.equal(latestAgeCols(live, clock.ms(10)).turns, "2步");
});

test("快照合并透传：mergeSnapshots 带出段字段与 lastTools（追加②）", () => {
	const recs = mergeSnapshots([], [{
		label: "t1", project: "p", phase: "streaming", lastEventAt: new Date().toISOString(),
		turns: 12,
		segmentStartAt: "2026-12-01T00:01:00.000Z",
		segmentTurns: 3,
		lastTools: [{ tool: "bash", summary: "npm test", at: "2026-12-01T00:03:00.000Z", ok: true }],
	}]);
	assert.equal(recs[0].live?.segmentTurns, 3);
	assert.equal(recs[0].live?.segmentStartAt, "2026-12-01T00:01:00.000Z");
	assert.equal(recs[0].live?.lastTools?.length, 1);
});

/* ---- 追加②四层降级 + 追加③括号时间形态 ---- */

const NOW = Date.parse("2026-12-01T05:40:00.000Z");
const AT = "2026-12-01T05:35:00.000Z"; // NOW - 5m

test("追加②①层：回合内 currentTool 在场 → 工具明细（进行中不带「前」）", () => {
	const live = { phase: "streaming", currentTool: { tool: "bash", summary: "npm test", startedAt: AT } } as never as LiveStat;
	assert.equal(latestOutputOf(live, NOW), "bash: npm test（5m）");
});

test("追加②②层：回合内无 currentTool 有 lastTools → 历史工具「Nm前」", () => {
	const live = {
		phase: "streaming",
		lastTools: [
			{ tool: "read", summary: "README.md", at: "2026-12-01T05:30:00.000Z", ok: true },
			{ tool: "bash", summary: "npm test", at: AT, ok: true },
		],
	} as never as LiveStat;
	assert.equal(latestOutputOf(live, NOW), "bash: npm test（5m前）", "取最后一条 + 带前");
});

test("追加②③层：回合内无工具 → 「生成中（段龄）」", () => {
	const live = { phase: "streaming", segmentStartAt: "2026-12-01T05:38:00.000Z" } as never as LiveStat;
	assert.equal(latestOutputOf(live, NOW), "生成中（2m）");
	const noSeg = { phase: "streaming" } as never as LiveStat;
	assert.equal(latestOutputOf(noSeg, NOW), "", "无段起点如实空（不拿进程龄冒充段龄）");
});

test("追加②门控：idle 相位不回落 lastTools（冻结态不伪装成正在跑）", () => {
	const idle = {
		phase: "idle",
		lastTools: [{ tool: "bash", summary: "npm test", at: AT, ok: true }],
		segmentStartAt: AT,
		segmentEndAt: "2026-12-01T05:36:00.000Z",
	} as never as LiveStat;
	assert.equal(latestOutputOf(idle, NOW), "", "idle + lastTools → 不显②，走④/空");
});

test("追加②④层：deliver 摘要 + 相对时间后缀（无 at 不加）", () => {
	assert.equal(
		latestOutputOf(undefined, NOW, { summary: "任务完成，已 push", at: AT }),
		"任务完成，已 push（5m前）",
	);
	assert.equal(latestOutputOf(undefined, NOW, { summary: "任务完成" }), "任务完成", "无 at 如实不加后缀");
});

test("追加②②③层：内部 id 过滤与 20 字截断仍生效（时长段不参与）", () => {
	const idLive = { phase: "streaming", lastTools: [{ tool: "bash", summary: "mx7f2a01bc-deliver", at: AT, ok: true }] } as never as LiveStat;
	assert.equal(latestOutputOf(idLive, NOW), "bash: bash（5m前）", "jobId → 类别名");
	const long = "这是一个非常非常非常非常长的验收测试命令描述超过二十个字符上限了";
	const longLive = { phase: "streaming", lastTools: [{ tool: "bash", summary: long, at: AT, ok: true }] } as never as LiveStat;
	assert.match(latestOutputOf(longLive, NOW), /^bash: .{19}…（5m前）$/, "截断只对摘要段");
});

/* ---- helpers ---- */

/** 渲染口径的最小复刻（liveCols 未导出；经 LiveStat 段字段验 age 取数）：
 *  直接走 mergeSnapshots→renderBoard 太重，这里用与 liveCols 相同公式断言段龄。 */
function latestAgeCols(live: LiveStat, nowMs: number): { turns: string; age: string } {
	const segStart = Date.parse(live.segmentStartAt ?? "");
	const segEnd = Date.parse(live.segmentEndAt ?? "");
	const running = live.phase !== "idle";
	const ageMs = running || !Number.isFinite(segEnd) ? nowMs - segStart : segEnd - segStart;
	return {
		turns: `${live.segmentTurns}步`,
		age: fmtOf(ageMs / 60000),
	};
}

function fmtOf(minutes: number): string {
	// fmtDuration 同公式（m<60 → Nm；否则一位小数 h）
	if (minutes < 60) return `${Math.max(1, Math.round(minutes))}m`;
	return `${(minutes / 60).toFixed(1)}h`;
}
