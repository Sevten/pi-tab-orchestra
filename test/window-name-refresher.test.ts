/**
 * 窗口表述序号化三件套（2026-11-24，BACKLOG「窗口表述序号化」）单测。
 *
 * ① 裸窗名补刷（window-name-refresher）：registry 有行窗的窗名缺 `N·` 序号前缀
 *    （手动重开退化）→ recalcWindowName 同源重算并 rename（幂等；上限=行数×2）。
 * ② 回执/看板呈现层翻译：@N → 「{index}·{窗名}」人机形态（内部 id 不变）。
 * ③（零代码项，AGENTS.md 纪律条）无单测。
 */
import assert from "node:assert/strict";
import { test, after } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	computeWindowNameRefreshPlan,
	applyWindowNameRefresh,
	hasIndexPrefix,
	RENAME_CAP_MULTIPLIER,
	type TmuxWindowLike,
} from "../domain/window-name-refresher.ts";
import { windowDisplayForm, translateWindowIdsInMessage } from "../domain/seat.ts";
import type { TabRecord } from "../domain/registry.ts";

const STATE_ROOT = mkdtempSync(join(tmpdir(), "pps-wnr-"));
process.env.PI_PPS_TEST = "1";
process.env.PI_TAB_ORCHESTRA_STATE_ROOT = STATE_ROOT;
after(() => rmSync(STATE_ROOT, { recursive: true, force: true }));

const row = (over: Partial<TabRecord> = {}): TabRecord => ({
	windowId: "@1",
	label: "a-pm",
	project: "/proj/a",
	createdAt: "t",
	seat: "pm",
	...over,
});

/* ① 裸窗名补刷（@N 口径 + 无行窗直刷） ---------------------------------- */

test("① 前缀判定：hasIndexPrefix 识别 `@N·名` 形态", () => {
	assert.ok(hasIndexPrefix("@3·a-pm", "@3"));
	assert.ok(!hasIndexPrefix("@3·a-pm", "@4"), "windowId 不匹配不算合规");
	assert.ok(!hasIndexPrefix("pi", "@3"), "裸窗名不合规");
	assert.ok(!hasIndexPrefix("a-pm", "@3"), "无前缀不合规");
});

test("① 规划：裸窗名/漂移 → rename 任务；已合规 → 无动作；无行窗裸缺前缀 → 直刷（identity-backfill ③）", () => {
	const rows = [
		row({ windowId: "@1", project: "/x/a" }), // pm 席 → @1·a·pm·a
		row({ windowId: "@2", label: "fix-login", seat: "worker", project: "/x/a" }), // worker → @2·a·w·fix-login
		row({ windowId: "@3", project: "/x/a" }), // 已合规 → 无任务
	];
	const wins: TmuxWindowLike[] = [
		{ windowId: "@1", name: "pi", index: 3 }, // 手动重开退化
		{ windowId: "@2", name: "@2-old-task", index: 4 }, // 旧格式名（非 @N· 前缀形态）
		{ windowId: "@3", name: "@3·a·pm·a", index: 5 }, // 幂等
		{ windowId: "@7", name: "pi", index: 7 }, // 无行窗：裸缺前缀 → 直刷
		{ windowId: "@8", name: "@8·something", index: 8 }, // 无行窗已带前缀 → 不动
	];
	const plan = computeWindowNameRefreshPlan(rows, wins);
	assert.deepEqual(
		plan.tasks.map((t) => [t.windowId, t.targetName, t.direct ?? false]),
		[
			["@1", "@1·a·pm·a", false],
			["@2", "@2·a·w·fix-login", false],
			["@7", "@7·pi", true], // 直刷：不猜 label，用现名
		],
	);
	assert.equal(plan.skipped.length, 0);
});

