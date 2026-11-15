/**
 * P1 1.2：`route` 原子命令（DESIGN-STEWARDS §3/§4/§13）。
 *
 * 锁三件事（完成判据）：
 * 1. 路由链 源/经/达 字段可逆向解析（"回刚才那个"的机械依据）
 * 2. 入站标记机械拼装且可 grep
 * 3. 管家间路由不产生经过第三方的焦点切换（单次 select-window 直达目标）
 * 另锁机械错误路径（无活会话/歧义/死窗/空话）与边落账（route 事件 + downlink）。
 */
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
import { resolveRouteTarget, runRoute } from "../tools/route.ts";
import type { TabRecord } from "../domain/ownership.ts";

const STATE_ROOT = mkdtempSync(join(tmpdir(), "pps-route-"));
process.env.PI_PROJECT_SWITCHER_STATE_ROOT = STATE_ROOT;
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
	return {
		windowId: "@1",
		label: "proj-a-abc123",
		project: "/proj/a",
		createdAt: "t",
		...over,
	};
}

test("resolveRouteTarget: 项目路径精确 > label 精确 > label 唯一前缀", () => {
	const live = new Set(["@1", "@2"]);
	const records = [rec(), rec({ windowId: "@2", label: "proj-b-def456", project: "/proj/b" })];
	assert.equal(resolveRouteTarget(records, "/proj/a/", live).ok, true, "trailing slash normalized");
	assert.equal(resolveRouteTarget(records, "proj-b-def456", live).ok, true);
	assert.equal(resolveRouteTarget(records, "proj-b", live).ok, true, "unique prefix");
	const r = resolveRouteTarget(records, "proj-b", live);
	assert.ok(r.ok && r.record.label === "proj-b-def456");
});

test("resolveRouteTarget: 0 命中报错并列已知项目（不猜、不自动 spawn）", () => {
	const r = resolveRouteTarget([rec()], "/proj/zzz", new Set(["@1"]));
	assert.equal(r.ok, false);
	assert.ok(!r.ok && /known projects/.test(r.error) && r.error.includes("/proj/a"));
	assert.ok(!r.ok && /1\.3/.test(r.error), "auto spawn/adopt explicitly deferred");
});

test("resolveRouteTarget: 死窗记录不算命中", () => {
	const r = resolveRouteTarget([rec({ windowId: "@gone" })], "/proj/a", new Set());
	assert.equal(r.ok, false);
});

test("resolveRouteTarget: 多 tab 同项目 → 歧义报错列出候选 label", () => {
	const live = new Set(["@1", "@2"]);
	const r = resolveRouteTarget([rec(), rec({ windowId: "@2", label: "proj-b-other" })], "/proj/a", live);
	assert.equal(r.ok, false);
	assert.ok(!r.ok && r.error.includes("proj-a-abc123"));
});

/* 3) runRoute 全流程 --------------------------------------------------- */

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
		registry,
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

test("runRoute: 机械错误路径——空话/自指/无活会话/歧义前缀", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pps-route-err-"));
	try {
		const { deps } = setup(dir, {
			b: rec({ windowId: "@b1", label: "proj-a-xyz", project: "/proj/a", sessionId: "a-2" }),
			c: rec({ windowId: "@b2", label: "proj-a-uvw", project: "/proj/a", sessionId: "a-3" }),
		}, ["@b1", "@b2"]);
		// 空 message：路由空话 = 派遣不是路由
		const empty = await runRoute(deps, { target: "/proj/a", message: "  " });
		assert.equal(empty.ok, false);
		assert.ok(empty.message.includes("verbatim"));
		// 歧义：两 tab 同项目
		const amb = await runRoute(deps, { target: "/proj/a", message: "hi" });
		assert.equal(amb.ok, false);
		assert.ok(amb.message.includes("ambiguous"));
		// 自指：目标是当前窗口
		const selfLoop = await runRoute(deps, { target: "/steward", message: "hi" });
		assert.equal(selfLoop.ok, false);
		assert.ok(selfLoop.message.includes("already talking"));
		// 无活会话
		const none = await runRoute(deps, { target: "/proj/none", message: "hi" });
		assert.equal(none.ok, false);
		assert.ok(none.message.includes("1.3"));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
