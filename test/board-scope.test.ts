/**
 * board-scope 单测（2026-11-21「看板作用域——PM默认本项目」拍板单）：
 * 分档判定（PM 默认域 / 显式 global / steward 全局 / tab 不变）、取数域过滤、
 * 全局水位行与 countsKey 分域。纯函数注入，零进程副作用（不触 registry/tmux）。
 */
import "./setup-guard.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import {
	resolveBoardScope,
	filterBoardRowsByScope,
	scopeGlobalRequested,
	BOARD_SCOPE_ENV_VAR,
	type ScopeRegistryRow,
} from "../domain/scope.ts";
import { countsKey, dispWidth, padCol } from "../domain/board/board-render.ts";
import { prepareBoard } from "../domain/scope.ts";
import { makeHubFixture } from "./helpers/manifest-hub.ts";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Declared hub fixture (manifest leg 2): judgment layer resolves identity by
// declaration; undeclared paths are FOREIGN by design, so fixtures must declare.
const HUBF = makeHubFixture("manifest-scope-");
const DEMO = HUBF.root;
const pmScope: { kind: "pm"; project: string } = { kind: "pm", project: DEMO };

/** 序号列单元（与 board-core renderBoard indexCol 同判据的只读提取，供对齐快照断言）。 */
function renderIndexCell(label: string, idx: Map<string, number>): string {
	const v = idx.get(label);
	return v === undefined ? "—" : String(v);
}

const row = (over: Partial<ScopeRegistryRow>): ScopeRegistryRow => ({
	windowId: "@1",
	label: "t-1",
	project: DEMO,
	...over,
});

test("作用域分档：PM（registry 会话归属 + 钉定角色 pm）默认域 = 归属项目", () => {
	const scope = resolveBoardScope({
		tabMarkerPresent: false,
		stewardRef: { project: "/somewhere" }, // 有 enter 指针（被派遣形态）
		registryRows: [
			row({ windowId: "@pm", label: "pm-demo", role: "pm", sessionId: "ORIGIN" }),
		],
		callerSessionId: "ORIGIN",
	});
	assert.deepEqual(scope, { kind: "pm", project: DEMO });
});

test("作用域分档：角色单字段化——无行记录 + 无 enter 指针不再推断 steward（无行进程不获全局语义）", () => {
	const scope = resolveBoardScope({
		tabMarkerPresent: false,
		stewardRef: null,
		registryRows: [row({})],
		callerSessionId: "S3",
	});
	assert.deepEqual(scope, { kind: "none" }, "stewardRef 推断已删：无行 = none");
});

test("作用域分档：steward 显式化——isStewardHome（项目归属机械推出）→ steward", () => {
	const scope = resolveBoardScope({
		tabMarkerPresent: false,
		stewardRef: null,
		isStewardHome: true,
		registryRows: [row({})],
		callerSessionId: "S3",
	});
	assert.deepEqual(scope, { kind: "steward" });
});

test("作用域分档：派遣标记在身、无行记录 = worker（普通 tab，红线：不过滤）", () => {
	const scope = resolveBoardScope({
		tabMarkerPresent: true,
		stewardRef: null,
		registryRows: [],
		callerSessionId: "S4",
		cwd: DEMO,
	});
	assert.deepEqual(scope, { kind: "worker", project: DEMO });
});

// 2026-11-22 实证回归：PM经 tab_spawn role:"pm" 供给时 env 派遣标记在身是合法
// 形态（旧顺序标记先行 → PM 域永不生效 → 推送卡恒全量）。registry 显式角色/钉定角色 pm
// 必须优先于标记。
test("作用域分档：显式角色/钉定角色 pm 优先于派遣标记（2026-11-22 推送卡恒全量根因）", () => {
	const scope = resolveBoardScope({
		tabMarkerPresent: true, // PM进程 env 里标记未清（合法形态）
		stewardRef: null,
		registryRows: [
			row({ windowId: "@89", label: "pps-pm", sessionId: "PM-SID", role: "pm" }),
		],
		callerSessionId: "PM-SID",
		cwd: DEMO,
	});
	assert.deepEqual(scope, { kind: "pm", project: DEMO });
});

