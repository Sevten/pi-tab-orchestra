/**
 * convocation-action 单测（2026-11-20 拍板，M5 召集制边界第二层）：
 * 动手面工具（close/role/abort/steer/message）跨项目行机械拒+召集引导。
 * ①血缘窗放行 ②他项目行拒+引导文案（close/role/message 各至少一例）
 * ③无主行不拦 ④逃生口关闭全放行。
 */
import "./setup-guard.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import {
	checkHandsOnTarget,
	callerOwnsRow,
	handsOnBoundaryGuide,
	HANDS_ON_TOOLS,
} from "../domain/convocation-action.ts";
import { makeHubFixture } from "./helpers/manifest-hub.ts";

const ME = "aaaa0000-0000-4000-8000-0000000000aa";
const SELF = "/opt/workspace/projects/pi-tab-orchestra";
// declarative-guard leg A: hands-on blocks only declared-other-hub rows.
// The real pi-time-context hub is undeclared on this machine -> UNDECLARED pass.
// Use a declared sibling-hub fixture for the foreign-row scenarios.
const OF = makeHubFixture("manifest-m5-foreign-");
const FOREIGN = OF.root;
const rows = [
	// 本会话归属项目的工人（origin-retire 单：判据=项目归属，出身字段退役）
	{
		windowId: "@0",
		label: "tts-worker",
		project: SELF + "/",
		sessionId: "bbbb0000-0000-4000-8000-0000000000bb",
	},
	// 他项目管家（pi-time-context-PM 实证形态；声明枢纽 fixture 替代无声明真路径）
	{
		windowId: "@1",
		label: "pi-time-context-PM",
		project: FOREIGN,
		sessionId: "cccc0000-0000-4000-8000-0000000000cc",
		role: "pm",
	},
	// 本会话自家项目的行（项目归属放行）
	{
		windowId: "@2",
		label: "home-row",
		project: SELF + "/",
		sessionId: "dddd0000-0000-4000-8000-0000000000dd",
	},
];

const opts = { caller: { sessionId: ME, project: SELF }, registryRows: rows, env: {} };

/** U4: the gate now takes the identity-resolved row; resolve fixtures by windowId. */
const rowOf = (rows2: typeof rows, wid: string) => rows2.find((r) => r.windowId === wid);


test("① 本域窗（归属项目匹配）五件套全放行", () => {
	for (const tool of HANDS_ON_TOOLS) {
		assert.equal(
			checkHandsOnTarget(tool, rowOf(rows, "@0"), opts),
			undefined,
			`${tool} 对血缘窗应放行`,
		);
	}
});

test("①b 本会话自家项目行放行", () => {
	assert.equal(checkHandsOnTarget("tab_close", rowOf(rows, "@2"), opts), undefined);
	assert.equal(checkHandsOnTarget("tab_message", rowOf(rows, "@2"), opts), undefined);
});

test("①c 本会话角色行（sessionFile uuid 段匹配）放行", () => {
	const meRows = [
		{
			windowId: "@me",
			label: "me-role",
			project: "/opt/workspace/projects/tts",
			sessionFile: `/x/2026-11-20T00-00-00-000Z_${ME}.jsonl`,
		},
	];
	assert.equal(
		checkHandsOnTarget("tab_role", meRows[0], { ...opts, registryRows: meRows }),
		undefined,
	);
});

test("② 他项目行拒 + 三段引导文案（close/role/message 各至少一例）", () => {
	for (const tool of ["tab_close", "tab_role", "tab_message"]) {
		const err = checkHandsOnTarget(tool, rowOf(rows, "@1"), opts);
		assert.ok(err, `${tool} 应拒`);
		assert.match(err!, /pi-time-context-PM/); // 目标行
		assert.match(err!, /pi-time-context/); // 所属项目
		assert.match(err!, /route 召集该项目管家/); // 召集引导
		assert.match(err!, /PI_PPS_CONVOCATION_GUARD=off/); // 逃生口
		assert.match(err!, /非安全边界/); // 教学性定位
	}
	// steer/abort 同口径
	assert.ok(checkHandsOnTarget("tab_steer", rowOf(rows, "@1"), opts));
	assert.ok(checkHandsOnTarget("tab_abort", rowOf(rows, "@1"), opts));
});

test("②b 调用者身份不可知（无 callerSessionId）不拦——M1 同款口径", () => {
	assert.equal(
		checkHandsOnTarget("tab_close", rowOf(rows, "@1"), {
			caller: {},
			registryRows: rows,
			env: {},
		}),
		undefined,
	);
});

test("③ 无主行（windowId 寻址不到 registry 行）不拦", () => {
	assert.equal(checkHandsOnTarget("tab_close", undefined, opts), undefined);
	assert.equal(checkHandsOnTarget("tab_message", undefined, opts), undefined);
});

test("③b 非动手面工具不在门禁拦截面（read 类台账工具放行）", () => {
	assert.equal(checkHandsOnTarget("tab_history", rowOf(rows, "@1"), opts), undefined);
	assert.equal(checkHandsOnTarget("tab_board", rowOf(rows, "@1"), opts), undefined);
	assert.equal(checkHandsOnTarget("tab_ack", rowOf(rows, "@1"), opts), undefined);
});

test("④ 逃生口 PI_PPS_CONVOCATION_GUARD=off 全放行（含他项目行）", () => {
	for (const envKey of ["PI_PPS_CONVOCATION_GUARD", "PI_PPS_CONVOCTION_GUARD"]) {
		assert.equal(
			checkHandsOnTarget("tab_close", rowOf(rows, "@1"), {
				...opts,
				env: { [envKey]: "off" },
			}),
			undefined,
			`${envKey}=off 应全放行`,
		);
	}
	// OFF 大小写不敏感
	assert.equal(
		checkHandsOnTarget("tab_role", rowOf(rows, "@1"), { ...opts, env: { PI_PPS_CONVOCATION_GUARD: "OFF" } }),
		undefined,
	);
});

test("辅助：callerOwnsRow 两支匹配口径（出身支退役）", () => {
	assert.ok(callerOwnsRow({ windowId: "@x", sessionId: ME }, ME));
	assert.ok(callerOwnsRow({ windowId: "@x", sessionFile: `/x/x_${ME}.jsonl` }, ME));
	assert.equal(callerOwnsRow({ windowId: "@x" }, ME), false);
	assert.equal(callerOwnsRow({ windowId: "@x" }, undefined), false);
});

test("辅助：引导文案三段齐备（含 tmux 直杀教学性口径与注释一致）", () => {
	const g = handsOnBoundaryGuide("pi-time-context-PM", "/opt/workspace/projects/pi-time-context");
	assert.ok(g.includes("route 召集该项目管家，或由 steward 处置"));
	assert.match(g, /PI_PPS_CONVOCATION_GUARD=off/);
	assert.match(g, /tmux 直杀不在本护栏拦截面/);
});
