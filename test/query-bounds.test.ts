/**
 * 查询结果限量（补录三十一：查询工具结果爆炸治理，2026-11-17 拍板）。
 *
 * 覆盖：portfolio 默认工作集 + 历史计数行；full+limit 截取/封顶报错；since 过滤；
 * 字段截断；tab_board full 限量（boundHistoryRows）；既有用法兼容（opts 缺省 = 旧行为）。
 */
import assert from "node:assert/strict";
import { test } from "node:test";

type TabRecord = import("../domain/board/board-render.ts").TabRecord;

const rec = (over: Partial<TabRecord>): TabRecord =>
	({
		label: "t",
		project: "p",
		status: "exited" as const,
		lastAt: "2026-11-01T00:00:00Z",
		...over,
	}) as TabRecord;

test("resolveFullLimit：缺省取默认；超 cap 报错；非法值报错", async () => {
	const { resolveFullLimit, PORTFOLIO_FULL_LIMIT_DEFAULT, PORTFOLIO_FULL_LIMIT_CAP } = await import("../domain/board/board-render.ts");
	assert.equal(resolveFullLimit(undefined, PORTFOLIO_FULL_LIMIT_DEFAULT, PORTFOLIO_FULL_LIMIT_CAP), 50);
	assert.equal(resolveFullLimit(10, 50, 500), 10);
	assert.throws(() => resolveFullLimit(501, 50, 500), /超过单次封顶 500/);
	assert.throws(() => resolveFullLimit(0, 50, 500), /正整数/);
	assert.throws(() => resolveFullLimit(-3, 50, 500), /正整数/);
});

test("parseSinceParam：缺省 undefined；非法日期报错", async () => {
	const { parseSinceParam } = await import("../domain/board/board-render.ts");
	assert.equal(parseSinceParam(undefined), undefined);
	assert.equal(typeof parseSinceParam("2026-11-01"), "number");
	assert.throws(() => parseSinceParam("not-a-date"), /ISO 日期/);
});

test("portfolio 默认（full=false）：只出工作集 + 历史计数；full=true 展开", async () => {
	const { portfolioView } = await import("../domain/board/board-render.ts");
	const records = [
		rec({ label: "live-1", status: "running", lastAt: "2026-11-10T00:00:00Z" }),
		rec({ label: "debt-1", status: "exited", deliveries: { pending: 1, stalePending: 0, debt: 0, followUp: 0 } as never, lastAt: "2026-11-09T00:00:00Z" }),
		rec({ label: "old-a", status: "exited", lastAt: "2026-11-01T00:00:00Z" }),
		rec({ label: "old-b", status: "closed", closedAt: "2026-11-02T00:00:00Z", lastAt: "2026-11-02T00:00:00Z" }),
	];
	const view = portfolioView(records, [], "2026-11-11T00:00:00Z", [], { full: false });
	assert.equal(view.bounds?.mode, "workset");
	assert.equal(view.summary.total, 2); // 在跑 + 欠账
	assert.deepEqual(view.tabs.map((t) => t.label).sort(), ["debt-1", "live-1"]);
	assert.equal(view.history?.total, 2); // old-a/old-b 折计数

	const full = portfolioView(records, [], "2026-11-11T00:00:00Z", [], { full: true });
	assert.equal(full.bounds?.mode, "full");
	assert.equal(full.summary.total, 4);
	assert.equal(full.history?.total, 4);
});

test("portfolio full+limit：recency 倒序取最新；超 cap 报错；since 过滤", async () => {
	const { portfolioView } = await import("../domain/board/board-render.ts");
	const records = Array.from({ length: 10 }, (_, i) =>
		rec({ label: `t-${i}`, status: "exited" as const, lastAt: `2026-11-${String(i + 1).padStart(2, "0")}T00:00:00Z` }),
	);
	const view = portfolioView(records, [], "2026-11-12T00:00:00Z", [], { full: true, limit: 3 });
	assert.equal(view.summary.total, 3);
	// recency 倒序：最新 3 单（11/10/09 号）
	assert.deepEqual(view.tabs.map((t) => t.label), ["t-9", "t-8", "t-7"]);
	assert.equal(view.history?.total, 10);
	assert.equal(view.history?.shown, 3);

	const sinceView = portfolioView(records, [], "2026-11-12T00:00:00Z", [], { full: true, limit: 2, since: "2026-11-05" });
	// 11-05 及以后：t-4..t-9 共 6 单，取最新 2
	assert.deepEqual(sinceView.tabs.map((t) => t.label), ["t-9", "t-8"]);
	assert.equal(sinceView.history?.total, 6);

	assert.throws(() => portfolioView(records, [], "", [], { full: true, limit: 501 }), /超过单次封顶/);
});

test("portfolio 字段截断：Outcome/Changes/Open items 单字段 ~120 字带账；opts 缺省不截（兼容）", async () => {
	const { portfolioView, PORTFOLIO_FIELD_CAP } = await import("../domain/board/board-render.ts");
	const long = "x".repeat(300);
	const r = rec({ label: "big", status: "exited", outcome: long, changes: long, openItems: long, lastAt: "2026-11-01T00:00:00Z" });
	const bounded = portfolioView([r], [], "", [], { full: true });
	assert.ok(bounded.tabs[0]!.outcome!.includes(`…(300 chars`));
	assert.ok(bounded.tabs[0]!.outcome!.length < 300);
	assert.ok(bounded.tabs[0]!.changes!.includes("chars"));
	assert.ok(bounded.tabs[0]!.openItems!.includes("chars"));
	assert.equal(bounded.bounds?.fieldCap, PORTFOLIO_FIELD_CAP);

	const legacy = portfolioView([r], []); // 旧签名：不截断（既有用法不劣化）
	assert.equal(legacy.tabs[0]!.outcome, long);
});

