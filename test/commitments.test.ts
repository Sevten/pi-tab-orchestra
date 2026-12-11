/**
 * §15 机械形态测试（BOARD-EVENTS-UNIFY §15 定稿）：进/出两计数、机械三元组
 * 相位、默认视图（活窗+欠账）、门铃行带名；goal/startedAt 持久化保留
 * （承诺清单退役为过滤条件后，goal 仍是事件层投影字段）。
 */
import "./setup-guard.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { foldProjection, inheritGoal, readProjection } from "../domain/projection.ts";
import {
	countsCol,
	countsStateOf,
	countsKey,
	countsLine,
	isLiveOrDebtRow,
	mechPhaseOf,
	renderBoard,
	type TabRecord,
} from "../domain/board/board-render.ts";
import { extractGoal } from "../dispatch/dispatch.ts";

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
	const t = rowOf(proj, "a")!;
	assert.equal(t.goal, "实施单 P3b");
	assert.equal(t.startedAt, T0);
});

test("fold: 无 goal 事件（旧流）→ goal 缺省，投影不炸", () => {
	const proj = foldProjection([{ v: 1, id: "e1", at: T0, type: "spawn", tab: "old" }]);
	const t = rowOf(proj, "old")!;
	assert.equal(t.goal, undefined);
	assert.equal(t.startedAt, T0);
});

test("mechPhaseOf：机械三元组——回合内/空闲/已退；已回执默认空闲（settle 后停在提示符）", () => {
	assert.equal(mechPhaseOf(rec({ label: "r1", status: "running" })), "回合内");
	assert.equal(mechPhaseOf(rec({ label: "r2", status: "running", live: { phase: "idle" } })), "空闲");
	assert.equal(mechPhaseOf(rec({ label: "r3", status: "reported" })), "空闲");
	assert.equal(mechPhaseOf(rec({ label: "r4", status: "reported", live: { phase: "streaming" } })), "回合内");
	assert.equal(mechPhaseOf(rec({ label: "r5", status: "exited" })), "已退");
	// orphan-snapshot 状态退役（机械对账拍板 C）：历史残留行按终态（已退）呈现
	assert.equal(mechPhaseOf(rec({ label: "r6", status: "orphan-snapshot" })), "已退");
});

test("countsCol / countsKey / countsLine：待处置 N（⚑提问）呈现，出 N 仅 --full", () => {
	// 2026-11-21 看板合一：本行状态 = ⚑ N · 待处置 N（未读 M 修饰）；出 N 仅 --full
	// Deliverable 3 (2026-12-11): kinds on the column when the row carries per-turn
	// detail (pendingDeliveries); question kind carries the ⚑ flag inside the parens.
	assert.equal(
		countsCol(rec({ label: "a", counts: { inCount: 2, inQuestions: 1, outCount: 1, unread: 2 }, pendingDeliveries: [{ id: "t1", kind: "结论" }, { id: "t2", kind: "提问" }] })),
		"待处置 2（⚑提问 · 结论）",
	);
	assert.equal(countsCol(rec({ label: "a", counts: { inCount: 2, inQuestions: 1, outCount: 1, unread: 2 } })), "待处置 2", "no per-turn detail: plain count");
	assert.equal(
		countsCol(rec({ label: "a", counts: { inCount: 2, inQuestions: 1, outCount: 1, unread: 0 }, pendingDeliveries: [{ id: "t1", kind: "结论" }, { id: "t2", kind: "提问" }] }), { full: true }),
		"待处置 2（⚑提问 · 结论） · 出 1",
	);
	assert.equal(countsCol(rec({ label: "a", counts: { inCount: 3, inQuestions: 0, outCount: 0, unread: 0 } })), "待处置 3");
	assert.equal(countsCol(rec({ label: "a" })), "—");
	// 键仍由 活窗/⚑/待处置/异常/挂账 驱动（判变判据不动）
	assert.notEqual(countsKey([rec({ label: "a" })]), countsKey([rec({ label: "a", counts: { inCount: 1, inQuestions: 0, outCount: 0, unread: 0 } })]));
	assert.match(countsLine([rec({ label: "a", counts: { inCount: 2, inQuestions: 1, outCount: 0, unread: 0 } })]), /活窗 1/);
});

test("isLiveOrDebtRow：活窗与欠账行进默认视图；出 N 不单独成行（2026-11-11 口径修正）；已退无欠账折叠", () => {
	assert.equal(isLiveOrDebtRow(rec({ label: "live", status: "running" })), true);
	assert.equal(isLiveOrDebtRow(rec({ label: "debt", status: "exited", counts: { inCount: 1, inQuestions: 0, outCount: 0, unread: 0 } })), true);
	assert.equal(isLiveOrDebtRow(rec({ label: "down", status: "exited", counts: { inCount: 0, inQuestions: 0, outCount: 2, unread: 0 } })), false, "出向欠账不单独成行（§5 欠账判据=进 N>0 或处置欠账；出 N 经明细列/--all 呈现）");
	assert.equal(isLiveOrDebtRow(rec({ label: "settled", status: "reported" })), false);
});

