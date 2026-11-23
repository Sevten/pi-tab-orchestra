/**
 * revoke — 下行消息作废（dispatch-revoke 单，2026-11-24）。
 *
 * 覆盖：
 * - 未消费撤回（物理移除断言：队列零残留）+ worker claim 路径零感知
 *   （listDownlinksFor/takeDownlink 取不到）；
 * - 已消费作废通知（[revoke] 前缀 downlink 入队，原消息不动）；
 * - 幂等（重复 revoke 同一 id = no-op，无副作用）；
 * - 事件投影联动（revoke 事件 → 出 N 配对销账）；
 * - 决策纯函数三时态（unknown-id / 缺省最新 / 队列空报错）。
 */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, after } from "node:test";

import { writeDownlink, listDownlinksFor, takeDownlink, discardDownlink, type DownlinkEnvelope } from "../delivery/downlink.ts";
import { planRevoke, executeRevoke, formatRevokeNotice, revokeResultText } from "../delivery/revoke.ts";
import { foldProjection, type TabEvent } from "../domain/projection.ts";

const TEST_STATE_ROOT = mkdtempSync(join(tmpdir(), "pps-revoke-state-"));
process.env.PI_PROJECT_SWITCHER_STATE_ROOT = TEST_STATE_ROOT;
process.env.PI_PPS_EVENTS_PROJECT = process.env.PI_PPS_EVENTS_PROJECT ?? "test-junk";
after(() => rmSync(TEST_STATE_ROOT, { recursive: true, force: true }));

function tempDir(): string {
	return mkdtempSync(join(tmpdir(), "pps-revoke-"));
}

const SENDER = { label: "pm", project: "/p" };

const ev = (over: Partial<TabEvent>): TabEvent =>
	({ v: 1, id: `ev-${Math.random().toString(36).slice(2)}`, at: "2026-11-24T10:00:00.000Z", ...over } as TabEvent);

function dl(dir: string, sessionId: string, text = "task body"): DownlinkEnvelope {
	return writeDownlink(dir, { targetSessionId: sessionId, sender: SENDER, text, at: new Date().toISOString() });
}

