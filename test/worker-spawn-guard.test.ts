/**
 * 工人派遣硬拦截（补录五十四，2026-11-18 用户拍板）：
 * ① workerSpawnBlockers（纯函数）：目标项目任何活席（未 released）入列；
 * ② 有活席（含启发式正席）拒绝；无活席放行；
 * ③ seat:"pm" 建席豁免；带任务书但无活席放行。
 * 判据复用 domain/ownership.ts 优先级链口径（不造第二把尺）。
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { workerSpawnBlockers, type TabRecord } from "../domain/ownership.ts";

const rec = (over: Partial<TabRecord>): TabRecord => ({
	windowId: "@1",
	label: "t",
	project: "/proj/b",
	createdAt: "t",
	...over,
});

test("① workerSpawnBlockers：同项目活席全入列；released、他项目不入", () => {
	const tabs = [
		rec({ windowId: "@1", label: "pinned-pm", seat: "pm" }),
		rec({ windowId: "@2", label: "heuristic", }), // 无标记老记录也算活席（口径宽于 pmSeatsToDemote）
		rec({ windowId: "@3", label: "released", seat: "pm", releasedAt: "x" }),
		rec({ windowId: "@4", label: "other", seat: "pm", project: "/proj/c" }),
	];
	assert.deepEqual(
		workerSpawnBlockers(tabs, "/proj/b/").map((b) => b.windowId),
		["@1", "@2"],
	);
	assert.deepEqual(workerSpawnBlockers(tabs, "/proj/c"), [tabs[3]]);
});

test("② 有活席拒绝、无活席放行（拦截判定布尔口径）", () => {
	const live = [rec({ windowId: "@1", label: "pm", seat: "pm" })];
	// 有活席 + 带任务书 + 无 seat → 拦
	assert.equal(workerSpawnBlockers(live, "/proj/b").length > 0, true);
	// 无活席 → 放行（空数组）
	assert.deepEqual(workerSpawnBlockers([], "/proj/b"), []);
	// 仅 released 席 → 放行
	assert.deepEqual(workerSpawnBlockers([rec({ releasedAt: "x", seat: "pm" })], "/proj/b"), []);
});

test("③ 豁免口径：seat=pm 建席不走 workerSpawnBlockers 判定（工具侧 seatParam !== 'pm' 门）", () => {
	// 该豁免在工具侧实现（seatParam !== "pm" 才拦）；此处锁纯函数语义：
	// 纯函数本身无豁免概念——有活席照报，豁免是调用方分支。
	const tabs = [rec({ seat: "pm", seatExplicit: "pm" })];
	assert.equal(workerSpawnBlockers(tabs, "/proj/b").length, 1);
});

test("④ 启发式正席也拦：无任何 seat 标记的记录即活席", () => {
	const tabs = [rec({ windowId: "@7", label: "no-marks" })];
	assert.equal(workerSpawnBlockers(tabs, "/proj/b").length, 1);
});

test("⑤ 路径归一：尾斜杠不影响判定", () => {
	const tabs = [rec({ project: "/proj/b/" })];
	assert.equal(workerSpawnBlockers(tabs, "/proj/b").length, 1);
	assert.equal(workerSpawnBlockers([rec({ project: "/proj/b" })], "/proj/b///").length, 1);
});

test("⑥ callerIsProjectPm：调用者本人即该项目活管家席 → 豁免补录五十四拦截（2026-11-19 用户拍板）", async () => {
	const { callerIsProjectPm } = await import("../domain/ownership.ts");
		const pm = rec({ windowId: "@1", label: "pm", seat: "pm", sessionId: "sess-pm" });
		// 本人 = 该项目 pm → true
		assert.equal(callerIsProjectPm([pm], "/proj/b", "sess-pm"), true);
		// 显式席也算
		assert.equal(
			callerIsProjectPm([rec({ windowId: "@1", label: "pm", seatExplicit: "pm", sessionId: "s" })], "/proj/b", "s"),
			true,
		);
		// sessionFile 内含 uuid 段匹配（pinnedSeatOf 同口径）
		assert.equal(
			callerIsProjectPm([rec({ windowId: "@1", label: "pm", seat: "pm", sessionFile: "/x/2026_abc-sess-9.jsonl" })], "/proj/b", "sess-9"),
			true,
		);
		// 他人（worker / 他项目 / released）→ false
		assert.equal(callerIsProjectPm([rec({ sessionId: "sess-w", seat: "worker" })], "/proj/b", "sess-w"), false);
		assert.equal(callerIsProjectPm([pm], "/proj/c", "sess-pm"), false);
		assert.equal(callerIsProjectPm([rec({ seat: "pm", sessionId: "s", releasedAt: "x" })], "/proj/b", "s"), false);
		// 无 sessionId / 无席可匹 → false
		assert.equal(callerIsProjectPm([pm], "/proj/b", undefined), false);
		assert.equal(callerIsProjectPm([], "/proj/b", "sess-pm"), false);
});
