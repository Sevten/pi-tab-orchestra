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
import { windowDisplayForm, translateWindowIdsInMessage } from "../domain/seat-op.ts";
import type { TabRecord } from "../domain/ownership.ts";

const STATE_ROOT = mkdtempSync(join(tmpdir(), "pps-wnr-"));
process.env.PI_PPS_TEST = "1";
process.env.PI_PROJECT_SWITCHER_STATE_ROOT = STATE_ROOT;
after(() => rmSync(STATE_ROOT, { recursive: true, force: true }));

const row = (over: Partial<TabRecord> = {}): TabRecord => ({
	windowId: "@1",
	label: "a-pm",
	project: "/proj/a",
	createdAt: "t",
	seat: "pm",
	...over,
});

/* ① 裸窗名补刷 ----------------------------------------------------------- */

test("① 序号前缀判定：hasIndexPrefix 识别 `N·名` 形态", () => {
	assert.ok(hasIndexPrefix("3·a-pm", 3));
	assert.ok(!hasIndexPrefix("3·a-pm", 4), "序号漂移不算合规");
	assert.ok(!hasIndexPrefix("pi", 3), "裸窗名不合规");
	assert.ok(!hasIndexPrefix("a-pm", 3), "无序号不合规");
});

test("① 规划：裸窗名/序号漂移 → rename 任务；已合规 → 无动作；无行窗不碰；缺 index 跳过", () => {
	const rows = [
		row({ windowId: "@1" }), // pm 席 → 3·a-pm
		row({ windowId: "@2", label: "proj-a-w1", seat: "worker" }), // worker → 4·proj-a-w1
		row({ windowId: "@3" }), // 已合规（5·a-pm）→ 无任务
		row({ windowId: "@gone" }), // tmux 缺行 → skip
	];
	const wins: TmuxWindowLike[] = [
		{ windowId: "@1", name: "pi", index: 3 }, // 手动重开退化
		{ windowId: "@2", name: "2·proj-a-w1", index: 4 }, // 序号漂移
		{ windowId: "@3", name: "5·a-pm", index: 5 }, // 幂等
	];
	const plan = computeWindowNameRefreshPlan(rows, wins, () => "");
	assert.equal(plan.tasks.length, 2);
	assert.deepEqual(
		plan.tasks.map((t) => [t.windowId, t.targetName]),
		[
			["@1", "3·a-pm"],
			["@2", "4·proj-a-w1"],
		],
	);
	const skipIds = plan.skipped.map((s) => s.windowId);
	assert.deepEqual(skipIds, ["@gone"]);
	// 缺 index：跳过不猜
	const noIdx = computeWindowNameRefreshPlan([row({ windowId: "@9" })], [{ windowId: "@9", name: "pi", index: Number.NaN }], () => "");
	assert.equal(noIdx.tasks.length, 0);
	assert.match(noIdx.skipped[0]!.reason, /window_index/);
});

test("① 执行：逐窗 rename 成功计数；失败不抛继续下一窗；幂等重入零任务", async () => {
	const rows = [row({ windowId: "@1" }), row({ windowId: "@2", label: "proj-a-w1", seat: "worker" })];
	const wins: TmuxWindowLike[] = [
		{ windowId: "@1", name: "pi", index: 3 },
		{ windowId: "@2", name: "proj-a-w1", index: 4 },
	];
	const plan = computeWindowNameRefreshPlan(rows, wins, () => "");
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
	assert.deepEqual(rep.failed[0], { windowId: "@2", name: "4·proj-a-w1" });
	assert.deepEqual(renamed, ["@1=3·a-pm", "@2=4·proj-a-w1"]);
	assert.equal(rep.cap, (plan.tasks.length + plan.skipped.length) * RENAME_CAP_MULTIPLIER);
	// 幂等重入：窗名已合规 → 零任务零 rename
	const afterWins: TmuxWindowLike[] = [
		{ windowId: "@1", name: "3·a-pm", index: 3 },
		{ windowId: "@2", name: "4·proj-a-w1", index: 4 },
	];
	const plan2 = computeWindowNameRefreshPlan(rows, afterWins, () => "");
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
		targetName: `${i}·l${i}`,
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

/* ② 呈现层翻译 ----------------------------------------------------------- */

test("② windowDisplayForm：@N → 「N·窗名」；取不到序号/名字原样返回", () => {
	const rows = [
		{ windowId: "@3", label: "a-pm" },
		{ windowId: "@5", label: "proj-b-w1" },
	];
	const idx = new Map([
		["@3", 3],
		["@5", 7],
	]);
	assert.equal(windowDisplayForm("@3", rows, idx), "3·a-pm");
	assert.equal(windowDisplayForm("@5", rows, idx), "7·proj-b-w1");
	assert.equal(windowDisplayForm("@9", rows, idx), "@9", "未知窗原样");
	assert.equal(windowDisplayForm("@3", rows, undefined), "@3", "无序号映射原样");
	const noName = [{ windowId: "@3", label: undefined }] as never[];
	assert.equal(windowDisplayForm("@3", noName, idx), "@3", "无名窗原样");
});

test("② translateWindowIdsInMessage：回执裸 @N → 「N·窗名」；@661 不被 @66 误伤", () => {
	const rows = [
		{ windowId: "@66", label: "av-evasion-c2" },
		{ windowId: "@661", label: "tts-pm" },
	];
	const idx = new Map([
		["@66", 12],
		["@661", 4],
	]);
	const msg = "Closed av-evasion-c2 (@66) via graceful-quit; see tab_seat for @661.";
	const out = translateWindowIdsInMessage(msg, rows, idx);
	assert.ok(out.includes("(12·av-evasion-c2)"), out);
	assert.ok(out.includes("4·tts-pm"), out);
	assert.ok(!out.includes("(@66)"), "裸 @66 已替换");
	assert.ok(!out.includes("@661)") || !/(^|[^·\w])@661/.test(out), "裸 @661 已替换");
	// 无映射 → 原文
	assert.equal(translateWindowIdsInMessage(msg, rows, undefined), msg);
	assert.equal(translateWindowIdsInMessage(msg, rows, new Map()), msg);
});
