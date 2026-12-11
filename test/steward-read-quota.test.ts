/**
 * steward 跨项目 read 配额（2026-11-20 拍板收窄）单测：
 * ① read 他项目 ×3 放行、第 4 次拒；② env 覆盖（=2 提前达限；=0 不限制）；
 * ③ write/edit/bash 他项目照拦（M1 收窄回归）；④ 本会话项目 read 不计数；
 * ⑤ M5/history steward 豁免回归不变；⑥ 普通 PM不受配额影响照旧拦；
 * ⑦ quotaDecision / 持久化状态读写与坏文件兜底。
 */
import "./setup-guard.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { convocationToolError } from "../domain/convocation.ts";
import {
	stewardReadQuota,
	stewardReadGate,
	quotaDecision,
	parseReadQuotaState,
	readStewardReadQuotaState,
	writeStewardReadQuotaState,
	stewardReadQuotaExhaustedText,
} from "../domain/steward-read-quota.ts";
import { checkHandsOnTarget } from "../domain/convocation-action.ts";
import { checkHistoryLineage } from "../domain/history-lineage.ts";
import { makeHubFixture } from "./helpers/manifest-hub.ts";
import type { TabRecord } from "../domain/registry.ts";

const rec = (over: Partial<TabRecord>): TabRecord => ({
	windowId: "@1",
	label: "t",
	project: BQ.root,
	createdAt: "t",
	...over,
});
// Declared hub fixtures (manifest leg 2): identity resolves via declaration.
const BQ = makeHubFixture("manifest-srq-b-");
const CQ = makeHubFixture("manifest-srq-c-");
const tabs = [rec({ project: BQ.root }), rec({ project: CQ.root })];
// declarative-guard leg A: steward home must be a DECLARED hub for the
// write/edit/bash blocking regression (undeclared -> UNDECLARED pass).
const STEWARD_HOME = mkdtempSync(join(tmpdir(), "manifest-srq-steward-"));
mkdirSync(join(STEWARD_HOME, "code"), { recursive: true });
writeFileSync(join(STEWARD_HOME, "AGENTS.md"), "---\npi-project:\n  members:\n    - code/\n---\n\n# steward fixture\n");
const STEWARD = STEWARD_HOME;

test("① steward read 他项目 ×3 放行、第 4 次拒", () => {
	let count = 0;
	for (let i = 1; i <= 3; i++) {
		const v = stewardReadGate(tabs, { toolName: "read", targetPath: CQ.root + "/code/x.ts", stewardProject: STEWARD, count });
		assert.equal(v.allowed, true, `第 ${i} 次应放行`);
		if (!v.allowed) return;
		assert.equal(v.foreign, true);
		count = v.count;
	}
	assert.equal(count, 3);
	const v4 = stewardReadGate(tabs, { toolName: "read", targetPath: CQ.root + "/code/x.ts", stewardProject: STEWARD, count });
	assert.equal(v4.allowed, false);
	if (!v4.allowed) assert.match(v4.reason, /配额已耗尽/);
	// M1 纯函数口径：steward read 放行（配额在接线层管），write/edit/bash 照拦
	assert.equal(
		convocationToolError(tabs, { toolName: "read", input: { file_path: CQ.root + "/code/x" }, roleProject: STEWARD }),
		undefined,
	);
});

test("② env 覆盖：=2 提前达限；=0 不限制（不计数）；非法回退默认", () => {
	const g = (count: number, env?: Record<string, string | undefined>) =>
		stewardReadGate(tabs, { toolName: "read", targetPath: CQ.root + "/code/x", stewardProject: STEWARD, count, env });
	assert.equal(g(2, { PI_PPS_STEWARD_READ_QUOTA: "2" }).allowed, false);
	assert.equal(g(1, { PI_PPS_STEWARD_READ_QUOTA: "2" }).allowed, true);
	// 0 = 不限制：任意次数放行且计数不增长
	const v = g(999, { PI_PPS_STEWARD_READ_QUOTA: "0" });
	assert.equal(v.allowed, true);
	if (v.allowed) assert.equal(v.count, 999);
	assert.equal(stewardReadQuota({}), 3);
	assert.equal(stewardReadQuota({ PI_PPS_STEWARD_READ_QUOTA: "-1" }), 3);
	assert.equal(stewardReadQuota({ PI_PPS_STEWARD_READ_QUOTA: "abc" }), 3);
	assert.equal(stewardReadQuota({ PI_PPS_STEWARD_READ_QUOTA: "5" }), 5);
});

test("③ steward write/edit of another project still blocks; bash/read pass (guard leg C: bash-text deleted, read warns)", () => {
	for (const [tool, input, blocked] of [
		["write", { file_path: CQ.root + "/code" }, true],
		["edit", { file_path: CQ.root + "/code" }, true],
		["bash", { command: `cat ${CQ.root}/AGENTS.md` }, false],
		["powershell", { command: `Get-Content ${CQ.root}/AGENTS.md` }, false],
	] as const) {
		const err = convocationToolError(tabs, { toolName: tool, input, roleProject: STEWARD });
		if (blocked) assert.ok(err, `${tool} still blocks for steward`);
		else assert.equal(err, undefined, `${tool} passes (guard leg C)`);
	}
});

