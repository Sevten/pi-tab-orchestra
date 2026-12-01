/**
 * M1 角色文件边界护栏（教学性，补录六十二拍板）单测：
 * read/write/edit 机械拒绝+引导；bash 路径子串挡常见形态；ops/services/research
 * 不拦；大管家零接触；逃生口 PI_PPS_CONVOCTION_GUARD=off。
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { convocationToolError, isForeignProject, selfProject } from "../domain/convocation.ts";
import type { TabRecord } from "../domain/registry.ts";

const rec = (over: Partial<TabRecord>): TabRecord => ({
	windowId: "@1",
	label: "t",
	project: "/opt/workspace/projects/proj-b",
	createdAt: "t",
	...over,
});
const tabs = [rec({ project: "/opt/workspace/projects/proj-b" }), rec({ project: "/opt/workspace/projects/proj-c" })];

test("M1 · 管家 read 其他项目文件被拒+引导", () => {
	const err = convocationToolError(tabs, {
		toolName: "read",
		input: { file_path: "/opt/workspace/projects/proj-c/README.md" },
		roleProject: "/opt/workspace/projects/proj-b",
	});
	assert.ok(err);
	assert.match(err!, /route 召集该项目管家/);
	// 本项目内放行
	assert.equal(
		convocationToolError(tabs, { toolName: "read", input: { file_path: "/opt/workspace/projects/proj-b/code/x.ts" }, roleProject: "/opt/workspace/projects/proj-b" }),
		undefined,
	);
});

test("M1 · write/edit 同口径拦", () => {
	for (const tool of ["write", "edit"]) {
		assert.ok(
			convocationToolError(tabs, { toolName: tool, input: { file_path: "/opt/workspace/projects/proj-c/x.ts" }, roleProject: "/opt/workspace/projects/proj-b" }),
			`${tool} 应拦`,
		);
	}
});

test("M1 · bash 命令含其他项目路径子串被拒（常见形态）", () => {
	assert.ok(
		convocationToolError(tabs, { toolName: "bash", input: { command: "cat /opt/workspace/projects/proj-c/package.json" }, roleProject: "/opt/workspace/projects/proj-b" }),
	);
	// 无路径子串的命令放行（不追求全封）
	assert.equal(
		convocationToolError(tabs, { toolName: "bash", input: { command: "ls -la" }, roleProject: "/opt/workspace/projects/proj-b" }),
		undefined,
	);
});

test("M1 · ops/services/research 清单外不拦", () => {
	for (const p of ["/opt/workspace/ops/k3s", "/opt/workspace/services/tts", "/opt/workspace/research/up"]) {
		assert.equal(
			convocationToolError(tabs, { toolName: "read", input: { file_path: p }, roleProject: "/opt/workspace/projects/proj-b" }),
			undefined,
			`${p} 不拦`,
		);
	}
});

test("M1 · 大管家：一切已知项目目录零接触（自身目录除外）", () => {
	const stewardCwd = selfProject("/steward");
	assert.ok(
		convocationToolError(tabs, { toolName: "edit", input: { file_path: "/opt/workspace/projects/proj-b/x.ts" }, roleProject: stewardCwd }),
		"steward 对已知项目目录应拦",
	);
	assert.equal(
		convocationToolError(tabs, { toolName: "read", input: { file_path: "/steward/CHARTER-PM.md" }, roleProject: stewardCwd }),
		undefined,
		"自身目录放行",
	);
});

test("M1 · 无角色（被派遣 tab）不拦——护栏由任务书 toolPolicy 管", () => {
	assert.equal(
		convocationToolError(tabs, { toolName: "read", input: { file_path: "/opt/workspace/projects/proj-c/x" } }),
		undefined,
	);
});

test("M1 · 逃生口 off 全放行", () => {
	assert.equal(
		convocationToolError(tabs, {
			toolName: "read",
			input: { file_path: "/opt/workspace/projects/proj-c/x" },
			roleProject: "/opt/workspace/projects/proj-b",
			env: { PI_PPS_CONVOCTION_GUARD: "off" },
		}),
		undefined,
	);
});

test("M1 · 状态目录不在 registry 清单，天然不拦（steward 自家状态面）", () => {
	assert.equal(
		convocationToolError(tabs, {
			toolName: "read",
			input: { file_path: "/home/agent/.pi/agent/pi-tab-orchestra/tabs.json" },
			roleProject: selfProject("/steward"),
		}),
		undefined,
	);
});

/* ---------------- 2026-11-30 拍板：护栏误伤面收窄 ---------------- */

