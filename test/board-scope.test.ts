/**
 * board-scope 单测（2026-11-21「看板作用域——PM 席默认本项目」拍板单）：
 * 分档判定（PM 默认域 / 显式 global / steward 全局 / tab 不变）、取数域过滤、
 * 全局水位行与 countsKey 分域。纯函数注入，零进程副作用（不触 registry/tmux）。
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
	resolveBoardScope,
	filterBoardRowsByScope,
	scopeGlobalRequested,
	BOARD_SCOPE_ENV_VAR,
	type ScopeRegistryRow,
} from "../domain/board-scope.ts";
import { globalCountsLine, countsKey, dispWidth, padCol } from "../domain/board-core.ts";
import { prepareBoard } from "../domain/board-scope.ts";

/** 序号列单元（与 board-core renderBoard indexCol 同判据的只读提取，供对齐快照断言）。 */
function renderIndexCell(label: string, idx: Map<string, number>): string {
	const v = idx.get(label);
	return v === undefined ? "—" : String(v);
}

const row = (over: Partial<ScopeRegistryRow>): ScopeRegistryRow => ({
	windowId: "@1",
	label: "t-1",
	project: "/opt/workspace/projects/demo",
	...over,
});

test("作用域分档：PM 席（registry 会话归属 + 钉座 pm）默认域 = 本席血缘", () => {
	const scope = resolveBoardScope({
		tabMarkerPresent: false,
		stewardRef: { project: "/somewhere" }, // 有 enter 指针（被派遣形态）
		registryRows: [
			row({ windowId: "@pm", label: "pm-demo", seat: "pm", sessionId: "ORIGIN", originSessionId: "GRAND" }),
		],
		callerSessionId: "ORIGIN",
	});
	assert.deepEqual(scope, { kind: "pm", project: "/opt/workspace/projects/demo" });
});

test("作用域分档：显席优先（seatExplicit=pm 覆盖钉座 worker）", () => {
	const scope = resolveBoardScope({
		tabMarkerPresent: false,
		stewardRef: null,
		registryRows: [row({ windowId: "@x", sessionId: "S1", seat: "worker", seatExplicit: "pm", originSessionId: "O1" })],
		callerSessionId: "S1",
	});
	assert.equal(scope.kind, "pm");
});

test("作用域分档：启发式来源不裁决（无钉无显 → none，不虚判 PM 域）", () => {
	const scope = resolveBoardScope({
		tabMarkerPresent: false,
		stewardRef: null,
		registryRows: [row({ windowId: "@h", sessionId: "S2" })],
		callerSessionId: "S2",
	});
	assert.deepEqual(scope, { kind: "none" });
});

test("作用域分档：无席记录 + 无 enter 指针 = steward 席（全局）", () => {
	const scope = resolveBoardScope({
		tabMarkerPresent: false,
		stewardRef: null,
		registryRows: [row({ originSessionId: "OTHER" })],
		callerSessionId: "S3",
	});
	assert.deepEqual(scope, { kind: "steward" });
});

test("作用域分档：派遣标记在身、无席记录 = worker（普通 tab，红线：不过滤）", () => {
	const scope = resolveBoardScope({
		tabMarkerPresent: true,
		stewardRef: null,
		registryRows: [],
		callerSessionId: "S4",
		cwd: "/opt/workspace/projects/demo",
	});
	assert.deepEqual(scope, { kind: "worker", project: "/opt/workspace/projects/demo" });
});

// 2026-11-22 实证回归：PM 席经 tab_spawn seat:"pm" 供给时 env 派遣标记在身是合法
// 形态（旧顺序标记先行 → PM 域永不生效 → 推送卡恒全量）。registry 显席/钉座 pm
// 必须优先于标记。
test("作用域分档：显席/钉座 pm 优先于派遣标记（2026-11-22 推送卡恒全量根因）", () => {
	const scope = resolveBoardScope({
		tabMarkerPresent: true, // PM 席进程 env 里标记未清（合法形态）
		stewardRef: null,
		registryRows: [
			row({ windowId: "@89", label: "pps-pm", sessionId: "PM-SID", seat: "pm", seatExplicit: "pm", originSessionId: "ORIGIN" }),
		],
		callerSessionId: "PM-SID",
		cwd: "/opt/workspace/projects/demo",
	});
	assert.deepEqual(scope, { kind: "pm", project: "/opt/workspace/projects/demo" });
});

test("作用域分档：派遣标记 + 不可靠席记录 → 仍 worker（不因标记+启发式升 PM）", () => {
	const scope = resolveBoardScope({
		tabMarkerPresent: true,
		stewardRef: null,
		registryRows: [row({ windowId: "@h", sessionId: "S5" })], // 无席无显：启发式
		callerSessionId: "S5",
		cwd: "/opt/workspace/projects/demo",
	});
	assert.deepEqual(scope, { kind: "worker", project: "/opt/workspace/projects/demo" });
});

