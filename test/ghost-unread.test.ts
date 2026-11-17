import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { collectRecords } from "../board/board.ts";
import { labelsFromEventsRoots } from "../domain/history-resolve.ts";
import { readProjection } from "../domain/projection.ts";

/* 单 6（2026-11-11 红单追加）：幽灵未读不可销/不可定位，仍计未读并触发唤醒 */

function seedRoot(events: object[], ledger?: Record<string, unknown>): string {
	const root = mkdtempSync(join(tmpdir(), "pps-ghost-"));
	mkdirSync(join(root, "events", "demo"), { recursive: true });
	writeFileSync(join(root, "events", "demo", "events.jsonl"), events.map((e) => JSON.stringify(e)).join("\n") + "\n");
	if (ledger) {
		mkdirSync(join(root, "delivery-ledger"), { recursive: true });
		writeFileSync(
			join(root, "delivery-ledger", "origin-1.json"),
			JSON.stringify({ v: 1, updatedAt: "2026-11-11T02:00:00.000Z", deliveries: ledger }),
		);
	}
	return root;
}

function withRoot<T>(root: string, fn: () => T): T {
	const prevRoot = process.env.PI_PROJECT_SWITCHER_STATE_ROOT;
	const prevProj = process.env.PI_PPS_EVENTS_PROJECT;
	process.env.PI_PROJECT_SWITCHER_STATE_ROOT = root;
	process.env.PI_PPS_EVENTS_PROJECT = "demo";
	try {
		return fn();
	} finally {
		if (prevRoot === undefined) delete process.env.PI_PROJECT_SWITCHER_STATE_ROOT;
		else process.env.PI_PROJECT_SWITCHER_STATE_ROOT = prevRoot;
		if (prevProj === undefined) delete process.env.PI_PPS_EVENTS_PROJECT;
		else process.env.PI_PPS_EVENTS_PROJECT = prevProj;
		rmSync(root, { recursive: true, force: true });
	}
}

const ledgerRec = (over: Record<string, unknown> = {}) => ({
	"rec-1": {
		id: "rec-1",
		tab: "ghost-tab",
		sessionId: "sess-1",
		kind: "结论",
		settledAt: "2026-11-11T01:00:00.000Z",
		disposition: "待处置",
		history: [{ at: "2026-11-11T01:00:01.000Z", from: "待处置", to: "待处置", by: "delivery" }],
		...over,
	},
});

test("幽灵账：无 sessionId 的投递不成行、不计未读，只进 unlocatable 清单", () => {
	const root = seedRoot([], ledgerRec({ sessionId: "" }));
	withRoot(root, () => {
		const out = collectRecords([], "origin-1", { available: false, windowIdByLabel: new Map(), aliveWindowIds: new Set() });
		assert.equal(out.records.filter((r) => r.label === "ghost-tab").length, 0, "不成行");
		assert.equal(out.unlocatableDeliveries?.length, 1, "进入可清理清单");
		assert.equal(out.unlocatableDeliveries?.[0]?.tab, "ghost-tab");
	});
});

test("台账独有（可定位）待处置：计未读；tab 级查看后归零，欠账仍在", () => {
	const root = seedRoot([], ledgerRec());
	withRoot(root, () => {
		const before = collectRecords([], "origin-1", { available: false, windowIdByLabel: new Map(), aliveWindowIds: new Set() });
		const row = before.records.find((r) => r.label === "ghost-tab");
		assert.ok(row, "可定位的台账欠账要成行（宁可多显不可漏显）");
		assert.equal(row!.counts?.inCount, 1);
		assert.equal(row!.counts?.unread, 1, "未查看 → 未读 1");

		// 拉取历史会发 tab 级 read（无 deliveryId）→ 销掉台账独有未读
		writeFileSync(
			join(root, "events", "demo", "events.jsonl"),
			JSON.stringify({ v: 1, id: "r1", at: "2026-11-11T02:00:00.000Z", type: "read", tab: "ghost-tab", sessionId: "sess-1", by: "origin" }) + "\n",
		);
		const after = collectRecords([], "origin-1", { available: false, windowIdByLabel: new Map(), aliveWindowIds: new Set() });
		const row2 = after.records.find((r) => r.label === "ghost-tab");
		assert.ok(row2, "欠账未消失");
		assert.equal(row2!.counts?.unread, 0, "拉取后未读归零（可销）");
		assert.equal(row2!.counts?.inCount, 1, "待处置不因查看而消失");
	});
});

function seedSnapshot(root: string, sessionId: string, label: string): void {
	mkdirSync(join(root, "ctl"), { recursive: true });
	writeFileSync(
		join(root, "ctl", `${sessionId}.status.json`),
		JSON.stringify({
			v: 1,
			sessionId,
			label,
			project: "demo",
			dispatched: true,
			phase: "streaming",
			turnCount: 1,
			startedAt: new Date(Date.now() - 3600e3).toISOString(),
			lastEventAt: new Date().toISOString(),
			lastAgentEndAt: null,
			lastTools: [],
			failStreak: 0,
			apiFailStreak: 0,
			voidStreak: 0,
			usage: { contextLevel: 5 },
		}),
	);
}

