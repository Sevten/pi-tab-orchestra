/**
 * 工人派遣硬拦截（补录五十四，2026-11-18 用户拍板）：
 * ① workerSpawnBlockers（纯函数）：目标项目任何活窗（未 released）入列；
 * ② 有活窗（含启发式管家）拒绝；无活窗放行；
 * ③ role:"pm" 建管家豁免；带任务书但无活窗放行。
 * 判据复用 domain/registry.ts 优先级链口径（不造第二把尺）。
 */
import "./setup-guard.ts";
import assert from "node:assert/strict";
import { test } from "node:test";

import {type TabRecord} from "../domain/registry.ts";
import {workerSpawnBlockers} from "../domain/role.ts";
import { makeHubFixture } from "./helpers/manifest-hub.ts";

// Declared hub fixture (manifest leg 2): callerIsProjectPm resolves the spawn
// target via projectOf; undeclared /proj/x would be FOREIGN by design.
const HUB = makeHubFixture("manifest-wsg-");
const OTHER_HUB = makeHubFixture("manifest-wsg-o-");

const rec = (over: Partial<TabRecord>): TabRecord => ({
	windowId: "@1",
	label: "t",
	project: HUB.root,
	createdAt: "t",
	...over,
});

test("① workerSpawnBlockers：同项目活窗全入列；released、他项目不入", () => {
	const tabs = [
		rec({ windowId: "@1", label: "pinned-pm", role: "pm" }),
		rec({ windowId: "@2", label: "heuristic", }), // 无标记老记录也算活窗（口径宽于 pmRolesToDemote）
		rec({ windowId: "@3", label: "released", role: "pm", releasedAt: "x" }),
		rec({ windowId: "@4", label: "other", role: "pm", project: OTHER_HUB.root }),
	];
	assert.deepEqual(
		workerSpawnBlockers(tabs, HUB.root + "/").map((b) => b.windowId),
		["@1", "@2"],
	);
	assert.deepEqual(workerSpawnBlockers(tabs, OTHER_HUB.root), [tabs[3]]);
});

test("② 有活窗拒绝、无活窗放行（拦截判定布尔口径）", () => {
	const live = [rec({ windowId: "@1", label: "pm", role: "pm" })];
	// 有活窗 + 带任务书 + 无 role → 拦
	assert.equal(workerSpawnBlockers(live, HUB.root).length > 0, true);
	// 无活窗 → 放行（空数组）
	assert.deepEqual(workerSpawnBlockers([], HUB.root), []);
	// 仅 released 角色 → 放行
	assert.deepEqual(workerSpawnBlockers([rec({ releasedAt: "x", role: "pm" })], HUB.root), []);
});

test("③ 豁免口径：role=pm 建管家不走 workerSpawnBlockers 判定（工具侧 roleParam !== 'pm' 门）", () => {
	// 该豁免在工具侧实现（roleParam !== "pm" 才拦）；此处锁纯函数语义：
	// 纯函数本身无豁免概念——有活窗照报，豁免是调用方分支。
	const tabs = [rec({ role: "pm" })];
	assert.equal(workerSpawnBlockers(tabs, HUB.root).length, 1);
});

test("④ 启发式管家也拦：无任何 role 标记的记录即活窗", () => {
	const tabs = [rec({ windowId: "@7", label: "no-marks" })];
	assert.equal(workerSpawnBlockers(tabs, HUB.root).length, 1);
});

test("⑤ 路径归一：尾斜杠不影响判定", () => {
	const tabs = [rec({ project: HUB.root + "/" })];
	assert.equal(workerSpawnBlockers(tabs, HUB.root).length, 1);
	assert.equal(workerSpawnBlockers([rec({ project: HUB.root })], HUB.root + "///").length, 1);
});

test("⑥ callerIsProjectPm：调用者本人即该项目活管家 → 豁免补录五十四拦截（2026-11-19 用户拍板）", async () => {
	const { callerIsProjectPm } = await import("../domain/role.ts");
		const pm = rec({ windowId: "@1", label: "pm", role: "pm", sessionId: "sess-pm" });
		// 本人 = 该项目 pm → true
		assert.equal(callerIsProjectPm([pm], HUB.root, "sess-pm"), true);
		// 角色单字段化：显式角色 = 单字段 role pm（同一写点，无第二层）
		// sessionFile 内含 uuid 段匹配（pinnedRoleOf 同口径）
		assert.equal(
			callerIsProjectPm([rec({ windowId: "@1", label: "pm", role: "pm", sessionFile: "/x/2026_abc-sess-9.jsonl" })], HUB.root, "sess-9"),
			true,
		);
		// 他人（worker / 他项目 / released）→ false
		assert.equal(callerIsProjectPm([rec({ sessionId: "sess-w", role: "worker" })], HUB.root, "sess-w"), false);
		assert.equal(callerIsProjectPm([pm], OTHER_HUB.root, "sess-pm"), false);
		assert.equal(callerIsProjectPm([rec({ role: "pm", sessionId: "s", releasedAt: "x" })], HUB.root, "s"), false);
		// 无 sessionId / 无行可匹 → false
		assert.equal(callerIsProjectPm([pm], HUB.root, undefined), false);
		assert.equal(callerIsProjectPm([], HUB.root, "sess-pm"), false);
});
