/* 冒烟（补录八）：连续回合 tab 无变化 → 注入面零产出（前缀字节不变）；
   ⚑ 出现 → 计数行变化且贴尾（新条目，非原地改写）；无任何 context_edit。
   全程隔离场地（STATE_ROOT/台账目录均指 tmp），不碰真机快照。

   2026-11-17 修复（冒烟脚本体检；原脚本三处陈旧，均已按产品现状改写）：
   ① 场地条目「[report from tab web-1 …]」是**老格式降级报告**（无 `sid:` 段）——
      现行解析只认 `[report from tab L (P) sid:S]`（2026-11-17 拍板，解析层不做老
      格式兼容；老格式仅在真机回放里由 dropStaleLabelReport 兜底）。冒烟应造
      现行格式才代表产品现状，否则该 tab 记录落不进默认视图域，计数恒 0。
   ② 占位 Open items「2 条建议」≠ 实在欠账：`placeholderDebtRe`（占位归一化，
      "建议/备注/可选"类不算挂账）把它清空 → 无欠账行，「挂账出现」场景本身不成立。
      改为实在 Open items（真实待办）。
   ③ 「⚑/挂账出现 → pushCountsIfChanged 贴尾计数行」这条路径已退役：补录八的
      ticker 周期门铃退役后，turn_end 只剩 markActivity（board.ts turn_end 注释），
      门铃计数行只在空闲唤醒/搭便车时由 countsRoster 产出。故断言改为产品现行路径：
      turn_end 零注入（不原地改、不新增），且计数真源 countsLine 为 ⚑1。 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { countsLine } from "../domain/board-core.ts";
import { collectRecords } from "../board/board.ts";
import { appendEvent, resolveEventsRoot } from "../core/events.ts";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "pps-smoke-counts-"));
process.env.PI_PROJECT_SWITCHER_STATE_ROOT = root;
process.env.PI_PROJECT_SWITCHER_BOARD_DIR = root;
process.env.PI_PROJECT_SWITCHER_BOARD_TTL_MS = String(7 * 24 * 3600 * 1000);
process.env.PI_PPS_BOARD_TICK_MS = "250";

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
	{ type: "message", timestamp: new Date().toISOString(), message: { role: "user", content: "[report from tab web-1 (web) sid:smoke-tab-1]\n\nOutcome: ok\n\nOpen items: 补一次回归用例" } },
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

console.log("== ⚑ 出现（kind:提问 投递落事件） ==");
const prefixBeforeQuestion = modelText();
// ⚑ 的真源（2026-11-17 核对）：看板计数只认**投递**（事件投影 deliver kind:提问 /
// 处置台账待处置），会话里的 tab-question 卡片只进补录九之前的历史口径；且行必须
// 可定位到活窗持有者（splitLocatablePending 单 6）才进计数域。故造「活窗 tab +
// 一笔 kind:提问 投递事件」两件，才代表产品现状。
entries.push({
	id: "spawn-1",
	type: "custom_message",
	customType: "tab-spawn",
	content: "tab web-1 已派遣",
	details: { tabLabel: "web-1", tabProject: "web", sessionId: "smoke-tab-1", at: new Date().toISOString() },
});
appendEvent(resolveEventsRoot(undefined, root), {
	type: "deliver",
	tab: "web-1",
	sessionId: "smoke-tab-1",
	deliveryId: "d-smoke-1",
	kind: "提问",
	summary: "用 A 还是 B？",
	settledAt: new Date().toISOString(),
} as never);
await sleep(300);
await handlers.get("turn_end")!({}, ctx);
const pushed = sent.length;
const line = countsLine(collectRecords(entries, "smoke-1").records);
console.log("turn_end 后注入条目数:", pushed, "（现行：turn_end 只 markActivity，零注入）");
console.log("计数行（countsLine 真源）:", line);
console.log("⚑ 在计数行中:", line.includes("⚑1"));
console.log("推送序列:", sent.map((s) => s.customType).join(" → "));
console.log("context_edit 条目数:", entries.filter((e) => (e as { type?: string }).type === "context_edit").length);

for (const k of ["PI_PROJECT_SWITCHER_STATE_ROOT", "PI_PROJECT_SWITCHER_BOARD_DIR", "PI_PROJECT_SWITCHER_BOARD_TTL_MS", "PI_PPS_BOARD_TICK_MS"]) delete process.env[k];
rmSync(root, { recursive: true, force: true });
if (
	ctxEntries.length !== 1 ||
	!modelText().startsWith(prefixBeforeQuestion) ||
	pushed !== 1 ||
	!line.includes("⚑1")
) {
	console.error("---- smoke FAILED ----");
	process.exit(1);
}
console.log("---- smoke OK ----");
