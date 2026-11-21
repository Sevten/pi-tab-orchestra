/**
 * P1 1.5：台账块 + 大管家镜头（DESIGN-STEWARDS §6/§10）。
 *
 * 锁五件事（完成判据）：
 * 1. 台账块 = 事件 fold 纯函数（同输入同输出）、N 上限与计数归档正确
 * 2. 四计数从事件 fold 正确产出（含 ⚑）
 * 3. 幽灵检测触发与恢复
 * 4. 跨 slug route 事件聚合
 * 5. 镜头 ≤20 行封顶；PM 镜头 project 过滤（renderBoard 复用）
 */
import assert from "node:assert/strict";
import { test, after } from "node:test";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
	buildStewardRollup,
	collectRouteEdges,
	foldRouteEdges,
	renderLedgerBlock,
	renderStewardLens,
	STEWARD_LENS_MAX_LINES,
	type ProjTabLite,
	type StewardEdge,
} from "../domain/steward-lens.ts";
import { renderBoard } from "../domain/board-core.ts";
import { buildStewardLensText, isStewardLens } from "../board/steward-card.ts";

const STATE_ROOT = mkdtempSync(join(tmpdir(), "pps-lens-"));
process.env.PI_PROJECT_SWITCHER_STATE_ROOT = STATE_ROOT;
const REG_OVERRIDE = join(STATE_ROOT, "tabs.json");
process.env.PI_PROJECT_SWITCHER_REGISTRY = REG_OVERRIDE;
after(() => rmSync(STATE_ROOT, { recursive: true, force: true }));

const routeEv = (over: Record<string, unknown>) => ({
	v: 1 as const,
	id: String(over.at ?? "t") + Math.random(),
	at: String(over.at ?? "2026-11-15T10:00:00.000Z"),
	type: "route" as const,
	...over,
});

/* 1) 台账块：纯函数 + N 上限 + 计数归档 -------------------------------- */

test("renderLedgerBlock: 纯函数——同输入同输出；近期 N 全显 + 更早按项目计数归档", () => {
	const edges: StewardEdge[] = Array.from({ length: 25 }, (_, i) => ({
		at: `2026-11-15T10:${String(i).padStart(2, "0")}:00.000Z`,
		from: "steward",
		to: `proj-${i}`,
		project: i < 20 ? "/proj/a" : "/proj/b",
	}));
	const a = renderLedgerBlock(edges);
	const b = renderLedgerBlock(edges);
	assert.equal(a, b, "deterministic");
	const lines = a.split("\n");
	assert.ok(lines[0].includes("近期路由边 20/25 条"));
	assert.equal(lines.length, 1 + 20 + 1, "header + 20 recent + 1 archive line");
	assert.ok(lines[lines.length - 1].includes("更早归档 5 条") && lines[lines.length - 1].includes("a×5"), "archive counts by project");
	// N 内不出现归档行；空输入零边
	assert.ok(!renderLedgerBlock([]).includes("归档"));
});

test("renderLedgerBlock: activeLabels 过滤——只全列涉及活席的边，陈旧边折叠为一行计数", () => {
	const edges: StewardEdge[] = [
		{ at: "2026-11-15T10:00:00.000Z", from: "steward", to: "old-a", project: "/proj/a" },
		{ at: "2026-11-15T10:01:00.000Z", from: "steward", to: "old-b", project: "/proj/b" },
		{ at: "2026-11-19T10:00:00.000Z", from: "steward", to: "live-1", project: "/proj/live" },
	];
	// 活席为空：无活席 → 头行零条 + 折叠计数，不逐条列出陈旧边
	const none = renderLedgerBlock(edges, { activeLabels: new Set() });
	assert.ok(none.includes("近期路由边 0 条"), "no live edges header");
	assert.ok(none.includes("另有历史路由边 3 条"), "stale collapse line");
	assert.ok(!none.includes("old-a"), "stale edge not listed");
	// 活席命中（to 端）：只全列该边
	const live = renderLedgerBlock(edges, { activeLabels: new Set(["live-1"]) });
	assert.ok(live.includes("live-1"), "live edge listed");
	assert.ok(!live.includes("old-a"), "stale edges still collapsed");
	assert.ok(live.includes("另有历史路由边 2 条"), "stale count excludes live");
	// from 端命中也算涉及活席；不传 activeLabels 维持旧行为
	assert.ok(renderLedgerBlock(edges, { activeLabels: new Set(["steward"]) }).includes("old-a"));
	assert.equal(renderLedgerBlock(edges), renderLedgerBlock(edges), "legacy behavior unchanged");
});

