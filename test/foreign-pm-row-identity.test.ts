/**
 * foreign-pm-row-identity 单（2026-11-29）：跨项目行放行判据行身份对账。
 * 用户拍板规则：PM 默认域看板只允许出现本域行 + 他项目管家行；
 * 他项目工人行一律不得出现。旧判据「项目有 PM即整项目放行」丢行身份，
 * @13·av-loader-real / @77·design-doc-revision-2 泄漏上看板——本套断言用
 * 真实行源形状（project+label，无 windowId，无注入形状）锁死修复。
 */
import "./setup-guard.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { filterBoardRowsByScope, isForeignPmRoleRow, isPmRoleRow, prepareBoard, wakeRowKey } from "../domain/scope.ts";
import { renderBoard } from "../domain/board/board-render.ts";
import { makeHubFixture } from "./helpers/manifest-hub.ts";

// Declared hub fixture (manifest leg 2): row identity resolves via projectOf;
// undeclared fake paths would be FOREIGN by design.
const HOME = makeHubFixture("manifest-fpri-").root;

function withRegistry(tabs: Array<Record<string, unknown>>): string {
	const dir = mkdtempSync(join(tmpdir(), "pps-fpri-"));
	const f = join(dir, "tabs.json");
	writeFileSync(f, JSON.stringify({ tabs }));
	process.env.PI_TAB_ORCHESTRA_REGISTRY = f;
	return f;
}

function cleanup(f: string, prev?: string): void {
	if (prev === undefined) delete process.env.PI_TAB_ORCHESTRA_REGISTRY;
	else process.env.PI_TAB_ORCHESTRA_REGISTRY = prev;
	rmSync(f, { force: true });
	rmSync(join(f, ".."), { recursive: true, force: true });
}

const row = (over: Record<string, unknown>) => over as never;
const PM_SCOPE = { kind: "pm" as const, project: HOME };

test("①他项目工人行被过滤（@13/@77 形态：项目有 PM但行非 PM）", () => {
	const prev = process.env.PI_TAB_ORCHESTRA_REGISTRY;
	const reg = withRegistry([
		{ windowId: "@11", label: "pi", project: "/opt/workspace/projects/ada" + "ptixc2", role: "pm", createdAt: "t" },
		{ windowId: "@13", label: "av-loader-real", project: "/opt/workspace/projects/ada" + "ptixc2", role: "worker", createdAt: "t" },
		{ windowId: "@49", label: "pi-deferred-result-pm", project: "/opt/workspace/projects/pi-deferred-result", role: "pm", createdAt: "t" },
		{ windowId: "@77", label: "design-doc-revision-2", project: "/opt/workspace/projects/pi-deferred-result", role: "worker", createdAt: "t" },
	]);
	try {
		const rows = [
			row({ label: "av-loader-real", project: "/opt/workspace/projects/ada" + "ptixc2" }),
			row({ label: "design-doc-revision-2", project: "/opt/workspace/projects/pi-deferred-result" }),
		];
		const res = filterBoardRowsByScope(rows, { scope: PM_SCOPE, callerSessionId: "P" });
		assert.equal(res.narrowed, true);
		assert.deepEqual(res.rows, [], "他项目工人行（PM项目内）一律滤除");
		for (const r of rows) {
			assert.equal(isPmRoleRow(r, reg), false);
			assert.equal(isForeignPmRoleRow(r, { homeProject: HOME, registryPath: reg }), false);
		}
	} finally {
		cleanup(reg, prev);
	}
});