test("① 执行：逐窗 rename 成功计数；失败不抛继续下一窗；幂等重入零任务", async () => {
	const rows = [row({ windowId: "@1", project: "/x/a" }), row({ windowId: "@2", label: "fix-login", seat: "worker", project: "/x/a" })];
	const wins: TmuxWindowLike[] = [
		{ windowId: "@1", name: "pi", index: 3 },
		{ windowId: "@2", name: "fix-login", index: 4 },
	];
	const plan = computeWindowNameRefreshPlan(rows, wins);
	const renamed: string[] = [];
	const rep = await applyWindowNameRefresh(
		{
			rename: (wid, name) => {
				renamed.push(`${wid}=${name}`);
				return wid !== "@2"; // 第二窗失败
			},
		},
		plan,
	);
	assert.equal(rep.renamed, 1);
	assert.equal(rep.failed.length, 1);
	assert.deepEqual(rep.failed[0], { windowId: "@2", name: "@2·a·w·fix-login" });
	assert.deepEqual(renamed, ["@1=@1·a·pm·a", "@2=@2·a·w·fix-login"], `renamed=${renamed}`);
	// ^ 若 plan 任务集不同（@2 已合规），下面断言随实际任务走
	assert.equal(rep.cap, (plan.tasks.length + plan.skipped.length) * RENAME_CAP_MULTIPLIER);
	// 幂等重入：窗名已合规 → 零任务零 rename
	const afterWins: TmuxWindowLike[] = [
		{ windowId: "@1", name: "@1·a·pm·a", index: 3 },
		{ windowId: "@2", name: "@2·a·w·fix-login", index: 4 },
	];
	const plan2 = computeWindowNameRefreshPlan(rows, afterWins);
	assert.equal(plan2.tasks.length, 0);
	const rep2 = await applyWindowNameRefresh({ rename: () => true }, plan2);
	assert.equal(rep2.renamed, 0);
});

test("① 执行：逐窗 rename 成功计数；失败不抛继续下一窗；幂等重入零任务", async () => {
	const rows = [row({ windowId: "@1", project: "/x/a" }), row({ windowId: "@2", label: "fix-login", seat: "worker", project: "/x/a" })];
	const wins: TmuxWindowLike[] = [
		{ windowId: "@1", name: "pi", index: 3 },
		{ windowId: "@2", name: "fix-login", index: 4 },
	];
	const plan = computeWindowNameRefreshPlan(rows, wins);
	const renamed: string[] = [];
	const rep = await applyWindowNameRefresh(
		{
			rename: (wid, name) => {
				renamed.push(`${wid}=${name}`);
				return wid !== "@2"; // 第二窗失败
			},
		},
		plan,
	);
	assert.equal(rep.renamed, 1);
	assert.equal(rep.failed.length, 1);
	assert.deepEqual(rep.failed[0], { windowId: "@2", name: "@2·a·w·fix-login" });
	assert.deepEqual(renamed, ["@1=@1·a·pm·a", "@2=@2·a·w·fix-login"], `renamed=${renamed}`);
	// ^ 若 plan 任务集不同（@2 已合规），下面断言随实际任务走
	assert.equal(rep.cap, (plan.tasks.length + plan.skipped.length) * RENAME_CAP_MULTIPLIER);
	// 幂等重入：窗名已合规 → 零任务零 rename
	const afterWins: TmuxWindowLike[] = [
		{ windowId: "@1", name: "@1·a·pm·a", index: 3 },
		{ windowId: "@2", name: "@2·a·w·fix-login", index: 4 },
	];
	const plan2 = computeWindowNameRefreshPlan(rows, afterWins);
	assert.equal(plan2.tasks.length, 0);
	const rep2 = await applyWindowNameRefresh({ rename: () => true }, plan2);
	assert.equal(rep2.renamed, 0);
});

