/**
 * projection — 读侧投影单测（BOARD-EVENTS-UNIFY §12 P2）。
 * 覆盖：五态 fold（含互斥优先级）、ack 蕴含 consume、直通关闭（拉模式判定）、
 * 降级路径（事件日志不可用保守回退，不虚计）、五态页脚口径。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { releasedLabels } from "../domain/projection.ts";
import type { TabRecord } from "../domain/board/board-render.ts";
import {
	deliveryRenderMode,
	foldProjection,
	readProjection,
	selfDeliverSessionIds,
	stateCountsLine,
	stateOf,
	unansweredQuestions,
	type TabEvent,
} from "../domain/projection.ts";

const AT = "2026-11-10T12:00:00.000Z";
let seq = 0;
const ev = (over: Partial<TabEvent>): TabEvent =>
	({ v: 1, id: `ev-${++seq}`, at: AT, ...over } as TabEvent);

const NOW = Date.parse("2026-11-10T13:00:00.000Z"); // 投递后 1h

test("void 键收双字段（board-ledger-unify 单③b）：recordId 与 deliveryId 键的 void 同样销账", () => {
	// recordId 键（void-stale / 清账脚本历史写点）
	const p1 = foldProjection([
		ev({ type: "deliver", tab: "a", deliveryId: "d1", kind: "结论", settledAt: AT }),
		ev({ type: "void", tab: "a", recordId: "d1", reason: "dead-letter" }),
	]);
	assert.equal(rowOf(p1, "a")!.unacked.size, 0, "recordId 键 void 销账");
	// deliveryId 键（mailbox-sweep 历史写点；曾与 recordId 键零交集致死账永远销不掉）
	const p2 = foldProjection([
		ev({ type: "deliver", tab: "b", deliveryId: "d2", kind: "结论", settledAt: AT }),
	ev({ type: "void", tab: "b", deliveryId: "d2", reason: "unknown-origin" }),
	]);
	assert.equal(rowOf(p2, "b")!.unacked.size, 0, "deliveryId 键 void 同样销账");
});

test("人工投递 manual 不计待处置/⚑（board-ledger-unify 件三）：计数面排除、历史照 fold", () => {
	const p = foldProjection([
		ev({ type: "deliver", tab: "m", deliveryId: "dm1", kind: "结论", settledAt: AT, manual: true }),
		ev({ type: "deliver", tab: "m", deliveryId: "dm2", kind: "提问", settledAt: AT, manual: true }),
	]);
	const t = rowOf(p, "m")!;
	assert.equal(t.unacked.size, 2, "历史照 fold（manual 也在 unacked，明细可查）");
	assert.equal(unansweredQuestions(t), 0, "manual 提问不进 ⚑");
	assert.equal(stateOf(t, { alive: false }, { now: NOW }), "已结束", "仅 manual 投递 → 净欠账 0 = 已结束（历史照 fold）");
	// 对照：非 manual 结论照常入账（超过 24h 未处置 → 挂账）
	const p2 = foldProjection([ev({ type: "deliver", tab: "n", deliveryId: "dn1", kind: "结论", settledAt: "2026-11-09T00:00:00.000Z" })]);
	assert.equal(stateOf(rowOf(p2, "n")!, { alive: false }, { now: NOW }), "挂账");
});

test("五态 fold：在跑 > 待答 > 异常 > 挂账 > 已结束（互斥取最高优先）", () => {
	// 在跑优先（§11-5 一致性：在跑数 = 存活窗口数）
	const p1 = foldProjection([ev({ type: "spawn", tab: "a" })]);
	assert.equal(stateOf(rowOf(p1, "a")!), "在跑");
	// exit 终态 + 无投递 → 已结束
	const p2 = foldProjection([ev({ type: "spawn", tab: "b" }), ev({ type: "exit", tab: "b", at: AT })]);
	assert.equal(stateOf(rowOf(p2, "b")!), "已结束");
	// 未答提问 → 待答（压过已结束/挂账）
	const p3 = foldProjection([
		ev({ type: "spawn", tab: "c" }),
		ev({ type: "deliver", tab: "c", deliveryId: "d1", kind: "结论", settledAt: AT }),
		ev({ type: "deliver", tab: "c", deliveryId: "d2", kind: "提问", settledAt: AT }),
	]);
	assert.equal(stateOf(rowOf(p3, "c")!, {}, { now: NOW }), "待答");
	assert.equal(unansweredQuestions(rowOf(p3, "c")!), 1);
	// 异常不压过待答（判定序：待答 > 异常，§5 表序）
	assert.equal(stateOf(rowOf(p3, "c")!, { anomaly: true }, { now: NOW }), "待答", "待答优先于异常");
	// 挂账：回执超 24h 未处置
	const p4 = foldProjection([
		ev({ type: "deliver", tab: "d", deliveryId: "d3", kind: "结论", settledAt: "2026-11-09T00:00:00.000Z" }),
	]);
	assert.equal(stateOf(rowOf(p4, "d")!, { alive: false }, { now: NOW }), "挂账");
	// 异常压过挂账
	assert.equal(stateOf(rowOf(p4, "d")!, { anomaly: true }, { now: NOW }), "异常");
	// 有欠账处置 → 挂账
	const p5 = foldProjection([
		ev({ type: "deliver", tab: "e", deliveryId: "d4", kind: "结论", settledAt: AT }),
		ev({ type: "ack", tab: "e", deliveryId: "d4", disposition: "有欠账", at: AT }),
	]);
	assert.equal(stateOf(rowOf(p5, "e")!, { alive: false }, { now: NOW }), "挂账");
	// 已回执且已处置 → 已结束
	const p6 = foldProjection([
		ev({ type: "deliver", tab: "f", deliveryId: "d5", kind: "结论", settledAt: AT }),
		ev({ type: "ack", tab: "f", deliveryId: "d5", disposition: "已交付", at: AT }),
	]);
	assert.equal(stateOf(rowOf(p6, "f")!, { alive: false }, { now: NOW }), "已结束");
});

test("ack 蕴含 consume：ack 后投递出未决集，不需要 consume 事件（§3.3 拍板）", () => {
	const p = foldProjection([
		ev({ type: "deliver", tab: "a", deliveryId: "d1", kind: "结论", settledAt: AT }),
		ev({ type: "deliver", tab: "a", deliveryId: "d2", kind: "提问", settledAt: AT }),
		ev({ type: "ack", tab: "a", deliveryId: "d1", disposition: "已交付", at: AT }),
	]);
	const t = rowOf(p, "a")!;
	assert.equal(t.unacked.size, 1, "只剩未 ack 的提问");
	assert.equal(unansweredQuestions(t), 1);
	assert.equal(t.ackCount, 1);
	assert.deepEqual(p.debts.filter((x) => x.deliveryId === "d1"), [], "已 ack 不再是欠账");
});

test("直通关闭（拉模式判定；§15 定稿）：提问/结论/中间叙述 → silent（提问仅⚑进计数+watchdog 兜底）；系统通知 → oneline", () => {
	assert.equal(deliveryRenderMode("结论", false), "silent");
	assert.equal(deliveryRenderMode("中间叙述", false), "silent");
	assert.equal(deliveryRenderMode("提问", false), "silent");
	assert.equal(deliveryRenderMode("系统通知", true), "oneline");
});

test("降级路径：事件目录读失败 → degraded，不虚计；无事件 = 正常空投影", () => {
	const dir = mkdtempSync(join(tmpdir(), "pps-proj-"));
	try {
		// 正常：空目录（无 events/ 子目录）= 空投影，不是降级
		const empty = readProjection(dir);
		assert.equal(empty.degraded, false);
		assert.equal((empty as { tabs: Map<string, unknown> }).tabs.size, 0);
		// 事件文件可读 → fold 出 tab
		mkdirSync(join(dir, "events", "proj-a"), { recursive: true });
		writeFileSync(
			join(dir, "events", "proj-a", "events.jsonl"),
			JSON.stringify({ v: 1, id: "x1", at: AT, type: "spawn", tab: "t1" }) + "\n",
		);
		const ok = readProjection(dir);
		assert.equal(ok.degraded, false);
		assert.ok((ok as { tabs: Map<string, unknown> }).tabs.has("t1"));
		// 坏：events.jsonl 变成目录使 readEvents 失败 → degraded
		//（P3a：非目录项如 snapshot.json 直接跳过，不再误判 degraded）
		rmSync(join(dir, "events", "proj-a"), { recursive: true });
		mkdirSync(join(dir, "events", "proj-a", "events.jsonl"), { recursive: true });
		const bad = readProjection(dir);
		assert.equal(bad.degraded, true, "读失败必须显式降级");
		assert.match((bad as { reason: string }).reason, /unreadable|not a directory/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("五态页脚口径：`在跑 N · 待答 N · 异常 N · 挂账 N`（已结束不进页脚）", () => {
	assert.equal(
		stateCountsLine(["在跑", "在跑", "待答", "异常", "挂账", "已结束"]),
		"在跑 2 · 待答 1 · 异常 1 · 挂账 1",
	);
});

test("fold 重放确定性：删快照后仅凭事件日志重建结果一致（§11-1 种子）", () => {
	const events = [
		ev({ type: "spawn", tab: "a" }),
		ev({ type: "deliver", tab: "a", deliveryId: "d1", kind: "提问", settledAt: AT }),
		ev({ type: "ack", tab: "a", deliveryId: "d1", disposition: "需追问", at: AT }),
		ev({ type: "deliver", tab: "a", deliveryId: "d2", kind: "结论", settledAt: AT }),
	];
	const r1 = foldProjection(events, { now: NOW });
	const r2 = foldProjection([...events].reverse().slice().reverse(), { now: NOW });
	assert.deepEqual(
		[...r1.debts].sort((a, b) => a.deliveryId.localeCompare(b.deliveryId)),
		[...r2.debts].sort((a, b) => a.deliveryId.localeCompare(b.deliveryId)),
	);
	assert.equal(rowOf(r1, "a")!.deliverCount, rowOf(r2, "a")!.deliverCount);
});

test("P3a 投影快照：命中免重放结果一致；append 失效重放；删快照可重建（§4 缓存可丢弃）", () => {
	const dir = mkdtempSync(join(tmpdir(), "pps-snap-"));
	try {
		const slugDir = join(dir, "events", "s1");
		mkdirSync(slugDir, { recursive: true });
		const line = (o: unknown) => JSON.stringify(o) + "\n";
		writeFileSync(join(slugDir, "events.jsonl"),
			line({ v: 1, id: "s1", at: AT, type: "deliver", tab: "t", deliveryId: "d1", kind: "结论", settledAt: AT }));
		const r1 = readProjection(dir);
		assert.ok(!r1.degraded);
		assert.ok(existsSync(join(dir, "events", "snapshot.json")), "快照已写（缓存）");
		// 命中快照：结果一致
		const r2 = readProjection(dir);
		assert.ok(!r2.degraded);
		assert.deepEqual([...r2.tabs.keys()], [...r1.tabs.keys()]);
		// append → 戳失效 → 重放吸收新事件
		writeFileSync(join(slugDir, "events.jsonl"),
			line({ v: 1, id: "s1", at: AT, type: "deliver", tab: "t", deliveryId: "d1", kind: "结论", settledAt: AT }) +
			line({ v: 1, id: "s2", at: AT, type: "ack", tab: "t", deliveryId: "d1", disposition: "已交付" }));
		const r3 = readProjection(dir);
		assert.ok(!r3.degraded);
		assert.equal(rowOf(r3, "t")?.unacked.size, 0);
		// 删快照 → 重建，逐项一致（可丢弃可重建）
		rmSync(join(dir, "events", "snapshot.json"));
		const r4 = readProjection(dir);
		assert.ok(!r4.degraded);
		assert.deepEqual([...r4.tabs.keys()], [...r3.tabs.keys()]);
		assert.equal(rowOf(r4, "t")?.ackCount, rowOf(r3, "t")?.ackCount);
		assert.ok(existsSync(join(dir, "events", "snapshot.json")), "删除后重建快照");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("P3a 终态叠加素材：reconcile 终态事件入 fold；releasedLabels 对齐 releasedAt 语义", () => {
	const p = foldProjection([
		ev({ type: "spawn", tab: "a" }),
		ev({ type: "reconcile", tab: "a", inferredPhase: "dead-inferred" }),
		ev({ type: "deliver", tab: "b", deliveryId: "d", kind: "结论", settledAt: AT }),
	]);
	assert.equal(rowOf(p, "a")?.phase, "dead-inferred");
	const rel = releasedLabels(p);
	assert.ok(rel.has("a") && rel.has("b"), "终态/已交付都算已释放");
	assert.ok(!rel.has("zz"));
});

/* ------------------------------------------------------------------ */
/* 出 N 口径（2026-11-11 修正）：downlink/consume 按 id 配对 + 收方归属    */
/* ------------------------------------------------------------------ */