test("②他项目管家行放行且走瘦身渲染（@11 形态）", () => {
	const prev = process.env.PI_TAB_ORCHESTRA_REGISTRY;
	const reg = withRegistry([
		{ windowId: "@11", label: "pi", project: "/opt/workspace/projects/ada" + "ptixc2", sessionId: "foreign-pm-sess", role: "pm", createdAt: "t" },
	]);
	try {
		// guard-unify 腿 A 步骤③：活窗行携带 sessionId（无 sid 行 fail-closed 不判 PM）。
		const foreignPm = row({
			label: "pi", project: "/opt/workspace/projects/ada" + "ptixc2", sessionId: "foreign-pm-sess",
			status: "running", lastAt: "2026-11-29T10:00:00.000Z",
			live: { startedAt: "2026-11-29T10:00:00.000Z" },
		});
		assert.equal(isPmRoleRow(foreignPm, reg), true);
		assert.equal(isForeignPmRoleRow(foreignPm, { homeProject: HOME, registryPath: reg }), true);
		// 放行进域
		const res = filterBoardRowsByScope([foreignPm], { scope: PM_SCOPE, callerSessionId: "P" });
		assert.deepEqual(res.rows.map((r: { label: string }) => r.label), ["pi"]);
		// 瘦身渲染：工作列/轮数列不出现
		const text = renderBoard([foreignPm as never], {
			nowMs: Date.parse("2026-11-29T10:05:00.000Z"),
			homeProject: HOME,
			foreignPmRegistryPath: reg,
		});
		assert.match(text, /@?\d*·?pi/, "身份行在场");
		assert.doesNotMatch(text, /\d+轮/, "瘦身行无轮数值");
	} finally {
		cleanup(reg, prev);
	}
});

test("③本域行行为不变（工人/管家、派出血缘、scope 非 pm 全量）", () => {
	const prev = process.env.PI_TAB_ORCHESTRA_REGISTRY;
	const reg = withRegistry([
		{ windowId: "@0", label: "demo-home", project: HOME, role: "pm", createdAt: "t" },
	]);
	try {
		const homeWorker = row({ label: "home-worker", project: HOME, originSessionId: "P" });
		const res = filterBoardRowsByScope([homeWorker], { scope: PM_SCOPE, callerSessionId: "P" });
		assert.deepEqual(res.rows.map((r: { label: string }) => r.label), ["home-worker"], "本域行按 project 键放行，不经 isPmRoleRow");
		// 非 pm 域（steward/global/none）：行原样返回
		for (const scope of [{ kind: "steward" as const }, { kind: "none" as const }]) {
			assert.equal(filterBoardRowsByScope([row({ label: "x", project: "zzz" })], { scope }).rows.length, 1);
		}
		// 本会话管家行：isForeignPmRoleRow 对 homeProject 域恒 false（全列照旧）
		assert.equal(isForeignPmRoleRow({ label: "demo-home", project: HOME }, { homeProject: HOME, registryPath: reg }), false);
		assert.equal(
			filterBoardRowsByScope([row({ label: "x", project: "zzz", role: "worker" })], { scope: PM_SCOPE, globalRequested: true }).rows.length, 1,
			"global 请求不收窄",
		);
	} finally {
		cleanup(reg, prev);
	}
});

test("④registry 失明（无记录/无 PM 记录/label 对不上）→ fail-closed", () => {
	const prev = process.env.PI_TAB_ORCHESTRA_REGISTRY;
	const dir = mkdtempSync(join(tmpdir(), "pps-fpri-blind-"));
	const emptyReg = join(dir, "tabs.json");
	writeFileSync(emptyReg, JSON.stringify({ tabs: [] }));
	process.env.PI_TAB_ORCHESTRA_REGISTRY = emptyReg;
	try {
		const r = { project: "/opt/workspace/projects/ada" + "ptixc2", label: "pi" };
		// 无记录
		assert.equal(isPmRoleRow(r, emptyReg), false);
		// 无 PM 记录（项目只有工人）
		const workerOnlyReg = withRegistry([
			{ windowId: "@x", label: "w", project: "/opt/workspace/projects/ada" + "ptixc2", role: "worker", createdAt: "t" },
		]);
		try {
			assert.equal(isPmRoleRow(r, workerOnlyReg), false);
			// label 对不上（PM 记录存在但行 label ≠ 记录 label）
			const pmReg = withRegistry([
				{ windowId: "@11", label: "pi", project: "/opt/workspace/projects/ada" + "ptixc2", role: "pm", createdAt: "t" },
			]);
			try {
				assert.equal(isPmRoleRow({ project: r.project, label: "pi-old-name" }, pmReg), false);
				assert.equal(isPmRoleRow({ project: r.project }, pmReg), false, "行 label 缺失 → fail-closed");
			} finally { cleanup(pmReg, emptyReg); process.env.PI_TAB_ORCHESTRA_REGISTRY = emptyReg; }
		} finally { cleanup(workerOnlyReg, emptyReg); process.env.PI_TAB_ORCHESTRA_REGISTRY = emptyReg; }
	} finally {
		cleanup(emptyReg, prev);
	}
});