const projTabs = [
	rec({ project: "/opt/workspace/projects/pi-tab-orchestra" }),
	rec({ project: "/opt/workspace/projects/sillytavern" }),
];
const targetProj = "/opt/workspace/projects/pi-tab-orchestra";

test("收窄 · PM 查证自家 /tmp worktree 不拦（四类误拦形态）", () => {
	for (const cmd of [
		"GIT_DIR=/tmp/wt-restructure/.git git log --oneline -3",
		"git -C /tmp/wt-restructure log --oneline",
		"cd /tmp/wt-restructure && git status",
		"cat /tmp/wt-restructure/README.md",
	]) {
		assert.equal(
			convocationToolError(projTabs, { toolName: "bash", input: { command: cmd }, roleProject: targetProj }),
			undefined,
			`${cmd} 应放行`,
		);
	}
});

test("收窄 · $HOME 与 cd $HOME 放行", () => {
	assert.equal(
		convocationToolError(projTabs, { toolName: "bash", input: { command: "cd ~ && ls" }, roleProject: targetProj }),
		undefined,
	);
	assert.equal(
		convocationToolError(projTabs, { toolName: "bash", input: { command: `cat $HOME/notes.md` }, roleProject: targetProj }),
		undefined,
	);
});

test("收窄 · projects 域内在册他项目仍拦（原防线不弱化）", () => {
	const err = convocationToolError(projTabs, {
		toolName: "bash",
		input: { command: "cat /opt/workspace/projects/sillytavern/config.yaml" },
		roleProject: targetProj,
	});
	assert.ok(err);
	assert.match(err!, /判定域：projects 域内在册项目/);
	// read 直接路径同样仍拦
	assert.ok(
		convocationToolError(projTabs, { toolName: "read", input: { file_path: "/opt/workspace/projects/sillytavern/x" }, roleProject: targetProj }),
	);
});

test("收窄 · projects 域内无主（不在册）项目首触不拦", () => {
	assert.equal(
		convocationToolError(projTabs, { toolName: "bash", input: { command: "ls /opt/workspace/projects/brand-new" }, roleProject: targetProj }),
		undefined,
	);
});

test("收窄 · 本会话项目自身路径（含子目录）放行", () => {
	assert.equal(
		convocationToolError(projTabs, { toolName: "bash", input: { command: "git -C /opt/workspace/projects/pi-tab-orchestra/code log" }, roleProject: targetProj }),
		undefined,
	);
});

test("收窄 · 无目标路径可提取（纯管道）维持保守子串拦", () => {
	assert.ok(
		convocationToolError(projTabs, { toolName: "bash", input: { command: "cat x | grep /opt/workspace/projects/sillytavern" }, roleProject: targetProj }),
		"含他项目路径子串的无目标命令仍保守拦",
	);
});

test("收窄 · isForeignProject（M2）同样收窄：/tmp 放行、域内在册他项目仍拦", () => {
	assert.equal(
		isForeignProject(projTabs, { kind: "pm", project: targetProj }, "/tmp/wt-restructure"),
		false,
	);
	assert.equal(
		isForeignProject(projTabs, { kind: "pm", project: targetProj }, "/opt/workspace/projects/sillytavern"),
		true,
	);
	assert.equal(
		isForeignProject(projTabs, { kind: "pm", project: targetProj }, "/opt/workspace/services/tts"),
		false,
	);
});