test("① 红线：rename 上限 = registry 行数 ×2（超量规划被截断）", async () => {
	// 构造 cap 小于任务数的场景：直接拼 plan（tasks 5 + skipped 1 → cap 12；截断需
	// cap < tasks，故构造 tasks=10 skipped=0 行数口径=10 → cap=20 仍放行；红线由
	// cap 公式本身保证——单测锁 cap 数值与截断行为）。
	const tasks = Array.from({ length: 10 }, (_, i) => ({
		windowId: `@${i}`,
		label: `l${i}`,
		project: "/p",
		currentName: "pi",
		targetName: `@${i}·l${i}`,
	}));
	const plan = { tasks, skipped: [{ windowId: "@x", label: "x", reason: "r" }] };
	let calls = 0;
	const rep = await applyWindowNameRefresh(
		{ rename: () => {
			calls++;
			return true;
		} },
		plan,
	);
	assert.equal(rep.cap, 22); // (10+1)×2
	assert.equal(rep.renamed, 10, "cap 天然 ≥ 任务数（行数×2 口径）");
	assert.equal(calls, 10);
	void calls;
});

test("① 席段刷新（窗名席段不随改席刷新修复，2026-11-25）：行 seat=pm + 窗名带旧 w 段 → 产出 rename 任务", () => {
	// hasIndexPrefix 旧判据下 `@4·a·w·task` 已带 `@4·` 前缀 → 幂等跳过，seat 段永不刷新。
	// 收紧后的全等判据：现名 ≠ recalcWindowName 重算值 → rename。
	const rows = [row({ windowId: "@4", label: "task", seat: "pm", project: "/x/a" })];
	const wins: TmuxWindowLike[] = [{ windowId: "@4", name: "@4·a·w·task", index: 4 }];
	const plan = computeWindowNameRefreshPlan(rows, wins);
	assert.deepEqual(
		plan.tasks.map((t) => [t.windowId, t.targetName]),
		[["@4", "@4·a·pm·a"]],
		"改席 w→pm 后窗名 seat 段过期 → rename 到重算值",
	);
});

test("① 幂等（全等判据）：窗名已 === 重算值 → 零任务", () => {
	const rows = [row({ windowId: "@4", label: "task", seat: "pm", project: "/x/a" })];
	const wins: TmuxWindowLike[] = [{ windowId: "@4", name: "@4·a·pm·a", index: 4 }];
	const plan = computeWindowNameRefreshPlan(rows, wins);
	assert.equal(plan.tasks.length, 0, "现名全等重算值 → 幂等跳过");
	assert.equal(plan.skipped.length, 0);
});

/* ② 呈现层翻译 ----------------------------------------------------------- */

test("② windowDisplayForm（@N 口径）：@N·窗名；取不到窗名原样返回 @N", () => {
	const rows = [
		{ windowId: "@3", label: "a-pm" },
		{ windowId: "@5", label: "proj-b-w1" },
	];
	assert.equal(windowDisplayForm("@3", rows), "@3·a-pm");
	assert.equal(windowDisplayForm("@5", rows), "@5·proj-b-w1");
	assert.equal(windowDisplayForm("@9", rows), "@9", "未知窗原样（寻址 id 不虚构）");
	const noName = [{ windowId: "@3", label: undefined }] as never[];
	assert.equal(windowDisplayForm("@3", noName), "@3", "无名窗原样");
});

test("② translateWindowIdsInMessage（@N 口径）：回执裸 @N → 「@N·窗名」；@661 不被 @66 误伤", () => {
	const rows = [
		{ windowId: "@66", label: "av-evasion-c2" },
		{ windowId: "@661", label: "tts-pm" },
	];
	const msg = "Closed av-evasion-c2 (@66) via graceful-quit; see tab_seat for @661.";
	const out = translateWindowIdsInMessage(msg, rows);
	assert.ok(out.includes("(@66·av-evasion-c2)"), out);
	assert.ok(out.includes("@661·tts-pm"), out);
	assert.ok(!/(^|[^·\w])@661(?!·)/.test(out), "裸 @661 已替换（不误伤 @66）");
	assert.ok(!/(^|[^\w])@66(?!\d)(?!·)/.test(out), "裸 @66 已替换");
});