test("portfolio status/debt 筛选（两模式同生效）", async () => {
	const { portfolioView } = await import("../domain/board/board-render.ts");
	const records = [
		rec({ label: "run-1", status: "running", lastAt: "2026-11-10T00:00:00Z" }),
		rec({ label: "rep-1", status: "reported", lastAt: "2026-11-09T00:00:00Z" }),
	];
	const byStatus = portfolioView(records, [], "", [], { full: true, status: "reported" });
	assert.deepEqual(byStatus.tabs.map((t) => t.label), ["rep-1"]);
	const debtOnly = portfolioView(records, [], "", [], { full: true, debt: true });
	assert.equal(debtOnly.tabs.length, 0); // 无处置欠账
});

test("boundHistoryRows：活窗/欠账行全保留，历史行限量+since；小数据 full 不劣化", async () => {
	const { boundHistoryRows } = await import("../domain/board/board-render.ts");
	const records = [
		rec({ label: "live-1", status: "running", lastAt: "2026-11-01T00:00:00Z" }),
		rec({ label: "debt-1", status: "exited", deliveries: { pending: 1, stalePending: 0, debt: 0, followUp: 0 } as never, lastAt: "2026-11-01T00:00:00Z" }),
		...Array.from({ length: 5 }, (_, i) => rec({ label: `h-${i}`, status: "exited" as const, lastAt: `2026-10-${String(i + 1).padStart(2, "0")}T00:00:00Z` })),
	];
	const b = boundHistoryRows(records, { limit: 2 });
	assert.equal(b.rows.filter((r) => r.label === "live-1" || r.label === "debt-1").length, 2); // 现务不动
	assert.deepEqual(b.rows.filter((r) => r.label.startsWith("h-")).map((r) => r.label), ["h-4", "h-3"]); // 最新 2
	assert.equal(b.total, 5);
	assert.equal(b.shown, 2);

	const sinceB = boundHistoryRows(records, { limit: 10, since: "2026-10-03" });
	assert.equal(sinceB.total, 3); // h-2..h-4
	assert.equal(sinceB.shown, 3);

	// 小数据：limit 未触及 → 全量保留（既有 full 行为不劣化）
	const small = boundHistoryRows(records.slice(0, 3), { limit: 100 });
	assert.equal(small.rows.length, 3);
	assert.equal(small.shown, 1);
	assert.equal(small.total, 1);
	const { resolveFullLimit, BOARD_FULL_LIMIT_DEFAULT, BOARD_FULL_LIMIT_CAP } = await import("../domain/board/board-render.ts");
	assert.throws(() => resolveFullLimit(501, BOARD_FULL_LIMIT_DEFAULT, BOARD_FULL_LIMIT_CAP), /超过单次封顶/); // 工具层同款校验入口
	// boundHistoryRows 本身不校验（校验在 resolveFullLimit/工具层）：501 直接当 limit 用不抛
	const overCap = boundHistoryRows(records, { limit: 501 });
	assert.equal(overCap.shown, 5);
});

test("renderBoard 小数据 full 行为不劣化（限量只在超限时带账）", async () => {
	const { renderBoard } = await import("../domain/board/board-render.ts");
	const records = [
		rec({ label: "done-1", status: "exited", lastAt: "2026-11-01T00:00:00Z", outcome: "ok" }),
	];
	const text = renderBoard(records, { collapse: false });
	assert.match(text, /done-1/); // 小数据 full：历史行照常展开
	const collapsed = renderBoard(records, {});
	assert.match(collapsed, /…历史 1 单/); // 默认视图三区折叠语义不变
});

test("detail 待处置明细降级为纯考古视图（tab-board-debtids 单，2026-11-29）：计数行 + debtIds 提示；逐条明细退役；考古三字段保留", async () => {
	const { renderBoard, detailPendingDeliveries } = await import("../domain/board/board-render.ts");
	const pending = [
		{ id: "d-结论-1", kind: "结论", summary: "s1" },
		{ id: "d-问-2", kind: "提问", summary: "用什么分支？" },
		{ id: "d-结论-3", kind: "结论", summary: "s3" },
		{ id: "d-问-4", kind: "提问" },
		{ id: "d-结论-5", kind: "结论" },
		{ id: "d-结论-6", kind: "结论" },
	];
	const r = rec({ label: "dt-1", status: "running", lastAt: "2026-11-17T00:00:00Z", pendingDeliveries: pending }) as never as ReturnType<typeof rec>;
	// 纯函数：置顶 + 全列 + 过滤
	const dp = detailPendingDeliveries(r);
	assert.equal(dp.rows.length, 6);
	assert.equal(dp.rows[0]!.kind, "提问"); // ⚑置顶
	assert.equal(dp.questions, 2);
	const dq = detailPendingDeliveries(r, { kind: "提问" });
	assert.deepEqual(dq.rows.map((d) => d.id), ["d-问-2", "d-问-4"]);
	// 渲染：考古视图只留计数行 + debtIds 提示（逐条明细退役，验收走 debtIds=true）
	const text = renderBoard([r], { collapse: false, detail: true });
	assert.match(text, /待处置×6（考古视图不列逐条明细；验收清单 tab_board debtIds=true）/);
	assert.doesNotMatch(text, /d-结论-6（kind:结论/, "逐条明细不再出现");
	// kind 过滤：计数行带 shown/total 账（不再有余量提示——明细本体已退役）
	const filtered = renderBoard([r], { collapse: false, detail: true, detailKind: "提问" });
	assert.match(filtered, /kind=提问：2\/6/);
});
