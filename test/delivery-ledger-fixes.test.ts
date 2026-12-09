/**
 * role-rename 单追加节（2026-12-02 用户拍板）：投递记账三修复。
 * ① 真人对话回合不出账：humanTurn=true → 零 deliver 事件零台账（对话不是交付）；
 * ② origin 无活窗不收账：originSessionFileExists=false → 投递丢弃（不留死账）；
 * ③ 机械重投影去重：同 tab 同 summary 短时间重复投递不重复入账。
 */
import "./setup-guard.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.PI_TAB_ORCHESTRA_STATE_ROOT = mkdtempSync(join(tmpdir(), "pps-ledgerfix-state-"));
process.env.PI_TAB_ORCHESTRA_MAILBOX = mkdtempSync(join(tmpdir(), "pps-ledgerfix-mail-"));

const { deliverOnSettle } = await import("../delivery/delivery.ts");
const { collectDeliverEvents } = await import("../domain/deliver-projection.ts");
const { loadDeliveryLedger } = await import("../domain/dispositions.ts");
const { resolveStateRoot } = await import("../domain/dispositions.ts");

const TMP = mkdtempSync(join(tmpdir(), "pps-ledgerfix-"));

function deps(over: Partial<Parameters<typeof deliverOnSettle>[0]> = {}): Parameters<typeof deliverOnSettle>[0] {
	const sessionFile = join(TMP, `s-${Math.random().toString(36).slice(2)}.jsonl`);
	writeFileSync(sessionFile, [
		JSON.stringify({ type: "session", version: 3, id: "s1", timestamp: "t0", cwd: "/tmp" }),
		JSON.stringify({ type: "message", id: "e0", parentId: null, timestamp: "t0", message: { role: "user", content: [{ type: "text", text: "任务" }] } }),
		JSON.stringify({ type: "message", id: "e1", parentId: "e0", timestamp: "t1", message: { role: "assistant", stopReason: "end_turn", content: [{ type: "text", text: "交付完成，结论如下。\nkind: 结论" }] } }),
	].join("\n") + "\n");
	return {
		originSessionId: "origin-x",
		tabSessionId: "tab-x",
		tabCwd: "/tmp/x",
		label: "worker-x",
		sessionFile,
		...over,
	} as never;
}

test("① humanTurn=true：零 deliver 事件、零台账、零投递", async () => {
	const r = await deliverOnSettle(deps({ humanTurn: true }));
	assert.equal(r.delivered, undefined, "零投递");
	assert.match(r.message, /human turn suppressed/);
	const events = collectDeliverEvents(resolveStateRoot(), "tab-x");
	assert.equal(events.length, 0, "零 deliver 事件");
	// 台账：origin-x 的 ledger 无记录
	const ledger = loadDeliveryLedger("origin-x");
	assert.equal(Object.keys(ledger.deliveries).length, 0, "零台账记录");
});

test("①b humanTurn 缺省（任务书回合）：照常入账（回归保护）", async () => {
	const r = await deliverOnSettle(deps({}));
	assert.equal(r.delivered, true);
	const events = collectDeliverEvents(resolveStateRoot(), "tab-x");
	assert.equal(events.length, 1, "deliver 事件在案");
});

test("② origin 会话文件不在盘：投递丢弃（不留死账）", async () => {
	const r = await deliverOnSettle(deps({ tabSessionId: "tab-dead", originSessionId: "origin-dead", originSessionFileExists: () => false }));
	assert.equal(r.delivered, undefined);
	assert.match(r.message, /origin session gone at emit layer/);
	const events = collectDeliverEvents(resolveStateRoot(), "tab-dead");
	assert.equal(events.length, 0, "零 deliver 事件");
	const ledger = loadDeliveryLedger("origin-y");
	assert.equal(Object.keys(ledger.deliveries).length, 0);
});

test("②b originSessionFileExists=true：照常投递（探测注入正路）", async () => {
	const r = await deliverOnSettle(deps({ originSessionId: "origin-live", originSessionFileExists: () => true }));
	assert.equal(r.delivered, true);
});

test("②c 探测器未注入：不探测（向后兼容，照常投递）", async () => {
	const r = await deliverOnSettle(deps({ originSessionId: "origin-compat" }));
	assert.equal(r.delivered, true);
});

test("③ 机械重投影去重（接线层指纹判定，复制式锁定）", async () => {
	// receiveDeliverEvent 在 handlers 闭包内；指纹逻辑以源码形态约定锁定：
	// 指纹键 = tabSessionId|summary，时间窗默认 60s，命中即丢弃。
	const { readFileSync } = await import("node:fs");
	const src = readFileSync(new URL("../handlers.ts", import.meta.url), "utf8");
	assert.match(src, /isReprojectedDuplicate/);
	assert.match(src, /PI_PPS_DELIVERY_DEDUP_MS/);
	assert.match(src, /tabSessionId\}\|\$\{p\.summary/);
	assert.ok(src.indexOf("isReprojectedDuplicate(p)") < src.indexOf("receiveDeliveryFacts(p, sys ?"), "去重判定先于事实管线");
});