test("foldRouteEdges: 只取 route 事件、跨 slug 合并、at 稳定排序", () => {
	const events = [
		routeEv({ at: "2026-11-15T10:02:00.000Z", routeFrom: { label: "S" }, routeTo: { label: "B", cwd: "/b" }, project: "slug-x" }),
		{ v: 1 as const, id: "d1", at: "2026-11-15T10:00:00.000Z", type: "downlink" as const, tab: "S" },
		routeEv({ at: "2026-11-15T10:01:00.000Z", routeFrom: { label: "S" }, routeTo: { label: "A", cwd: "/a" }, project: "slug-y" }),
	];
	const edges = foldRouteEdges(events as never);
	assert.equal(edges.length, 2, "downlink not an edge");
	assert.deepEqual(edges.map((e) => e.to), ["A", "B"], "sorted by at regardless of source slug");
});

test("collectRouteEdges: 跨 slug 目录聚合（events/<slug>/events.jsonl 多目录）", () => {
	for (const slug of ["steward", "pps"]) {
		mkdirSync(join(STATE_ROOT, "events", slug), { recursive: true });
	}
	writeFileSync(
		join(STATE_ROOT, "events", "steward", "events.jsonl"),
		JSON.stringify(routeEv({ at: "2026-11-15T09:00:00.000Z", routeFrom: { label: "S" }, routeTo: { label: "X", cwd: "/x" } })) + "\n",
	);
	writeFileSync(
		join(STATE_ROOT, "events", "pps", "events.jsonl"),
		JSON.stringify(routeEv({ at: "2026-11-15T09:01:00.000Z", routeFrom: { label: "X" }, routeTo: { label: "Y", cwd: "/y" } })) + "\n",
	);
	const edges = collectRouteEdges(STATE_ROOT);
	assert.equal(edges.length, 2, "both slugs folded");
	assert.deepEqual(edges.map((e) => e.to), ["X", "Y"]);
});

/* 2) 四计数 ------------------------------------------------------------ */

function projTab(over: Partial<ProjTabLite> = {}): ProjTabLite {
	return {
		phase: "running",
		unacked: new Map(),
		readDeliveryIds: new Set(),
		...over,
	};
}

test("buildStewardRollup: 四计数——⚑=提问未答、待处置=回执+欠账、未读=未查看非提问", () => {
	const tabs = new Map<string, ProjTabLite>([
		[
			"s1",
			projTab({
				tab: "pps-1",
				unacked: new Map([
					["q1", { kind: "提问" }],
					["d1", { kind: "结论" }],
					["d2", { kind: "结论" }],
				]),
				readDeliveryIds: new Set(["d2"]),
			}),
		],
	]);
	const { rows } = buildStewardRollup({
		records: [{ label: "pps-1", project: "/pps", sessionId: "s1", windowId: "@1" }],
		aliveWindowIds: new Set(["@1"]),
		tabs,
		debts: [{ tab: "pps-1" }],
		edges: [{ at: "t", from: "S", to: "pps-1", project: "/pps" }],
	});
	assert.equal(rows.length, 1);
	const r = rows[0];
	assert.equal(r.flag, 1, "⚑ = unacked 提问");
	assert.equal(r.pending, 3, "待处置 = 2 非提问回执 + 1 欠账");
	assert.equal(r.unread, 1, "未读 = 非提问且未 read");
	assert.equal(r.mark, "●", "收到过路由边 = 对话席位");
	assert.equal(r.phase, "活跃");
});

