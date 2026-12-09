/**
 * void-stale — 死信逻辑作废单元测试（BOARD-EVENTS-UNIFY §3.3/§8 台账卫生）。
 *
 * 覆盖实施单验收四用例：
 *   ① 死信判据命中 → void 且默认视图消失（计数隐藏）；
 *   ② 接收方仍活的投递 → 不动；新交付终态接收方也命中（去 24h 护栏）；
 *   ③ 幂等（confirm 重跑 written=0，无副作用）；
 *   ④ void 记录仍在可查（记录本体 + voided 标记 + void 事件）。
 */

import "./setup-guard.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { emptyDeliveryLedger, recordDelivery, ackDelivery, tabDispositions } from "../domain/dispositions.ts";
import { scanLedgerForDeadLetters, voidStaleDeliveries, VOID_BY } from "../infra/void-stale.ts";
import { foldProjection } from "../domain/projection.ts";
import type { TabEvent } from "../core/events.ts";

const NOW = Date.parse("2026-11-10T12:00:00.000Z");
const OLD = "2026-11-08T12:00:00.000Z"; // 48h 前
const FRESH = "2026-11-10T10:00:00.000Z"; // 2h 前：去 24h 护栏后仍是死信（终态接收方）
const STALE_MS = 24 * 3600 * 1000; // 仅处置台账 stalePending 口径仍用（与 void 无关）

function ctx(over: Partial<{ live: string[]; status: Record<string, string> }> = {}) {
	return {
		now: NOW,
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

test("①死信命中：接收方终态（不论新旧） → 候选且理由完整", () => {
	const { candidates, skipped } = scanLedgerForDeadLetters(seededLedger(), ctx({ status: { "api-abc": "reported", "busy-tab": "running" } }));
	assert.deepEqual(candidates.map((c) => c.id).sort(), ["fresh-1", "old-1"]);
	assert.match(candidates[0].reason, /死信/);
	// 有欠账/接收方活 各自进跳过清单
	const skipById = new Map(skipped.map((s) => [s.id, s.reason]));
	assert.match(skipById.get("old-debt")!, /非死信范围/);
	assert.match(skipById.get("old-live")!, /非终态|仍持有活窗|无记录/);
});

test("②接收方仍活（registry 活窗）→ 不动", () => {
	const { candidates } = scanLedgerForDeadLetters(seededLedger(), ctx({ live: ["api-abc"], status: { "api-abc": "running" } }));
	assert.equal(candidates.length, 0);
});

test("①void 落盘（P3a 事件版）：只落 void 事件；旧文件不回写；叠加视图计数消失", async () => {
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
		const prevEvents = process.env["PI_TAB_ORCHESTRA_STATE_ROOT"];
		process.env["PI_TAB_ORCHESTRA_STATE_ROOT"] = root;
		try {
			const r1 = voidStaleDeliveries({ confirm: true, now: NOW, root });
			assert.equal(r1.written, 2);
			assert.deepEqual(r1.candidates.map((c) => c.id).sort(), ["fresh-1", "old-1"]);
			// ③ 幂等：重跑零写入
			const r2 = voidStaleDeliveries({ confirm: true, now: NOW, root });
			assert.equal(r2.written, 0);
			assert.equal(r2.candidates.length, 0);
		} finally {
			if (prevEvents === undefined) delete process.env["PI_TAB_ORCHESTRA_STATE_ROOT"];
			else process.env["PI_TAB_ORCHESTRA_STATE_ROOT"] = prevEvents;
		}
		// ④ 记录仍在：旧格式文件不被回写（P3a 红线：不再写旧格式），物理文件原样
		const after = JSON.parse(readFileSync(join(dir, "origin-1.json"), "utf8"));
		assert.equal(after.deliveries["old-1"].voided, undefined, "旧账本文件不被回写");
		assert.equal(readdirSync(dir).filter((n) => n.endsWith(".json")).length, 1);
		// void 事件已落事件日志（唯一写盘动作）
		const eventsDir = join(root, "events");
		const jsonl = readdirSync(eventsDir, { recursive: true }).map(String).find((f) => f.endsWith(".jsonl"));
		assert.ok(jsonl, "事件日志存在");
		const events = readFileSync(join(eventsDir, jsonl!), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
		const voidEv = events.find((e) => e["type"] === "void");
		assert.ok(voidEv, "void 事件已落");
		assert.equal(voidEv["recordId"], "old-1");
		assert.equal(voidEv["by"], VOID_BY);
		// ① 默认视图消失：事件投影叠加后 old-1 不计（视图隐藏、记录仍在可查）
		const { loadMergedDeliveryLedger, applyEventOverlay, tabDispositions } = await import("../domain/dispositions.ts");
		const { readProjection } = await import("../domain/projection.ts");
		const merged = loadMergedDeliveryLedger("_view", root);
		const proj = readProjection(root);
		assert.ok(!proj.degraded);
		applyEventOverlay(merged, proj);
		const d = tabDispositions(Object.values(merged.deliveries), NOW, STALE_MS);
		assert.equal(d.pending, 1); // old-live（接收方未终态，不在本场地 void 范围）
		assert.equal(d.stalePending, 1); // old-live 待处置超时仍在计（未被误伤，仅提示）
		assert.equal(merged.deliveries["old-1"].voided?.reason, "dead-letter"); // 叠加视图里已 voided（记录仍在）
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
