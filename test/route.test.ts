/**
 * P1 1.2：`route` 原子命令（DESIGN-STEWARDS §3/§4/§13）。
 *
 * 锁三件事（完成判据）：
 * 1. 路由链 源/经/达 字段可逆向解析（"回刚才那个"的机械依据）
 * 2. 入站标记机械拼装且可 grep
 * 3. 管家间路由不产生经过第三方的焦点切换（单次 select-window 直达目标）
 * 另锁机械错误路径（无活会话/歧义/死窗/空话）与边落账（route 事件 + downlink）。
 */
import "./setup-guard.ts";
import assert from "node:assert/strict";
import { test, after } from "node:test";
import { mkdtempSync, rmSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	BREADCRUMB_ROUTE,
	buildRouteInMarker,
	isRouteInMarker,
	resolveRouteBack,
	type EntryLike,
	type RouteMarker,
} from "../core/breadcrumbs.ts";
import { planAutoProvision, resolveRouteTarget, runRoute, type RouteDeps } from "../tools/route.ts";
import type { TabRecord } from "../domain/registry.ts";

const STATE_ROOT = mkdtempSync(join(tmpdir(), "pps-route-"));
// 泄漏哨兵底座：测试自声明 test env（不依赖 npm wrapper 的 NODE_ENV），
	// 使 test-guard 的「写生产根即抛」护栏在这些文件里无条件生效。
	process.env.PI_PPS_TEST = "1";
	process.env.PI_TAB_ORCHESTRA_STATE_ROOT = STATE_ROOT;
after(() => rmSync(STATE_ROOT, { recursive: true, force: true }));

const route = (over: Partial<RouteMarker> = {}): RouteMarker => ({
	source: { cwd: "/steward", sessionId: "steward-1" },
	via: { cwd: "/steward", sessionId: "steward-1" },
	target: { cwd: "/proj/a", sessionId: "a-1" },
	at: "2026-11-15T10:00:00.000Z",
	...over,
});
const entry = (m: RouteMarker): EntryLike => ({ type: "custom", customType: BREADCRUMB_ROUTE, data: m });

/* 1) 路由链 源/经/达 逆向解析 ------------------------------------------ */

test("resolveRouteBack: 链式 A→B→C，在 C 回切解析到经手方 B", () => {
	const entries = [
		entry(route({ source: { cwd: "/a", sessionId: "A" }, via: { cwd: "/a", sessionId: "A" }, target: { cwd: "/b", sessionId: "B" } })),
		entry(route({ source: { cwd: "/b", sessionId: "B" }, via: { cwd: "/b", sessionId: "B" }, target: { cwd: "/c", sessionId: "C" } })),
	];
	assert.deepEqual(resolveRouteBack(entries, { sessionId: "C" }), { cwd: "/b", sessionId: "B" });
});

test("resolveRouteBack: 在 B 回切解析到源 A（B 是上一条边的达）", () => {
	const entries = [
		entry(route({ source: { cwd: "/a", sessionId: "A" }, via: { cwd: "/a", sessionId: "A" }, target: { cwd: "/b", sessionId: "B" } })),
	];
	assert.deepEqual(resolveRouteBack(entries, { sessionId: "B" }), { cwd: "/a", sessionId: "A" });
});

test("resolveRouteBack: 多条边时取最新一条「达=self」（回「刚才」那个）", () => {
	const entries = [
		entry(route({ target: { cwd: "/c", sessionId: "C" }, via: { cwd: "/x", sessionId: "X" }, source: { cwd: "/x", sessionId: "X" }, at: "t1" })),
		entry(route({ target: { cwd: "/c", sessionId: "C" }, via: { cwd: "/y", sessionId: "Y" }, source: { cwd: "/y", sessionId: "Y" }, at: "t2" })),
	];
	assert.deepEqual(resolveRouteBack(entries, { sessionId: "C" }), { cwd: "/y", sessionId: "Y" });
});

test("resolveRouteBack: 无「达=self」的边 → null（指代无机械依据）", () => {
	assert.equal(resolveRouteBack([entry(route())], { sessionId: "nobody" }), null);
	assert.equal(resolveRouteBack([], { sessionId: "a-1" }), null);
});

test("resolveRouteBack: 按 cwd 兜底匹配（无 sessionId 时）", () => {
	assert.deepEqual(resolveRouteBack([entry(route())], { cwd: "/proj/a" }), { cwd: "/steward", sessionId: "steward-1" });
});

