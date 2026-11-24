/**
 * fresh-seat 单（2026-11-19）：route seat:"pm" 强制新建席位。
 *
 * 锁四件事：
 * 1. seat:"pm" + 活席冲突 → 同动作降席（seatExplicit:"worker"）+ 全新 clean
 *    spawn + seatExplicit:"pm" 写点 + seat-set 事件留痕（tab_spawn seat:"pm" 同序）；
 * 2. seat:"pm" + 无活席但有可复活候选 → 自动供给拒绝 adopt，强制 spawn；
 * 3. 降席失败 → 如实报错中止，不供给（不留两席）；
 * 4. 不传 seat → 现行为完全不变（活席直达；自动供给仍 adopt）。
 */
import assert from "node:assert/strict";
import { test, after } from "node:test";
import { mkdtempSync, rmSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { planAutoProvision, runRoute, routeSeatError, type RouteDeps } from "../tools/route.ts";
import type { TabRecord } from "../domain/ownership.ts";
import type { EntryLike } from "../core/breadcrumbs.ts";

const STATE_ROOT = mkdtempSync(join(tmpdir(), "pps-fresh-seat-"));
process.env.PI_PPS_TEST = "1";
process.env.PI_TAB_ORCHESTRA_STATE_ROOT = STATE_ROOT;
after(() => rmSync(STATE_ROOT, { recursive: true, force: true }));

const rec = (over: Partial<TabRecord> = {}): TabRecord => ({
	windowId: "@1",
	label: "proj-a-abc123",
	project: "/proj/a",
	createdAt: "t",
	...over,
});

/** 带 reconcile/patch 的 fake registry（fresh-seat 通路需要写点）。 */
function fakeRegistry(records: TabRecord[]) {
	const patches: { windowId: string; fields: Partial<TabRecord> }[] = [];
	return {
		patches,
		load: () => records,
		reconcile: (_alive: unknown[]) => records,
		patch(windowId: string, fields: Partial<TabRecord>) {
			patches.push({ windowId, fields });
			const r = records.find((x) => x.windowId === windowId);
			return r ? { ...r, ...fields, windowId } : undefined;
		},
	};
}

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
			...extras,
		],
		focusTab: async (windowId: string) => {
			calls.push(`focus:${windowId}`);
			return true;
		},
	};
}

interface SetupOpts {
	records?: TabRecord[];
	extraWindows?: string[];
	demotePatchFails?: boolean;
}

function setup(dir: string, opts: SetupOpts = {}) {
	const tmux = fakeTmux(opts.extraWindows);
	const registryRows = opts.records ?? [
		rec({ windowId: "@self", label: "steward", project: "/steward" }),
		rec({ windowId: "@tgt", label: "proj-a-abc123", project: "/proj/a", sessionId: "a-1", sessionFile: "/s/a.jsonl", seat: "pm" }),
	];
	const registry = fakeRegistry(registryRows);
	// seat=pm 建席路径：供给产物自身补进真身校验读点（fakeRegistry 无 @new 行——
	// 供给返回即视为已锦定的新真身行）。
	const provRow: Partial<TabRecord> = {
		windowId: "@new", label: "proj-a-fresh123", project: "/proj/a",
		sessionId: "new-1", sessionFile: "/s/new.jsonl",
	};
	if (opts.demotePatchFails) {
		const orig = registry.patch;
		registry.patch = (windowId: string, fields: Partial<TabRecord>) =>
			fields.seat === "worker" ? undefined : orig(windowId, fields);
	}
	let provisionCalls: { mode: string; targetCwd: string; adoptFile?: string }[] = [];
	const provision = async (plan: { mode: "spawn" | "adopt"; targetCwd: string; adoptFile?: string }) => {
		provisionCalls.push(plan);
		return { ok: true, message: "spawned", windowId: "@new", label: "proj-a-fresh123", sessionId: "new-1", sessionFile: "/s/new.jsonl" };
	};
	const deps: RouteDeps = {
		tmux,
		registry,
		mailboxDir: dir,
		// seat=pm 建席路径：供给后的新行由 fakeRegistry patch 落笔（真身校验按行读）。
		registryRowOf: (windowId: string) =>
			([...registryRows, provRow as TabRecord].find((r) => r.windowId === windowId)) as never,
		self: { label: "steward", project: "/steward", sessionId: "steward-1", file: "/s/steward.jsonl", windowId: "@self" },
		appendRouteEntry: (_type: string, _data?: unknown) => undefined,
		now: () => new Date("2026-11-19T10:00:00.000Z"),
		provision,
		existsDir: (p: string) => p === "/proj/a" || p === "/steward",
		listSessionsFn: async () => [{ file: "/s/old.jsonl", modified: "2026-11-18T00:00:00.000Z" }],
	};
	return { tmux, registry, deps, provisionCalls: () => provisionCalls };
}