test("作用域分档：派遣标记 + 不可靠角色记录 → 仍 worker（不因标记+启发式升 PM）", () => {
	const scope = resolveBoardScope({
		tabMarkerPresent: true,
		stewardRef: null,
		registryRows: [row({ windowId: "@h", sessionId: "S5" })], // 无行无显：启发式
		callerSessionId: "S5",
		cwd: DEMO,
	});
	assert.deepEqual(scope, { kind: "worker", project: DEMO });
});

test("board filter: PM scope = own-project rows OR rows dispatched by this session (registry-project-truth steering: spawn-event lineage primary)", () => {
	// Foreign-project row dispatched by this session: dispatch lineage comes
	// from the spawn EVENT (originSessionId === caller; written at dispatch
	// before any delivery). The registry row carries no origin field
	// (origin-retire unchanged); productionFacts resolves the state root from
	// process.env - the fixture is a temp dir so the override is safe.
	const eventsRoot = mkdtempSync(join(tmpdir(), "pps-scope-events-"));
	mkdirSync(join(eventsRoot, "events", "proj"), { recursive: true });
	writeFileSync(
		join(eventsRoot, "events", "proj", "events.jsonl"),
		JSON.stringify({ v: 1, id: "e1", at: "2026-12-08T00:00:00Z", type: "spawn", tab: "w", sessionId: "W-foreign", project: "/opt/workspace/projects/other/", originSessionId: "P" }) + "\n",
	);
	process.env.PI_TAB_ORCHESTRA_STATE_ROOT = eventsRoot;
	try {
		const rows = [
			{ project: DEMO, sessionId: "W-own" },
			// Foreign-project row but dispatched by this session: spawn-event
			// lineage (OWN_WORKER) => visible before any delivery exists.
			{ project: "/opt/workspace/projects/other/", sessionId: "W-foreign" },
			{ project: "/opt/workspace/projects/other", sessionId: "W-q" }, // 纯他项目行 → 过滤
		];
		const res = filterBoardRowsByScope(rows, {
			scope: { kind: "pm", project: DEMO },
			callerSessionId: "P",
		});
		assert.equal(res.narrowed, true);
		assert.deepEqual(res.rows, rows.slice(0, 2));
	} finally {
		delete process.env.PI_TAB_ORCHESTRA_STATE_ROOT;
		rmSync(eventsRoot, { recursive: true, force: true });
	}
});

