/**
 * 冒烟（补录二十八 三区呈现）：构造「tmux 1 真窗 + 3 无主快照（其中 1 个有待处置）」
 * 的隔离场地场景，验证默认渲染 = 1 活窗行 + 1 挂账行 + 历史计数含 2。
 * 纯机械验证：annotateSnapshotRunning（真源归属判定）+ renderBoard，无需 tmux/模型。
 * Run: npx tsx scripts/smoke-board-zones.ts
 */
import { annotateSnapshotRunning, type OwnershipContext } from "../domain/reconcile-core.ts";
import { countsLine, renderBoard } from "../domain/board-core.ts";

let failed = 0;
const check = (name: string, ok: boolean, detail = "") => {
	console.log(`${ok ? "✔" : "✖"} ${name}${detail ? ` — ${detail}` : ""}`);
	if (!ok) failed++;
};

const ctx: OwnershipContext = {
	windowIdByLabel: new Map([["real-1", "@7"]]),
	aliveWindowIds: new Set(["@7"]),
	legacy: { windowNames: new Set(), freshLabels: new Set() },
	available: true,
};

const snap = (label: string) => ({ label, project: "p", status: "running" as const, lastAt: "" });
const { records, summary } = annotateSnapshotRunning(
	[snap("real-1"), snap("ghost-1"), snap("ghost-debt"), snap("ghost-2")],
	new Set(["real-1", "ghost-1", "ghost-debt", "ghost-2"]),
	ctx,
);
// ghost-debt 带一笔待处置投递（collectRecords 同口径的 counts 叠加结果）
const view = records.map((r) => (r.label === "ghost-debt" ? { ...r, counts: { inCount: 1, inQuestions: 0, outCount: 0, unread: 0 } } : r));

const text = renderBoard(view, { nowMs: Date.parse("2026-11-17T00:00:00Z"), ownership: summary });
console.log("---- 默认渲染 ----\n" + text + "\n----------------");

// 2026-11-21 看板合一：三区折叠为单表，挂账/异常并入计数行与异常行。
check("默认明细只 2 行：活窗 real-1 + 挂账 ghost-debt", /\| real-1 +\|/.test(text) && /\| ghost-debt +\|/.test(text) && !/\| ghost-1 +\|/.test(text) && !/\| ghost-2 +\|/.test(text));
check("挂账行带快照标注与异常标", /\| ghost-debt +\| 空闲（快照） \|.*⚠异常/.test(text));
check("历史计数含 2（无义务无主快照）", text.includes("…历史 2 单（--full 或 /portfolio 展开）"));
check("头部四段终稿：活窗 1（=tmux 真窗数）· 待处置 1 · 异常 1（2026-11-24 格式终稿）", text.includes("[tab 看板] 活窗 1 · 待处置 1 · 待我回答 0 · 异常 1"));
// 2026-11-24 归属判定重构单：核对口径改本席归属域——smoke 未供归属模型 → 静默（三态之一）；
// 供模型后全平同样静默、失平一行（三态断言见 test/window-ownership.test.ts）。
check("无模型 → 核对静默（旧三区构成行随口径退役）", !text.includes("存活核对"));
check("计数行同域（2026-11-24 格式终稿）", countsLine(view, { ownership: summary }) === "[tab 看板] 活窗 1 · 待处置 1 · 待我回答 0 · 异常 1");

const full = renderBoard(view, { nowMs: Date.parse("2026-11-17T00:00:00Z"), collapse: false, ownership: summary });
check("--full 历史行仍可查", /\| ghost-1 +\|/.test(full) && /\| ghost-2 +\|/.test(full));

if (failed > 0) {
	console.error(`\n冒烟失败 ${failed} 项`);
	process.exit(1);
}
console.log("\n冒烟全绿");