test("出 N：按 downlinkId 配对销账，非数量差（§5 口径修正）", () => {
	// 3 条 downlink、2 条 consume（不同日志/不同 tab 字段均按 id 配对）→ 净 1
	const p = foldProjection([
		ev({ type: "spawn", tab: "t1", sessionId: "s1" }),
		ev({ type: "downlink", tab: "origin-x", sessionId: "s1", downlinkId: "dl-1" }),
		ev({ type: "downlink", tab: "origin-x", sessionId: "s1", downlinkId: "dl-2" }),
		ev({ type: "downlink", tab: "origin-x", sessionId: "s1", downlinkId: "dl-3" }),
		ev({ type: "consume", tab: "origin-x", sessionId: "s1", messageId: "dl-1" }),
		ev({ type: "consume", tab: "origin-x", sessionId: "s1", messageId: "dl-2" }),
	]);
	const t = rowOf(p, "t1")!;
	assert.equal(t.outstandingDownlink, 1, "3 下行 − 2 消费 = 净 1（按 id 配对）");
	assert.equal(rowOf(p, "origin-x"), undefined, "已知收方 sessionId：不落发方行");
});

test("出 N：sessionId 归属收方行——同名 label 多代/造数不串算（实测出 414 事故面）", () => {
	// 发方 origin label 反复同名（含历史 e2e 造数），各自收方不同
	const p = foldProjection([
		ev({ type: "spawn", tab: "real-tab", sessionId: "real-s" }),
		ev({ type: "downlink", tab: "steward", sessionId: "real-s", downlinkId: "dl-a" }),
		// 造数：未知 sessionId（无 spawn 登记）→ 不建行、不计数（2026-11-11 实测修正：
		// 发方 label 兜底曾让 561+ 条 e2e 假下行折入真实 origin 行）
		ev({ type: "downlink", tab: "steward", sessionId: "fake-s", downlinkId: "dl-b" }),
	]);
	assert.equal(rowOf(p, "real-tab")?.outstandingDownlink, 1, "归属收方 real-tab 行");
	assert.equal(rowOf(p, "steward"), undefined, "未知收方不建发方行、不计数");
	// 消费只销自己 id
	const p2 = foldProjection([
		ev({ type: "spawn", tab: "real-tab", sessionId: "real-s" }),
		ev({ type: "downlink", tab: "steward", sessionId: "real-s", downlinkId: "dl-a" }),
		ev({ type: "downlink", tab: "steward", sessionId: "fake-s", downlinkId: "dl-b" }),
		ev({ type: "consume", tab: "steward", sessionId: "real-s", messageId: "dl-a" }),
	]);
	assert.equal(rowOf(p2, "real-tab")?.outstandingDownlink, 0);
	assert.equal(rowOf(p2, "steward"), undefined, "消费/无登记造数均不落发方行");
});

