/**
 * M1 角色文件边界护栏（教学性，补录六十二拍板）单测：
 * read/write/edit 机械拒绝+引导；bash 路径子串挡常见形态；ops/services/research
 * 不拦；大管家零接触；逃生口 PI_PPS_CONVOCTION_GUARD=off。
 */
import "./setup-guard.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";

import { convocationToolError, isForeignProject, selfProject } from "../domain/convocation.ts";
import type { TabRecord } from "../domain/registry.ts";
import { makeHubFixture } from "./helpers/manifest-hub.ts";

// Declared hub fixtures (manifest leg 2): the judgment layer resolves identity
// by declaration; undeclared fake paths would be FOREIGN by design.
const B = makeHubFixture("manifest-m1-b-");
const C = makeHubFixture("manifest-m1-c-");
const rec = (over: Partial<TabRecord>): TabRecord => ({
	windowId: "@1",
	label: "t",
	project: B.root,
	createdAt: "t",
	...over,
});
const D = makeHubFixture("manifest-m1-d-");
const tabs = [rec({ project: B.root }), rec({ project: C.root }), rec({ project: D.root })];

test("M1 · steward/PM read of another project passes (guard leg C: read never blocks, warn event is handler-side); write blocks + guides", () => {
	assert.equal(
		convocationToolError(tabs, {
			toolName: "read",
			input: { file_path: C.root + "/code" },
			roleProject: B.root,
		}),
		undefined,
		"read never blocks (guard leg C)",
	);
	// write-side block (file-write gate) + guidance copy (target must exist: projectOf fail-closed)
	const err = convocationToolError(tabs, {
		toolName: "write",
		input: { file_path: C.root + "/code" },
		roleProject: B.root,
	});
	assert.ok(err);
	assert.match(err!, /route 召集该项目管家/);
	// 本项目内放行
	assert.equal(
		convocationToolError(tabs, { toolName: "write", input: { file_path: B.root + "/code" }, roleProject: B.root }),
		undefined,
	);
});

test("M1 · write/edit 同口径拦", () => {
	for (const tool of ["write", "edit"]) {
		assert.ok(
			convocationToolError(tabs, { toolName: tool, input: { file_path: C.root + "/code" }, roleProject: B.root }),
			`${tool} 应拦`,
		);
	}
});

test("M1 · bash command text no longer blocks (guard leg C: bash-text gate deleted, discipline covers)", () => {
	// command text containing foreign project paths always passes (three-incident locks live in guard-unify-characterization)
	assert.equal(
		convocationToolError(tabs, { toolName: "bash", input: { command: `cat ${C.root}/code/package.json` }, roleProject: B.root }),
		undefined,
	);
	// path-free command passes (unchanged)
	assert.equal(
		convocationToolError(tabs, { toolName: "bash", input: { command: "ls -la" }, roleProject: B.root }),
		undefined,
	);
});

test("M1 · ops/services/research 清单外不拦", () => {
	for (const p of ["/opt/workspace/ops/k3s", "/opt/workspace/services/tts", "/opt/workspace/research/up"]) {
		assert.equal(
			convocationToolError(tabs, { toolName: "read", input: { file_path: p }, roleProject: B.root }),
			undefined,
			`${p} 不拦`,
		);
	}
});

test("M1 · 大管家：声明枢纽目录零接触（自身目录除外；declarative-guard 腿 A）", () => {
	// Steward home is UNDECLARED on this machine (/steward has no hub manifest)
	// -> relation(caller=steward, target=declared hub B) answers UNDECLARED = pass
	// by the single rule; steward gate on declared targets now needs a declared
	// steward-home fixture (env seam) to test the STEWARD_SCOPE branch.
	const fakeSteward = makeHubFixture("manifest-m1-steward-");
	try {
		process.env.PI_PPS_STEWARD_HOME = fakeSteward.root;
		const stewardCwd = selfProject(fakeSteward.root);
		assert.ok(
			convocationToolError(tabs, { toolName: "edit", input: { file_path: B.root + "/code" }, roleProject: stewardCwd }),
			"steward 对声明枢纽目录应拦（STEWARD_SCOPE 仅 read 豁免）",
		);
		assert.equal(
			convocationToolError(tabs, { toolName: "read", input: { file_path: fakeSteward.root + "/CHARTER-PM.md" }, roleProject: stewardCwd }),
			undefined,
			"自身目录放行",
		);
	} finally {
		delete process.env.PI_PPS_STEWARD_HOME;
		fakeSteward.cleanup();
	}
});

test("M1 · 无角色（被派遣 tab）不拦——护栏由任务书纪律管", () => {
	assert.equal(
		convocationToolError(tabs, { toolName: "read", input: { file_path: C.root + "/x" } }),
		undefined,
	);
});

test("M1 · 逃生口 off 全放行", () => {
	assert.equal(
		convocationToolError(tabs, {
			toolName: "read",
			input: { file_path: C.root + "/x" },
			roleProject: B.root,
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
	rec({ project: B.root }),
	rec({ project: D.root }),
];
const targetProj = B.root;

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

test("narrow · foreign declared hub write still blocks (file-write gate, guard leg C re-judgment)", () => {
	const err = convocationToolError(projTabs, {
		toolName: "write",
		input: { file_path: D.root + "/AGENTS.md" },
		roleProject: targetProj,
	});
	assert.ok(err);
	assert.match(err!, /目标属其他声明项目/);
	assert.match(err!, /目标无声明不拦/);
	// direct-path read passes (guard leg C: read never blocks)
	assert.equal(
		convocationToolError(projTabs, { toolName: "read", input: { file_path: D.root }, roleProject: targetProj }),
		undefined,
	);
});

test("收窄 · 无声明项目首触不拦（UNDECLARED 放行）", () => {
	assert.equal(
		convocationToolError(projTabs, { toolName: "bash", input: { command: "ls /opt/workspace/projects/brand-new" }, roleProject: targetProj }),
		undefined,
	);
});

test("收窄 · 本会话项目自身路径（含子目录）放行", () => {
	assert.equal(
		convocationToolError(projTabs, { toolName: "bash", input: { command: `git -C ${B.root}/code log` }, roleProject: targetProj }),
		undefined,
	);
});

test("narrow · no extractable path (pure pipe) no longer blocks (bash-text gate deleted)", () => {
	assert.equal(
		convocationToolError(projTabs, { toolName: "bash", input: { command: `cat x | grep ${D.root}` }, roleProject: targetProj }),
		undefined,
		"command with foreign project path substring passes (guard leg C)",
	);
});

test("收窄 · isForeignProject（M2）单规则：/tmp 放行、他声明枢纽仍拦", () => {
	assert.equal(
		isForeignProject(projTabs, { kind: "pm", project: targetProj }, "/tmp/wt-restructure"),
		false,
	);
	assert.equal(
		isForeignProject(projTabs, { kind: "pm", project: targetProj }, D.root),
		true,
	);
	assert.equal(
		isForeignProject(projTabs, { kind: "pm", project: targetProj }, "/opt/workspace/services/tts"),
		false,
	);
});
