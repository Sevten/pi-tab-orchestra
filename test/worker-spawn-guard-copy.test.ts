/**
 * role-rename 单三件套①（2026-12-02）：spawn guard 拒绝文案测试。
 * 验收判据（任务书 §六）：自己给自己豁免、调用者是管家放行、调用者被排除出
 * blocker、未登记分态文案、无管家有工人分态文案、指代 T 号 + label。
 */
import "./setup-guard.ts";
import assert from "node:assert/strict";
import { test } from "node:test";

import { workerSpawnBlockers, callerIsProjectPm } from "../domain/role.ts";
import { workerSpawnGuardError } from "../tools/spawn.ts";
import type { TabRecord } from "../domain/registry.ts";
import { makeHubFixture } from "./helpers/manifest-hub.ts";

// Declared hub fixture (manifest leg 2): callerIsProjectPm resolves the spawn
// target via projectOf; undeclared /proj/x would be FOREIGN by design.
const HUB = makeHubFixture("manifest-wsgc-");
const OTHER_HUB = makeHubFixture("manifest-wsgc-o-");

const row = (over: Partial<TabRecord>): TabRecord => ({
	windowId: "@1",
	label: "pm-tab",
	project: HUB.root,
	createdAt: "t",
	...over,
} as TabRecord);

test("① 调用者被排除出 blockers：自己的行不再构成派遣拦截（自指死锁修复）", () => {
	const rows = [
		row({ windowId: "@9", label: "me-worker", sessionId: "sess-me", role: "worker" }),
	];
	assert.equal(workerSpawnBlockers(rows, HUB.root, "sess-me").length, 0, "调用者自己被排除");
	assert.equal(workerSpawnBlockers(rows, HUB.root).length, 1, "不传 caller 时旧行为保留");
	// sessionFile uuid 段命中同样排除
	const byFile = [row({ windowId: "@9", label: "me-worker", sessionFile: "/s/--x--/2026_abc-sess-me.jsonl", role: "worker" })];
	assert.equal(workerSpawnBlockers(byFile, HUB.root, "sess-me").length, 0);
});

test("② 调用者是该项目管家 → callerIsProjectPm 放行（豁免先行，不产生拒绝文案）", () => {
	const rows = [
		row({ windowId: "@9", label: "me-pm", sessionId: "sess-me", role: "pm" }),
		row({ windowId: "@2", label: "w1", sessionId: "s-w", role: "worker" }),
	];
	assert.equal(callerIsProjectPm(rows, HUB.root, "sess-me"), true);
	// worker 调用者不豁免
	assert.equal(callerIsProjectPm(rows, HUB.root, "s-w"), false);
	assert.equal(callerIsProjectPm(rows, HUB.root, undefined), false);
});

test("③ 已登记非管家 → 分态文案：报自身角色 + 指路 route（管家在案时点名）", () => {
	const msg = workerSpawnGuardError({
		target: OTHER_HUB.root,
		blockers: [{ label: "boss", role: "pm", tabId: "T31" }],
		callerLabel: "me-worker",
		callerRole: "worker",
		callerTabId: "T32",
	});
	assert.match(msg, /无权派遣：你当前角色是工人（T32·me-worker）/);
	assert.match(msg, /该项目管家是 T31·boss，用 route 交给他/);
	assert.doesNotMatch(msg, /@3[12]/, "窗 id 不示人");
});

test("④ 目标项目无管家有工人 → 分态文案：tab_message 追加任务，或 route 建管家", () => {
	const msg = workerSpawnGuardError({
		target: OTHER_HUB.root,
		blockers: [{ label: "w1", role: "worker", tabId: "T41" }, { label: "w2", role: "worker" }],
		callerLabel: "me-worker",
		callerRole: "worker",
		callerTabId: "T42",
	});
	assert.match(msg, /现有工人 T41·w1, w2——用 tab_message 追加任务，或 route 建管家/);
});

test("⑤ 未登记调用者 → 分态文案：先 /role 认领", () => {
	const msg = workerSpawnGuardError({
		target: OTHER_HUB.root,
		blockers: [{ label: "boss", role: "pm", tabId: "T31" }],
	});
	assert.match(msg, /本窗未登记角色/);
	assert.match(msg, /\/role 认领/);
});