test("出 N：快照 v2 存配对净余；v1 快照视为未命中自动重建", () => {
	const dir = mkdtempSync(join(tmpdir(), "pps-proj-outn-"));
	try {
		const slugDir = join(dir, "events", "proj");
		mkdirSync(slugDir, { recursive: true });
		const line = (o: unknown) => JSON.stringify(o) + "\n";
		writeFileSync(join(slugDir, "events.jsonl"),
			line({ v: 1, id: "s1", at: AT, type: "spawn", tab: "t", sessionId: "s" }) +
			line({ v: 1, id: "s2", at: AT, type: "downlink", tab: "o", sessionId: "s", downlinkId: "dl-1" }) +
			line({ v: 1, id: "s3", at: AT, type: "downlink", tab: "o", sessionId: "s", downlinkId: "dl-2" }));
		const r1 = readProjection(dir);
		assert.ok(!r1.degraded);
		assert.equal(rowOf(r1, "t")?.outstandingDownlink, 2);
		assert.ok(existsSync(join(dir, "events", "snapshot.json")), "快照已写（v2）");
		assert.match(snapshotRaw(dir), /"v": ?2/, "快照版本升到 v2");
		// 戳未变 → 快照命中，净余不丢
		const r2 = readProjection(dir);
		assert.ok(!r2.degraded);
		assert.equal(rowOf(r2, "t")?.outstandingDownlink, 2);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

function snapshotRaw(dir: string): string {
	return readFileSync(join(dir, "events", "snapshot.json"), "utf8");
}

test("出 N：造数/兜底行不进页脚——countsLine/countsKey 只取默认视图域（board-core 联测）", async () => {
	const { countsLine, countsKey, isLiveOrDebtRow } = await import("../domain/board/board-render.ts");
	const mk = (over: Record<string, unknown>): TabRecord =>
		({ label: "x", project: "p", status: "exited", lastAt: "", ...over } as unknown as TabRecord);
	const junk = mk({ label: "junk-a", counts: { inCount: 0, inQuestions: 0, outCount: 207 } });
	const live = mk({ label: "live", status: "running", counts: { inCount: 1, inQuestions: 0, outCount: 0 } });
	assert.equal(isLiveOrDebtRow(junk), false, "纯出向造数行不进默认视图");
	const line = countsLine([junk, live]);
	assert.match(line, /活窗 1 · 待处置 1 · 待我回答 0 · 异常 0/, "页脚总计只计默认视图行，兜底造数不虚增（出 N 不进页脚）");
	assert.equal(countsKey([junk, live]), countsKey([live]), "域外造数行不影响判变键（与无造数完全一致）");
});

/* ---------------- 拉取即销读的写入判据（2026-11-11 复审附带） ---------------- */

test("tabLevelReadNeeded：有未读才写 tab 级 read；全看过/无退场无异常 → 零写入", async () => {
	const { tabLevelReadNeeded } = await import("../domain/projection.ts");
	const tab = (over: Record<string, unknown>) =>
		({
			tab: "t1",
			phase: "running",
			unacked: new Map(),
			readDeliveryIds: new Set<string>(),
			...over,
		}) as never;
	// 无未读投递、无退场、无异常 → 不写（原实现每次 tab_history 都写一条）
	assert.equal(tabLevelReadNeeded(tab({})), false);
	// 未读投递 → 写
	assert.equal(
		tabLevelReadNeeded(tab({ unacked: new Map([["d1", { id: "d1", kind: "结论", settledAt: "2026-01-01T00:00:00Z" }]]) })),
		true,
	);
	// 已销读的投递 → 不写
	assert.equal(
		tabLevelReadNeeded(
			tab({
				unacked: new Map([["d1", { id: "d1", kind: "结论", settledAt: "2026-01-01T00:00:00Z" }]]),
				readDeliveryIds: new Set(["d1"]),
			}),
		),
		false,
	);
	// 退场未读（退场晚于上次查看）→ 写；已看过 → 不写
	assert.equal(tabLevelReadNeeded(tab({ phase: "exited", lastExitAt: "2026-01-02T00:00:00Z" })), true);
	assert.equal(
		tabLevelReadNeeded(tab({ phase: "exited", lastExitAt: "2026-01-02T00:00:00Z", lastReadAt: "2026-01-03T00:00:00Z" })),
		false,
	);
	// 异常未读（首次呈现晚于上次查看）→ 写
	const presented = new Map([["t1", "2026-01-02T00:00:00Z"]]);
	assert.equal(tabLevelReadNeeded(tab({}), presented), true);
	assert.equal(tabLevelReadNeeded(tab({ lastReadAt: "2026-01-03T00:00:00Z" }), presented), false);
});

test("单 10：簿记事件（wake-gate/wake-suppressed）不建行——无 tab 语义事件不得造幽灵 running 行", () => {
	const dir = mkdtempSync(join(tmpdir(), "pps-proj-bookkeeping-"));
	try {
		mkdirSync(join(dir, "events", "proj-a"), { recursive: true });
		writeFileSync(
			join(dir, "events", "proj-a", "events.jsonl"),
			[
				JSON.stringify({ v: 1, id: "b1", at: AT, type: "spawn", tab: "t1", sessionId: "s1" }),
				JSON.stringify({ v: 1, id: "b2", at: AT, type: "wake-suppressed", reason: "kind", source: "idle", by: "origin" }),
				JSON.stringify({ v: 1, id: "b3", at: AT, type: "wake-gate", reason: "no-change", source: "idle", by: "board" }),
				JSON.stringify({ v: 1, id: "b4", at: AT, type: "wake-gate", reason: "anchored", source: "idle", signature: "x", by: "board" }),
			].join("\n") + "\n",
		);
		const p = readProjection(dir);
		assert.equal(p.degraded, false);
		const tabs = (p as { tabs: Map<string, { phase: string; deliverCount: number }> }).tabs;
		assert.ok(tabs.has("s1"), "真实生命周期行照常建（行键 sessionId）");
		assert.ok(!tabs.has("_"), "无 tab 簿记事件不得建幽灵「_」行（污染 deliveryGeneration/结构指纹）");
		assert.equal(tabs.get("s1")!.phase, "running");
		assert.equal(tabs.get("s1")!.deliverCount, 0);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

// 2026-11-16 投影行键改 sessionId ?? label：测试统一用 label 取行（projectionRowFor）
import { projectionRowFor } from "../domain/projection.ts";
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const rowOf = (p: any, label: string) => (!p || p.degraded) ? undefined : projectionRowFor(p, { label });

/* ==================================================================== */
/* 自产回执免记（2026-11-22 自产 deliver 噪音单）：excludeDeliverSessionIds */
/* ==================================================================== */

test("自产回执不生成 unacked（不生成待处置债）；读侧排除为防御纵深（发射层已根治，见 self-deliver-suppress 单）", () => {
	const self = new Set(["SELF"]);
	const events = [
		ev({ type: "spawn", tab: "a", sessionId: "SELF" }),
		ev({ type: "deliver", tab: "a", sessionId: "SELF", deliveryId: "d1", kind: "结论", settledAt: AT }),
		ev({ type: "deliver", tab: "a", sessionId: "SELF", deliveryId: "d2", kind: "提问", settledAt: AT }),
	];
	const p = foldProjection(events, { now: NOW, excludeDeliverSessionIds: self });
	const row = rowOf(p, "a")!;
	assert.equal(row.unacked.size, 0, "自产 deliver 不建 unacked");
	assert.equal(p.debts.length, 0, "不进 DebtView");
	// 2026-11-22 发射层根治翻转：自产回执在发射层被抑制（零 deliver 事件），自产场景
	// deliverCount 应为 0 或无事件——旧断言「deliverCount===2 照记」作废：真管线下
	// 自产场景根本不产生 deliver 事件（test/three-in-one-1130.test.ts 发射层断言）；
	// 本用例事件为手工构造（非管线真源），排除集口径仅锁 unacked 免记。
	// 不带排除：原行为不变（正常 tab 回执照常成债）
	const p0 = foldProjection(events, { now: NOW });
	assert.equal(rowOf(p0, "a")!.unacked.size, 2);
	// 他会话 deliver 不受本会话排除影响
	const p2 = foldProjection(
		[ev({ type: "spawn", tab: "b", sessionId: "OTHER" }), ev({ type: "deliver", tab: "b", sessionId: "OTHER", deliveryId: "d3", kind: "结论", settledAt: AT })],
		{ now: NOW, excludeDeliverSessionIds: self },
	);
	assert.equal(rowOf(p2, "b")!.unacked.size, 1);
	// selfDeliverSessionIds：空入参 = 空集（不排除）；带 id = 单元素集
	assert.equal(selfDeliverSessionIds(undefined).size, 0);
	assert.deepEqual([...selfDeliverSessionIds("X")], ["X"]);
});

test("readProjection 快照路径同样排除自产回执（excludeDeliverSessionIds 贯通快照命中）", () => {
	const dir = mkdtempSync(join(tmpdir(), "pps-selfdel-"));
	try {
		mkdirSync(join(dir, "events", "proj"), { recursive: true });
		writeFileSync(
			join(dir, "events", "proj", "events.jsonl"),
			[
				JSON.stringify({ v: 1, id: "x1", at: AT, type: "spawn", tab: "t", sessionId: "SELF" }),
				JSON.stringify({ v: 1, id: "x2", at: AT, type: "deliver", tab: "t", sessionId: "SELF", deliveryId: "d1", kind: "结论", settledAt: AT }),
			].join("\n") + "\n",
		);
		const self = new Set(["SELF"]);
		const p1 = readProjection(dir, { excludeDeliverSessionIds: self });
		assert.equal((p1 as { tabs: Map<string, { unacked: Map<string, unknown> }> }).tabs.get("SELF")!.unacked.size, 0);
		// 快照已落盘；第二次读走快照命中路径，排除仍生效
		const p2 = readProjection(dir, { excludeDeliverSessionIds: self });
		assert.equal((p2 as { tabs: Map<string, { unacked: Map<string, unknown> }> }).tabs.get("SELF")!.unacked.size, 0);
		// 不排除：unacked 出现（原行为；快照命中路径无排除时不滤）
		const p3 = readProjection(dir);
		assert.equal((p3 as { tabs: Map<string, { unacked: Map<string, unknown> }> }).tabs.get("SELF")!.unacked.size, 1);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
