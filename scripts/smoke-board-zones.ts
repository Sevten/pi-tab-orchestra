/**
 * 冒烟（三区呈现 × 机械对账拍板 C 2026-11-24）：构造「tmux 1 真窗 + 3 无主快照」
 * 的隔离场地场景。拍板 C：无窗快照即死——ghost 三行全标 dead-inferred，不再有
 * 「空闲（快照）」挂账行；默认渲染 = 1 活窗行，历史计数含 3。
 * 纯机械验证：annotateSnapshotRunning（真源归属判定）+ renderBoard，无需 tmux/模型。
 * Run: npx tsx scripts/smoke-board-zones.ts
 */
import { annotateSnapshotRunning, type OwnershipContext } from "../domain/reconcile-core.ts";
import { countsLine, renderBoard } from "../domain/board/board-render.ts";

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
// 拍板 C：ghost-debt 的待处置义务已随行死亡——不再叠加 counts（死行不渲染，
// 其义务由 board.ts 孤儿投递行层呈现，非本纯函数层）。
const view = records;

const text = renderBoard(view, { nowMs: Date.parse("2026-11-17T00:00:00Z"), ownership: summary });
console.log("---- 默认渲染 ----\n" + text + "\n----------------");

// 2026-11-21 看板合一：三区折叠为单表，挂账/异常并入计数行与异常行。
check("默认明细只 1 行：活窗 real-1（无窗快照即死，不成行）", /\| real-1 +\|/.test(text) && !/\| ghost-1 +\|/.test(text) && !/\| ghost-debt +\|/.test(text) && !/\| ghost-2 +\|/.test(text));
check("无「空闲（快照）」挂账行（orphan-snapshot 状态退役）", !text.includes("（快照）") && !text.includes("空闲（快照）"));
check("历史计数含 3（死亡快照行折历史）", text.includes("…历史 3 单（--full 或 /tab_ledger 展开）"));
check("头部四段：活窗 1 · 待处置 0 · 异常 0", text.includes("[tab 看板] 活窗 1 · 待处置 0 · 待我回答 0 · 异常 0"));
// 2026-11-24 归属判定重构单：核对口径改本会话归属域——smoke 未供归属模型 → 静默（三态之一）。
check("无模型 → 核对静默（旧三区构成行随口径退役）", !text.includes("存活核对"));
check("计数行同域", countsLine(view, { ownership: summary }) === "[tab 看板] 活窗 1 · 待处置 0 · 待我回答 0 · 异常 0");

const full = renderBoard(view, { nowMs: Date.parse("2026-11-17T00:00:00Z"), collapse: false, ownership: summary });
check("--full 历史行仍可查（dead-inferred 全史）", /\| ghost-1 +\|/.test(full) && /\| ghost-2 +\|/.test(full) && /\| ghost-debt +\|/.test(full));

if (failed > 0) {
	console.error(`\n冒烟失败 ${failed} 项`);
	process.exit(1);
}
console.log("\n冒烟全绿");