test("buildStewardRollup: 无路由边只有派遣 → ■ 执行席位；死窗 → 空闲/失活相位", () => {
	const { rows } = buildStewardRollup({
		records: [
			{ label: "api-1", project: "/api", sessionId: "a1", windowId: "@dead" },
		],
		aliveWindowIds: new Set(),
		tabs: new Map([["a1", projTab({ tab: "api-1", phase: "exited" })]]),
		debts: [],
		edges: [],
	});
	assert.equal(rows[0].mark, "■");
	assert.ok(rows[0].phase === "空闲" || rows[0].phase === "失活");
});

/* 3) 幽灵检测触发与恢复 ------------------------------------------------ */

test("幽灵检测：registry 活记录无投影 → ⚠；投影补上 → 恢复", () => {
	const records = [{ label: "ghost-tab", project: "/g", sessionId: "g1", windowId: "@g" }];
	// 无投影 → 幽灵
	const before = buildStewardRollup({ records, aliveWindowIds: new Set(["@g"]), tabs: new Map(), debts: [], edges: [] });
	assert.equal(before.ghosts.includes("ghost-tab"), true);
	assert.equal(before.rows[0].ghost, true);
	// 投影出现 → 恢复
	const after = buildStewardRollup({
		records,
		aliveWindowIds: new Set(["@g"]),
		tabs: new Map([["g1", projTab({ tab: "ghost-tab" })]]),
		debts: [],
		edges: [],
	});
	assert.equal(after.ghosts.length, 0);
	assert.equal(after.rows[0].ghost, false);
});

/* 4) 镜头 ≤20 行封顶 ---------------------------------------------------- */

test("renderStewardLens: 行数封顶 ≤20——超预算先裁台账近期条数，再折叠项目行", () => {
	const rows = Array.from({ length: 15 }, (_, i) => ({
		project: `/p${i}`,
		phase: "活跃" as const,
		mark: "●" as const,
		tabs: 1,
		flag: 0,
		unread: 0,
		pending: 0,
		ghost: false,
	}));
	const edges: StewardEdge[] = Array.from({ length: 40 }, (_, i) => ({
		at: `2026-11-15T10:${String(i % 60).padStart(2, "0")}:${String(i).padStart(2, "0")}.000Z`,
		from: "S",
		to: `t${i}`,
		project: "/p0",
	}));
	const lens = renderStewardLens({ rows, ghosts: [] }, renderLedgerBlock(edges, { recentN: 40 }));
	const lines = lens.split("\n");
	assert.ok(lines.length <= STEWARD_LENS_MAX_LINES, `lens lines ${lines.length} <= 20`);
	assert.ok(lines[0].startsWith("[管家看板]"));
	// 折叠行说明剩余项目
	assert.ok(lines.some((l) => l.includes("另有")), "collapsed rows noted");
});

/* 5) PM 镜头：renderBoard project 过滤 --------------------------------- */

const mkRec = (label: string, project: string) => ({
	windowId: "@1",
	label,
	project,
	sessionFile: undefined,
	createdAt: "2026-11-15T10:00:00.000Z",
	status: "running" as const,
	turns: 3,
	lastAt: "2026-11-15T10:05:00.000Z",
	pending: [],
});

test("renderBoard: project 过滤只留本项（PM 镜头）；不传不过滤（origin 行为不变）", () => {
	const records = [mkRec("pps-1", "/pps"), mkRec("api-1", "/api")];
	const all = renderBoard(records as never, { now: "2026-11-15T10:06:00.000Z" });
	const filtered = renderBoard(records as never, { now: "2026-11-15T10:06:00.000Z", project: "/pps" });
	assert.ok(all.includes("pps-1") && all.includes("api-1"));
	assert.ok(filtered.includes("pps-1") && !filtered.includes("api-1"), "PM lens sees only its own project");
});

/* 6) 镜头判定 + 端到端文本 --------------------------------------------- */

