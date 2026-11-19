/**
 * M1 席位文件边界护栏（教学性，补录六十二拍板）单测：
 * read/write/edit 机械拒绝+引导；bash 路径子串挡常见形态；ops/services/research
 * 不拦；大管家席零接触；逃生口 PI_PPS_CONVOCTION_GUARD=off。
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { convocationToolError, selfProject } from "../domain/convocation.ts";
import type { TabRecord } from "../domain/ownership.ts";

const rec = (over: Partial<TabRecord>): TabRecord => ({
	windowId: "@1",
	label: "t",
	project: "/proj/b",
	createdAt: "t",
	...over,
});
const tabs = [rec({ project: "/proj/b" }), rec({ project: "/proj/c" })];

test("M1 · 管家席 read 其他项目文件被拒+引导", () => {
	const err = convocationToolError(tabs, {
		toolName: "read",
		input: { file_path: "/proj/c/README.md" },
		seatProject: "/proj/b",
	});
	assert.ok(err);
	assert.match(err!, /route 召集该项目管家/);
	// 本项目内放行
	assert.equal(
		convocationToolError(tabs, { toolName: "read", input: { file_path: "/proj/b/code/x.ts" }, seatProject: "/proj/b" }),
		undefined,
	);
});

test("M1 · write/edit 同口径拦", () => {
	for (const tool of ["write", "edit"]) {
		assert.ok(
			convocationToolError(tabs, { toolName: tool, input: { file_path: "/proj/c/x.ts" }, seatProject: "/proj/b" }),
			`${tool} 应拦`,
		);
	}
});

test("M1 · bash 命令含其他项目路径子串被拒（常见形态）", () => {
	assert.ok(
		convocationToolError(tabs, { toolName: "bash", input: { command: "cat /proj/c/package.json" }, seatProject: "/proj/b" }),
	);
	// 无路径子串的命令放行（不追求全封）
	assert.equal(
		convocationToolError(tabs, { toolName: "bash", input: { command: "ls -la" }, seatProject: "/proj/b" }),
		undefined,
	);
});

test("M1 · ops/services/research 清单外不拦", () => {
	for (const p of ["/opt/workspace/ops/k3s", "/opt/workspace/services/tts", "/opt/workspace/research/up"]) {
		assert.equal(
			convocationToolError(tabs, { toolName: "read", input: { file_path: p }, seatProject: "/proj/b" }),
			undefined,
			`${p} 不拦`,
		);
	}
});

test("M1 · 大管家席：一切已知项目目录零接触（自身目录除外）", () => {
	const stewardCwd = selfProject("/steward");
	assert.ok(
		convocationToolError(tabs, { toolName: "edit", input: { file_path: "/proj/b/x.ts" }, seatProject: stewardCwd }),
		"steward 对已知项目目录应拦",
	);
	assert.equal(
		convocationToolError(tabs, { toolName: "read", input: { file_path: "/steward/CHARTER-PM.md" }, seatProject: stewardCwd }),
		undefined,
		"自身目录放行",
	);
});

test("M1 · 无席位身份（被派遣 tab）不拦——护栏由任务书 toolPolicy 管", () => {
	assert.equal(
		convocationToolError(tabs, { toolName: "read", input: { file_path: "/proj/c/x" } }),
		undefined,
	);
});

test("M1 · 逃生口 off 全放行", () => {
	assert.equal(
		convocationToolError(tabs, {
			toolName: "read",
			input: { file_path: "/proj/c/x" },
			seatProject: "/proj/b",
			env: { PI_PPS_CONVOCTION_GUARD: "off" },
		}),
		undefined,
	);
});

test("M1 · 状态目录不在 registry 清单，天然不拦（steward 自家状态面）", () => {
	assert.equal(
		convocationToolError(tabs, {
			toolName: "read",
			input: { file_path: "/home/agent/.pi/agent/pi-project-switcher/tabs.json" },
			seatProject: selfProject("/steward"),
		}),
		undefined,
	);
});
