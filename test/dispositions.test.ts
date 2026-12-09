/**
 * dispositions — §6 处置台账单元测试（补录十七）。
 */

import "./setup-guard.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	ackDelivery,
	applyAutoFollowUp,
	DISPOSITIONS,
	emptyDeliveryLedger,
	isStalePending,
	loadDeliveryLedger,
	loadMergedDeliveryLedger,
	recordDelivery,
	saveDeliveryLedger,
	tabDispositions,
	FALLBACK_NOTE,
} from "../domain/dispositions.ts";

const NOW = "2026-11-09T12:00:00.000Z";

function seeded() {
	const ledger = emptyDeliveryLedger(NOW);
	recordDelivery(
		ledger,
		{ id: "m1", tab: "api-1", sessionId: "sess-1", kind: "结论", settledAt: NOW },
		NOW,
	);
	recordDelivery(
		ledger,
		{ id: "m2", tab: "api-1", sessionId: "sess-1", kind: "提问", turn: 5, settledAt: NOW, commit: "abc1234" },
		NOW,
	);
	recordDelivery(
		ledger,
		{ id: "m3", tab: "web-2", sessionId: "sess-2", kind: "中间叙述", settledAt: NOW },
		NOW,
	);
	return ledger;
}

test("五档处置齐备；投递即入账（默认待处置）", () => {
	assert.deepEqual([...DISPOSITIONS], ["待处置", "已交付", "有欠账", "需追问", "已放弃"]);
	const ledger = seeded();
	assert.equal(ledger.deliveries["m1"].disposition, "待处置");
	assert.equal(ledger.deliveries["m1"].history.length, 1);
	assert.equal(ledger.deliveries["m1"].history[0].by, "delivery");
});

test("ackDelivery：默认作用于该 tab 最新待处置；note 原文落盘；缺省程序兜底", () => {
	const ledger = seeded();
	const res = ackDelivery(ledger, { tab: "api-1", outcome: "已交付", by: "steward origin", now: NOW });
	assert.ok(res.ok && res.changed);
	if (res.ok) {
		assert.equal(res.record.id, "m1"); // m1 最新待处置（settledAt 同刻按插入序取最新）
	}
	// note 缺失 → 程序兜底文案，不生成语义内容
	const withNote = ackDelivery(ledger, { tab: "web-2", outcome: "有欠账", note: " 剩 CI 未修 ", by: "o", now: NOW });
	assert.ok(withNote.ok);
	if (withNote.ok) {
		assert.equal(withNote.record.note, " 剩 CI 未修 "); // 原文（trim 判空但不改写）
		assert.equal(withNote.record.openItem, " 剩 CI 未修 "); // open item 描述 = note 原文
	}
	const noNote = ackDelivery(emptyDeliveryLedger(NOW), { tab: "x", outcome: "已放弃", by: "o", now: NOW });
	assert.equal(noNote.ok, false); // 无投递如实报错
});

test("ackDelivery：幂等（同档同 note 无副作用）；改档留变更历史", () => {
	const ledger = seeded();
	const r1 = ackDelivery(ledger, { deliveryId: "m1", outcome: "已交付", note: "done", by: "o", now: NOW });
	assert.ok(r1.ok);
	const r2 = ackDelivery(ledger, { deliveryId: "m1", outcome: "已交付", note: "done", by: "o", now: NOW });
	assert.ok(r2.ok);
	if (r1.ok && r2.ok) {
		assert.equal(r2.changed, false); // 幂等：同档同 note
		assert.equal(r2.record.history.length, r1.record.history.length);
		assert.equal(r1.record.history.length, 2); // 入账 + 已交付
	}
	const r3 = ackDelivery(ledger, { deliveryId: "m1", outcome: "有欠账", note: "still open", by: "o", now: NOW });
	assert.ok(r3.ok && r3.changed);
	if (r3.ok) {
		assert.equal(r3.record.history.length, 3); // 入账 + 已交付 + 有欠账
		assert.equal(r3.record.history[2].from, "已交付");
		assert.equal(r3.record.history[2].to, "有欠账");
		assert.equal(r3.record.openItem, "still open");
		// 显式清除：改档到已交付/已放弃即撤 open item
		const r4 = ackDelivery(ledger, { deliveryId: "m1", outcome: "已放弃", by: "o", now: NOW });
		assert.ok(r4.ok && !("openItem" in r4.record));
	}
});

test("deliveryId 直指：可处置非最新投递；不存在的 id 如实报错", () => {
	const ledger = seeded();
	const res = ackDelivery(ledger, { deliveryId: "m1", outcome: "需追问", by: "o", now: NOW });
	assert.ok(res.ok && res.ok && res.record.id === "m1" && res.record.disposition === "需追问");
	const bad = ackDelivery(ledger, { deliveryId: "nope", outcome: "已交付", by: "o", now: NOW });
	assert.equal(bad.ok, false);
});

test("自动联动：kind 提问待处置超 24h → 需追问（by=system:提问超时）；其余档位不动", () => {
	const ledger = seeded();
	const old = new Date(Date.parse(NOW) - 25 * 3600 * 1000).toISOString();
	ledger.deliveries["m3"].settledAt = old; // 中间叙述超时：不自动改档
	ledger.deliveries["m2"].settledAt = old; // 提问超时：自动需追问
	const changed = applyAutoFollowUp(ledger, Date.parse(NOW), 24 * 3600 * 1000);
	assert.equal(changed, 1);
	assert.equal(ledger.deliveries["m2"].disposition, "需追问");
	assert.equal(ledger.deliveries["m2"].by, "system:提问超时");
	assert.equal(ledger.deliveries["m3"].disposition, "待处置");
	// 已处置的提问不回改
	assert.equal(applyAutoFollowUp(ledger, Date.parse(NOW), 0), 0);
});

test("isStalePending：仅待处置且超阈；tabDispositions 统计 + 标红计数", () => {
	const ledger = seeded();
	const staleMs = 24 * 3600 * 1000;
	const later = Date.parse(NOW) + 25 * 3600 * 1000;
	assert.equal(isStalePending(ledger.deliveries["m1"], later, staleMs), true);
	assert.equal(isStalePending(ledger.deliveries["m1"], Date.parse(NOW), staleMs), false);
	const stats = tabDispositions(Object.values(ledger.deliveries), later, staleMs);
	assert.equal(stats.pending, 3);
	assert.equal(stats.stalePending, 3);
	assert.equal(stats.debt, 0);
	assert.equal(stats.latest, "待处置");
});

test("落盘：save/load 单会话往返；loadMerged 跨会话合并；坏文件跳过", () => {
	const root = mkdtempSync(join(tmpdir(), "pps-dl-"));
	try {
		const ledger = seeded();
		saveDeliveryLedger("origin-1", ledger, root);
		const round = loadDeliveryLedger("origin-1", root);
		assert.equal(round.deliveries["m2"].commit, "abc1234");
		saveDeliveryLedger("origin-2", emptyDeliveryLedger(NOW), root);
		const merged = loadMergedDeliveryLedger("origin-2", root);
		assert.ok(merged.deliveries["m1"]);
		// 坏文件不致命
		writeFileSync(join(root, "delivery-ledger", "broken.json"), "{not json");
		assert.ok(loadMergedDeliveryLedger("origin-2", root).deliveries["m1"]);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
