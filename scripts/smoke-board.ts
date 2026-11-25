/**
 * 冒烟：`tab_board` 工具路径 ≡ `/tab-board` 命令路径（逐行一致）。
 *
 * 守的不变量（本脚本的存在理由）：两条呈现入口必须**同源同口径**——用户在命令里看到的
 * 和 agent 经工具看到的不能有分歧。任何一边偷偷多/少一行（页脚、存活核对、历史折叠行），
 * 都是「同一事实两个说法」，会直接误导处置判断。
 *
 * 2026-11-17 修复（冒烟脚本体检）：原脚本手工重建工具路径的参数，只传 `records` 不传
 * `ownership`，而产品的两条路径都带归属上下文（`tools/board.ts:263` 先
 * `await refreshOwnershipContext()` 再 `collectRecords(entries, sid, ownership)`；
 * `buildBoardText` 内部走 `cachedOwnershipContext()`）。归属上下文缺席时渲染层按
 * 「存活核对不可用」走另一分支（`domain/board/board-render.ts` renderBoard 页脚，`a545ee0` 起
 * 空表也输出该行），两条路径本就不可比——旧断言因此恒红。
 * 现按工具真实代码装配参数，使对比成立；同时补一条**否定对照**：
 * 故意让工具路径缺 ownership，断言它确实产生差异——证明本冒烟不是「怎么都对」的空跑。
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildBoardText, cachedOwnershipModel, collectRecords, refreshOwnershipContext } from "../board/board.ts";
import { renderBoard, resolveRecentWindowMs } from "../domain/board/board-render.ts";

const root = mkdtempSync(join(tmpdir(), "smoke-board-"));
process.env.PI_TAB_ORCHESTRA_STATE_ROOT = root;
process.env.PI_TAB_ORCHESTRA_BOARD_DIR = join(root, "board");

const failures: string[] = [];
const expect = (name: string, cond: boolean, invariant: string): void => {
	console.log(`${cond ? "✔" : "✖"} ${name}  ⟵ ${invariant}`);
	if (!cond) failures.push(name);
};

// 夹具：一条新格式回执（带 sid，2026-11-17 拍板不做老格式兼容）+ 一张 tab-question 卡。
const now = new Date().toISOString();
const entries: unknown[] = [
	{
		type: "message",
		timestamp: now,
		message: {
			role: "user",
			content:
				"[report from tab api-1a2b3c4d (tts) sid:smoke-tab-1]\n[RETURN REPORT | complete]\nOutcome: done, committed abc123\nChanges: a.ts\nOpen items: none\n",
		},
	},
	{ type: "custom_message", customType: "tab-question", details: { tabLabel: "dev-9z8y7x6w", tabProject: "llm", n: 1, at: now, text: "A or B?" } },
];

const sid = "smoke-session";

/* ---- 路径 A：/tab-board 命令路径 ----
 * 照 board.ts 命令 handler 的真实装配顺序：**先** await refreshOwnershipContext()（第 1090 行），
 * **再** buildBoardText（其内部读 cachedOwnershipContext()，第 573 行）——两条路径的归属
 * 上下文来自同一缓存，这是它们可比的前提。跳过这一步会让 A 侧 available=false 走「存活核对
 * 不可用」分支、B 侧 available=true 走归属判定分支，差异纯属脚手架错误而非产品分歧。 */
await refreshOwnershipContext();
const boardText = buildBoardText(entries, sid, {});

/* ---- 路径 B：tab_board 工具路径（照 tools/board.ts 的真实装配顺序）---- */
const ownership = await refreshOwnershipContext();
const { records, ownership: summary } = collectRecords(entries, sid, ownership);
const toolText = renderBoard(records, {
	now: new Date().toISOString(),
	nowMs: Date.now(),
	recentWindowMs: resolveRecentWindowMs(process.env),
	ownership: summary,
	// 归属模型同源装配（2026-11-24 重构单）：核对/序号列与命令路径同出口。
	...(cachedOwnershipModel() ? { ownershipModel: cachedOwnershipModel()! } : {}),
	// 拍板单③：与 tools/board.ts 同源装配（tmux 可用时序号列两入口一致出现）。@N 口径。
	...(ownership.available && ownership.windowIdByLabel && ownership.windowIdByLabel.size > 0
		? { windowIdByLabel: ownership.windowIdByLabel }
		: {}),
});

/** 归一化：时间戳随时钟漂移，逐行比较前统一为 NOW（其余字符一律参与比较）。 */
const norm = (s: string) => s.split("\n").map((l) => l.replace(/@ .*/, "@ NOW"));

// ① 核心不变量：两入口逐行一致。
expect(
	"工具输出 ≡ /tab-board 逐行一致",
	(() => {
		try {
			assert.deepEqual(norm(boardText), norm(toolText));
			return true;
		} catch {
			return false;
		}
	})(),
	"同一事实不得两个说法：两个呈现入口同源同口径",
);

// ② 输出非空且是看板形态（防「两边都空」的空跑式通过）。
expect(
	"看板文本非空且含表头与计数行",
	boardText.includes("身份 | 标签") && boardText.includes("[tab 看板] 活窗"),
	"夹具必须真进渲染（防空跑：两边都空也能 deepEqual）",
);

// ③ 否定对照：工具路径缺 ownership → 必须与命令路径产生差异。
//    若两者仍相等，说明「一致」不是因同源而是因渲染层根本不读归属上下文——一致性断言就失去意义。
const toolNoOwnership = renderBoard(records, {
	now: new Date().toISOString(),
	nowMs: Date.now(),
	recentWindowMs: resolveRecentWindowMs(process.env),
});
expect(
	"否定对照：缺 ownership 时两路径必有差异",
	(() => {
		try {
			assert.deepEqual(norm(boardText), norm(toolNoOwnership));
			return false;
		} catch {
			return true;
		}
	})(),
	"一致性断言有意义的前提：归属上下文确实影响渲染",
);

console.log(boardText);
rmSync(root, { recursive: true, force: true });
if (failures.length) {
	console.error(`---- smoke FAILED（${failures.length} 条）：${failures.join("；")} ----`);
	process.exit(1);
}
console.log("---- smoke OK: tab_board ≡ /tab-board 逐行一致（含否定对照）----");
