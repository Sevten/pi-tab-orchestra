/**
 * void-stale — 死信逻辑作废单元测试（BOARD-EVENTS-UNIFY §3.3/§8 台账卫生）。
 *
 * 覆盖实施单验收四用例：
 *   ① 死信判据命中 → void 且默认视图消失（计数隐藏）；
 *   ② 未超时 / 接收方仍活的投递 → 不动；
 *   ③ 幂等（confirm 重跑 written=0，无副作用）；
 *   ④ void 记录仍在可查（记录本体 + voided 标记 + void 事件）。
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emptyDeliveryLedger, recordDelivery, ackDelivery, tabDispositions } from "../dispositions.ts";
import { scanLedgerForDeadLetters, voidStaleDeliveries, VOID_BY } from "../void-stale.ts";
import { foldProjection } from "../projection.ts";
import type { TabEvent } from "../events.ts";

const NOW = Date.parse("2026-11-10T12:00:00.000Z");
const OLD = "2026-11-08T12:00:00.000Z"; // 48h 前：超时
const FRESH = "2026-11-10T10:00:00.000Z"; // 2h 前：未超时
const STALE_MS = 24 * 3600 * 1000;

function ctx(over: Partial<{ live: string[]; status: Record<string, string> }> = {}) {
	return {
		now: NOW,
		staleMs: STALE_MS,
		liveLabels: new Set(over.live ?? []),
		boardStatus: new Map(Object.entries(over.status ?? {})),
	};
}

function seededLedger() {
	const ledger = emptyDeliveryLedger(new Date(NOW).toISOString());
	recordDelivery(ledger, { id: "old-1", tab: "api-abc", sessionId: "s1", kind: "结论", settledAt: OLD }, OLD);
	recordDelivery(ledger, { id: "fresh-1", tab: "api-abc", sessionId: "s1", kind: "结论", settledAt: FRESH }, FRESH);
	recordDelivery(ledger, { id: "old-live", tab: "busy-tab", sessionId: "s2", kind: "结论", settledAt: OLD }, OLD);
	recordDelivery(ledger, { id: "old-debt", tab: "api-abc", sessionId: "s1", kind: "结论", settledAt: OLD }, OLD);
	ackDelivery(ledger, { deliveryId: "old-debt", tab: "api-abc", outcome: "有欠账", note: "真欠账", by: "origin", now: OLD });
	return ledger;
}

test("①死信命中：超时+接收方终态 → 候选且理由完整", () => {
	const { candidates, skipped } = scanLedgerForDeadLetters(seededLedger(), ctx({ status: { "api-abc": "reported", "busy-tab": "running" } }));
	assert.deepEqual(candidates.map((c) => c.id).sort(), ["old-1"]);
	assert.match(candidates[0].reason, /死信/);
	// 有欠账/未超时/接收方活 各自进跳过清单
	const skipById = new Map(skipped.map((s) => [s.id, s.reason]));
	assert.match(skipById.get("old-debt")!, /非死信范围/);
	assert.match(skipById.get("fresh-1")!, /未超时/);
	assert.match(skipById.get("old-live")!, /非终态|仍持有活窗|无记录/);
});

test("②接收方仍活（registry 活窗）→ 超时也不动", () => {
	const { candidates } = scanLedgerForDeadLetters(seededLedger(), ctx({ live: ["api-abc"], status: { "api-abc": "running" } }));
	assert.equal(candidates.length, 0);
});

test("①void 落盘：默认计数消失，记录仍在可查", () => {
	const root = mkdtempSync(join(tmpdir(), "pps-void-"));
	try {
		const dir = join(root, "delivery-ledger");
		mkdirSync(dir, { recursive: true });
		const ledger = seededLedger();
		writeFileSync(join(dir, "origin-1.json"), JSON.stringify(ledger, null, "\t"));
		// board 台账：api-abc 已回执；registry：无活窗
		const boardDir = join(root, "board");
		mkdirSync(boardDir, { recursive: true });
		writeFileSync(
			join(boardDir, "origin-1.json"),
			JSON.stringify({ v: 1, updatedAt: OLD, tabs: { "api-abc": { label: "api-abc", status: "reported", lastAt: OLD } } }),
		);
		// events 根指向隔离场地（env 在调用时解析）
		const prevEvents = process.env["PI_PROJECT_SWITCHER_STATE_ROOT"];
		process.env["PI_PROJECT_SWITCHER_STATE_ROOT"] = root;
		try {
			const r1 = voidStaleDeliveries({ confirm: true, now: NOW, staleMs: STALE_MS, root });
			assert.equal(r1.written, 1);
			assert.deepEqual(r1.candidates.map((c) => c.id), ["old-1"]);
			// ③ 幂等：重跑零写入
			const r2 = voidStaleDeliveries({ confirm: true, now: NOW, staleMs: STALE_MS, root });
			assert.equal(r2.written, 0);
			assert.equal(r2.candidates.length, 0);
		} finally {
			if (prevEvents === undefined) delete process.env["PI_PROJECT_SWITCHER_STATE_ROOT"];
			else process.env["PI_PROJECT_SWITCHER_STATE_ROOT"] = prevEvents;
		}
		// ④ 记录仍在：voided 标记 + history 审计，物理文件一个不少
		const after = JSON.parse(readFileSync(join(dir, "origin-1.json"), "utf8"));
		const rec = after.deliveries["old-1"];
		assert.equal(rec.voided.reason, "dead-letter");
		assert.equal(rec.voided.by, VOID_BY);
		assert.ok(rec.history.some((h: { by: string }) => h.by === VOID_BY));
		assert.equal(readdirSync(dir).filter((n) => n.endsWith(".json")).length, 1);
		// void 事件已落事件日志（dispositions 模块 resolveStateRoot 同 env，读回验证）
		const eventsDir = join(root, "events");
		assert.ok(readdirSync(eventsDir, { recursive: true }).some((f) => String(f).endsWith(".jsonl")));
		// ① 默认视图消失：处置计数不再计 voided（old-1 待处置 → 不计）
		const merged = emptyDeliveryLedger(new Date(NOW).toISOString());
		Object.assign(merged.deliveries, after.deliveries);
		const d = tabDispositions(Object.values(merged.deliveries), NOW, STALE_MS);
		assert.equal(d.pending, 2); // fresh-1（未超时）+ old-live（接收方未终态，不在本场地 void 范围）
		assert.equal(d.stalePending, 1); // old-live 待处置超时仍在计（未被误伤，仅提示）
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

test("①投影 fold：void 事件让 DebtView 默认视图消失（记录仍在事件流）", () => {
	const events: TabEvent[] = [
		{ v: 1, id: "e1", at: OLD, type: "deliver", tab: "api-abc", deliveryId: "old-1", kind: "结论", settledAt: OLD },
		{ v: 1, id: "e2", at: new Date(NOW).toISOString(), type: "void", tab: "api-abc", recordId: "old-1", reason: "dead-letter" },
	];
	const p = foldProjection(events, { now: NOW });
	const tab = p.tabs.get("api-abc")!;
	assert.equal(p.debts.length, 0); // 默认视图隐藏
	assert.equal(tab.voidedIds.has("old-1"), true); // 记录仍在（可查）
	assert.equal(tab.deliverCount, 1); // deliver 事实不抹
});
