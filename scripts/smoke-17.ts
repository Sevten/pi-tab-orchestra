/**
 * smoke-17 — 补录十七三项冒烟（信封结构化 / §6 处置台账 / §8-4 系统通知入队）。
 *
 * 零模型、零 tmux：纯函数 + 临时目录落盘。
 * 跑法：npx tsx scripts/smoke-17.ts
 */

import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { formatEnvelopeHeader, truncationMarker } from "../core/envelope.ts";
import {
	ackDelivery,
	emptyDeliveryLedger,
	applyAutoFollowUp,
	isStalePending,
	loadMergedDeliveryLedger,
	recordDelivery,
	saveDeliveryLedger,
	tabDispositions,
	FALLBACK_NOTE,
} from "../domain/dispositions.ts";
import { listMailFor, writeMail, type Mail } from "../delivery/mailbox.ts";

const ok = (cond: boolean, name: string) => {
	console.log(`${cond ? "✔" : "✖"} ${name}`);
	if (!cond) process.exitCode = 1;
};

const NOW = "2026-11-09T12:00:00.000Z";

/* ① 信封结构化（必需字段齐 + 缺字段诚实留 — + 显式截断标记） */
const env1 = formatEnvelopeHeader({
	id: "m-1", sessionId: "sess-tab", label: "api-abc", project: "api", windowId: "@5",
	phase: "已停", settledAt: NOW, totalLines: 40, shownLines: 30, turn: 7,
	commit: "abc1234", ctxPercent: 0.42, seq: 3, model: "glm-5.3-flash",
	to: ["用户面", "origin(lazy)"], kind: "结论",
});
ok(env1.includes("[投递 m-1 · api-abc (api) · kind:结论 · to=[用户面,origin(lazy)]]"), "① 信封头行：id+标签+kind+to");
ok(/窗口 @5 · 会话 sess-tab · 相位 已停 · 结算 /.test(env1) && /（龄 /.test(env1), "① 必需字段：窗口/会话/相位/结算+龄");
ok(/全文 40 行，本次呈现 30 行/.test(env1), "① 显式截断标记");
const env2 = formatEnvelopeHeader({ id: "m-2", sessionId: "s", label: "l", project: "p", settledAt: NOW, totalLines: 1 });
ok(!/undefined|null/.test(env2) && /窗口 — · .*· 相位 — ·/.test(env2) && /轮 — · commit — · ctx — · 第 — 封/.test(env2), "① 缺字段诚实留 —");
ok(truncationMarker(10, 3) === "全文 10 行，本次呈现 3 行", "① truncationMarker 文案");

/* ② §6 处置台账（投递即入账 → ack 五档 → 幂等 → open item 联动 → 24h 自动需追问/标红） */
const root = mkdtempSync(join(tmpdir(), "smoke16-ledger-"));
const l = emptyDeliveryLedger(NOW);
recordDelivery(l, { id: "m1", tab: "api-1", sessionId: "s1", kind: "结论", settledAt: NOW }, NOW);
recordDelivery(l, { id: "m2", tab: "api-1", sessionId: "s1", kind: "提问", settledAt: NOW }, NOW);
const a1 = ackDelivery(l, { tab: "api-1", outcome: "有欠账", note: "CI 未修", by: "steward origin", now: NOW });
ok(a1.ok && a1.record.id === "m1" && a1.record.disposition === "有欠账" && a1.record.openItem === "CI 未修", "② 入账默认待处置 → ack 有欠账自动建 open item（描述=note 原文）");
const a2 = ackDelivery(l, { deliveryId: "m1", outcome: "有欠账", note: "CI 未修", by: "steward origin", now: NOW });
ok(a2.ok && !a2.changed, "② 幂等：同档同 note 无副作用");
const a3 = ackDelivery(l, { deliveryId: "m1", outcome: "已交付", by: "steward origin", now: NOW });
ok(a3.ok && !("openItem" in a3.record) && a3.record.history.length === 3, "② 改档留变更历史；已交付显式清除 open item");
const old = new Date(Date.parse(NOW) - 25 * 3600 * 1000).toISOString();
l.deliveries["m2"].settledAt = old;
ok(applyAutoFollowUp(l, Date.parse(NOW), 24 * 3600 * 1000) === 1 && l.deliveries["m2"].disposition === "需追问", "② kind:提问 超24h 自动需追问");
ok(ackDelivery(l, { deliveryId: "m2", outcome: "已放弃", by: "o", now: NOW }).ok, "② 已放弃档可用");
const a4 = ackDelivery({ v: 1, updatedAt: NOW, deliveries: {} }, { tab: "ghost", outcome: "已交付", by: "o", now: NOW });
ok(!a4.ok, "② 缺投递如实报错");
ok(FALLBACK_NOTE === "（origin 未附说明）" && isStalePending(l.deliveries["m1"], Date.parse(NOW) + 25 * 3600 * 1000, 24 * 3600 * 1000) === false, "② 程序兜底文案常量 + 已交付不再标红");
saveDeliveryLedger("origin-smoke", l, root);
recordDelivery(l, { id: "m3", tab: "web-2", sessionId: "s2", kind: "结论", settledAt: NOW }, NOW);
saveDeliveryLedger("origin-smoke-2", { ...l, deliveries: { m3: l.deliveries["m3"] } }, root);
const merged = loadMergedDeliveryLedger("origin-smoke", root);
ok(merged.deliveries["m1"] && merged.deliveries["m3"], "② 跨会话合并读取");
const stats = tabDispositions([l.deliveries["m1"], l.deliveries["m2"]], Date.parse(NOW), 24 * 3600 * 1000);
ok(stats.followUp === 0 && stats.pending === 0 && stats.debt === 0 && stats.latest === "已交付", `② tabDispositions 统计正确（got ${JSON.stringify(stats)}）`);
rmSync(root, { recursive: true, force: true });

/* ③ §8-4 系统通知入队（tombstone/watchdog/tab-error 三类 → delivery 信封可投递、子类事实齐） */
const mailbox = mkdtempSync(join(tmpdir(), "smoke16-mail-"));
const sys = (
	type: "tombstone" | "watchdog" | "tab-error",
	extra: Record<string, unknown>,
): Omit<Mail, "id"> => ({
	kind: "delivery",
	originSessionId: "origin-smoke",
	from: { label: type === "tombstone" ? "api-abc" : type === "watchdog" ? "watchdog" : "api-abc", project: "p" },
	delivery: { kind: "系统通知", text: `[${type}] 通知正文`, system: { type, ...extra } as never, tabSessionId: "" },
	at: NOW,
});
writeMail(mailbox, sys("tombstone", { sessionId: "s1", exitedAt: NOW, idleMinutes: 30 }));
writeMail(mailbox, sys("watchdog", {}));
writeMail(mailbox, sys("tab-error", { streak: 5, startedAt: NOW }));
const picked = listMailFor(mailbox, "origin-smoke");
ok(picked.length === 3, "③ 三类系统通知均入统一队列且可投递");
ok(picked.every((m) => m.delivery?.kind === "系统通知" && m.delivery.system?.type), "③ sender=system 语义（kind=系统通知 + 子类事实齐）");
const tomb = picked.find((m) => m.delivery?.system?.type === "tombstone");
ok((tomb?.delivery?.system as { idleMinutes?: number })?.idleMinutes === 30, "③ tombstone 子类事实（机械侧效果数据）在信封内");
ok(readdirSync(mailbox).length === 3, "③ 邮件文件数一致（无静默丢弃）");
rmSync(mailbox, { recursive: true, force: true });
console.log(process.exitCode ? "smoke-17: FAIL" : "smoke-17: all green");