test("fresh-seat: seat=pm 遇活正席 → 同动作降席 + 全新 spawn + seatExplicit=pm 写点与事件留痕", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pps-fresh-seat-run-"));
	try {
		const { tmux, registry, deps, provisionCalls } = setup(dir);
		const out = await runRoute(deps, { target: "/proj/a", message: "重建席位", seat: "pm" });

		assert.equal(out.ok, true, out.message);
		// 降席先于供给（同动作）：旧正席 seatExplicit:"worker"
		assert.deepEqual(registry.patches[0], { windowId: "@tgt", fields: { seat: "worker" } });
		// 全新 spawn（拒绝 adopt，拒绝路由到旧席）
		assert.deepEqual(provisionCalls(), [{ mode: "spawn", targetCwd: "/proj/a" }]);
		// 新席 seatExplicit:"pm" 写点
		assert.deepEqual(registry.patches[1], { windowId: "@new", fields: { seat: "pm" } });
		// 焦点直达新窗（不落旧席）
		assert.deepEqual(tmux.calls, ["focus:@new"]);
		// 信封下行到新会话
		const files = readdirSync(dir).filter((f) => f.startsWith("dl-"));
		assert.equal(files.length, 1);
		const mail = JSON.parse(readFileSync(join(dir, files[0]!), "utf8"));
		assert.equal(mail.targetSessionId, "new-1");
		assert.ok(mail.text.endsWith("重建席位"));
		// 报告含降席与建席说明
		assert.ok(out.message.includes("Fresh PM seat created"), out.message);
		assert.ok(out.message.includes("proj-a-abc123"), "demoted old seat listed");
		// seat-set 事件留痕
		const eventsRoot = join(STATE_ROOT, "events");
		const seatSets = readdirSync(eventsRoot)
			.flatMap((slug) => readFileSync(join(eventsRoot, slug, "events.jsonl"), "utf8").split("\n"))
			.filter((l) => l.trim())
			.map((l) => JSON.parse(l) as { type: string; subtype?: string; by?: string })
			.filter((e) => e.type === "system" && e.subtype === "seat-set");
		assert.ok(seatSets.some((e) => e.by === "agent:route seat=pm"), "route seat-set event recorded");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("fresh-seat: seat=pm 无活席但有可复活候选 → 自动供给拒绝 adopt，强制 spawn", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pps-fresh-seat-nolive-"));
	try {
		const { deps, provisionCalls } = setup(dir, { records: [rec({ windowId: "@self", label: "steward", project: "/steward" })] });
		const out = await runRoute(deps, { target: "/proj/a", message: "新建席位", seat: "pm" });
		assert.equal(out.ok, true, out.message);
		assert.deepEqual(provisionCalls(), [{ mode: "spawn", targetCwd: "/proj/a" }]);
		assert.ok(out.message.includes("Fresh PM seat created"), out.message);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("fresh-seat: 降席失败 → 如实报错中止，不供给（不留两席）", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pps-fresh-seat-demote-fail-"));
	try {
		const { deps, provisionCalls } = setup(dir, { demotePatchFails: true });
		const out = await runRoute(deps, { target: "/proj/a", message: "重建席位", seat: "pm" });
		assert.equal(out.ok, false);
		assert.ok(out.message.includes("could not demote"), out.message);
		assert.equal(provisionCalls().length, 0, "no provision after demote failure");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("fresh-seat: 不传 seat → 现行为不变（活席直达，不触发降席/建席）", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pps-fresh-seat-compat-"));
	try {
		const { tmux, registry, deps, provisionCalls } = setup(dir);
		const out = await runRoute(deps, { target: "/proj/a", message: "普通路由" });
		assert.equal(out.ok, true);
		assert.deepEqual(tmux.calls, ["focus:@tgt"]);
		assert.equal(provisionCalls().length, 0);
		assert.equal(registry.patches.length, 0, "no seat patches without seat param");
		assert.ok(!out.message.includes("Fresh PM seat"));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("fresh-seat: planAutoProvision forceSpawn 跳过 adopt 即便有合格候选（阶段一：seat=pm 记录才合格）", async () => {
	const deps = {
		existsDir: () => true,
		listSessionsFn: async () => [{ file: "/s/clean.jsonl", modified: "2026-11-18T00:00:00.000Z" }],
	};
	const r1 = await planAutoProvision(deps, [rec({ windowId: "@dead", project: "/proj/a", sessionFile: "/s/clean.jsonl", seat: "pm" })], "/proj/a", new Set());
	assert.ok(r1.ok && r1.plan.mode === "adopt", "seat=pm 死记录 = 合格候选");
	const r2 = await planAutoProvision(deps, [], "/proj/a", new Set(), { forceSpawn: true });
	assert.ok(r2.ok && r2.plan.mode === "spawn" && r2.plan.targetCwd === "/proj/a");
});

test("fresh-seat: routeSeatError 校验（只有 pm；不传 = 现行为）", () => {
	assert.equal(routeSeatError(undefined), undefined);
	assert.equal(routeSeatError(""), undefined);
	assert.equal(routeSeatError("PM"), undefined, "case-insensitive pm accepted");
	assert.ok(routeSeatError("worker")?.includes('only accepts "pm"'));
	assert.ok(routeSeatError("freshSeat")?.includes('only accepts "pm"'));
});