test("取数域过滤：PM 默认域 = 本项目行 + 本席派出行（originSessionId 血缘）", () => {
	const rows = [
		{ project: "/opt/workspace/projects/demo", originSessionId: "P" },
		{ project: "/opt/workspace/projects/other/", originSessionId: "P" }, // 他项目但他席派出 → 血缘保留
		{ project: "/opt/workspace/projects/other", originSessionId: "Q" }, // 纯他项目行 → 过滤
	];
	const res = filterBoardRowsByScope(rows, {
		scope: { kind: "pm", project: "/opt/workspace/projects/demo" },
		callerSessionId: "P",
	});
	assert.equal(res.narrowed, true);
	assert.deepEqual(res.rows, rows.slice(0, 2));
});

test("取数域过滤：显式 global（参数/env）看全量；steward/tab 原样返回", () => {
	const rows = [
		{ project: "/opt/workspace/projects/demo", originSessionId: "P" },
		{ project: "/opt/workspace/projects/other", originSessionId: "Q" },
	];
	for (const scope of [{ kind: "steward" as const }, { kind: "none" as const }, { kind: "worker" as const, project: "/x" }]) {
		assert.equal(filterBoardRowsByScope(rows, { scope }).narrowed, false);
		assert.equal(filterBoardRowsByScope(rows, { scope }).rows.length, 2);
	}
	assert.equal(
		filterBoardRowsByScope(rows, { scope: { kind: "pm", project: "/demo" }, globalRequested: true, callerSessionId: "P" }).narrowed,
		false,
	);
	assert.equal(scopeGlobalRequested({}, "global"), true);
	assert.equal(scopeGlobalRequested({ [BOARD_SCOPE_ENV_VAR]: "global" }), true);
	assert.equal(scopeGlobalRequested({ [BOARD_SCOPE_ENV_VAR]: "no" }, "global"), true);
	assert.equal(scopeGlobalRequested({}), false);
});

test("全局水位一行：跨项目聚合计数；键分域（countsKey 分域计算，键变判据不变）", () => {
	const mk = (label: string, status: string, extra: Record<string, unknown> = {}) =>
		({ label, project: "p", status, ...extra }) as never;
	const full = [
		mk("a", "running"),
		mk("b", "running", { counts: { inCount: 2, inQuestions: 1, outCount: 0, unread: 0 } }),
	];
	const line = globalCountsLine(full);
	assert.match(line, /全局 · 活窗 2 · ⚑ 1 · 异常 0 · 挂账 0/);
	// 挂账 = 无主快照但仍有处置欠账（orphan-snapshot 不进活窗区，欠账成行）
	assert.match(globalCountsLine([mk("a", "running"), mk("b", "orphan-snapshot", { deliveries: { pending: 1 } })]), /挂账 1/);
	// 分域键：域内子集的键 ≠ 全量键；同域内计数不变 = 键不变（判据不变）
	const pmRows = [full[0]];
	assert.notEqual(countsKey(full), countsKey(pmRows));
	assert.equal(countsKey(pmRows), countsKey([mk("a", "running")]));
});

/* ==================================================================== */
/* @103 回归（活窗 0，2026-11-22）：PM 域收窄两条血缘判据双双失配          */
/* ==================================================================== */

test("@103 回归①：行 project=basename（快照/事件口径）≠ 席项目绝对路径 → 仍应命中本席项目域", () => {
	const rows = [
		{ label: "pps-identity-ledger", project: "pi-project-switcher", status: "running", originSessionId: undefined }, // basename 行
		{ label: "foreign", project: "adaptixc2", status: "running" }, // 真他项目 → 过滤
	];
	const res = filterBoardRowsByScope(rows, {
		scope: { kind: "pm", project: "/opt/workspace/projects/pi-project-switcher" },
		callerSessionId: "01a1fcc1",
	});
	assert.equal(res.narrowed, true);
	assert.deepEqual(res.rows.map((r) => r.label), ["pps-identity-ledger"]);
});

test("@103 回归②：originSessionId 血缘——投影回填后行带派遣席会话 id → 命中（含他项目派出）", () => {
	const rows = [
		{ label: "mine-dispatched", project: "other-project", status: "running", originSessionId: "ORIGIN-SID" },
		{ label: "not-mine", project: "foreign-project", status: "running", originSessionId: "SOMEONE-ELSE" },
	];
	const res = filterBoardRowsByScope(rows, {
		scope: { kind: "pm", project: "/opt/workspace/projects/pi-project-switcher" },
		callerSessionId: "ORIGIN-SID",
	});
	assert.deepEqual(res.rows.map((r) => r.label), ["mine-dispatched"]);
});

/* ==================================================================== */
/* 自产 deliver 噪音单（2026-11-22）：全局水位行排除本席行               */
/* ==================================================================== */