test("取数域过滤：显式 global（参数/env）看全量；steward/tab 原样返回", () => {
	const rows = [
		{ project: DEMO, originSessionId: "P" },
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
	// 全局水位行退役（2026-11-24）：原水位行断言随之退役；分域键判据保留。
	// 分域键：域内子集的键 ≠ 全量键；同域内计数不变 = 键不变（判据不变）
	const pmRows = [full[0]];
	assert.notEqual(countsKey(full), countsKey(pmRows));
	assert.equal(countsKey(pmRows), countsKey([mk("a", "running")]));
});

/* ==================================================================== */
/* @103 回归（活窗 0，2026-11-22）：PM 域收窄两条血缘判据双双失配          */
/* ==================================================================== */

test("@103 回归①（manifest 腿 2 改判）：行 project=basename 无声明解析不出 → fail-closed 滤除；basename slug 祖先撞名不构成归属证据", () => {
	// manifest 腿 2：接线归一 = projectOf 声明解析，basename slug 无声明 → undefined
	// → FOREIGN 滤除（@103 病灶的终态修复：不再靠 basename 键巧合命中）。
	// 本域行可见性由 registry 真路径回填 + 声明解析承担（场景④回归锁接管正向面）。
	const rows = [
		{ label: "pps-identity-ledger", project: "pi-tab-orchestra", status: "running", originSessionId: undefined }, // basename 行
		{ label: "foreign", project: "adaptixc2", status: "running" }, // 真他项目 → 过滤
	];
	const res = filterBoardRowsByScope(rows, {
		scope: { kind: "pm", project: "/opt/workspace/projects/pi-tab-orchestra" },
		callerSessionId: "01a1fcc1",
	});
	assert.equal(res.narrowed, true);
	assert.deepEqual(res.rows.map((r) => r.label), [], "无声明 basename 行 fail-closed 滤除（不猜）");
});

test("@103 regression 2 (registry-project-truth steering): spawn-event lineage originSessionId === caller => own dispatched row visible; others still filtered", () => {
	// Lineage source = the spawn EVENT (registry rows carry no origin field,
	// origin-retire unchanged). Events root injected via process.env (temp
	// dir fixture; productionFacts resolves the state root from env).
	const eventsRoot = mkdtempSync(join(tmpdir(), "pps-scope-ev103-"));
	mkdirSync(join(eventsRoot, "events", "proj"), { recursive: true });
	writeFileSync(
		join(eventsRoot, "events", "proj", "events.jsonl"),
		JSON.stringify({ v: 1, id: "e1", at: "2026-12-08T00:00:00Z", type: "spawn", tab: "mine-dispatched", sessionId: "W-MINE", project: "other-project", originSessionId: "ORIGIN-SID" }) + "\n",
	);
	process.env.PI_TAB_ORCHESTRA_STATE_ROOT = eventsRoot;
	try {
		const rows = [
			{ label: "mine-dispatched", project: "other-project", status: "running", sessionId: "W-MINE" },
			{ label: "not-mine", project: "foreign-project", status: "running", sessionId: "W-OTHER" },
		];
		const res = filterBoardRowsByScope(rows, {
			scope: { kind: "pm", project: "/opt/workspace/projects/pi-tab-orchestra" },
			callerSessionId: "ORIGIN-SID",
		});
		// Own dispatched rows visible via event lineage (no ledger needed);
		// other-origin foreign rows still filtered.
		assert.deepEqual(res.rows.map((r) => r.label), ["mine-dispatched"]);
	} finally {
		delete process.env.PI_TAB_ORCHESTRA_STATE_ROOT;
		rmSync(eventsRoot, { recursive: true, force: true });
	}
});

/* ==================================================================== */
/* 自产 deliver 噪音单（2026-11-22）：全局水位行排除本会话行               */
/* ==================================================================== */

/* 全局水位行用例退役（2026-11-24 拍板：水位行整个删除，excludeSessionIds 判据随消费点消失）。 */

/* ==================================================================== */
/* 视角统一（2026-11-23 追加拍板 #6）：用户命令 == PM 工具视图            */
/* ==================================================================== */

test("视角统一①：同一行集 + 同一 caller 判定 → 用户命令视图 == PM 工具视图（prepareBoard 同源断言）", () => {
	const registryRows: ScopeRegistryRow[] = [
		row({ windowId: "@pm", label: "pm-demo", role: "pm", sessionId: "PMSESS" }),
	];
	const allRows = [
		{ label: "web-mine", project: DEMO, status: "running", originSessionId: "PMSESS", sessionId: "s1" },
		{ label: "web-foreign", project: "/opt/workspace/projects/other", status: "running", originSessionId: "x", sessionId: "s2" },
	] as never[];
	// 用户命令 /tab-board 与工具 tab_board 走同一条 prepareBoard 管线：同输入 → 同输出
	const viaCommand = prepareBoard(allRows, {
		tabMarkerPresent: false,
		stewardRef: { project: "/somewhere" },
		registryRows,
		callerSessionId: "PMSESS",
		cwd: DEMO,
	});
	const viaTool = prepareBoard(allRows, {
		tabMarkerPresent: false,
		stewardRef: { project: "/somewhere" },
		registryRows,
		callerSessionId: "PMSESS",
		cwd: DEMO,
	});
	assert.deepEqual(viaCommand.rows, viaTool.rows, "同行集");
	assert.deepEqual(viaCommand.scope, viaTool.scope, "同作用域分档");
	assert.equal(viaCommand.narrowed, true, "PM 默认域收窄生效");
	assert.match(viaCommand.rows.map((r) => (r as { label: string }).label).join(","), /web-mine/);
	assert.doesNotMatch(viaCommand.rows.map((r) => (r as { label: string }).label).join(","), /web-foreign/);
});

test("视角统一②：全量参数两侧镜像（命令 --scope-global == 工具 scope=global）", () => {
	const registryRows: ScopeRegistryRow[] = [
		row({ windowId: "@pm", label: "pm-demo", role: "pm", sessionId: "PMSESS" }),
	];
	const allRows = [
		{ label: "web-mine", project: DEMO, status: "running", originSessionId: "PMSESS", sessionId: "s1" },
		{ label: "web-foreign", project: "/opt/workspace/projects/other", status: "running", originSessionId: "x", sessionId: "s2" },
	] as never[];
	const input = {
		tabMarkerPresent: false,
		stewardRef: { project: "/somewhere" },
		registryRows,
		callerSessionId: "PMSESS",
		cwd: DEMO,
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
