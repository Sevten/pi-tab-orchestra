/**
 * route 落信校验补装单 + steward 监督豁免单（2026-11-20 一单双项单测）。
 *
 * A 项（route 落信校验）：带话路由时寻址产物必须锚定 registry 真身；
 *   ① 目标为裸行（无 sessionId 真身）→ 报错、不落邮箱、不记面包屑；
 *   ② 正常寻址 → 落信成功。
 * B 项（steward豁免）：
 *   ① steward read 他项目文件放行（M1）；
 *   ② steward tab_history 他项目行放行（history-lineage）；
 *   ③ steward tab_close 他项目窗放行（M5）；
 *   ④ 普通 PM同样操作仍拒（豁免不泛滥）。
 */
import "./setup-guard.ts";
import { makeHubFixture } from "./helpers/manifest-hub.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runRoute } from "../tools/route.ts";
import { convocationToolError } from "../domain/convocation.ts";
import { checkHandsOnTarget } from "../domain/convocation-action.ts";
import { checkHistoryLineage } from "../domain/history-lineage.ts";
import type { TabRecord } from "../domain/registry.ts";

process.env.PI_PPS_TEST = "1";
// 事件写点隔离（route 事件/downlink 双写落 eventsRoot，与 route.test.ts 同思路）
const STATE_ROOT = mkdtempSync(join(tmpdir(), "pps-route-anchor-state-"));
process.env.PI_TAB_ORCHESTRA_STATE_ROOT = STATE_ROOT;

// declarative-guard leg A: steward home must be a DECLARED hub for the
// write/edit/bash blocking regression (undeclared -> UNDECLARED pass).
const STEWARD = makeHubFixture("manifest-rase-steward-").root;
// Declared hub fixtures (manifest leg 2)
const OFX = makeHubFixture("manifest-rae-o-");
const OTHER = OFX.root;
writeFileSync(join(OTHER, "code", "a.ts"), "x");
writeFileSync(join(OTHER, "AGENTS.md"), "---\npi-project:\n  members:\n    - code/\n---\n\n# other hub\n");
const ME = "eeee0000-0000-4000-8000-0000000000ee";
const GHOST = "ffff0000-0000-4000-8000-0000000000ff";

/* ---------------- A 项：route 落信校验 ---------------- */

function routeSetup(dir: string, targetRow: Partial<TabRecord>) {
	const rec = (over: Partial<TabRecord> = {}): TabRecord => ({
		windowId: "@tgt",
		label: "tts-pm-abcd",
		project: OTHER,
		createdAt: "t",
		...over,
	});
	return {
		deps: {
			tmux: {
				listWindows: async () => [
					{ windowId: "@self", paneId: "%1", index: 0, name: "steward", dead: false, active: true, currentCommand: "pi", currentPath: STEWARD },
					{ windowId: "@tgt", paneId: "%2", index: 1, name: "tts-pm-abcd", dead: false, active: false, currentCommand: "pi", currentPath: OTHER },
				],
				focusTab: async () => true,
			},
			registry: {
				load: () => [
					rec({ windowId: "@self", label: "steward", project: STEWARD, sessionId: ME }),
					rec(targetRow),
				],
			},
			mailboxDir: dir,
			registryRowOf: (windowId: string) =>
				[
					{ windowId: "@self", label: "steward", project: STEWARD, sessionId: ME },
					targetRow,
				].find((r) => r.windowId === windowId) as never,
			self: { label: "steward", project: STEWARD, sessionId: ME, file: "/s/steward.jsonl", windowId: "@self" },
			appendRouteEntry: () => {},
			now: () => new Date("2026-11-20T10:00:00.000Z"),
		},
	};
}