test("renderBoard：搭便车行级浓缩——默认视图全量行（无折叠）、无 ± 前缀、空视图单行", () => {
	const c = (i: number, qi = 0, o = 0) => ({ inCount: i, inQuestions: qi, outCount: o, unread: 0 });
	const prev = new Map<string, ReturnType<typeof c>>([
		["a", c(1)],
		["gone", c(1)], // 退场：计数归零出视图（相位列已表状态，不再打 - 前缀）
	]);
	const now = [
		rec({ label: "a", status: "running", counts: c(2, 0, 1) }), // 待处置涨（出 N 不推送）
		rec({ label: "b", status: "running", counts: c(1, 1) }), // ⚑行置顶
		rec({ label: "still", status: "reported", counts: c(1) }), // 欠账行=空闲活窗
		rec({ label: "gone", status: "reported", counts: c(0) }), // 出视图
	];
	const line = renderBoard(now, { nowMs: Date.parse(T0) });
	const rows = line.split("\n");
	assert.equal(rows[0], "[tab 看板] 活窗 3", "头部 = 活窗段（合计与异常段均为副产品）");
	assert.match(rows[1], /^身份 \| 标签/, "表格形态（2026-11-24 三视图归一：紧凑行式退役）");
	// 格式终稿残留清理②（2026-11-24）：头部行全链路唯一——页脚 countsLine 同文重复已退役
	assert.equal(rows.filter((l) => l.includes("[tab 看板]")).length, 1, "头部行全输出恰一次（双标题退役）");
	assert.equal(rows.length, 6, `头部+表头+3 行+历史计数（gone 已出视图，无退场专用行；页脚重复头部行退役），实际：${rows.length}`);
	// Deliverable 3 (2026-12-11): kinds form (question kind keeps the ⚑ marker).
	// fixture has counts only (no per-turn detail) -> plain form; kinds form is
	// locked in the countsCol test above.
	assert.match(rows[2], /b .*待处置 1/);
	assert.match(rows[3], /\| a /);
	assert.match(rows[4], /\| still /);
	assert.match(rows[5], /…历史 1 单/);
	assert.ok(!rows.some((l) => /^[+-]/.test(l)), "行首不再打 ± 前缀（相位列已表状态）");
	assert.ok(!rows.some((l) => l.includes("出 1")), "出 N 不推送（只 --full 明细）");
	// prev 缺省（会话首推）：同样纯呈现
	const first = renderBoard(now, { nowMs: Date.parse(T0) });
	assert.deepEqual(first.split("\n"), rows, "首推与判变推送呈现一致（无归因记号）");
	// 空视图：头部+历史计数（表格形态：无活窗无欠账时仍诚实呈现「没有 tab 记录」形态）
	const empty = renderBoard([rec({ label: "x", status: "exited" })]);
	assert.match(empty, /^\[tab 看板\] 活窗 0\n/, "空视图头部（活窗段）");
	// 判变状态域 = 默认视图（isLiveOrDebtRow），域外行不进状态
	const st = countsStateOf(now);
	assert.equal(st.size, 3);
	assert.deepEqual(st.get("a"), { inCount: 2, inQuestions: 0, outCount: 1, unread: 0 });
	assert.equal(st.has("gone"), false, "出视图行不进状态域");
	// 无变化：marks 全空（判变键层拦截注入；此处验证渲染层一致性）
	const same = renderBoard(now, { nowMs: Date.parse(T0) });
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
		const t1 = rowOf(r1, "t1")!;
		assert.equal(t1.goal, "一句话目标");
		assert.equal(t1.startedAt, T0);
		assert.ok(existsSync(join(dir, "events", "snapshot.json")), "快照已写（含 goal/startedAt）");
		// 删快照 → 重建，goal/startedAt 逐项一致
		rmSync(join(dir, "events", "snapshot.json"));
		const r2 = readProjection(dir);
		assert.ok(!r2.degraded);
		const t2 = rowOf(r2, "t1")!;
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
	// 2026-11-21 看板合一：定宽对齐列（身份|标签|相位|…）
	assert.match(text, /\| run-a +\| 回合内/);
	assert.match(text, /\| hold +\| 空闲 +\|.*待处置 2/);
	assert.ok(!/\| settled +\|/.test(text), "已退无欠账折叠为计数提示");
	const full = renderBoard(records, { nowMs, collapse: false });
	assert.match(full, /\| settled +\| 空闲/);
});

// 2026-11-16 投影行键改 sessionId ?? label：测试统一用 label 取行（projectionRowFor）
import { projectionRowFor } from "../domain/projection.ts";
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const rowOf = (p: any, label: string) => (!p || p.degraded) ? undefined : projectionRowFor(p, { label });