test("④ steward 本会话项目/清单外 read 不计数", () => {
	for (const p of [`${STEWARD}/CHARTER-PM.md`, "/opt/workspace/ops/NOTES.md", "/tmp/x"]) {
		const v = stewardReadGate(tabs, { toolName: "read", targetPath: p, stewardProject: STEWARD, count: 2 });
		assert.equal(v.allowed, true);
		if (v.allowed) assert.equal(v.count, 2, `${p} 不应消耗配额`);
	}
});

test("⑤ M5 / history steward 豁免回归不变", () => {
	// M5 动手面：steward 对他项目行放行（豁免保留）
	assert.equal(
		checkHandsOnTarget("tab_close", { windowId: "@1", project: CQ.root, label: "x" }, {
			caller: { sessionId: "s-steward", project: STEWARD, role: "pm" },
			registryRows: [{ windowId: "@1", project: CQ.root, label: "x" }],
			env: { PI_PPS_STEWARD_HOME: STEWARD },
		}),
		undefined,
	);
	// 普通 PM M5 照拦
	assert.ok(
		checkHandsOnTarget("tab_close", { windowId: "@1", project: CQ.root, label: "x" }, {
			caller: { sessionId: "s-pm", project: BQ.root, role: "pm" },
			registryRows: [{ windowId: "@1", project: CQ.root, label: "x" }],
		}),
	);
	// history 血缘门禁：steward 豁免保留（他项目行放行）——steward 角色行先行
	// （deriveCallerProject 需命中本会话行才能判出 steward 归属）。
	assert.deepEqual(
		checkHistoryLineage(
			{ label: "x" },
			{
				callerSessionId: "s-steward",
				registryRows: [
					{ windowId: "@0", project: STEWARD, label: "steward", sessionId: "s-steward", role: "pm" }, // STEWARD_SCOPE 绑 PM 行（guard-unify 腿 B）
					{ windowId: "@2", project: CQ.root, label: "x" },
				],
				env: { PI_PPS_STEWARD_HOME: STEWARD },
			},
		),
		{ ok: true },
	);
	// 无豁免的普通调用者要拦（回归：豁免只给 steward 归属项目）
	const denied = checkHistoryLineage(
		{ label: "x" },
		{ callerSessionId: "s-other", registryRows: [{ windowId: "@2", project: CQ.root, label: "x" }], env: { PI_PPS_STEWARD_HOME: STEWARD } },
	);
	assert.notDeepEqual(denied, { ok: true });
});

test("⑥ plain PM read of another project passes (guard leg C: read never blocks); write still blocks", () => {
	assert.equal(
		convocationToolError(tabs, { toolName: "read", input: { file_path: CQ.root + "/code" }, roleProject: BQ.root }),
		undefined,
		"PM cross-project read passes (guard leg C)",
	);
	assert.ok(
		convocationToolError(tabs, { toolName: "write", input: { file_path: CQ.root + "/code" }, roleProject: BQ.root }),
		"PM cross-project write still blocks (file-write gate)",
	);
});

test("⑦ quotaDecision / 持久化状态", () => {
	assert.deepEqual(quotaDecision(0, 3), { allowed: true, count: 1 });
	assert.deepEqual(quotaDecision(2, 3), { allowed: true, count: 3 });
	assert.deepEqual(quotaDecision(3, 3), { allowed: false, count: 3 });
	assert.deepEqual(quotaDecision(7, Number.POSITIVE_INFINITY), { allowed: true, count: 7 });
	assert.match(stewardReadQuotaExhaustedText(3), /PI_PPS_STEWARD_READ_QUOTA/);

	assert.deepEqual(parseReadQuotaState(null), { sessions: {} });
	assert.deepEqual(
		parseReadQuotaState({ sessions: { s1: { count: 2, hinted: true } } }).sessions.s1,
		{ count: 2, hinted: true },
	);
	assert.deepEqual(parseReadQuotaState({ sessions: { s1: { count: "x" } } }).sessions.s1, undefined);

	const root = mkdtempSync(join(tmpdir(), "pps-quota-"));
	try {
		assert.deepEqual(readStewardReadQuotaState(root), { sessions: {} }); // 不存在 → 零
		writeStewardReadQuotaState(root, { sessions: { sessA: { count: 3, hinted: true } } });
		assert.equal(readStewardReadQuotaState(root).sessions.sessA?.count, 3);
		// 老格式兼容：无 hinted 字段
		writeFileSync(join(root, "steward-read-quota.json"), JSON.stringify({ sessions: { sessB: { count: 1 } } }));
		assert.deepEqual(readStewardReadQuotaState(root).sessions.sessB, { count: 1, hinted: undefined });
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
