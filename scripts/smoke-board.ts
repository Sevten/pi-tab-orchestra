/** 冒烟：tab_board 工具路径 vs /tab-board 路径逐行一致（同一取数+渲染来源）。
 *
 * 2026-11-17 修复（冒烟脚本体检）：本会话没有 tab 记录（活窗+欠账为空）时，渲染层
 * 一律输出「存活核对」页脚（domain/board-core.ts renderBoard：⑤ 2026-11-17 修复，
 * 空表也输出，避免「看板行 ≠ 真窗」歧义不可见）——旧断言缺这一行即陈旧。
 * 归属上下文与 buildBoardText 自身取路一致（同一缓存判据），两条路径才可比。 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildBoardText, collectRecords } from "../board/board.ts";
import { renderBoard, resolveRecentWindowMs } from "../domain/board-core.ts";
import { collectRecords as collectWithOwnership } from "../board/board.ts";

const root = mkdtempSync(join(tmpdir(), "smoke-board-"));
process.env.PI_PROJECT_SWITCHER_STATE_ROOT = root;
process.env.PI_PROJECT_SWITCHER_BOARD_DIR = join(root, "board");

// 伪造一段含回执 + tab-question 的会话条目
const now = new Date().toISOString();
const entries: unknown[] = [
  {
    type: "message",
    timestamp: now,
    message: {
      role: "user",
      content:
        "[report from tab api-1a2b3c4d (tts)]\n[RETURN REPORT | complete]\nOutcome: done, committed abc123\nChanges: a.ts\nOpen items: none\n",
    },
  },
  { type: "custom_message", customType: "tab-question", details: { tabLabel: "dev-9z8y7x6w", tabProject: "llm", n: 1, at: now, text: "A or B?" } },
];

const sid = "smoke-session";
// /tab-board 路径
const boardText = buildBoardText(entries, sid, {});
// tab_board 工具路径（同参：不 all 不 detail）；归属上下文与 buildBoardText 同源取路
const { records, ownership } = collectWithOwnership(entries, sid);
const toolText = renderBoard(records, {
  now: new Date().toISOString(),
  nowMs: Date.now(),
  recentWindowMs: resolveRecentWindowMs(process.env),
  ownership,
});
const norm = (s: string) => s.split("\n").map((l) => l.replace(/@ .*/, "@ NOW"));
assert.deepEqual(norm(boardText), norm(toolText), "工具输出与 /tab-board 逐行一致");
console.log(boardText);
console.log("---- smoke OK: tab_board ≡ /board 逐行一致 ----");
rmSync(root, { recursive: true, force: true });
