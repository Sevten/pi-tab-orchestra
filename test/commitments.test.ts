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
	countsDeltaLine,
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
	assert.equal(countsCol(rec({ label: "a", counts: { inCount: 2, inQuestions: 1, outCount: 1 } })), "进 2⚑·出 1");
	assert.equal(countsCol(rec({ label: "a", counts: { inCount: 3, inQuestions: 0, outCount: 0 } })), "进 3");
	assert.equal(countsCol(rec({ label: "a" })), "—");
	// 键只由 活窗/进/出 驱动
	assert.notEqual(countsKey([rec({ label: "a" })]), countsKey([rec({ label: "a", counts: { inCount: 1, inQuestions: 0, outCount: 0 } })]));
	assert.match(countsLine([rec({ label: "a", counts: { inCount: 2, inQuestions: 1, outCount: 0 } })]), /活窗 1 · 进 2⚑1 · 出 0/);
});

test("isLiveOrDebtRow：活窗与欠账行进默认视图；出 N 不单独成行（2026-11-11 口径修正）；已退无欠账折叠", () => {
	assert.equal(isLiveOrDebtRow(rec({ label: "live", status: "running" })), true);
	assert.equal(isLiveOrDebtRow(rec({ label: "debt", status: "exited", counts: { inCount: 1, inQuestions: 0, outCount: 0 } })), true);
	assert.equal(isLiveOrDebtRow(rec({ label: "down", status: "exited", counts: { inCount: 0, inQuestions: 0, outCount: 2 } })), false, "出向欠账不单独成行（§5 欠账判据=进 N>0 或处置欠账；出 N 经明细列/--all 呈现）");
	assert.equal(isLiveOrDebtRow(rec({ label: "settled", status: "reported" })), false);
});

test("countsDeltaLine：判变带名（进 7→3）、数字没变零标注、prev 缺省纯计数", () => {
	const c = (i: number, o = 0) => ({ inCount: i, inQuestions: 0, outCount: o });
	const prev = new Map<string, ReturnType<typeof c>>([
		["a", c(1)],
		["b", c(1)],
		["d1", c(1)],
		["d2", c(1)],
		["d3", c(1)],
		["d4", c(1)],
		["d5", c(1)],
	]);
	const now = [
		rec({ label: "a", counts: c(1) }),
		rec({ label: "b", counts: c(1) }),
		rec({ label: "c", counts: c(1) }), // 进 2→3（±c）
		rec({ label: "d1", status: "reported", counts: c(0) }),
		rec({ label: "d2", status: "reported", counts: c(0) }),
		rec({ label: "d3", status: "reported", counts: c(0) }),
		rec({ label: "d4", status: "reported", counts: c(0) }),
		rec({ label: "d5", status: "reported", counts: c(0) }),
	];
	const line = countsDeltaLine(now, prev);
	assert.match(line, /进 7→3（±c,±d1/);
	assert.match(line, /出 \d+/);
	// 判变语义：数字没变 → 无箭头无名单
	const samePrev = new Map(now.map((r) => [r.label, countsOf0(r)]));
	const same = countsDeltaLine(now, samePrev);
	assert.match(same, /活窗 8 · 进 3 ·/);
	assert.ok(!same.includes("→"));
	// 首次推送（无 prev）：纯计数
	const first = countsDeltaLine(now);
	assert.match(first, /活窗 8 · 进 3/);
	assert.ok(!first.includes("→"));
	// countsKey 判变键口径：数字没变键不变
	assert.equal(countsKey([rec({ label: "a" })]), countsKey([rec({ label: "x" })]));
});

function countsOf0(r: TabRecord): { inCount: number; inQuestions: number; outCount: number } {
	return r.counts ?? { inCount: 0, inQuestions: 0, outCount: 0 };
}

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
		rec({ label: "hold", status: "reported", counts: { inCount: 2, inQuestions: 0, outCount: 0 }, lastAt: "2026-11-10T07:00:00.000Z" }),
	];
	const text = renderBoard(records, { nowMs });
	assert.match(text, /run-a \(p\) \| 回合内/);
	assert.match(text, /hold \(p\) \| 空闲 .* \| 进 2/);
	assert.ok(!text.includes("settled"), "已退无欠账折叠为计数提示");
	const full = renderBoard(records, { nowMs, collapse: false });
	assert.match(full, /settled \(p\) \| 空闲/);
});