test("A① route 目标为裸行（无 sessionId 真身）→ 报错不落邮箱不记假成功", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pps-route-anchor-bare-"));
	try {
		// 已释放行（releasedAt 置位，存活但已交付）+ provision 产物新 sessionId 与
		// 行内真身不一致 —— 寻址产物无真身锦定（活行要求 releasedAt 未置）→ 拒发。
		const { deps } = routeSetup(dir, {
			windowId: "@tgt", label: "tts-pm-abcd", project: OTHER, role: "pm" as const,
			sessionId: GHOST, sessionFile: "/s/ghost.jsonl", releasedAt: "2026-11-19T00:00:00.000Z",
		});
		const withProvision = {
			...deps,
			provision: async () => ({
				ok: true, windowId: "@tgt", label: "tts-pm-abcd",
				sessionId: "aaaa1111-2222-4333-8444-555566667777", file: "/s/prov.jsonl",
			}),
		};
		const out = await runRoute(withProvision as never, { target: dir, message: "带话" });
		assert.equal(out.ok, false);
		assert.ok(out.message.includes("NOT written to mailbox"), out.message);
		assert.equal(readdirSync(dir).filter((f) => f.startsWith("dl-")).length, 0, "no mailbox file");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("A①b route 解析产物与行内真身不匹配（幽灵地址）→ 拒发不落邮箱", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pps-route-anchor-ghost-"));
	try {
		// provision 注入产物 sessionId 与 registry 行真身不一致（幽灵地址形态）。
		const { deps } = routeSetup(dir, {
			windowId: "@tgt", label: "tts-pm-abcd", project: OTHER, role: "pm" as const,
			sessionId: GHOST, sessionFile: "/s/ghost.jsonl",
		});
		const withProvision = {
			...deps,
			provision: async () => ({
				ok: true, windowId: "@tgt", label: "tts-pm-abcd",
				sessionId: "aaaa1111-2222-4333-8444-555566667777",
				file: "/s/prov.jsonl",
			}),
		};
		const out = await runRoute(withProvision as never, { target: dir, message: "带话" });
		assert.equal(out.ok, false);
		assert.ok(out.message.includes("NOT written to mailbox"), out.message);
		assert.equal(readdirSync(dir).filter((f) => f.startsWith("dl-")).length, 0, "no mailbox file");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("A② 正常寻址 → 落信成功", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pps-route-anchor-ok-"));
	try {
		const { deps } = routeSetup(dir, {
			windowId: "@tgt", label: "tts-pm-abcd", project: OTHER, role: "pm" as const,
			sessionId: "aaaa1111-2222-4333-8444-555566667777",
		});
		const out = await runRoute(deps as never, { target: OTHER, message: "带话" });
		assert.equal(out.ok, true, out.message);
		const files = readdirSync(dir).filter((f) => f.startsWith("dl-"));
		assert.equal(files.length, 1, "exactly one downlink written");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

/* ---------------- B 项：steward豁免 ---------------- */

const otherRows = [
	{
		windowId: "@1",
		label: "tts-pm",
		project: OTHER,
		sessionId: "aaaa2222-3333-4444-8555-666677778888",
		role: "pm" as const,
	},
];

test("B① steward read 他项目文件放行（M1）", () => {
	const err = convocationToolError(otherRows as never, {
		toolName: "read",
		input: { path: join(OTHER, "code", "a.ts") },
		roleProject: STEWARD,
		env: { PI_PPS_STEWARD_HOME: STEWARD },
	});
	assert.equal(err, undefined);
});

test("B①b steward bash with foreign project path: passes (guard leg C 2026-12-07: bash-text gate deleted)", () => {
	const err = convocationToolError(otherRows as never, {
		toolName: "bash",
		input: { command: `tail -20 ${OTHER}/code/a.ts` },
		roleProject: STEWARD,
		env: { PI_PPS_STEWARD_HOME: STEWARD },
	});
	assert.equal(err, undefined, "steward bash command text passes (discipline covers)");
	// write side still blocks (file-write gate does not exempt steward)
	assert.ok(
		convocationToolError(otherRows as never, {
			toolName: "write",
			input: { path: join(OTHER, "code", "a.ts") },
			roleProject: STEWARD,
			env: { PI_PPS_STEWARD_HOME: STEWARD },
		}),
		"steward write still blocks",
	);
});

test("B② steward tab_history 他项目行放行（history-lineage）", () => {
	// steward自身命中 registry 行（project = /opt/workspace/steward）→ 豁免放行。
	// guard-unify 腿 B：STEWARD_SCOPE 绑 PM 行（relation.isStewardCaller：role==="pm" ∧ steward 家）—— steward 行携带 registry 单字段 role=pm。
	const stewardRows = [{ windowId: "@self", label: "steward", project: STEWARD, sessionId: ME, role: "pm" }];
	const verdict = checkHistoryLineage(
		{ label: "steward" },
		{ callerSessionId: ME, registryRows: [...stewardRows, ...otherRows], env: {} },
	);
	assert.ok(verdict.ok, JSON.stringify(verdict));
});

test("B③ steward tab_close 他项目窗放行（M5）", () => {
	assert.equal(
		checkHandsOnTarget("tab_close", otherRows.find((r) => r.windowId === "@1"), { caller: { sessionId: ME, project: STEWARD, role: "pm" }, registryRows: otherRows, env: { PI_PPS_STEWARD_HOME: STEWARD } }),
		undefined,
	);
	assert.equal(
		checkHandsOnTarget("tab_message", otherRows.find((r) => r.windowId === "@1"), { caller: { sessionId: ME, project: STEWARD, role: "pm" }, registryRows: otherRows, env: { PI_PPS_STEWARD_HOME: STEWARD } }),
		undefined,
	);
});

test("B④ plain PM same operations still denied (no exemption creep; guard leg C: verified on the write face)", () => {
	const pmProject = makeHubFixture("manifest-rae-pm-").root;
	// file-write gate still denies (read no longer blocks)
	assert.ok(
		convocationToolError(otherRows as never, {
			toolName: "write",
			input: { path: join(OTHER, "code", "a.ts") },
			roleProject: pmProject,
			env: {},
		}),
	);
	// M5 仍拒
	assert.ok(
		checkHandsOnTarget("tab_close", otherRows.find((r) => r.windowId === "@1"), { caller: { sessionId: ME, project: pmProject, role: "pm" }, registryRows: otherRows, env: {} }),
	);
	// history-lineage 仍拒
	const verdict = checkHistoryLineage(
		{ label: "x" },
		{
			callerSessionId: ME,
			registryRows: [{ windowId: "@self", label: "pm", project: pmProject, sessionId: ME }, ...otherRows],
			env: {},
		},
	);
	assert.ok(!verdict.ok);
});

test("B⑤ steward 豁免不跨过逃生口语义：guard 关闭时旧行为不变（两形态均放行，无回归）", () => {
	assert.equal(
		convocationToolError(otherRows as never, {
			toolName: "read",
			input: { path: join(OTHER, "code", "a.ts") },
			roleProject: pmNonSteward(),
			env: { PI_PPS_CONVOCTION_GUARD: "off", PI_PPS_CONVOCATION_GUARD: "off" },
		}),
		undefined,
	);
});

function pmNonSteward(): string {
	return makeHubFixture("manifest-rae-pm2-").root;
}