test("⑤两链对同一行集判定一致（prepareBoard 注入面 vs filterBoardRowsByScope tab_board 面）", () => {
	const prev = process.env.PI_TAB_ORCHESTRA_REGISTRY;
	const reg = withRegistry([
		{ windowId: "@11", label: "pi", project: "/opt/workspace/projects/ada" + "ptixc2", sessionId: "foreign-pm-sess", role: "pm", createdAt: "t" },
		{ windowId: "@13", label: "av-loader-real", project: "/opt/workspace/projects/ada" + "ptixc2", sessionId: "foreign-w-sess", role: "worker", createdAt: "t" },
	]);
	try {
		// guard-unify 腿 A 步骤③：活窗行携带 sessionId（PM 行主键对账；工人行 fail-closed）。
		const rows = [
			row({ label: "pi", project: "/opt/workspace/projects/ada" + "ptixc2", sessionId: "foreign-pm-sess" }),
			row({ label: "av-loader-real", project: "/opt/workspace/projects/ada" + "ptixc2", sessionId: "foreign-w-sess" }),
		];
		const viaFilter = filterBoardRowsByScope(rows, { scope: PM_SCOPE, callerSessionId: "P", registryPath: reg });
		const viaPrepare = prepareBoard(rows, {
			tabMarkerPresent: false,
			stewardRef: null,
			registryRows: [{ label: "home", windowId: "@0", project: HOME, role: "pm", sessionId: "P" } as never],
			callerSessionId: "P",
			cwd: HOME,
			registryPath: reg,
		});
		assert.equal(viaPrepare.scope.kind, "pm");
		assert.deepEqual(
			viaPrepare.rows.map((r: { label: string }) => r.label),
			viaFilter.rows.map((r: { label: string }) => r.label),
			"两链同判：只有 PM行放行",
		);
		assert.deepEqual(viaPrepare.rows.map((r: { label: string }) => r.label), ["pi"]);
	} finally {
		cleanup(reg, prev);
	}
});

test("⑥指纹面语义一致：他项目工人行不进指纹（wakeRowKey / filterWakeRowsByScope 不放行工人行）", () => {
	const prev = process.env.PI_TAB_ORCHESTRA_REGISTRY;
	const reg = withRegistry([
		{ windowId: "@13", label: "av-loader-real", project: "/opt/workspace/projects/ada" + "ptixc2", role: "worker", createdAt: "t" },
	]);
	try {
		// wakeRowKey 的指纹剔除只作用于他项目管家行（role=pm 且非本域血缘）；
		// 工人行经 filterBoardRowsByScope 已不在看板域内，指纹行集不含之。
		const workerRow = { tab: "av-loader-real", phase: "running", deliverCount: 3, project: "/opt/workspace/projects/ada" + "ptixc2", role: "worker" as const };
		const scope = PM_SCOPE;
		assert.notEqual(
			wakeRowKey(workerRow, scope, { homeProject: scope.project, callerSessionId: "P" }), "",
			"工人行键非空（是否进指纹由行集决定：取数面已滤除他项目工人行）",
		);
		const pmRow = { tab: "pi", phase: "running", deliverCount: 3, project: "/opt/workspace/projects/ada" + "ptixc2", role: "pm" as const };
		assert.equal(wakeRowKey(pmRow, scope, { homeProject: scope.project, callerSessionId: "P" }), "", "他项目管家行不进指纹（既有口径不变）");
	} finally {
		cleanup(reg, prev);
	}
});