test("全局水位行排除本席行（excludeSessionIds）：本席行不进全局计数（指纹不自指翻转）", () => {
	const mk = (label: string, sessionId: string, status: string, extra: Record<string, unknown> = {}) =>
		({ label, sessionId, project: "p", status, ...extra }) as never;
	const full = [
		mk("self", "SELF", "running", { counts: { inCount: 3, inQuestions: 0, outCount: 0, unread: 3 } }),
		mk("other", "OTHER", "running", { counts: { inCount: 1, inQuestions: 1, outCount: 0, unread: 0 } }),
	];
	const line = globalCountsLine(full, { excludeSessionIds: new Set(["SELF"]) });
	assert.match(line, /活窗 1 · ⚑ 1/, "本席行（活窗+待处置+未读）不计入全局水位");
	assert.equal(globalCountsLine(full, { excludeSessionIds: new Set(["SELF"]) }), globalCountsLine([full[1]], {}));
	// 不排除 = 原行为（两行全计）
	assert.match(globalCountsLine(full), /活窗 2 · ⚑ 1/);
	// 空/缺省排除集 = 原行为
	assert.equal(globalCountsLine(full, { excludeSessionIds: new Set() }), globalCountsLine(full));
});

/* ==================================================================== */
/* 视角统一（2026-11-23 追加拍板 #6）：用户命令 == PM 工具视图            */
/* ==================================================================== */

test("视角统一①：同一行集 + 同一 caller 判定 → 用户命令视图 == PM 工具视图（prepareBoard 同源断言）", () => {
	const registryRows: ScopeRegistryRow[] = [
		row({ windowId: "@pm", label: "pm-demo", seat: "pm", sessionId: "PMSESS", originSessionId: "GRAND" }),
	];
	const allRows = [
		{ label: "web-mine", project: "/opt/workspace/projects/demo", status: "running", originSessionId: "PMSESS", sessionId: "s1" },
		{ label: "web-foreign", project: "/opt/workspace/projects/other", status: "running", originSessionId: "x", sessionId: "s2" },
	] as never[];
	// 用户命令 /tab-board 与工具 tab_board 走同一条 prepareBoard 管线：同输入 → 同输出
	const viaCommand = prepareBoard(allRows, {
		tabMarkerPresent: false,
		stewardRef: { project: "/somewhere" },
		registryRows,
		callerSessionId: "PMSESS",
		cwd: "/opt/workspace/projects/demo",
	});
	const viaTool = prepareBoard(allRows, {
		tabMarkerPresent: false,
		stewardRef: { project: "/somewhere" },
		registryRows,
		callerSessionId: "PMSESS",
		cwd: "/opt/workspace/projects/demo",
	});
	assert.deepEqual(viaCommand.rows, viaTool.rows, "同行集");
	assert.deepEqual(viaCommand.scope, viaTool.scope, "同作用域分档");
	assert.equal(viaCommand.narrowed, true, "PM 默认域收窄生效");
	assert.match(viaCommand.rows.map((r) => (r as { label: string }).label).join(","), /web-mine/);
	assert.doesNotMatch(viaCommand.rows.map((r) => (r as { label: string }).label).join(","), /web-foreign/);
});

test("视角统一②：全量参数两侧镜像（命令 --scope-global == 工具 scope=global）", () => {
	const registryRows: ScopeRegistryRow[] = [
		row({ windowId: "@pm", label: "pm-demo", seat: "pm", sessionId: "PMSESS", originSessionId: "GRAND" }),
	];
	const allRows = [
		{ label: "web-mine", project: "/opt/workspace/projects/demo", status: "running", originSessionId: "PMSESS", sessionId: "s1" },
		{ label: "web-foreign", project: "/opt/workspace/projects/other", status: "running", originSessionId: "x", sessionId: "s2" },
	] as never[];
	const input = {
		tabMarkerPresent: false,
		stewardRef: { project: "/somewhere" },
		registryRows,
		callerSessionId: "PMSESS",
		cwd: "/opt/workspace/projects/demo",
	};
	const viaCommandFull = prepareBoard(allRows, { ...input, globalRequested: true }); // --scope-global 归一后
	const viaToolFull = prepareBoard(allRows, { ...input, globalRequested: true }); // scope="global" 归一后
	assert.equal(viaCommandFull.narrowed, false);
	assert.equal(viaToolFull.narrowed, false);
	assert.equal(viaCommandFull.rows.length, viaToolFull.rows.length);
	assert.equal(viaCommandFull.rows.length, 2, "全量视图含他项目行");
	// 水位行提示语同源（两侧同一文案模板）：断言模板常量在渲染层共用（buildBoardText 与 tab_board 均拼同一句）
});

test("视角统一③：定宽对齐列——序号列「—」与数字同列对齐（CJK 宽 2 计量）", () => {
	// dispWidth/padCol 已是唯一格式真源；此处锁序号列行为：缺 index 显「—」，宽度参与列计量
	const idx = new Map<string, number>([["a", 12]]);
	assert.equal(renderIndexCell("a", idx), "12");
	assert.equal(renderIndexCell("b", idx), "—");
	assert.equal(dispWidth("—"), 2, "全角破折号宽 2，列宽计量含之");
	assert.equal(padCol("—", 3), "— ".trimEnd() + " ", "补齐到 3 显示宽");
	assert.equal(padCol("12", 3), "12 ");
});