test("未消费撤回：队列条目物理移除，worker claim 路径零感知", () => {
	const dir = tempDir();
	try {
		const a = dl(dir, "tab-1", "first");
		const b = dl(dir, "tab-1", "second");
		assert.equal(listDownlinksFor(dir, "tab-1").length, 2);
		const decision = planRevoke({ pending: listDownlinksFor(dir, "tab-1"), events: [] });
		assert.ok(decision.ok && decision.outcome === "unconsumed");
		assert.equal(decision.downlinkId, b.id, "缺省 = 最新一条未消费");
		const exec = executeRevoke({ dir, sessionId: "tab-1", decision, sender: SENDER });
		assert.equal(exec.outcome, "unconsumed");
		// 物理移除断言：被撤回条目（最新 b）文件不存在；worker claim 路径零感知
		assert.equal(listDownlinksFor(dir, "tab-1").length, 1, "仅剩未撤回的 a");
		assert.ok(!existsSync(join(dir, `dl-${b.id}.json`)), "被撤回条目（最新 b）已物理移除");
		assert.ok(existsSync(join(dir, `dl-${a.id}.json`)), "未撤回条目仍在");
		// worker claim 路径零感知：takeDownlink 取不到该 id；claim 扫描只见 a
		assert.equal(takeDownlink(dir, a.id)!.text, "first");
		assert.equal(takeDownlink(dir, a.id), null, "恰好一次");
		assert.ok(!listDownlinksFor(dir, "tab-1").some((d) => d.id === b.id));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("已消费作废：[revoke] 通知入队，原消息不被动（append-only）", () => {
	const dir = tempDir();
	try {
		const d = dl(dir, "tab-2", "consumed body");
		// 模拟已消费：takeDownlink 取走（消费即删）+ consume 事件
		const taken = takeDownlink(dir, d.id);
		assert.ok(taken);
		const events = [ev({ type: "downlink", sessionId: "tab-2", downlinkId: d.id }), ev({ type: "consume", sessionId: "tab-2", messageId: d.id })];
		const decision = planRevoke({
			pending: listDownlinksFor(dir, "tab-2"),
			events,
			deliveryId: d.id,
		});
		assert.ok(decision.ok && decision.outcome === "notified");
		const exec = executeRevoke({ dir, sessionId: "tab-2", decision, sender: SENDER, reason: "方案改了" });
		assert.equal(exec.outcome, "notified");
		assert.ok(exec.notice, "通知信封入队");
		assert.ok(exec.notice.text.startsWith("[revoke]"), "通知带 [revoke] 前缀");
		assert.ok(exec.notice.text.includes(d.id) && exec.notice.text.includes("方案改了"));
		// 通知可达：worker 下一次 claim 会收到（普通 downlink）
		const claimed = takeDownlink(dir, exec.notice.id);
		assert.ok(claimed && claimed.text.includes("[revoke]"));
		// 原消息不可复原也不需要：队列里没有它的残留文件
		assert.ok(!existsSync(join(dir, `dl-${d.id}.json`)));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("幂等：同一 downlinkId 重复 revoke = no-op，无副作用", () => {
	const dir = tempDir();
	try {
		const d = dl(dir, "tab-3");
		// 模拟上一拍已撤回：队列条目已移除 + revoke 事件已落
		discardDownlink(dir, d.id);
		const rev = ev({ type: "revoke", sessionId: "tab-3", downlinkId: d.id });
		const decision = planRevoke({ pending: listDownlinksFor(dir, "tab-3"), events: [rev], deliveryId: d.id });
		assert.ok(decision.ok && decision.idempotent);
		const exec = executeRevoke({ dir, sessionId: "tab-3", decision, sender: SENDER });
		assert.equal(exec.outcome, "notified", "幂等沿用原 outcome，不再产生副作用");
		assert.equal(exec.notice, undefined, "不重复入队通知");
		assert.equal(listDownlinksFor(dir, "tab-3").length, 0, "未消费撤回后队列零残留");
		// 文案口径：idempotent 标记由工具层传入
		assert.ok(revokeResultText(exec, { label: "t", idempotent: true }).startsWith("(no-op; already revoked)"));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("决策纯函数：unknown-id 报错 / 队列空报错并提示显式 deliveryId", () => {
	const dir = tempDir();
	try {
		const d = dl(dir, "tab-4");
		// unknown id
		const bad = planRevoke({ pending: listDownlinksFor(dir, "tab-4"), events: [], deliveryId: "nope" });
		assert.ok(!bad.ok && bad.error!.includes("no downlink with id nope"));
		// 队列空 + 缺省：报错并提示通知路径
		takeDownlink(dir, d.id);
		const empty = planRevoke({ pending: listDownlinksFor(dir, "tab-4"), events: [] });
		assert.ok(!empty.ok && empty.error!.includes("deliveryId"));
		// 队列空但事件里有 downlink（已消费）：显式 deliveryId → notified
		const consumed = planRevoke({
			pending: listDownlinksFor(dir, "tab-4"),
			events: [ev({ type: "downlink", sessionId: "tab-4", downlinkId: d.id })],
			deliveryId: d.id,
		});
		assert.ok(consumed.ok && consumed.outcome === "notified");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("投影联动：revoke 事件配对销账出 N（outstandingDownlink 归零）", () => {
	const p = foldProjection([
		ev({ type: "spawn", tab: "w", sessionId: "tab-5" }),
		ev({ type: "downlink", sessionId: "tab-5", downlinkId: "dl-x", at: "2026-11-24T10:00:00.000Z" }),
		ev({ type: "revoke", sessionId: "tab-5", downlinkId: "dl-x", at: "2026-11-24T10:01:00.000Z" }),
	]);
	const row = [...p.tabs.values()][0]!;
	assert.equal(row.outstandingDownlink, 0, "未消费作废按配对销账");
	assert.equal(row.downlinkCount, 1, "发出计数保留（账面留痕）");
	// 对照：未作废的下行仍计出 N
	const p2 = foldProjection([
		ev({ type: "spawn", tab: "w", sessionId: "tab-6" }),
		ev({ type: "downlink", sessionId: "tab-6", downlinkId: "dl-y", at: "2026-11-24T10:00:00.000Z" }),
	]);
	assert.equal([...p2.tabs.values()][0]!.outstandingDownlink, 1);
});

test("[revoke] 通知正文：带 id、reason 与半成品处置指引", () => {
	const t = formatRevokeNotice("dl-z", "写错单");
	assert.ok(t.includes("dl-z") && t.includes("写错单") && t.includes("[revoke]"));
	assert.ok(t.includes("残留报告"), "处置指引在场");
	const t2 = formatRevokeNotice("dl-z");
	assert.ok(t2.includes("dl-z"));
});