/* 2) 入站标记机械拼装、可 grep ----------------------------------------- */

test("buildRouteInMarker: 形如 [routed-in·时间·来源]，isRouteInMarker 可 grep", () => {
	const m = buildRouteInMarker("steward", "2026-11-15T10:00:00.000Z");
	assert.equal(m, "[routed-in·2026-11-15T10:00:00.000Z·steward]");
	assert.ok(isRouteInMarker(m));
	assert.ok(isRouteInMarker(`前言\n${m}\n用户原话`), "embedded marker still detected");
	assert.equal(isRouteInMarker("[routed-in]"), false, "missing 时间·来源 → not a marker");
	assert.equal(isRouteInMarker("用户当面说的话"), false);
});

/* 目标解析（机械，不猜） ------------------------------------------------ */

function rec(over: Partial<TabRecord> = {}): TabRecord {
	// 阶段一：无启发式，route 落点只认单字段 role——route 场景目标默认 PM
	//（旧启发式对干净会话判 pm 的等价显式形态）；worker 场景由调用处覆盖。
	return {
		windowId: "@1",
		...over,
		// tabId derived from the window token so alive identity sets can reuse the
		// same tokens (gate 2 scan 3 fixtures); explicit tabId overrides still win.
		tabId: over.tabId ?? `T${(over.windowId ?? "@1").slice(1)}`,
		label: "proj-a-abc123",
		project: "/proj/a",
		role: "pm",
		createdAt: "t",
		...over,
	};
}

test("resolveRouteTarget: 项目路径精确 > label 精确 > label 唯一前缀", () => {
	const live = new Set(["T1", "T2"]);
	const records = [rec(), rec({ windowId: "@2", label: "proj-b-def456", project: "/proj/b" })];
	assert.equal(resolveRouteTarget(records, "/proj/a/", live).ok, true, "trailing slash normalized");
	assert.equal(resolveRouteTarget(records, "proj-b-def456", live).ok, true);
	assert.equal(resolveRouteTarget(records, "proj-b", live).ok, true, "unique prefix");
	const r = resolveRouteTarget(records, "proj-b", live);
	assert.ok(r.ok && r.record.label === "proj-b-def456");
});

test("resolveRouteTarget: 0 命中报错并列已知项目（解析器不供给，供给在 runRoute 层）", () => {
	const r = resolveRouteTarget([rec()], "/proj/zzz", new Set(["T1"]));
	assert.equal(r.ok, false);
	assert.ok(!r.ok && /known projects/.test(r.error) && r.error.includes("/proj/a"));
});

test("resolveRouteTarget: 死窗记录不算命中", () => {
	const r = resolveRouteTarget([rec({ windowId: "@gone" })], "/proj/a", new Set());
	assert.equal(r.ok, false);
});

test("resolveRouteTarget: 多 tab 同项目 → 歧义报错列出候选 label", () => {
	const live = new Set(["T1", "T2"]);
	const r = resolveRouteTarget([rec(), rec({ windowId: "@2", label: "proj-b-other" })], "/proj/a", live);
	assert.equal(r.ok, false);
	assert.ok(!r.ok && r.error.includes("proj-a-abc123"));
});

/* 3) runRoute 全流程 --------------------------------------------------- */

/* 三缺陷单（2026-11-21 真机实证）-------------------------------------- */

test("三缺陷①（窗 id 退役单 2026-12-01）：T 号直达绕过角色过滤；窗 id 形态 fail-closed 拒绝带真身份", () => {
	const live = new Set(["T2", "T9"]);
	const records = [
		rec({ windowId: "@0", label: "pi", project: "/opt/workspace/steward", tabId: "T2" }),
		rec({ windowId: "@79", label: "pi", project: "/proj/x", role: "worker", sessionId: "x-1", sessionFile: "/s/x.jsonl", tabId: "T9" }),
	];
	// T 号直达（显式指向，worker 也直达——逃生门语义保留）
	for (const tid of ["T2", "T9"]) {
		const r = resolveRouteTarget(records, tid, live);
		assert.ok(r.ok, tid);
		assert.ok(r.ok && records.find((rec) => rec.tabId === tid) === r.record);
	}
	// 窗 id 形态退役 → fail-closed 拒绝（真身份回执：T 号 + label）
	const at = resolveRouteTarget(records, "@79", live);
	assert.equal(at.ok, false);
	assert.match(at.ok ? "" : at.error, /retired/);
	assert.match(at.ok ? "" : at.error, /T9/, "真身份回执带 T 号");
	const pct = resolveRouteTarget(records, "%2", live);
	assert.equal(pct.ok, false);
	assert.match(pct.ok ? "" : pct.error, /retired/);
});

