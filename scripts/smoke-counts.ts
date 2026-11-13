/* 冒烟（补录八）：连续回合 tab 无变化 → 注入面零产出（前缀字节不变）；
   ⚑/挂账出现 → 计数行变化且贴尾（新条目，非原地改写）；无任何 context_edit。
   全程隔离场地（STATE_ROOT/台账目录均指 tmp），不碰真机快照。 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "pps-smoke-counts-"));
process.env.PI_PROJECT_SWITCHER_STATE_ROOT = root;
process.env.PI_PROJECT_SWITCHER_BOARD_DIR = root;
process.env.PI_PROJECT_SWITCHER_BOARD_TTL_MS = String(7 * 24 * 3600 * 1000);
process.env.PI_PPS_BOARD_TICK_MS = "250";
process.env.PI_PPS_COMPACT_IDLE_MIN = "9999";

const sent: { customType: string; content: string }[] = [];
const handlers = new Map<string, (e: unknown, ctx: unknown) => Promise<unknown> | unknown>();
let cardSeq = 0;
const fakePi = {
	on: (ev: string, h: (e: unknown, ctx: unknown) => Promise<unknown> | unknown) => handlers.set(ev, h),
	sendMessage: (m: { customType: string; content: string }) => {
		sent.push({ customType: m.customType, content: m.content });
		// 模拟 pi 落盘：条目带 id 进会话（模型前缀即这些条目按序拼成）
		entries.push({ id: `card-${++cardSeq}`, type: "custom_message", customType: m.customType, content: m.content });
	},
	registerMessageRenderer: () => {},
	registerCommand: () => {},
	registerTool: () => {},
};
const entries: unknown[] = [
	{ type: "message", message: { role: "user", content: "[report from tab web-1 (web)]\n\nOutcome: ok\n\nOpen items: 2 条建议" } },
];
const mod = await import("../board/board.ts");
(mod as { default: (pi: unknown) => void }).default(fakePi);
const ctx = { sessionManager: { getSessionId: () => "smoke-1", getEntries: () => entries }, ui: { notify: () => {} }, compact: () => {} };
await handlers.get("session_start")!({}, ctx);
await handlers.get("session_compact")!({}, ctx); // 冻结快照（MSG_BOARD，1 条）
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const modelText = (): string => entries.map((e) => JSON.stringify(e)).join("\n");
const isCtx = (e: unknown) => (e as { customType?: string }).customType !== undefined;

console.log("== 无变化回合（6 tick + 3 turn_end） ==");
const before = modelText();
for (let i = 0; i < 3; i++) {
	await handlers.get("turn_end")!({}, ctx);
	await sleep(300);
}
const ctxEntries = entries.filter(isCtx);
console.log("注入条目数:", ctxEntries.length, "类型:", ctxEntries.map((e) => (e as { customType?: string }).customType).join(","));
console.log("前缀字节不变:", modelText() === before);
console.log("context_edit 条目数:", entries.filter((e) => (e as { type?: string }).type === "context_edit").length);

console.log("== ⚑/挂账出现（question 邮件进会话） ==");
const prefixBeforeQuestion = modelText();
entries.push({ id: "q-1", type: "custom_message", customType: "tab-question", content: "用 A 还是 B？", details: { tabLabel: "web-1", n: 1, at: new Date().toISOString() } });
await sleep(300);
await handlers.get("turn_end")!({}, ctx);
const last = sent[sent.length - 1]!;
console.log("最后推送类型:", last.customType, "| 内容:", last.content);
console.log("⚑ 在计数行中:", last.content.includes("⚑ 1"));
console.log("推送序列:", sent.map((s) => s.customType).join(" → "));
console.log("context_edit 条目数:", entries.filter((e) => (e as { type?: string }).type === "context_edit").length);

for (const k of ["PI_PROJECT_SWITCHER_STATE_ROOT", "PI_PROJECT_SWITCHER_BOARD_DIR", "PI_PROJECT_SWITCHER_BOARD_TTL_MS", "PI_PPS_BOARD_TICK_MS", "PI_PPS_COMPACT_IDLE_MIN"]) delete process.env[k];
rmSync(root, { recursive: true, force: true });
if (ctxEntries.length !== 1 || !modelText().startsWith(prefixBeforeQuestion) || last.customType !== "tab-counts" || !last.content.includes("⚑ 1")) {
	console.error("---- smoke FAILED ----");
	process.exit(1);
}
console.log("---- smoke OK ----");
