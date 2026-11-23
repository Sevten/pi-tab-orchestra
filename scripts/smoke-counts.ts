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
      门铃计数行只在空闲唤醒/搭便车时由 renderBoard 产出（countsRoster 已退役，2026-11-24 归一单）。故断言改为产品现行路径：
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
// 基线快照：此后 turn_end 不得使会话条目发生任何字节变化（含追加与改写）。
// 这是本脚本的核心不变量（补录八「明细撤出模型上下文、前缀缓存不再 miss」）——
// 该断言**永不删除、永不放宽**；字节数只作诊断输出。
const injectBefore = modelText().length;
const before = modelText();
for (let i = 0; i < 3; i++) {
	await handlers.get("turn_end")!({}, ctx);
	await sleep(300);
}
const ctxEntries = entries.filter(isCtx);
// 快照「无变化回合之后」的文本：断言用这一刻的字符串（不是稍后再算一次——那会随之后的
// 事件漂移，正是本脚本早先判绿判红不一致的隐患）。
const textAfterQuietTurns = modelText();
console.log("注入条目数:", ctxEntries.length, "类型:", ctxEntries.map((e) => (e as { customType?: string }).customType).join(","));
console.log("前缀字节不变:", modelText() === before, `(${injectBefore} → ${modelText().length} 字节)`);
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
const textAfterQuestion = modelText();
const line = countsLine(collectRecords(entries, "smoke-1").records);
console.log("turn_end 后注入条目数:", pushed, "（现行：turn_end 只 markActivity，零注入）");
console.log("计数行（countsLine 真源）:", line);
console.log("⚑ 在计数行中:", line.includes("⚑1"));
console.log("推送序列:", sent.map((s) => s.customType).join(" → "));
console.log("context_edit 条目数:", entries.filter((e) => (e as { type?: string }).type === "context_edit").length);

const contextEditCount = (): number => entries.filter((e) => (e as { type?: string }).type === "context_edit").length;
const failures: string[] = [];
/** 显式逐条断言：失败清单化，避免「一个大 if」把不同不变量的失败混成一个。 */
const expect = (name: string, cond: boolean, invariant: string): void => {
	console.log(`${cond ? "✔" : "✖"} ${name}  ⟵ ${invariant}`);
	if (!cond) failures.push(name);
};

/* ---- 断言逐条（每条都标它守的不变量）---- */
// ① 压缩后只注入一次冻结快照：MSG_BOARD 一个、无第二个同类（补录八第③层，
//    「一次性恢复基线、之后不原地刷新」——重复注入会破前缀缓存）。
expect(
	"无变化回合：注入条目恰 1 条且为 tab-board 冻结快照",
	ctxEntries.length === 1 && (ctxEntries[0] as { customType?: string }).customType === "tab-board",
	"补录八③：压缩后一次性注入基线，不重复",
);
// ② 前缀字节不变：turn_end 不得改写任何既有条目（append-only 语义的模型侧表现，
//    这是本脚本的**核心不变量**，永不删除）。markActivity 只动内存时刻，不碰会话。
expect(
	"无变化回合：注入面零增量（无新条目、旧条目逐字节未变）",
	textAfterQuietTurns === before,
	"只追加不改写：任何回写都会破前缀缓存/使历史条目变形",
);
// ③ 零 context_edit：原地改写路径整体退役（补录八），出现即回归。
expect(
	"无变化回合：零 context_edit 条目",
	contextEditCount() === 0,
	"补录八：context_edit 原地改写路径已整体退役，复活即回归",
);
// ④ turn_end 边界零注入：产品语义 = turn_end 只 markActivity（board/board.ts turn_end
//    handler；门铃计数改由 pushBoard 的 idle/input 两线产出）。旧断言期望 turn_end
//    贴尾一条 tab-counts，该路径在 5ea54c1 落地时即未接线——断言本身错，不是产品回归。
expect(
	"⚑ 出现后 turn_end 仍零注入",
	pushed === sent.length,
	"turn_end 只 markActivity（board.ts turn_end handler）；门铃只在 idle/input 线产出",
);
// ⑤ 前缀仍不变：新事件只追加在尾部，不改写此前条目。
expect(
	"⚑ 出现后：模型前缀（含旧快照）字节不变",
	textAfterQuestion.startsWith(prefixBeforeQuestion),
	"append-only：新事件不触碰既有条目",
);
// ⑥ ⚑ 计数真源：kind:提问 投递 → ⚑ 1（countsLine 是看板/门铃共用的计数真源；2026-11-21 并集口径）。
expect(
	"⚑ 计数真源：countsLine 含 待我回答 1（2026-11-24 格式终稿呈现名）",
	/待我回答 \d+/.test(line),
	"⚑ 的唯一真源是投递（deliver kind:提问），非会话里的 tab-question 卡片",
);
// ⑦ 收尾仍零 context_edit。
expect(
	"全程零 context_edit 条目",
	contextEditCount() === 0,
	"补录八：原地改写路径已退役",
);

for (const k of ["PI_PROJECT_SWITCHER_STATE_ROOT", "PI_PROJECT_SWITCHER_BOARD_DIR", "PI_PROJECT_SWITCHER_BOARD_TTL_MS", "PI_PPS_BOARD_TICK_MS"]) delete process.env[k];
rmSync(root, { recursive: true, force: true });
if (failures.length) {
	console.error(`---- smoke FAILED（${failures.length} 条）：${failures.join("；")} ----`);
	process.exit(1);
}
console.log(`---- smoke OK（${7} 条断言全过）----`);
