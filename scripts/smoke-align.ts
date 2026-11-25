/**
 * smoke-align — COMM-ARCH-V2 对齐冒烟（§2/§4/§8-1/§8-2/§8-3）。
 *
 * 零模型：①写信封看接收人列表 to；②懒注入预算折叠（8 封 × 30 行 → 超 200 行折叠）；
 * ③死信：拨老 25h 的投递 → 转挂账清单后出队；④作者标记：answerForTab 前缀 +
 * tab_history from=user 过滤（前缀扫描、轮内成对）。派真机全回路见 smoke-delivery。
 *
 * 跑法：npx tsx scripts/smoke-align.ts
 */

import { mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// 总线统一单终态：投递落事件流——stateRoot env 冻结于模块首载，必须先设再 import
const ROOT = mkdtempSync(join(tmpdir(), "smoke-align-root-"));
process.env["PI_TAB_ORCHESTRA_STATE_ROOT"] = ROOT;
process.env["PI_PPS_EVENTS_PROJECT"] = "smoke-align";
const { deliverOnSettle, buildLazyInjection, LAZY_INJECTION } = await import("../delivery/delivery.ts");
import { listMailFor, writeMail } from "../delivery/mailbox.ts";
import { answerForTab } from "../questions/questions.ts";
import { loadReading, renderHistory } from "../domain/session-reader.ts";

const ok = (cond: boolean, name: string) => {
	console.log(`${cond ? "✔" : "✖"} ${name}`);
	if (!cond) process.exitCode = 1;
};

/* ① 接收人列表（§8-1） */
const box = mkdtempSync(join(tmpdir(), "smoke-align-"));
const sess = join(box, "s.jsonl");
writeFileSync(
	sess,
	[
		{ type: "session", version: 3, id: "s1", timestamp: "t0", cwd: box },
		{ type: "message", id: "e0", parentId: null, timestamp: "t0", message: { role: "user", content: [{ type: "text", text: "任务" }] } },
		{ type: "message", id: "e1", parentId: "e0", timestamp: "t1", message: { role: "assistant", content: [{ type: "text", text: "结论正文\nkind: 结论" }] } },
	].map((l) => JSON.stringify(l)).join("\n") + "\n",
);
await deliverOnSettle({
	originSessionId: "origin-smoke",
	tabSessionId: "tab-smoke",
	tabCwd: box,
	label: "smoke-align",
	mailboxDir: box,
	sessionFile: sess,
	git: async () => null,
});
// 总线统一单终态：接收人列表随投递事件（信封退役）——投递自述 by=tab + kind 摘要
const { collectDeliverEvents, projectDeliverEvent } = await import("../domain/deliver-projection.ts");
const evs = collectDeliverEvents(ROOT);
const proj = evs.length === 1 ? projectDeliverEvent(ROOT, evs[0]) : null;
ok(Boolean(proj) && evs.length === 1, `§8-1 投递落事件流（1 封，got ${evs.length}）`);
ok(proj?.tabLabel === "smoke-align", "事件自述 tab 标签");

/* ② 懒注入预算（§8-2 + §7 折叠） */
const big = Array.from({ length: 120 }, (_, i) => `正文${i}`).join("\n");
const items = Array.from({ length: 8 }, (_, i) => ({
	n: i + 1,
	unclassified: false,
	tabLabel: "api-1",
	tabProject: "api",
	tabSessionId: "t1",
	kind: "结论",
	text: big,
	turn: i + 1,
}));
const injected = buildLazyInjection(items);
const injectedLines = injected.split("\n").length;
ok(injectedLines <= LAZY_INJECTION.totalLines + 20, `§8-2 懒注入总行 ${injectedLines} ≤ ${LAZY_INJECTION.totalLines}+账目`);
ok(/另有 \d+ 封仅存摘要/.test(injected), "§8-2/§7 超预算封折叠为摘要行");
ok(/第 1 轮|第 \d+ 轮/.test(injected), "§7 摘要行含轮数");

/* ③ 死信（§8-3） */
const deadDir = mkdtempSync(join(tmpdir(), "smoke-dead-"));
writeMail(deadDir, {
	kind: "delivery",
	originSessionId: "dead-origin",
	from: { label: "api-1", project: "api" },
	delivery: { kind: "结论", text: "没人收的结论", unclassified: false, tabSessionId: "t1" },
	at: "2026-01-01T00:00:00Z",
});
const old = new Date(Date.now() - 25 * 3600 * 1000);
for (const n of readdirSync(deadDir)) utimesSync(join(deadDir, n), old, old);
// 死信扫退役（2026-11-11 拍板）：不再转挂账出队，队列原样保留（收尾归下行 TTL/消费）
ok(listMailFor(deadDir, "dead-origin").length === 1, "§8-3 退役：25h 未决投递不再被扫出队");

/* ④ 作者标记（§4） */
const reply = answerForTab(
	{ n: 1, mailId: "m", tabSessionId: "t", tabLabel: "api-1", tabProject: "api", text: "A or B?", at: "" },
	"用 A",
	"steward",
);
ok(reply.startsWith("[reply from user steward]"), `§4 用户直通回复前缀：${reply.slice(0, 40)}…`);
const hist = [
	{ type: "session", version: 3, id: "s2", timestamp: "t0", cwd: "/tmp" },
	{ type: "message", id: "a0", parentId: null, timestamp: "t0", message: { role: "user", content: [{ type: "text", text: "任务书" }] } },
	{ type: "message", id: "a1", parentId: "a0", timestamp: "t1", message: { role: "assistant", content: [{ type: "text", text: "开始" }] } },
	{ type: "message", id: "a2", parentId: "a1", timestamp: "t2", message: { role: "user", content: [{ type: "text", text: reply }] } },
	{ type: "message", id: "a3", parentId: "a2", timestamp: "t3", message: { role: "assistant", content: [{ type: "text", text: "按 A 执行" }] } },
];
const out = renderHistory(loadReading(hist.map((l) => JSON.stringify(l)).join("\n")), { view: "messages", from: "user" }).text;
ok(out.includes("按 A 执行") && !out.includes("任务书"), "§4 tab_history from=user 命中直通轮并成对取回复");

rmSync(box, { recursive: true, force: true });
rmSync(deadDir, { recursive: true, force: true });
console.log(process.exitCode ? "smoke-align: FAIL" : "smoke-align: OK");
