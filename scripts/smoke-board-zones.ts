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

check("默认明细只 2 行：活窗 real-1 + 挂账 ghost-debt", text.includes("real-1 (p)") && text.includes("ghost-debt (p)") && !text.includes("ghost-1 (") && !text.includes("ghost-2 ("));
check("挂账区带分隔行与「挂账·」前缀", text.includes("── 挂账 1") && text.includes("挂账·空闲（快照）"));
check("历史计数含 2（无义务无主快照）", text.includes("…历史 2 单（--full 或 /portfolio 展开）"));
check("头部活窗 1（=tmux 真窗数）· 挂账 1", text.includes("[tab 看板] 活窗 1 · 挂账 1 · 待处置 1 · 未读 0"));
check("存活核对三区对齐", text.includes("存活核对：活窗区 1 = 窗口持有 1（tmux 实窗） · 挂账行 1 · 快照活跃 0（无窗，不计活窗区） · 无主快照 3（不计活窗区）"));
check("计数行同域", countsLine(view, { ownership: summary }) === "[tab 计数] 活窗 1 · 挂账 1 · 待处置 1 · 未读 0");

const full = renderBoard(view, { nowMs: Date.parse("2026-11-17T00:00:00Z"), collapse: false, ownership: summary });
check("--full 历史行仍可查", full.includes("ghost-1 (") && full.includes("ghost-2 ("));

if (failed > 0) {
	console.error(`\n冒烟失败 ${failed} 项`);
	process.exit(1);
}
console.log("\n冒烟全绿");