test("isStewardLens: 无派遣身份且无 enter 指针 = 大管家镜头；派遣 tab / PM 会话不是", async () => {
	const none: EntryLike0[] = [];
	assert.equal(isStewardLens(none, {}), true, "origin without dispatch identity");
	// 身份单账本迁移（2026-11-22）：派遣身份经 registry 行表达（env 标记已退役）。
	const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const dir = mkdtempSync(join(tmpdir(), "pps-lens-"));
	const regFile = join(dir, "tabs.json");
	const { openRegistry } = await import("../domain/ownership.ts");
	openRegistry(regFile).upsert({
		windowId: "@1", label: "L", project: "/p", createdAt: "t",
		sessionFile: "/f-dispatched-s1.jsonl", originSessionId: "o-1",
	});
	const saved = process.env.PI_PROJECT_SWITCHER_REGISTRY;
	process.env.PI_PROJECT_SWITCHER_REGISTRY = regFile;
	try {
		const withRow = isStewardLens([], {}, "dispatched-s1");
		assert.equal(withRow, false, "dispatched session never steward lens");
	} finally {
		if (saved === undefined) delete process.env.PI_PROJECT_SWITCHER_REGISTRY;
		else process.env.PI_PROJECT_SWITCHER_REGISTRY = saved;
		rmSync(dir, { recursive: true, force: true });
	}
});
type EntryLike0 = { type: string; customType?: string; data?: unknown };

test("buildStewardLensText: 端到端——事件投影 + registry → 含计数行/项目行/台账块；幽灵行标注", () => {
	process.env.PI_PROJECT_SWITCHER_REGISTRY = join(STATE_ROOT, "tabs-e2e.json");
	writeFileSync(
		process.env.PI_PROJECT_SWITCHER_REGISTRY,
		JSON.stringify({ tabs: [{ windowId: "@g", label: "ghost-1", project: "/ghost-proj", sessionId: "gs1", createdAt: "t" }] }),
	);
	// ghost-1 无投影事件 → 幽灵
	const text = buildStewardLensText([], Date.now(), STATE_ROOT);
	assert.ok(text.startsWith("[管家看板]"));
	assert.ok(text.includes("ghost-proj"), "project row present");
	assert.ok(text.includes("⚠") || text.includes("异常"), "ghost flagged");
	assert.ok(text.includes("近期路由边"), "ledger block present");
});

test("buildStewardLensText: activeLabels=registry 活窗集——边涉及活窗全列，活窗空则折叠计数", () => {
	// STATE_ROOT events fixture 有两条边：S→X、X→Y（collectRouteEdges 测试写入）
	const writeReg = (labels: string[]) => {
		process.env.PI_PROJECT_SWITCHER_REGISTRY = join(STATE_ROOT, "tabs-active.json");
		writeFileSync(
			process.env.PI_PROJECT_SWITCHER_REGISTRY,
			JSON.stringify({ tabs: labels.map((label) => ({ windowId: "@1", label, project: "/p", sessionId: `s-${label}`, createdAt: "t" })) }),
		);
	};
	// 活窗空：无边全列，只留折叠计数行
	writeReg([]);
	const empty = buildStewardLensText([], Date.now(), STATE_ROOT);
	assert.ok(empty.includes("近期路由边 0 条"), "no live edges header");
	assert.ok(empty.includes("另有历史路由边 2 条"), "stale collapsed");
	assert.ok(!empty.includes("→ X"), "stale edge not listed");
	// 边涉及活窗 label（to=Y）：该边全列，另一条仍折叠
	writeReg(["Y"]);
	const live = buildStewardLensText([], Date.now(), STATE_ROOT);
	assert.ok(live.includes("→ Y"), "live edge listed");
	assert.ok(!live.includes("→ X"), "other edge still collapsed");
	assert.ok(live.includes("另有历史路由边 1 条"), "stale count excludes live");
	process.env.PI_PROJECT_SWITCHER_REGISTRY = REG_OVERRIDE;
});