test("三缺陷② 活窗在但角色不合格：runRoute 如实报错含引导，不落 auto-provision（方案甲：路径寻址改为 PM引导）", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pps-route-roleblock-"));
	try {
		let provisionCalled = 0;
		const deps = {
			tmux: fakeTmux(["@1"]),
			registry: { load: () => [
				rec({ windowId: "@self", label: "steward", project: "/steward" }),
				rec({ windowId: "@1", label: "pi", project: "/opt/workspace/steward", role: "worker", sessionId: "w-1", sessionFile: "/s/w.jsonl" }),
			] },
			mailboxDir: dir,
			self: { label: "other", project: "/proj/other", sessionId: "o-1", file: "/s/o.jsonl", windowId: "@9" },
			appendRouteEntry: () => {},
			now: () => new Date("2026-11-21T10:00:00.000Z"),
			existsDir: () => true,
			listSessionsFn: async () => [],
			provision: async () => {
				provisionCalled++;
				return { ok: true, message: "should not be called", windowId: "@new" };
			},
		};
		const out = await runRoute(deps as never, { target: "/opt/workspace/steward", message: "hi" });
		assert.equal(out.ok, false);
		assert.match(out.message, /live tab exists/);
		// 方案甲（2026-11-24 拍板）：路径寻址命中非 PM → PM专用引导（role:"pm"
		// 建管家 / 直寻逃生门）；窗 id 退役单后引导走 tab id 直寻。
		assert.match(out.message, /\/role pm/);
		assert.match(out.message, /tab id or label/);
		assert.equal(provisionCalled, 0, "不落供给");
		assert.equal(readdirSync(dir).filter((f) => f.startsWith("dl-")).length, 0, "不投递");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("三缺陷③ 同 label 两窗：歧义报错列 project + tab id，引导直达", () => {
	const live = new Set(["T1", "T79"]);
	const records = [
		rec({ windowId: "@0", label: "pi", project: "/opt/workspace/steward", tabId: "T1" }),
		rec({ windowId: "@79", label: "pi", project: "/proj/x", tabId: "T79" }),
	];
	const r = resolveRouteTarget(records, "pi", live);
	assert.equal(r.ok, false);
	assert.match(r.error, /ambiguous label pi/);
	assert.match(r.error, /T1.*\/opt\/workspace\/steward/s);
	assert.match(r.error, /T79.*\/proj\/x/s);
	assert.match(r.error, /route by tab id/);
});

function fakeTmux(extraWindows: string[] = []) {
	const calls: string[] = [];
	const extras = extraWindows.map((w, i) => ({
		windowId: w, paneId: `%10${i}`, index: 10 + i, name: w, dead: false, active: false,
		currentCommand: "pi", currentPath: "/extra",
	}));
	return {
		calls,
		listWindows: async () => [
			{ windowId: "@self", paneId: "%1", index: 0, name: "steward", dead: false, active: true, currentCommand: "pi", currentPath: "/steward" },
			{ windowId: "@tgt", paneId: "%2", index: 1, name: "proj-a-abc123", dead: false, active: false, currentCommand: "pi", currentPath: "/proj/a" },
			{ windowId: "@third", paneId: "%3", index: 2, name: "third", dead: false, active: false, currentCommand: "pi", currentPath: "/third" },
			...extras,
		],
		focusTab: async (windowId: string) => {
			calls.push(`focus:${windowId}`);
			return true;
		},
	};
}

function setup(dir: string, overrides: Record<string, TabRecord> = {}, extraWindows: string[] = []) {
	const tmux = fakeTmux(extraWindows);
	const appended: EntryLike[] = [];
	const registry = {
		load: () => [
			rec({ windowId: "@self", label: "steward", project: "/steward" }),
			rec({ windowId: "@tgt", label: "proj-a-abc123", project: "/proj/a", sessionId: "a-1", sessionFile: "/s/a.jsonl" }),
			...Object.values(overrides),
		],
	};
	const deps = {
		tmux,
		registry: registry as unknown as RouteDeps["registry"],
		mailboxDir: dir,
		self: { label: "steward", project: "/steward", sessionId: "steward-1", file: "/s/steward.jsonl", windowId: "@self" },
		appendRouteEntry: (type: string, data?: unknown) => {
			appended.push({ type: "custom", customType: type, data });
		},
		now: () => new Date("2026-11-15T10:00:00.000Z"),
	};
	return { tmux, appended, deps };
}

test("runRoute: verbatim 下行 + 入站标记 + 面包屑 源/经/达 + 焦点单跳直达", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pps-route-run-"));
	try {
		const { tmux, appended, deps } = setup(dir);
		const msg = "帮我看看 pps 的看板为什么 ⚑1";
		const out = await runRoute(deps, { target: "/proj/a", message: msg });

		assert.equal(out.ok, true);
		// 完成判据 3：焦点切换恰好一次、直达目标窗——不经过 self/third 任何窗口
		assert.deepEqual(tmux.calls, ["focus:@tgt"]);

		// 完成判据 2：入站标记机械拼装、原话 verbatim 原样在下行正文里（可 grep）
		const files = readdirSync(dir).filter((f) => f.startsWith("dl-"));
		assert.equal(files.length, 1, "exactly one downlink");
		const mail = JSON.parse(readFileSync(join(dir, files[0]), "utf8"));
		assert.equal(mail.targetSessionId, "a-1");
		assert.equal(mail.task, undefined, "not a task book — routing, not dispatch");
		assert.ok(mail.text.startsWith("[routed-in·2026-11-15T10:00:00.000Z·steward]"), "marker line first");
		assert.ok(isRouteInMarker(mail.text));
		assert.ok(mail.text.endsWith(msg), "user's words verbatim, nothing appended");

		// 完成判据 1：路由链面包屑 源/经/达 写入路由发起方会话，可逆向解析
		assert.equal(appended.length, 1);
		assert.equal(appended[0].customType, BREADCRUMB_ROUTE);
		const marker = appended[0].data as RouteMarker;
		assert.deepEqual(marker.source, { cwd: "/steward", sessionId: "steward-1", file: "/s/steward.jsonl" });
		assert.deepEqual(marker.target, { cwd: "/proj/a", sessionId: "a-1", file: "/s/a.jsonl" });
		// 在目标侧视角：resolveRouteBack(目标会话条目) 应解析回 steward
		const targetEntries = [entry(marker)];
		assert.deepEqual(resolveRouteBack(targetEntries, { sessionId: "a-1" }), { cwd: "/steward", sessionId: "steward-1", file: "/s/steward.jsonl" });

		// 边落账：route 事件（显式 project=发起方 slug）+ downlink 事件（writeDownlink
		// 双写，落进程 cwd slug）——扫全部 slug 合并断言，机械、origin 侧
		const eventsRoot = join(STATE_ROOT, "events");
		const allTypes = readdirSync(eventsRoot)
			.flatMap((slug) => readFileSync(join(eventsRoot, slug, "events.jsonl"), "utf8").split("\n"))
			.filter((l) => l.trim())
			.map((l) => (JSON.parse(l) as { type: string }).type);
		assert.ok(allTypes.includes("route"), "route edge recorded");
		assert.ok(allTypes.includes("downlink"), "downlink double-written");
		assert.ok(out.message.includes("verbatim"), "report states verbatim delivery");
		assert.ok(out.message.includes("single hop"));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("runRoute: 机械错误路径——自指/无活会话/歧义前缀；空信封在工具层被拒（指引 go）", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pps-route-err-"));
	try {
		const { deps } = setup(dir, {
			b: rec({ windowId: "@b1", label: "proj-a-xyz", project: "/proj/a", sessionId: "a-2" }),
			c: rec({ windowId: "@b2", label: "proj-a-uvw", project: "/proj/a", sessionId: "a-3" }),
		}, ["@b1", "@b2"]);
		// 空信封：route 工具层硬拒（两工具方案）——纯切现场请用 go。机械层由
			// emptyEnvelopeError 提供文案，role-single-pm.test.ts 另测。
			const { emptyEnvelopeError } = await import("../tools/route.ts");
			assert.match(emptyEnvelopeError(), /\bgo\b/);
		// 歧义：两 tab 同项目（带信封同理）
		const amb = await runRoute(deps, { target: "/proj/a", message: "hi" });
		assert.equal(amb.ok, false);
		assert.ok(amb.message.includes("ambiguous"));
		// 自指：目标是当前窗口
		const selfLoop = await runRoute(deps, { target: "/steward", message: "hi" });
		assert.equal(selfLoop.ok, false);
		assert.ok(selfLoop.message.includes("already talking"));
		// 无活会话且无供给通道（deps 未注入 provision）→ 显式报错不静默
		const none = await runRoute(deps, { target: "/proj/none", message: "hi" });
		assert.equal(none.ok, false);
		assert.ok(none.message.includes("auto-provision"));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

/* P1 1.3 自动供给 ------------------------------------------------------- */

test("planAutoProvision: 目录不存在 → 显式报错（不留下半个会话）", async () => {
	const out = await planAutoProvision({ existsDir: () => false }, [], "/proj/ghost", new Set());
	assert.equal(out.ok, false);
	assert.ok(!out.ok && /does not exist or is not a directory/.test(out.error));
});

test("planAutoProvision: 角色单字段化——合格复活只认 registry 角色现势；无合格者 → 全新 spawn", async () => {
	// registry 死记录 role=pm（合格候选）；列出的无归属会话缺省 worker（无启发式）
	// → 不再作为管家复活，adopt 死记录文件
	const out = await planAutoProvision(
		{
			existsDir: () => true,
			listSessionsFn: async () => [
				{ file: "/s/old.jsonl", modified: "2026-11-14T00:00:00.000Z" },
				{ file: "/s/new.jsonl", modified: "2026-11-15T00:00:00.000Z" },
			],
		},
		[rec({ windowId: "@dead", sessionFile: "/s/dead.jsonl" })],
		"/proj/a",
		new Set(), // @dead 不在活窗集 → 死
	);
	assert.ok(out.ok && out.plan.mode === "adopt" && out.plan.adoptFile === "/s/dead.jsonl", "唯一合格候选 = registry 角色 pm 的死记录");
	// 无任何 role=pm 记录 → 全新 spawn（无行历史会话缺省 worker，不复活为管家）
	const fresh = await planAutoProvision(
		{ existsDir: () => true, listSessionsFn: async () => [{ file: "/s/new.jsonl", modified: "2026-11-15T00:00:00.000Z" }] },
		[],
		"/proj/new",
		new Set(),
	);
	assert.ok(fresh.ok && fresh.plan.mode === "spawn");
	// 项目从未有过会话 → spawn
	const empty = await planAutoProvision(
		{ existsDir: () => true, listSessionsFn: async () => [] },
		[],
		"/proj/new2",
		new Set(),
	);
	assert.ok(empty.ok && empty.plan.mode === "spawn");
});

test("1.3 无活会话：route 自动 spawn 新会话，原话 verbatim 送达，无任务书", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pps-route-spawn-"));
	try {
		const tmux = fakeTmux();
		const appended: EntryLike[] = [];
		const provisions: { mode: string; targetCwd: string; adoptFile?: string }[] = [];
		const deps = {
			tmux,
			registry: { load: () => [rec({ windowId: "@self", label: "steward", project: "/steward" })] },
			mailboxDir: dir,
			self: { label: "steward", project: "/steward", sessionId: "steward-1", file: "/s/steward.jsonl", windowId: "@self" },
			appendRouteEntry: (type: string, data?: unknown) => {
				appended.push({ type: "custom", customType: type, data });
			},
			now: () => new Date("2026-11-15T11:00:00.000Z"),
			existsDir: (p: string) => p === "/proj/fresh",
			listSessionsFn: async () => [],
			provision: async (pp: { mode: string; targetCwd: string; adoptFile?: string }) => {
				provisions.push(pp);
				return { ok: true, message: "spawned", windowId: "@new", label: "proj-fresh-x1", sessionId: "fresh-1", sessionFile: "/s/fresh.jsonl" };
			},
		};
		const msg = "这个项目接下来怎么推进？";
		const out = await runRoute(deps as never, { target: "/proj/fresh", message: msg });

		assert.equal(out.ok, true);
		// 供给计划：全新 spawn（无历史会话）、无任务书形态由 provision 计划表达
		assert.deepEqual(provisions, [{ mode: "spawn", targetCwd: "/proj/fresh" }]);
		// 原话 verbatim 送达新会话（寻址 fresh-1），带入站标记
		const files = readdirSync(dir).filter((f) => f.startsWith("dl-"));
		assert.equal(files.length, 1);
		const mail = JSON.parse(readFileSync(join(dir, files[0]), "utf8"));
		assert.equal(mail.targetSessionId, "fresh-1");
		assert.ok(mail.text.endsWith(msg), "verbatim delivered to the new session");
		assert.ok(mail.text.startsWith("[routed-in·2026-11-15T11:00:00.000Z·steward]"));
		// 路由链面包屑与焦点单跳照旧（供给路径不豁免）
		assert.equal(appended.length, 1);
		assert.deepEqual(tmux.calls, ["focus:@new"]);
		assert.ok(out.message.includes("auto-provisioned") && out.message.includes("no task book"));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("1.3 失活复活：route 走 adopt 唯一死记录的最新会话，历史连续", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pps-route-adopt-"));
	try {
		const tmux = fakeTmux();
		const provisions: { mode: string; adoptFile?: string }[] = [];
		const deps = {
			tmux,
			// @dead 是失活记录（不在 fakeTmux 活窗列表），带 sessionFile
			registry: {
				load: () => [
					rec({ windowId: "@self", label: "steward", project: "/steward" }),
					rec({ windowId: "@dead", label: "proj-a-abc123", project: "/proj/a", sessionId: "a-old", sessionFile: "/s/a-old.jsonl" }),
				],
			},
			mailboxDir: dir,
			// adopt 复活路径：供给产物 sessionId 与失活行真身一致（行可锦定），
			// 真身校验按行读通过。
			registryRowOf: (windowId: string) =>
				({ windowId: "@revived", label: "proj-a-abc123", sessionId: "a-old", sessionFile: "/s/a-old.jsonl" }),
			self: { label: "steward", project: "/steward", sessionId: "steward-1", file: "/s/steward.jsonl", windowId: "@self" },
			now: () => new Date("2026-11-15T12:00:00.000Z"),
			existsDir: () => true,
			listSessionsFn: async () => [{ file: "/s/a-old.jsonl", modified: "2026-11-10T00:00:00.000Z" }],
			provision: async (pp: { mode: string; targetCwd: string; adoptFile?: string }) => {
				provisions.push(pp);
				// adopt 复活：同一会话文件（记忆连续），新窗
				return { ok: true, message: "adopted", windowId: "@revived", label: "proj-a-abc123", sessionId: "a-old", sessionFile: pp.adoptFile };
			},
		};
		const out = await runRoute(deps as never, { target: "/proj/a", message: "接着上次的聊" });

		assert.equal(out.ok, true);
		// 走 adopt 且复活的是项目最新会话文件（记忆连续硬要求）
		assert.deepEqual(provisions, [{ mode: "adopt", targetCwd: "/proj/a", adoptFile: "/s/a-old.jsonl" }]);
		// 原话寻址到复活的旧会话 id
		const files = readdirSync(dir).filter((f) => f.startsWith("dl-"));
		const mail = JSON.parse(readFileSync(join(dir, files[0]), "utf8"));
		assert.equal(mail.targetSessionId, "a-old");
		// 焦点单跳直达复活窗
		assert.deepEqual(tmux.calls, ["focus:@revived"]);
		assert.ok(out.message.includes("adopted latest session, memory preserved"));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("1.3 供给失败：显式报错（含供给方式与路径），不静默不路由", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pps-route-fail-"));
	try {
		const tmux = fakeTmux();
		const deps = {
			tmux,
			registry: { load: () => [rec({ windowId: "@self", label: "steward", project: "/steward" })] },
			mailboxDir: dir,
			self: { label: "steward", project: "/steward", sessionId: "steward-1", windowId: "@self" },
			existsDir: () => true,
			listSessionsFn: async () => [],
			provision: async () => ({ ok: false, message: "tmux spawn failed: no server" }),
		};
		const out = await runRoute(deps as never, { target: "/proj/fresh", message: "hi" });
		assert.equal(out.ok, false);
		assert.ok(out.message.includes("auto-provision failed"));
		assert.ok(out.message.includes("spawn") && out.message.includes("/proj/fresh"));
		// 失败 = 无下行、无焦点切换（不留下半个会话的对外痕迹）
		const files = readdirSync(dir).filter((f) => f.startsWith("dl-"));
		assert.equal(files.length, 0);
		assert.deepEqual(tmux.calls, []);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
