/**
 * guard-unify 腿 A 步骤① — 特征化测试：七道治理门 × 关系矩阵现状锁死。
 *
 * 规格正本：docs/DESIGN-GUARD-UNIFY.md §3.3 门控表 + §6 六场景回归锁。
 * 本文件按「现状行为」锁定，作为后续切表的「行为零变化」基线：
 *   board-visible（filterBoardRowsByScope）      — 两处现行 bug（code/ 工人误杀、
 *                                                  他项目工人 label 撞名误放）**不锁**，
 *                                                  由步骤③新回归锁接管（taskbook 步骤①口径）。
 *   wake-worthy（filterWakeRowsByScope+wakeRowKey）
 *   spawn-target（isForeignProject + convocationSpawnError steward 面）
 *   bash-text deleted (guard leg C 2026-12-07: three-incident locks take over); file-write added
 *   hands-on（checkHandsOnTarget）
 *   spawn-role（callerIsProjectPm + workerSpawnBlockers/workerSpawnGuardError）
 *   history-read（checkHistoryLineage）
 *
 * 红线：纯注入、零 registry/env 依赖（除显式 env 缝）、不触生产状态。
 */
import "./setup-guard.ts";
import assert from "node:assert/strict";
import { test, describe } from "node:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { filterBoardRowsByScope, filterWakeRowsByScope, wakeRowKey, filterAnomalyLabelsByScope, type BoardScope } from "../domain/scope.ts";
import { isForeignProject, convocationToolError, selfProject, readWarnForeign } from "../domain/convocation.ts";
import { convocationSpawnError } from "../tools/spawn.ts";
import { checkHandsOnTarget, HANDS_ON_TOOLS } from "../domain/convocation-action.ts";
import { checkHistoryLineage } from "../domain/history-lineage.ts";
import { callerIsProjectPm, workerSpawnBlockers } from "../domain/role.ts";
import { workerSpawnGuardError } from "../tools/spawn.ts";
import { makeHubFixture } from "./helpers/manifest-hub.ts";
import type { TabRecord } from "../domain/registry.ts";

/* ------------------------------------------------------------------ */
/* fixtures：一个调用者（枢纽根 PM）+ 各关系的目标行                     */
/* ------------------------------------------------------------------ */

// Declared hub fixtures (manifest leg 2): identity resolves via declaration;
// undeclared fake paths (adaptixc2 etc.) would be FOREIGN by design. The real
// pi-tab-orchestra hub is declared, but tests must not depend on this machine's
// layout - fixtures are self-contained.
const HF = makeHubFixture("manifest-gu-hub-");
const OF = makeHubFixture("manifest-gu-other-");
const HUB = HF.root; // 调用者项目（枢纽根，带声明）
const CODE = HUB + "/code"; // 同声明成员（枢纽根 ⇄ code/）
const OTHER = OF.root; // 真他项目（带声明的独立枢纽）
// Bash/read targets must exist on disk (projectOf resolves existing paths only,
// fail-closed): pre-create the fixture files the M1/bash scenarios reference.
writeFileSync(join(OTHER, "code", "x"), "y");
writeFileSync(join(OTHER, "AGENTS.md"), "---\npi-project:\n  members:\n    - code/\n---\n\n# other hub\n");
writeFileSync(join(CODE, "x.ts"), "y");

const ME = "aaaa0000-0000-4000-8000-0000000000aa";
const WORKER_SID = "bbbb0000-0000-4000-8000-0000000000bb";
const FOREIGN_PM_SID = "cccc0000-0000-4000-8000-0000000000cc";
const FOREIGN_W_SID = "dddd0000-0000-4000-8000-0000000000dd";

const row = (over: Partial<TabRecord>): TabRecord => ({
	windowId: "@1",
	label: "t",
	project: HUB,
	createdAt: "t",
	...over,
} as TabRecord);

/** 行型目标（registry 现势行）集合。 */
const liveRows: TabRecord[] = [
	row({ windowId: "@0", label: "me-pm", sessionId: ME, role: "pm" }), // SELF
	row({ windowId: "@2", label: "own-worker", project: CODE, sessionId: WORKER_SID }), // OWN_PROJECT（枢纽根⇄code/ 嵌套）
	row({ windowId: "@3", label: "foreign-pm", project: OTHER, sessionId: FOREIGN_PM_SID, role: "pm" }), // 他项目管家
	row({ windowId: "@4", label: "foreign-w", project: OTHER, sessionId: FOREIGN_W_SID }), // 他项目工人
];

