/**
 * history-lineage 单测（2026-11-20 拍板）：tab_history 深度内容读取血缘门禁。
 * 纯函数验证：①血缘行放行；②他项目行拒+引导；③无主快照拒；④逃生口全放行；
 * ⑤已退行事件血缘放行。
 */
import "./setup-guard.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { checkHistoryLineage, LINEAGE_GUIDE } from "../domain/history-lineage.ts";

const ME = "aaaa0000-0000-4000-8000-0000000000aa";
const ME_ROW = {
	windowId: "@me",
	label: "me-role",
	project: "/opt/workspace/projects/pi-tab-orchestra",
	sessionFile: `/x/x_${ME}.jsonl`,
};
const rows = [
	// 本会话归属项目的工人（origin-retire 单：判据=项目归属，出身字段退役）
	{
		windowId: "@0",
		label: "tts-worker",
		project: "/opt/workspace/projects/pi-tab-orchestra/",
		sessionId: "bbbb0000-0000-4000-8000-0000000000bb",
		sessionFile: "/x/2026-11-20T00-00-00-000Z_bbbb0000-0000-4000-8000-0000000000bb.jsonl",
	},
	// 他项目管家（pi-time-context-PM 类）
	{
		windowId: "@1",
		label: "pi-time-context-PM",
		project: "/opt/workspace/projects/pi-time-context",
		sessionId: "cccc0000-0000-4000-8000-0000000000cc",
		role: "pm",
	},
	// 本会话自家项目的行（自家工人，项目归属放行）
	{
		windowId: "@2",
		label: "home-row",
		project: "/opt/workspace/projects/pi-tab-orchestra/",
		sessionId: "dddd0000-0000-4000-8000-0000000000dd",
	},
];

test("① 本域行（项目归属匹配）放行", () => {
	const v = checkHistoryLineage(
		{ label: "tts-worker" },
		{ callerSessionId: ME, registryRows: [...rows, ME_ROW], env: {} },
	);
	assert.deepEqual(v, { ok: true });
});

test("1b sessionFile uuid-segment match (sessionId addressing; window-id addressing retired) allowed", () => {
	const v = checkHistoryLineage(
		{ sessionId: ME },
		{ callerSessionId: ME, registryRows: [...rows, ME_ROW], env: {} },
	);
	assert.deepEqual(v, { ok: true });
});

test("①c 本会话项目行（自家工人）放行", () => {
	const v = checkHistoryLineage(
		{ label: "home-row" },
		{
			callerSessionId: ME,
			registryRows: [...rows, ME_ROW],
			env: {},
		},
	);
	assert.deepEqual(v, { ok: true });
});

test("② 他项目行（pi-time-context-PM）拒 + 引导文案", () => {
	const v = checkHistoryLineage(
		{ label: "pi-time-context-PM" },
		{ callerSessionId: ME, registryRows: rows, env: {} },
	);
	assert.equal(v.ok, false);
	if (!v.ok) {
		assert.match(v.reason, /pi-time-context-PM/);
		assert.match(v.reason, /非本域/);
		assert.match(v.reason, /route 召集该项目管家/);
		assert.ok(v.reason.includes(LINEAGE_GUIDE.slice(0, 20)));
	}
});

test("③ 无主快照（registry 无行、事件无归属）拒", () => {
	const v = checkHistoryLineage(
		{ sessionId: "eeee0000-0000-4000-8000-0000000000ee" },
		{ callerSessionId: ME, registryRows: rows, events: [], env: {} },
	);
	assert.equal(v.ok, false);
	if (!v.ok) assert.match(v.reason, /无主快照|无本会话派出的 registry 行/);
});

test("③b 无主快照但事件血缘（本域声明枢纽引用该 label）放行；declarative-guard 腿 A：无声明 slug → UNDECLARED 不再拒", () => {
	// Declared-hub event project (path form) -> OWN_PROJECT lineage pass.
	const v = checkHistoryLineage(
		{ label: "exited-tab" },
		{
			callerSessionId: ME,
			registryRows: [
				{ windowId: "@me", label: "me-role", project: "/opt/workspace/projects/pi-tab-orchestra", sessionFile: `/x/x_${ME}.jsonl` },
			],
			events: [{ type: "spawn", tab: "exited-tab", project: "/opt/workspace/projects/pi-tab-orchestra" }],
			env: {},
		},
	);
	assert.deepEqual(v, { ok: true });
	// Un-declared slug event project: projectOf resolves nothing -> UNDECLARED
	// (declarative-guard leg A negative lock: never FOREIGN). The gate allow
	// list has no UNDECLARED, so the row is skipped in the lineage sweep but
	// must NOT be blocked by a path-prefix guess - deny remains the fail-closed
	// "no lineage evidence" wording, not a foreign-hub verdict.
	const v2 = checkHistoryLineage(
		{ label: "exited-undec" },
		{
			callerSessionId: ME,
			registryRows: [
				{ windowId: "@me", label: "me-role", project: "/opt/workspace/projects/pi-tab-orchestra", sessionFile: `/x/x_${ME}.jsonl` },
			],
			events: [{ type: "spawn", tab: "exited-undec", project: "brand-new-hub" }],
			env: {},
		},
	);
	assert.equal(v2.ok, false);
	if (!v2.ok) assert.match(v2.reason, /无主快照|无本会话派出的 registry 行/);
	assert.doesNotMatch(v2.ok ? "" : v2.reason, /非本域（行项目/);
});

test("③c 已退行事件属他项目 → 拒", () => {
	const v = checkHistoryLineage(
		{ label: "foreign-exited" },
		{
			callerSessionId: ME,
			registryRows: [
				{ windowId: "@me", label: "me-role", project: "/opt/workspace/projects/pi-tab-orchestra", sessionFile: `/x/x_${ME}.jsonl` },
			],
			events: [{ type: "exit", tab: "foreign-exited", project: "pi-time-context" }],
			env: {},
		},
	);
	assert.equal(v.ok, false);
});

test("④ 逃生口 PI_PPS_CONVOCATION_GUARD=off 全放行（含他项目行）", () => {
	const v = checkHistoryLineage(
		{ label: "pi-time-context-PM" },
		{ callerSessionId: ME, registryRows: rows, env: { PI_PPS_CONVOCATION_GUARD: "off" } },
	);
	assert.deepEqual(v, { ok: true });
	const v2 = checkHistoryLineage(
		{ sessionId: "eeee0000-0000-4000-8000-0000000000ee" },
		{ callerSessionId: ME, registryRows: rows, env: { PI_PPS_CONVOCATION_GUARD: "OFF" } },
	);
	assert.deepEqual(v2, { ok: true });
});

test("⑤ 无 callerSessionId（探测不到）时无身份守门（归属无从成立）", () => {
	const v = checkHistoryLineage(
		{ label: "tts-worker" },
		{ registryRows: rows, env: {} },
	);
	assert.equal(v.ok, false); // 无调用者身份 → 无法认血缘 → 拒
});
