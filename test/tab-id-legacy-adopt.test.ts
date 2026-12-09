/**
 * tab-id 存量收编回归锁（2026-12-01 用户实证 reload 后老窗序号列/窗名仍旧形态）：
 *
 * 病灶：老行（reload 前在册）无 tabId = 惰性待发，但惰性发号只在 registry 写路径
 * 触发——纯渲染 tick 永不触碰 → formatWindowName 回退无前缀形态 → 补刷「现名 ===
 * 重算值」判据下目标仍非 T 形态（与老窗名相等）→ 零任务，老窗永不收编 T 形态。
 *
 * 修法：reconcile 窗名补刷规划前对「tmux 在场 ∧ 无 tabId」行做一次同源惰性发号
 *（registry.patch 同一锁内路径，幂等）。
 *
 * 锁：①reconcile 后老行获得 T 号且补刷目标名 = T 形态；②次轮幂等（counter 不再推进）；
 * ③counter 惰性起步 = 现有最大号 +1（单调无重置）。
 */
import "./setup-guard.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { reconcileLedgers } from "../board/reconcile.ts";
import { computeWindowNameRefreshPlan } from "../domain/window-name-refresher.ts";
import { openRegistry } from "../domain/registry.ts";
import { readTabCounter, TAB_COUNTER_FILE } from "../domain/tab-id.ts";
import type { WindowInfo } from "../core/tab-env.ts";
import type { TmuxWindowLike } from "../domain/window-name-refresher.ts";

function harness() {
	const dir = mkdtempSync(join(tmpdir(), "pps-tabid-adopt-"));
	process.env.PI_TAB_ORCHESTRA_STATE_ROOT = dir;
	process.env.PI_TAB_ORCHESTRA_REGISTRY = join(dir, "tabs.json");
	process.env.PI_TAB_ORCHESTRA_BOARD_DIR = join(dir, "board");
	const regFile = join(dir, "tabs.json");
	return { dir, regFile };
}
function cleanup(dir: string) {
	delete process.env.PI_TAB_ORCHESTRA_STATE_ROOT;
	delete process.env.PI_TAB_ORCHESTRA_REGISTRY;
	delete process.env.PI_TAB_ORCHESTRA_BOARD_DIR;
	rmSync(dir, { recursive: true, force: true });
}

test("存量收编①：reconcile 后 reload 前老行（无 tabId）惰性发号，补刷目标名 = T 形态", async () => {
	const h = harness();
	try {
		// 老行：无 tabId（reload 前在册），窗名仍是旧前缀形态
		openRegistry(h.regFile).upsert({
			windowId: "@11", label: "adaptix", project: "/x/a",
			createdAt: "t", role: "pm", type: "auto-adopted", sessionId: "old-sess",
		});
		const wins: WindowInfo[] = [{ windowId: "@11", name: "@11·a·pm·adaptix", index: 3, paneId: "%0", dead: false, active: true, currentCommand: "pi", currentPath: "/x/a" }];
		await reconcileLedgers({ aliveWindowIds: new Set(["@11"]), windows: wins, registryFile: h.regFile, renameWindow: () => true });
		const row = openRegistry(h.regFile).load().find((t) => t.windowId === "@11");
		assert.ok(row?.tabId && /^T\d+$/.test(row.tabId), `老行惰性发号：tabId=${row?.tabId}`);
		// 补刷规划目标名 = T 形态（formatWindowName 取行 tabId）
		const plan = computeWindowNameRefreshPlan(openRegistry(h.regFile).load(), [{ windowId: "@11", name: "@11·a·pm·adaptix", index: 3 }] as never);
		assert.equal(plan.tasks.length, 1);
		assert.match(plan.tasks[0]!.targetName, /^T\d+·a·pm·a$/, `目标名 T 形态（PM 行 label 段=项目尾段）：${plan.tasks[0]!.targetName}`);
	} finally { cleanup(h.dir); }
});

test("存量收编②：幂等——次轮零任务、counter 不再推进", async () => {
	const h = harness();
	try {
		openRegistry(h.regFile).upsert({
			windowId: "@89", label: "pdt", project: "/x/b",
			createdAt: "t", role: "pm", type: "auto-adopted",
		});
		const wins = [{ windowId: "@89", name: "@89·b·pm·pdt", index: 6, paneId: "%0", dead: false, active: true, currentCommand: "pi", currentPath: "/x/b" }];
		await reconcileLedgers({ aliveWindowIds: new Set(["@89"]), windows: wins, registryFile: h.regFile, renameWindow: () => true });
		const after1 = readTabCounter(h.dir)!.next;
		const row = openRegistry(h.regFile).load().find((t) => t.windowId === "@89");
		assert.ok(row?.tabId && /^T\d+$/.test(row.tabId));
		// rename 执行后窗名已是 T 形态 → 次轮零任务
		await reconcileLedgers({ aliveWindowIds: new Set(["@89"]), windows: [{ windowId: "@89", name: `${row.tabId}·b·pm·pdt`, index: 6, paneId: "%0", dead: false, active: true, currentCommand: "pi", currentPath: "/x/b" }], registryFile: h.regFile, renameWindow: () => true });
		assert.equal(readTabCounter(h.dir)!.next, after1, "次轮幂等：counter 不再推进");
	} finally { cleanup(h.dir); }
});

test("存量收编③：counter 惰性起步 = 现有最大号 +1（单调无重置）", async () => {
	const h = harness();
	try {
		openRegistry(h.regFile).upsert({ windowId: "@1", label: "x", project: "/p", createdAt: "t", role: "worker", tabId: "T50" });
		openRegistry(h.regFile).upsert({ windowId: "@2", label: "y", project: "/p", createdAt: "t" }); // 无号老行
		const wins = [{ windowId: "@1", name: "T50·p·w·x", index: 1, paneId: "%0", dead: false, active: true, currentCommand: "pi", currentPath: "/p" }, { windowId: "@2", name: "pi", index: 2, paneId: "%1", dead: false, active: true, currentCommand: "pi", currentPath: "/p" }];
		await reconcileLedgers({ aliveWindowIds: new Set(["@1", "@2"]), windows: wins as never, registryFile: h.regFile, renameWindow: () => true });
		assert.ok(existsSync(join(h.dir, TAB_COUNTER_FILE)), "counter 已建立");
		assert.equal(readTabCounter(h.dir)!.next, 52, "起步 = 最大已发号 50 + 发出 51 → next 52");
		const y = openRegistry(h.regFile).load().find((t) => t.windowId === "@2");
		assert.equal(y?.tabId, "T51");
	} finally { cleanup(h.dir); }
});