/* ==================================================================== */
/* 门 1 — board-visible（filterBoardRowsByScope）                        */
/* ==================================================================== */

describe("特征化 · board-visible", () => {
	const pmScope: BoardScope = { kind: "pm", project: HUB };

	test("SELF 行（本会话管家行）可见", () => {
		const res = filterBoardRowsByScope([row({ windowId: "@0", label: "me-pm", sessionId: ME, role: "pm" })], { scope: pmScope, callerSessionId: ME, registryPath: "/nonexistent-registry" });
		assert.equal(res.narrowed, true);
		assert.deepEqual(res.rows.map((r) => r.label), ["me-pm"]);
	});

	test("OWN_PROJECT（同项目/同仓嵌套）工人行可见——步骤③后 code/ 行不再误杀（bug 修复面）", () => {
		const res = filterBoardRowsByScope(
			[
				// manifest 腿 2：无声明 basename 行解析不出 → FOREIGN 滤除（不猜）。
				{ label: "own-worker", project: "pi-tab-orchestra" },
				{ label: "own-worker-abs", project: HUB + "/" }, // 绝对路径行
				{ label: "own-code", project: CODE }, // code/ 成员行——声明解析后可见
			],
			{ scope: pmScope, callerSessionId: ME, registryPath: "/nonexistent-registry" },
		);
		assert.deepEqual(res.rows.map((r) => r.label).sort(), ["own-code", "own-worker-abs"], "枢纽根 PM 看板可见自家 code/ 工人；无声明 basename 行 fail-closed 滤除（manifest 腿 2）");
	});

	test("他项目管家行可见（isPmRoleRow 行身份对账）", () => {
		const dir = mkdtempSync(join(tmpdir(), "pps-ga-bv-"));
		const reg = join(dir, "tabs.json");
		writeFileSync(reg, JSON.stringify({ tabs: [row({ windowId: "@3", label: "foreign-pm", project: OTHER, sessionId: FOREIGN_PM_SID, role: "pm" })] }));
		try {
			const res = filterBoardRowsByScope([{ label: "foreign-pm", project: OTHER, sessionId: FOREIGN_PM_SID }], { scope: pmScope, callerSessionId: ME, registryPath: reg });
			assert.deepEqual(res.rows.map((r) => r.label), ["foreign-pm"], "他项目管家行放行（sessionId 主键对账）");
			// 他项目管家行不可见形态：sessionId 对不上 → fail-closed 滤除
			const res2 = filterBoardRowsByScope([{ label: "foreign-pm", project: OTHER, sessionId: "other-sid" }], { scope: pmScope, callerSessionId: ME, registryPath: reg });
			assert.deepEqual(res2.rows.map((r) => r.label), [], "行 sessionId ≠ 该项目 PM 记录 → 滤除");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("他项目工人行滤除——含 label 撞其 PM 的 auto-adopted 行（步骤③修复实证面）", () => {
		const dir = mkdtempSync(join(tmpdir(), "pps-ga-bv2-"));
		const reg = join(dir, "tabs.json");
		// registry：他项目 PM label=pi（撞名源），工人行 label=pi（auto-adopted 无 sessionId）
		writeFileSync(reg, JSON.stringify({ tabs: [
			row({ windowId: "@3", label: "pi", project: OTHER, sessionId: FOREIGN_PM_SID, role: "pm" }),
			row({ windowId: "@4", label: "pi", project: OTHER, sessionId: FOREIGN_W_SID }),
		] }));
		try {
			// 无 sessionId 行 + label 与他项目 PM 记录撞名 → 步骤③后不得判 PM（无 sessionId 行不得判 PM）→ 滤除
			const leaked = filterBoardRowsByScope([{ label: "pi", project: OTHER }], { scope: pmScope, callerSessionId: ME, registryPath: reg });
			assert.deepEqual(leaked.rows, [], "label 撞名无 sessionId 行不再误放（任务书验收第②面）");
			// 两侧 sessionId 齐备 → 主键比对，工人行滤除
			const filtered = filterBoardRowsByScope([{ label: "pi", project: OTHER, sessionId: FOREIGN_W_SID }], { scope: pmScope, callerSessionId: ME, registryPath: reg });
			assert.deepEqual(filtered.rows, [], "有 sessionId 的他项目工人行滤除");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("非 PM 域（steward/none/worker/global）不收窄", () => {
		const rows = [{ label: "x", project: "zzz" }];
		for (const scope of [{ kind: "steward" as const }, { kind: "none" as const }, { kind: "worker" as const, project: HUB }]) {
			assert.equal(filterBoardRowsByScope(rows, { scope }).narrowed, false);
			assert.equal(filterBoardRowsByScope(rows, { scope }).rows.length, 1);
		}
		assert.equal(filterBoardRowsByScope(rows, { scope: pmScope, globalRequested: true }).narrowed, false);
	});

	test("无 sessionId 行按 sameRepo 判 OWN_PROJECT（同域行可见）；他项目 role=pm 行带 sessionId 才经行规则直放", () => {
		const res = filterBoardRowsByScope(
			[
				{ label: "no-sid", project: HUB }, // 无 sessionId 行按声明归属命中本域
				{ label: "role-field", project: OTHER, role: "pm", sessionId: "foreign-pm-sess" }, // 他项目行自带 role=pm + sessionId → 行规则直放（现状判据 r.role === "pm"）
				{ label: "role-field-nosid", project: OTHER, role: "pm" }, // 无 sessionId 行不得判 PM（步骤③ fail-closed）
			],
			{ scope: pmScope, callerSessionId: ME, registryPath: "/nonexistent-registry" },
		);
		assert.deepEqual(res.rows.map((r) => r.label).sort(), ["no-sid", "role-field"]);
	});
});

/* ==================================================================== */
/* 门 2 — wake-worthy（filterWakeRowsByScope + wakeRowKey + anomaly）    */
/* ==================================================================== */

describe("特征化 · wake-worthy", () => {
	const pmScope: BoardScope = { kind: "pm", project: HUB };
	const pByLabel = new Map<string, string>([
		["own-worker", HUB],
		["own-code", "code"], // basename 反查
		["foreign-pm", OTHER],
		["foreign-w", OTHER],
	]);

	test("SELF 行剔除；本域行进指纹行集；他项目行（管家/工人）不进", () => {
		const rows = [
			{ tab: "me-self", sessionId: ME },
			{ tab: "own-worker" },
			{ tab: "foreign-pm" },
			{ tab: "foreign-w" },
		];
		const kept = filterWakeRowsByScope(rows as never[], { scope: pmScope, ownSessionId: ME, projectByLabel: pByLabel });
		assert.deepEqual(kept.map((t) => (t as { tab: string }).tab).sort(), ["own-worker"], "SELF 剔除 + 他项目行不进指纹（可见≠可打扰）");
		// slug-collision 回归修复单（2026-12-05）：仓段撞名推断已删——basename slug
		// 恰与调用者仓内某目录同名（如 "code"）不再构成归属证据；无 registry 回填
		// 时 fail-closed 剔除（不猜）。本域行身份由 registry 真路径回填决定（场景⑦
		// 与 board-visibility-scenes 回归锁接管正向面）。
		const kept2 = filterWakeRowsByScope([{ tab: "own-code" } as never], { scope: pmScope, ownSessionId: ME, projectByLabel: pByLabel });
		assert.deepEqual(kept2.map((t) => (t as { tab: string }).tab), [], "slug 撞目录名不构成归属证据：无回填 fail-closed 剔除（slug-collision 修复单）");
		// 行 project 随行携带 slug 同理：撞目录名不再误锚（旧行为已删）
		const kept3 = filterWakeRowsByScope([{ tab: "own-code", project: "code" } as never], { scope: pmScope, ownSessionId: ME });
		assert.deepEqual(kept3.map((t) => (t as { tab: string }).tab), [], "行 project 为撞名 slug：无回填 fail-closed 剔除（slug-collision 修复单）");
	});

	test("反查失明（projectByLabel 缺）→ 保守不唤醒（行剔除）", () => {
		const rows = [{ tab: "own-worker" }];
		const kept = filterWakeRowsByScope(rows as never[], { scope: pmScope, ownSessionId: ME });
		assert.deepEqual(kept, [], "无反查 = 不判归属 = 剔除");
	});

	test("非 PM 域（steward/none/global）全量指纹", () => {
		const rows = [{ tab: "foreign-pm" }];
		for (const scope of [{ kind: "steward" as const }, { kind: "none" as const }]) {
			const kept = filterWakeRowsByScope(rows as never[], { scope, ownSessionId: ME, projectByLabel: pByLabel });
			assert.equal(kept.length, 1, "非 PM 域全量");
		}
	});

	test("wakeRowKey：他项目管家行剔指纹贡献；本域管家行保留", () => {
		assert.equal(wakeRowKey({ tab: "f", phase: "running", deliverCount: 3, project: OTHER, role: "pm" }, pmScope, { homeProject: HUB }), "", "他项目管家行不进指纹");
		assert.notEqual(wakeRowKey({ tab: "h", phase: "running", deliverCount: 3, project: HUB, role: "pm" }, pmScope, { homeProject: HUB }), "", "本域管家行进指纹");
		// 血缘信息缺失保守不剔除
		assert.notEqual(wakeRowKey({ tab: "h", phase: "running", deliverCount: 3, role: "pm" }, pmScope, { homeProject: HUB }), "");
	});

	test("anomaly 信号按域过滤；反查失明保守不过滤", () => {
		const out = filterAnomalyLabelsByScope(new Set(["own-worker", "foreign-w"]), pmScope, pByLabel);
		assert.deepEqual([...out].sort(), ["own-worker"]);
		const blind = filterAnomalyLabelsByScope(new Set(["own-worker", "foreign-w"]), pmScope, undefined);
		assert.deepEqual([...blind].sort(), ["foreign-w", "own-worker"], "失明保守全留");
	});
});

/* ==================================================================== */
/* 门 3 — spawn-target（M2：isForeignProject / convocationSpawnError）   */
/* ==================================================================== */

describe("特征化 · spawn-target", () => {
	test("PM 对 SELF/OWN_PROJECT（含 code/ 嵌套）spawn 不 foreign", () => {
		const tabs = [row({ windowId: "@0", label: "me-pm", sessionId: ME, role: "pm" })];
		const role = { kind: "pm" as const, project: HUB };
		assert.equal(isForeignProject(tabs, role, HUB), false);
		assert.equal(isForeignProject(tabs, role, CODE), false, "sameRepo 嵌套归一（path-identity-unify）");
		assert.equal(isForeignProject(tabs, role, HUB + "/docs"), false, "枢纽根本身（ancestor-self 规则，docs 为枢纽根下文件域）");
	});

	test("PM 对 FOREIGN（他声明枢纽）spawn 拒 + 三段引导文案", () => {
		const tabs = [row({ windowId: "@3", label: "foreign-pm", project: OTHER, sessionId: FOREIGN_PM_SID, role: "pm" })];
		const role = { kind: "pm" as const, project: HUB };
		assert.equal(isForeignProject(tabs, role, OTHER), true);
		// 文案经 convocationSpawnError（接线层）
		const err = convocationSpawnError(liveRows, { targetCwd: OTHER, callerSessionId: ME, stewardRef: { cwd: "/x" } });
		assert.ok(err);
		assert.match(err!, /目标属其他声明项目/);
		assert.match(err!, /route 召集该项目管家/);
		assert.match(err!, /PI_PPS_CONVOCATION_GUARD=off|PI_PPS_CONVOCTION_GUARD=off|教学性反馈/);
	});

	test("域外（/tmp、$HOME、ops/services/research）与域内无主项目不拦（2026-11-30 收窄现状）", () => {
		const tabs = [row({ project: OTHER })];
		const role = { kind: "pm" as const, project: HUB };
		for (const p of ["/tmp/wt-x", "/opt/workspace/ops", "/opt/workspace/services/tts", "/opt/workspace/research/up"]) {
			assert.equal(isForeignProject(tabs, role, p), false, `${p} 域外放行`);
		}
		assert.equal(isForeignProject(tabs, role, "/opt/workspace/projects/brand-new"), false, "域内无主放行");
	});

	test("steward（无角色项目 + cwd 归属 steward 家）spawn 已知项目 → 拒；自身目录放行（腿 B：stewardBlockedTarget 独立判定已删，同走门表 spawn-target 行）", async () => {
		const fakeSteward = mkdtempSync(join(tmpdir(), "pps-ga-steward-"));
		mkdirSync(join(fakeSteward, "code"), { recursive: true });
		writeFileSync(join(fakeSteward, "AGENTS.md"), "---\npi-project:\n  members:\n    - code/\n---\n\n# steward fixture\n");
		const prev = process.env.PI_PPS_STEWARD_HOME;
		process.env.PI_PPS_STEWARD_HOME = fakeSteward;
		const prevCwd = process.cwd();
		try {
			process.chdir(fakeSteward);
			const tabs = [row({ project: OTHER })];
			const err = convocationSpawnError(tabs, { targetCwd: OTHER, callerSessionId: "me", stewardRef: null });
			assert.ok(err, "steward spawn 已知项目拒");
			// steward 自家目录零接触豁免（fakeSteward 在 /tmp，域外放行；自家子目录同）
			assert.equal(convocationSpawnError(tabs, { targetCwd: fakeSteward, callerSessionId: "me", stewardRef: null }), undefined, "steward 自家目录放行");
		} finally {
			process.chdir(prevCwd);
			if (prev === undefined) delete process.env.PI_PPS_STEWARD_HOME;
			else process.env.PI_PPS_STEWARD_HOME = prev;
			rmSync(fakeSteward, { recursive: true, force: true });
		}
	});

	test("无角色（被派遣 tab / none）不拦", () => {
		const tabs = [row({ project: OTHER })];
		assert.equal(isForeignProject(tabs, { kind: "none" }, OTHER), false);
		assert.equal(convocationSpawnError(tabs, { targetCwd: OTHER, callerSessionId: "w", stewardRef: { cwd: "/s" } }), undefined, "被派遣形态不拦");
	});

});

/* ==================================================================== */
/* bash-text deleted (guard leg C 2026-12-07): lesion-reverse locks —   */
/* the three incidents and foreign-path command text all pass now.      */
/* ==================================================================== */

describe("guard leg C · bash-text deleted (three-incident lesion locks)", () => {
	const tabs = [row({ project: OTHER })];

	test("bash command text containing foreign declared-hub paths no longer blocks (PM probes/doc paths are free)", () => {
		assert.equal(convocationToolError(tabs, { toolName: "bash", input: { command: `cat ${OTHER}/AGENTS.md` }, roleProject: CODE }), undefined, "command text with foreign project path passes");
		assert.equal(convocationToolError(tabs, { toolName: "bash", input: { command: "cat x | grep " + OTHER } }), undefined, "pure pipe with foreign path substring passes");
		assert.equal(convocationToolError(tabs, { toolName: "bash", input: { command: `git -C ${OTHER} log` }, roleProject: CODE }), undefined);
	});

	test("three incidents, one regression each: probe arg / backtick example / bare relative token", () => {
		// Incident 1: probe parameter carrying a foreign hub path (T8120).
		assert.equal(convocationToolError(tabs, { toolName: "bash", input: { command: `node probe.ts --target ${OTHER}/code` }, roleProject: CODE }), undefined, "probe arg passes");
		// Incident 2: backtick example inside a doc command (cd into member dir).
		assert.equal(convocationToolError(tabs, { toolName: "bash", input: { command: "echo \"run `cd code` in the member dir\"" }, roleProject: CODE }), undefined, "backtick example passes");
		// Incident 3: bare relative path token (unattributable, was misjudged).
		assert.equal(convocationToolError(tabs, { toolName: "bash", input: { command: "ls code/.." }, roleProject: CODE }), undefined, "bare relative path passes");
	});

	test("file-write gate: foreign-hub write blocks + route guidance; undeclared/own/worker pass", () => {
		assert.ok(convocationToolError(tabs, { toolName: "write", input: { file_path: OTHER + "/code/x" }, roleProject: CODE }), "foreign-hub write blocks");
		assert.ok(convocationToolError(tabs, { toolName: "edit", input: { file_path: OTHER + "/AGENTS.md" }, roleProject: CODE }), "foreign-hub edit blocks");
		const err = convocationToolError(tabs, { toolName: "write", input: { file_path: OTHER + "/code/x" }, roleProject: CODE });
		assert.match(err!, /route 召集该项目管家/);
		assert.equal(convocationToolError(tabs, { toolName: "write", input: { file_path: "/tmp/notes.md" }, roleProject: CODE }), undefined, "undeclared passes");
		assert.equal(convocationToolError(tabs, { toolName: "write", input: { file_path: CODE + "/x.ts" }, roleProject: CODE }), undefined, "own hub passes");
		assert.ok(convocationToolError(tabs, { toolName: "edit", input: { file_path: OTHER + "/code/x" }, roleProject: CODE, role: "worker" }), "DSM: worker blocked on foreign declared hub (declaration is a lock, not an identity card)");
	});

	test("read never blocks but warns (readWarnForeign predicate; worker does not warn)", () => {
		assert.equal(convocationToolError(tabs, { toolName: "read", input: { file_path: OTHER + "/code/x" }, roleProject: CODE }), undefined, "read never blocks");
		assert.equal(readWarnForeign(CODE, OTHER + "/code/x", {}, "pm"), true, "cross-hub read warn predicate");
		assert.equal(readWarnForeign(CODE, CODE + "/x.ts", {}, "pm"), false, "own-hub read does not warn");
		assert.equal(readWarnForeign(CODE, "/tmp/nowhere", {}, "pm"), false, "undeclared read does not warn");
		assert.equal(readWarnForeign(CODE, OTHER + "/code/x", {}, "worker"), false, "worker does not warn");
	});
});

/* ==================================================================== */
/* 门 5 — hands-on（M5：checkHandsOnTarget）                             */
/* ==================================================================== */

describe("特征化 · hands-on", () => {
	const opts = { caller: { sessionId: ME, project: HUB }, registryRows: liveRows, env: {} };
	/** U4: the gate now takes the identity-resolved row; resolve fixtures by windowId. */
	const rowOf = (rows2: { windowId: string }[], wid: string) => rows2.find((r) => r.windowId === wid);


	test("五件套家族常量口径", () => {
		assert.deepEqual([...HANDS_ON_TOOLS].sort(), ["tab_abort", "tab_close", "tab_message", "tab_role", "tab_steer"]);
	});

	test("SELF 行放行；本域血缘（sessionFile uuid 段）放行", () => {
		assert.equal(checkHandsOnTarget("tab_close", rowOf(liveRows, "@0"), opts), undefined, "SELF");
		const meRows = [{ windowId: "@me", label: "me", project: OTHER, sessionFile: `/x/x_${ME}.jsonl` }];
		assert.equal(checkHandsOnTarget("tab_message", meRows[0], { ...opts, registryRows: meRows as never }), undefined, "本会话角色行");
	});

	test("OWN_PROJECT：本会话项目行放行（sameProject 全等）；**code/ 嵌套行步骤④后放行（bug 修复实证）**", () => {
		const hubRow = [{ windowId: "@2h", label: "own-hub-w", project: HUB, sessionId: WORKER_SID }];
		assert.equal(checkHandsOnTarget("tab_close", hubRow[0], { ...opts, registryRows: hubRow as never }), undefined, "枢纽根同路径行放行");
		// code/ 子目录行：sameRepo 嵌套归一后放行（任务书验收：枢纽根 PM 对 code/ 工人
		// tab_message / tab_steer / tab_close 通道恢复——M5 三拦自家工人病根修复）。
		const codeRow = [{ windowId: "@2c", label: "own-code-w", project: CODE, sessionId: WORKER_SID }];
		for (const tool of ["tab_message", "tab_steer", "tab_close"] as const) {
			assert.equal(checkHandsOnTarget(tool, codeRow[0], { ...opts, registryRows: codeRow as never }), undefined, `${tool} code/ 工人放行（修复实证）`);
		}
	});

	test("FOREIGN（他项目行）拒 + 三段引导文案", () => {
		for (const tool of ["tab_close", "tab_role", "tab_message", "tab_steer", "tab_abort"]) {
			const err = checkHandsOnTarget(tool, rowOf(liveRows, "@3"), opts);
			assert.ok(err, `${tool} 他项目行应拒`);
			assert.match(err!, /非本会话项目、亦非本会话血缘/); // ①越权事实
			assert.match(err!, /route 召集该项目管家，或由 steward 处置/); // ②召集引导
			assert.match(err!, /PI_PPS_CONVOCATION_GUARD=off/); // ③逃生口
			assert.match(err!, /非安全边界/); // 教学性定位
		}
	});

	test("steward 豁免（callerProject = steward 家 + role=pm 行：STEWARD_SCOPE 绑 PM 行）放行；普通 PM 仍拒", () => {
		const stewardRows = [{ windowId: "@3s", label: "foreign-pm", project: OTHER, sessionId: FOREIGN_PM_SID }];
		// declarative-guard 腿 A：steward 家须为声明枢纽（否则 UNDECLARED 放行）。
		const stewardHome = mkdtempSync(join(tmpdir(), "manifest-gu-hands-"));
		mkdirSync(join(stewardHome, "code"), { recursive: true });
		writeFileSync(join(stewardHome, "AGENTS.md"), "---\npi-project:\n  members:\n    - code/\n---\n\n# steward fixture\n");
		const prevStewardHome = process.env.PI_PPS_STEWARD_HOME;
		process.env.PI_PPS_STEWARD_HOME = stewardHome;
		const stewardEnv = { PI_PPS_STEWARD_HOME: stewardHome };
		try {
			assert.equal(checkHandsOnTarget("tab_close", stewardRows[0], { caller: { sessionId: ME, project: stewardHome, role: "pm" }, registryRows: stewardRows as never, env: stewardEnv }), undefined, "steward 放行");
			// caller on its own declared hub (HUB) - same hub as the row would be
			// OWN_PROJECT (pass); use HUB (different declared hub from OTHER).
			assert.ok(checkHandsOnTarget("tab_close", stewardRows[0], { caller: { sessionId: ME, project: HUB, role: "pm" }, registryRows: stewardRows as never, env: stewardEnv }), "他声明枢纽 PM 仍拒（callerProject ≠ 行项目，非 steward）");
		} finally {
			if (prevStewardHome === undefined) delete process.env.PI_PPS_STEWARD_HOME;
			else process.env.PI_PPS_STEWARD_HOME = prevStewardHome;
			rmSync(stewardHome, { recursive: true, force: true });
		}
		// callerProject 与行 project 同项目（basename 等值支）——现行放行支照锁
		assert.equal(checkHandsOnTarget("tab_close", stewardRows[0], { caller: { sessionId: ME, project: OTHER + "/" }, registryRows: stewardRows as never, env: {} }), undefined, "sameProject 全等（尾斜杠归一）放行");
	});

	test("无主行不拦；调用者身份不可知不拦；非家族工具不拦；逃生口 off 放行", () => {
		assert.equal(checkHandsOnTarget("tab_close", undefined, opts), undefined);
		assert.equal(checkHandsOnTarget("tab_close", rowOf(liveRows, "@3"), { caller: {}, registryRows: liveRows, env: {} }), undefined);
		assert.equal(checkHandsOnTarget("tab_history", rowOf(liveRows, "@3"), opts), undefined, "读域不在家族");
		for (const key of ["PI_PPS_CONVOCATION_GUARD", "PI_PPS_CONVOCTION_GUARD"]) {
			assert.equal(checkHandsOnTarget("tab_close", rowOf(liveRows, "@3"), { ...opts, env: { [key]: "off" } }), undefined, `${key}=off`);
		}
	});
});

/* ==================================================================== */
/* 门 6 — spawn-role（callerIsProjectPm / workerSpawnBlockers / 文案）   */
/* ==================================================================== */

describe("特征化 · spawn-role", () => {
	test("PM 行命中（sessionId / sessionFile 段）→ callerIsProjectPm true（sameRepo 嵌套归一）", () => {
		assert.equal(callerIsProjectPm(liveRows, HUB, ME), true, "SELF PM 行");
		assert.equal(callerIsProjectPm([row({ sessionId: ME, role: "pm", project: CODE })], HUB, ME), true, "code/ ⇄ 枢纽根嵌套归一");
		assert.equal(callerIsProjectPm([row({ sessionFile: `/x/x_${ME}.jsonl`, role: "pm" })], HUB, ME), true, "sessionFile 段匹配");
	});

	test("worker 角色 / 他项目 / released / 无 sessionId → false", () => {
		assert.equal(callerIsProjectPm([row({ sessionId: ME, role: "worker" })], HUB, ME), false);
		assert.equal(callerIsProjectPm([row({ sessionId: ME, role: "pm" })], OTHER, ME), false);
		assert.equal(callerIsProjectPm([row({ sessionId: ME, role: "pm", releasedAt: "t" })], HUB, ME), false);
		assert.equal(callerIsProjectPm(liveRows, HUB, undefined), false);
	});

	test("workerSpawnBlockers：同仓活窗全入列（宽口径含无标记行）；调用者自身排除", () => {
		const blockers = workerSpawnBlockers(liveRows, OTHER);
		assert.deepEqual(blockers.map((b) => b.windowId).sort(), ["@3", "@4"], "他项目两行均 blocker");
		assert.equal(workerSpawnBlockers([row({ sessionId: ME, role: "worker" })], HUB, ME).length, 0, "自排除");
	});

	test("workerSpawnGuardError 三态文案（T 号 + label 指代）", () => {
		const withRole = workerSpawnGuardError({
			target: OTHER,
			blockers: [{ label: "boss", role: "pm", tabId: "T31" }],
			callerLabel: "me-worker",
			callerRole: "worker",
			callerTabId: "T32",
		});
		assert.match(withRole, /你当前角色是工人（T32·me-worker）/);
		assert.match(withRole, /该项目管家是 T31·boss，用 route 交给他/);
		const unregistered = workerSpawnGuardError({ target: OTHER, blockers: [{ label: "boss", role: "pm", tabId: "T31" }] });
		assert.match(unregistered, /本窗未登记角色/);
		assert.match(unregistered, /\/role 认领/);
		const noPm = workerSpawnGuardError({
			target: OTHER,
			blockers: [{ label: "w1", role: "worker", tabId: "T41" }],
			callerLabel: "me-worker",
			callerRole: "worker",
			callerTabId: "T42",
		});
		assert.match(noPm, /现有工人 T41·w1——用 tab_message 追加任务，或 route 建管家/);
	});
});

/* ==================================================================== */
/* 门 7 — history-read（checkHistoryLineage）                            */
/* ==================================================================== */

describe("特征化 · history-read", () => {
	const opts = { callerSessionId: ME, registryRows: liveRows, env: {} };

	test("SELF row (label / sessionId hit) allowed (tmux-adapter-2 leg 2 C: window-id addressing retired)", () => {
		assert.deepEqual(checkHistoryLineage({ label: "me-pm" }, opts), { ok: true });
		assert.deepEqual(checkHistoryLineage({ sessionId: ME }, opts), { ok: true });
	});

	test("OWN_PROJECT 行（项目归属）放行——现状 sameProject 全等（basename 等值支现存）", () => {
		// 全等支：行 project 与调用者项目路径逐字等值（尾部斜杠归一）
		const hubRows = [
			{ windowId: "@me", label: "me", project: HUB, sessionId: ME },
			{ windowId: "@2", label: "own-worker", project: HUB + "/", sessionId: WORKER_SID },
		] as never;
		assert.deepEqual(checkHistoryLineage({ label: "own-worker" }, { callerSessionId: ME, registryRows: hubRows, env: {} }), { ok: true }, "全等路径行放行");
		// manifest 腿 2：basename slug 行无声明解析不出 → FOREIGN 拒（fail-closed，
		// 不再靠 basename 巧合命中本域）。本域行可见性由声明解析/血缘承担。
		const v = checkHistoryLineage(
			{ label: "basename-row" },
			{
				callerSessionId: ME,
				registryRows: [
					{ windowId: "@me", label: "me", project: "pi-tab-orchestra", sessionFile: `/x/x_${ME}.jsonl` },
					{ windowId: "@9", label: "basename-row", project: "pi-tab-orchestra" },
				] as never,
				env: {},
			},
		);
		assert.equal(v.ok, false, "无声明 basename 行 fail-closed 拒（manifest 腿 2 改判）");
	});

	test("FOREIGN 行拒 + 引导文案；无主快照拒；已退行事件血缘同判", () => {
		const v = checkHistoryLineage({ label: "foreign-pm" }, opts);
		assert.equal(v.ok, false);
		if (!v.ok) {
			assert.match(v.reason, /非本域/);
			assert.match(v.reason, /route 召集该项目管家/);
		}
		const orphan = checkHistoryLineage({ sessionId: "eeee0000-0000-4000-8000-0000000000ee" }, opts);
		assert.equal(orphan.ok, false);
		assert.match(orphan.ok ? "" : orphan.reason, /无主快照|无本会话派出的 registry 行/);
		// 已退行：事件 project 命中本会话项目 slug → 放行；他项目 → 拒
		const meRows = [{ windowId: "@me", label: "me", project: HUB, sessionFile: `/x/x_${ME}.jsonl` }];
		assert.deepEqual(
			checkHistoryLineage({ label: "exited-tab" }, { callerSessionId: ME, registryRows: meRows as never, events: [{ tab: "exited-tab", project: HUB }] as never, env: {} }),
			{ ok: true },
			"事件血缘 project 放行（声明解析命中本域）",
		);
		assert.equal(
			checkHistoryLineage({ label: "exited-f" }, { callerSessionId: ME, registryRows: meRows as never, events: [{ tab: "exited-f", project: OTHER }] as never, env: {} }).ok,
			false,
			"事件血缘他项目拒",
		);
	});

	test("steward 豁免放行；普通 PM 他项目仍拒；逃生口 off 全放行；无 caller 身份拒", () => {
		const stewardRows = [{ windowId: "@me", label: "steward", project: "/opt/workspace/steward", sessionId: ME, role: "pm" }]; // STEWARD_SCOPE 绑 PM 行（腿 B）
		assert.deepEqual(checkHistoryLineage({ label: "steward" }, { callerSessionId: ME, registryRows: [...stewardRows as never, ...liveRows], env: {} }), { ok: true }, "steward allowed");
		assert.equal(checkHistoryLineage({ label: "foreign-pm" }, { callerSessionId: ME, registryRows: liveRows, env: { PI_PPS_CONVOCATION_GUARD: "off" } }).ok, true, "off 放行");
		assert.equal(checkHistoryLineage({ label: "tts-worker" }, { registryRows: liveRows, env: {} }).ok, false, "无调用者身份拒");
	});
});
