/**
 * §15 机械形态测试（BOARD-EVENTS-UNIFY §15 定稿）：进/出两计数、机械三元组
 * 相位、默认视图（活窗+欠账）、门铃行带名；goal/startedAt 持久化保留
 * （承诺清单退役为过滤条件后，goal 仍是事件层投影字段）。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { foldProjection, inheritGoal, readProjection } from "../projection.ts";
import {
	countsCol,
	countsRoster,
	countsStateOf,
	countsKey,
	countsLine,
	isLiveOrDebtRow,
	mechPhaseOf,
	renderBoard,
	type TabRecord,
} from "../board-core.ts";
import { extractGoal } from "../dispatch.ts";

const T0 = "2026-11-10T10:00:00.000Z";

/** 构造 TabRecord。 */
function rec(patch: Partial<TabRecord> & { label: string }): TabRecord {
	return { project: "p", status: "running", lastAt: T0, ...patch };
}

test("fold: spawn 事件带 goal → 投影 goal/startedAt；取首个非空不可原地改写", () => {
	const proj = foldProjection([
		{ v: 1, id: "e1", at: T0, type: "spawn", tab: "a", sessionId: "s1", goal: "实施单 P3b" },
		{ v: 1, id: "e2", at: "2026-11-10T11:00:00.000Z", type: "spawn", tab: "a", sessionId: "s1", goal: "后来的 goal 不覆盖" },
	]);
	const t = proj.tabs.get("a")!;
	assert.equal(t.goal, "实施单 P3b");
	assert.equal(t.startedAt, T0);
});

test("fold: 无 goal 事件（旧流）→ goal 缺省，投影不炸", () => {
	const proj = foldProjection([{ v: 1, id: "e1", at: T0, type: "spawn", tab: "old" }]);
	const t = proj.tabs.get("old")!;
	assert.equal(t.goal, undefined);
	assert.equal(t.startedAt, T0);
});

test("mechPhaseOf：机械三元组——回合内/空闲/已退；已回执默认空闲（settle 后停在提示符）", () => {
	assert.equal(mechPhaseOf(rec({ label: "r1", status: "running" })), "回合内");
	assert.equal(mechPhaseOf(rec({ label: "r2", status: "running", live: { phase: "idle" } })), "空闲");
	assert.equal(mechPhaseOf(rec({ label: "r3", status: "reported" })), "空闲");
	assert.equal(mechPhaseOf(rec({ label: "r4", status: "reported", live: { phase: "streaming" } })), "回合内");
	assert.equal(mechPhaseOf(rec({ label: "r5", status: "exited" })), "已退");
	assert.equal(mechPhaseOf(rec({ label: "r6", status: "orphan-snapshot" })), "空闲");
});

test("countsCol / countsKey / countsLine：进 N（⚑提问）· 出 N 驱动判变", () => {
	assert.equal(countsCol(rec({ label: "a", counts: { inCount: 2, inQuestions: 1, outCount: 1, unread: 0 } })), "进 2⚑·出 1");
	assert.equal(countsCol(rec({ label: "a", counts: { inCount: 3, inQuestions: 0, outCount: 0, unread: 0 } })), "进 3");
	assert.equal(countsCol(rec({ label: "a" })), "—");
	// 键只由 活窗/进/出 驱动
	assert.notEqual(countsKey([rec({ label: "a" })]), countsKey([rec({ label: "a", counts: { inCount: 1, inQuestions: 0, outCount: 0, unread: 0 } })]));
	assert.match(countsLine([rec({ label: "a", counts: { inCount: 2, inQuestions: 1, outCount: 0, unread: 0 } })]), /活窗 1 · 进 2⚑1 · 出 0/);
});

test("isLiveOrDebtRow：活窗与欠账行进默认视图；出 N 不单独成行（2026-11-11 口径修正）；已退无欠账折叠", () => {
	assert.equal(isLiveOrDebtRow(rec({ label: "live", status: "running" })), true);
	assert.equal(isLiveOrDebtRow(rec({ label: "debt", status: "exited", counts: { inCount: 1, inQuestions: 0, outCount: 0, unread: 0 } })), true);
	assert.equal(isLiveOrDebtRow(rec({ label: "down", status: "exited", counts: { inCount: 0, inQuestions: 0, outCount: 2, unread: 0 } })), false, "出向欠账不单独成行（§5 欠账判据=进 N>0 或处置欠账；出 N 经明细列/--all 呈现）");
	assert.equal(isLiveOrDebtRow(rec({ label: "settled", status: "reported" })), false);
});