test("退场未读：无 sessionId 的终态行不计未读（不可定位即不可处置）", () => {
	const noSid = seedRoot(
		[{ v: 1, id: "c1", at: "2026-11-11T01:00:00.000Z", type: "close", tab: "ghost-close", reason: "x", closedBy: "graceful-quit", forced: false }],
		ledgerRec({ id: "rec-gc", tab: "ghost-close", sessionId: "", disposition: "已交付" }),
	);
	seedSnapshot(noSid, "snap-gc", "ghost-close");
	withRoot(noSid, () => {
		const out = collectRecords([], "origin-1", { available: false, windowIdByLabel: new Map(), aliveWindowIds: new Set() });
		const row = out.records.find((r) => r.label === "ghost-close");
		assert.ok(row);
		assert.equal(row!.counts?.unread, 0, "无会话归属 → 不制造幽灵未读");
	});
	const withSid = seedRoot(
		[
			{ v: 1, id: "d2", at: "2026-11-11T00:30:00.000Z", type: "deliver", tab: "real-close", sessionId: "sess-9", deliveryId: "rd2", kind: "结论" },
			{ v: 1, id: "a2", at: "2026-11-11T00:40:00.000Z", type: "ack", tab: "real-close", sessionId: "sess-9", deliveryId: "rd2", disposition: "已交付" },
			{ v: 1, id: "c2", at: "2026-11-11T01:00:00.000Z", type: "exit", tab: "real-close", sessionId: "sess-9", reason: "idle 30min", by: "idle-exit" },
		],
		ledgerRec({ id: "rec-rc", tab: "real-close", sessionId: "sess-9", disposition: "已交付" }),
	);
	seedSnapshot(withSid, "snap-rc", "real-close");
	withRoot(withSid, () => {
		const out = collectRecords([], "origin-1", { available: false, windowIdByLabel: new Map(), aliveWindowIds: new Set() });
		const row = out.records.find((r) => r.label === "real-close");
		assert.ok(row);
		assert.equal(row!.counts?.unread, 1, "可定位的自退 (exit) 行仍保留退场未读（拉取可销）");
	});
});

/* 单 P2-②（2026-11-12）：关闭即视为已读——close 是 origin 的显式处置动作，
 * 已关 tab 的未读必须能清零，否则成为永远消不掉的幽灵账；待处置 N 保留。 */
test("关闭即已读：close 销掉未销读投递与退场未读，待处置 N 保留", () => {
	const root = seedRoot(
		[
			{ v: 1, id: "d3", at: "2026-11-12T00:30:00.000Z", type: "deliver", tab: "closed-tab", sessionId: "sess-11", deliveryId: "rd3", kind: "结论" },
			{ v: 1, id: "c3", at: "2026-11-12T01:00:00.000Z", type: "close", tab: "closed-tab", sessionId: "sess-11", reason: "x", closedBy: "graceful-quit", forced: false },
		],
		ledgerRec({ id: "rec-ct", tab: "closed-tab", sessionId: "sess-11" }),
	);
	seedSnapshot(root, "snap-ct", "closed-tab");
	withRoot(root, () => {
		const out = collectRecords([], "origin-1", { available: false, windowIdByLabel: new Map(), aliveWindowIds: new Set() });
		const row = out.records.find((r) => r.label === "closed-tab");
		assert.ok(row, "关闭行仍在（欠账未消失）");
		assert.equal(row!.counts?.unread, 0, "close 销投递未读 + 退场未读 + 台账独有未读");
		assert.equal(row!.counts?.inCount, 2, "待处置 N 保留：事件侧 rd3 + 台账独有 rec-1（明细可查、ack 可执行）");
	});
});

test("事件日志归属合并：最新 void/reconcile 不带 sessionId 也不丢已知归属", () => {
	const root = seedRoot([
		{ v: 1, id: "e1", at: "2026-11-11T01:00:00.000Z", type: "deliver", tab: "mixed", sessionId: "sess-7", deliveryId: "d1", kind: "结论" },
		{ v: 1, id: "e2", at: "2026-11-11T02:00:00.000Z", type: "void", tab: "mixed", recordId: "d1", reason: "dead-letter", by: "system" },
	]);
	const map = labelsFromEventsRoots([join(root, "events", "demo")]);
	assert.equal(map.get("mixed")?.sessionId, "sess-7", "旧归属必须保留");
	assert.equal(map.get("mixed")?.lastAt, "2026-11-11T02:00:00.000Z", "时点仍取最新");
});

test("投影快照世代：旧格式快照（缺 gen/字段）不命中，重放后补齐 lastReadAt", () => {
	const root = seedRoot([
		{ v: 1, id: "d1", at: "2026-11-11T01:00:00.000Z", type: "deliver", tab: "snap-tab", sessionId: "sess-3", deliveryId: "dd1", kind: "结论" },
		{ v: 1, id: "r1", at: "2026-11-11T02:00:00.000Z", type: "read", tab: "snap-tab", sessionId: "sess-3", by: "origin" },
	]);
	withRoot(root, () => {
		// 旧版进程写的快照：无 gen、无 lastReadAt（幽灵未读的来源）
		writeFileSync(join(root, "events", "snapshot.json"), JSON.stringify({ v: 2, tabs: [], stamps: {} }));
		const proj = readProjection();
		assert.equal(proj.degraded, false);
		assert.ok(!proj.degraded && rowOf(proj, "snap-tab")?.lastReadAt, "重放后 lastReadAt 存在");
		const snaptext = readFileSync(join(root, "events", "snapshot.json"), "utf8");
		assert.match(snaptext, /"gen": 3/, "重写快照带世代号");
	});
});

// 2026-11-16 投影行键改 sessionId ?? label：测试统一用 label 取行（projectionRowFor）
import { projectionRowFor } from "../domain/projection.ts";
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const rowOf = (p: any, label: string) => (!p || p.degraded) ? undefined : projectionRowFor(p, { label });