test("countsRoster：搭便车行级浓缩——默认视图全量行（无折叠）、±归因、退场 -label、空视图单行", () => {
	const c = (i: number, qi = 0, o = 0) => ({ inCount: i, inQuestions: qi, outCount: o, unread: 0 });
	const prev = new Map<string, ReturnType<typeof c>>([
		["a", c(1)],
		["gone", c(1)], // 退场：计数归零出视图 → -gone
	]);
	const now = [
		rec({ label: "a", status: "running", counts: c(2, 0, 1) }), // 进/出涨 → +a
		rec({ label: "b", status: "running", counts: c(1, 1) }), // 新进视图 + ⚑ → +b（⚑行置顶）
		rec({ label: "still", status: "reported", counts: c(1) }), // 新进视图（欠账行=空闲活窗）→ +still
		rec({ label: "gone", status: "reported", counts: c(0) }), // 出视图
	];
	const line = countsRoster(now, prev, { nowMs: Date.parse(T0) });
	const rows = line.split("\n");
	assert.match(rows[0], /活窗 3 · 进 4⚑1 · 出 1/);
	assert.ok(!rows[0].includes("+"), "归因在行前缀，不在总数行");
	assert.equal(rows.length, 5, `全量 3 行 + 退场 1 行 + 表头，实际：${rows.length}`);
	assert.match(rows[1], /^\+b · .* · 进 1⚑/);
	assert.match(rows[2], /^\+a · /);
	assert.match(rows[3], /^\+still · /);
	assert.ok(rows.includes("-gone"), "退场 label 单独行");
	// prev 缺省（会话首推）：纯呈现零标注
	const first = countsRoster(now, undefined, { nowMs: Date.parse(T0) });
	assert.ok(!first.split("\n").slice(1).some((l) => /^[+-]/.test(l)), first);
	// 空视图：单行
	assert.equal(countsRoster([rec({ label: "x", status: "exited" })]), "[tab 计数] 活窗 0 · 无欠账（明细 tab_board / portfolio）");
	// 判变状态域 = 默认视图（isLiveOrDebtRow），域外行不进状态
	const st = countsStateOf(now);
	assert.equal(st.size, 3);
	assert.deepEqual(st.get("a"), { inCount: 2, inQuestions: 0, outCount: 1, unread: 0 });
	assert.equal(st.has("gone"), false, "出视图行不进状态域");
	// 无变化：marks 全空（判变键层拦截注入；此处验证渲染层一致性）
	const same = countsRoster(now, countsStateOf(now), { nowMs: Date.parse(T0) });
	assert.ok(!same.split("\n").slice(1).some((l) => /^[+-]/.test(l)), same);
});

test("extractGoal：取首个目标句；样板/标题/列表跳过；失败留空", () => {
	const briefing = "---- Repo state at handoff: HEAD abc, clean tree.\n\n实施单 P3b（承诺清单视图）。现场 /opt/workspace，先 fetch/rebase。\n\n## 验收\n- 用例①";
	assert.equal(extractGoal(briefing), "实施单 P3b（承诺清单视图）。现场 /opt/workspace，先 fetch/rebase。");
	assert.equal(extractGoal("---- only boilerplate\n\n## 标题\n"), "");
	assert.equal(extractGoal(undefined), "");
	assert.equal(extractGoal(""), "");
	assert.ok(extractGoal("x".repeat(300) + "。").length <= 120);
});

test("P3b 快照同步：goal/startedAt 落快照；删快照重建逐项一致", () => {
	const dir = mkdtempSync(join(tmpdir(), "pps-p3b-"));
	try {
		const slugDir = join(dir, "events", "proj-a");
		mkdirSync(slugDir, { recursive: true });
		const line = (o: unknown) => JSON.stringify(o) + "\n";
		writeFileSync(
			join(slugDir, "events.jsonl"),
			line({ v: 1, id: "e1", at: T0, type: "spawn", tab: "t1", sessionId: "s1", goal: "一句话目标" }),
		);
		const r1 = readProjection(dir);
		assert.ok(!r1.degraded);
		const t1 = r1.tabs.get("t1")!;
		assert.equal(t1.goal, "一句话目标");
		assert.equal(t1.startedAt, T0);
		assert.ok(existsSync(join(dir, "events", "snapshot.json")), "快照已写（含 goal/startedAt）");
		// 删快照 → 重建，goal/startedAt 逐项一致
		rmSync(join(dir, "events", "snapshot.json"));
		const r2 = readProjection(dir);
		assert.ok(!r2.degraded);
		const t2 = r2.tabs.get("t1")!;
		assert.equal(t2.goal, t1.goal);
		assert.equal(t2.startedAt, t1.startedAt);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("inheritGoal：读事件日志该 sessionId 最新非空 goal；无则留空不猜", () => {
	const dir = mkdtempSync(join(tmpdir(), "pps-goal-"));
	try {
		const slugDir = join(dir, "events", "proj-a");
		mkdirSync(slugDir, { recursive: true });
		const line = (o: unknown) => JSON.stringify(o) + "\n";
		writeFileSync(
			join(slugDir, "events.jsonl"),
			line({ v: 1, id: "e1", at: T0, type: "spawn", tab: "t1", sessionId: "s-inherit", goal: "原任务目标" }) +
				line({ v: 1, id: "e2", at: "2026-11-10T11:00:00.000Z", type: "reopen", tab: "t1", sessionId: "s-inherit", goal: "继承后的目标" }) +
				line({ v: 1, id: "e3", at: T0, type: "spawn", tab: "t2", sessionId: "s-other", goal: "别的会话" }),
		);
		assert.equal(inheritGoal("s-inherit", dir), "继承后的目标");
		assert.equal(inheritGoal("s-missing", dir), "");
		assert.equal(inheritGoal("", dir), "");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("renderBoard 默认视图：活窗+欠账行在场，历史行折叠；--all 全量", () => {
	const nowMs = Date.parse("2026-11-10T12:00:00.000Z");
	const records: TabRecord[] = [
		rec({ label: "settled", status: "reported", lastAt: "2026-11-10T11:00:00.000Z" }),
		rec({ label: "run-a", status: "running" }),
		rec({ label: "hold", status: "reported", counts: { inCount: 2, inQuestions: 0, outCount: 0, unread: 0 }, lastAt: "2026-11-10T07:00:00.000Z" }),
	];
	const text = renderBoard(records, { nowMs });
	assert.match(text, /run-a \(p\) \| 回合内/);
	assert.match(text, /hold \(p\) \| 空闲 .* \| 进 2/);
	assert.ok(!text.includes("settled"), "已退无欠账折叠为计数提示");
	const full = renderBoard(records, { nowMs, collapse: false });
	assert.match(full, /settled \(p\) \| 空闲/);
});
