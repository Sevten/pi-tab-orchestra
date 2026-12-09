/**
 * fresh-role 单（2026-11-19）：route role:"pm" 强制新建角色。
 *
 * 锁四件事：
 * 1. role:"pm" + 活窗冲突 → 同动作降为工人（roleExplicit:"worker"）+ 全新 clean
 *    spawn + roleExplicit:"pm" 写点 + role-set 事件留痕（tab_spawn role:"pm" 同序）；
 * 2. role:"pm" + 无活窗但有可复活候选 → 自动供给拒绝 adopt，强制 spawn；
 * 3. 降为工人失败 → 如实报错中止，不供给（不留两会话）；
 * 4. 不传 role → 现行为完全不变（活窗直达；自动供给仍 adopt）。
 */
import "./setup-guard.ts";
import assert from "node:assert/strict";
import { test, after } from "node:test";
import { mkdtempSync, rmSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { planAutoProvision, runRoute, routeRoleError, type RouteDeps } from "../tools/route.ts";
import type { TabRecord } from "../domain/registry.ts";
import type { EntryLike } from "../core/breadcrumbs.ts";

const STATE_ROOT = mkdtempSync(join(tmpdir(), "pps-fresh-role-"));
process.env.PI_PPS_TEST = "1";
process.env.PI_TAB_ORCHESTRA_STATE_ROOT = STATE_ROOT;
after(() => rmSync(STATE_ROOT, { recursive: true, force: true }));

const rec = (over: Partial<TabRecord> = {}): TabRecord => ({
	windowId: "@1",
	label: "proj-a-abc123",
	project: "/proj/a",
	createdAt: "t",
	...over,
	// tabId derived from the window token so alive identity sets can reuse the
	// same tokens (gate 2 scan 3 fixtures); explicit tabId overrides still win.
	tabId: over.tabId ?? `T${(over.windowId ?? "@1").slice(1)}`,
});

/** 带 reconcile/patch 的 fake registry（fresh-role 通路需要写点）。 */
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
		rec({ windowId: "@tgt", label: "proj-a-abc123", project: "/proj/a", sessionId: "a-1", sessionFile: "/s/a.jsonl", role: "pm" }),
	];
	const registry = fakeRegistry(registryRows);
	// role=pm 建管家路径：供给产物自身补进真身校验读点（fakeRegistry 无 @new 行——
	// 供给返回即视为已锦定的新真身行）。
	const provRow: Partial<TabRecord> = {
		windowId: "@new", label: "proj-a-fresh123", project: "/proj/a",
		sessionId: "new-1", sessionFile: "/s/new.jsonl",
	};
	if (opts.demotePatchFails) {
		const orig = registry.patch;
		registry.patch = (windowId: string, fields: Partial<TabRecord>) =>
			fields.role === "worker" ? undefined : orig(windowId, fields);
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
		// role=pm 建管家路径：供给后的新行由 fakeRegistry patch 落笔（真身校验按行读）。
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

test("fresh-role: role=pm 遇活管家 → 同动作降为工人 + 全新 spawn + roleExplicit=pm 写点与事件留痕", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pps-fresh-role-run-"));
	try {
		const { tmux, registry, deps, provisionCalls } = setup(dir);
		const out = await runRoute(deps, { target: "/proj/a", message: "重建角色", role: "pm" });

		assert.equal(out.ok, true, out.message);
		// 降为工人先于供给（同动作）：旧管家 roleExplicit:"worker"
		assert.deepEqual(registry.patches[0], { windowId: "@tgt", fields: { role: "worker" } });
		// 全新 spawn（拒绝 adopt，拒绝路由到旧行）
		assert.deepEqual(provisionCalls(), [{ mode: "spawn", targetCwd: "/proj/a" }]);
		// 新行 roleExplicit:"pm" 写点
		assert.deepEqual(registry.patches[1], { windowId: "@new", fields: { role: "pm" } });
		// 焦点直达新窗（不落旧行）
		assert.deepEqual(tmux.calls, ["focus:@new"]);
		// 信封下行到新会话
		const files = readdirSync(dir).filter((f) => f.startsWith("dl-"));
		assert.equal(files.length, 1);
		const mail = JSON.parse(readFileSync(join(dir, files[0]!), "utf8"));
		assert.equal(mail.targetSessionId, "new-1");
		assert.ok(mail.text.endsWith("重建角色"));
		// 报告含降为工人与建管家说明
		assert.ok(out.message.includes("Fresh PM role created"), out.message);
		assert.ok(out.message.includes("proj-a-abc123"), "demoted old role listed");
		// role-set 事件留痕
		const eventsRoot = join(STATE_ROOT, "events");
		const roleSets = readdirSync(eventsRoot)
			.flatMap((slug) => readFileSync(join(eventsRoot, slug, "events.jsonl"), "utf8").split("\n"))
			.filter((l) => l.trim())
			.map((l) => JSON.parse(l) as { type: string; subtype?: string; by?: string })
			.filter((e) => e.type === "system" && e.subtype === "role-set");
		assert.ok(roleSets.some((e) => e.by === "agent:route role=pm"), "route role-set event recorded");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("fresh-role: role=pm 无活窗但有可复活候选 → 自动供给拒绝 adopt，强制 spawn", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pps-fresh-role-nolive-"));
	try {
		const { deps, provisionCalls } = setup(dir, { records: [rec({ windowId: "@self", label: "steward", project: "/steward" })] });
		const out = await runRoute(deps, { target: "/proj/a", message: "新建角色", role: "pm" });
		assert.equal(out.ok, true, out.message);
		assert.deepEqual(provisionCalls(), [{ mode: "spawn", targetCwd: "/proj/a" }]);
		assert.ok(out.message.includes("Fresh PM role created"), out.message);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("fresh-role: 降为工人失败 → 如实报错中止，不供给（不留两会话）", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pps-fresh-role-demote-fail-"));
	try {
		const { deps, provisionCalls } = setup(dir, { demotePatchFails: true });
		const out = await runRoute(deps, { target: "/proj/a", message: "重建角色", role: "pm" });
		assert.equal(out.ok, false);
		assert.ok(out.message.includes("could not demote"), out.message);
		assert.equal(provisionCalls().length, 0, "no provision after demote failure");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("fresh-role: 不传 role → 现行为不变（活窗直达，不触发降为工人/建管家）", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pps-fresh-role-compat-"));
	try {
		const { tmux, registry, deps, provisionCalls } = setup(dir);
		const out = await runRoute(deps, { target: "/proj/a", message: "普通路由" });
		assert.equal(out.ok, true);
		assert.deepEqual(tmux.calls, ["focus:@tgt"]);
		assert.equal(provisionCalls().length, 0);
		assert.equal(registry.patches.length, 0, "no role patches without role param");
		assert.ok(!out.message.includes("Fresh PM role"));
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("fresh-role: planAutoProvision forceSpawn 跳过 adopt 即便有合格候选（阶段一：role=pm 记录才合格）", async () => {
	const deps = {
		existsDir: () => true,
		listSessionsFn: async () => [{ file: "/s/clean.jsonl", modified: "2026-11-18T00:00:00.000Z" }],
	};
	const r1 = await planAutoProvision(deps, [rec({ windowId: "@dead", project: "/proj/a", sessionFile: "/s/clean.jsonl", role: "pm" })], "/proj/a", new Set());
	assert.ok(r1.ok && r1.plan.mode === "adopt", "role=pm 死记录 = 合格候选");
	const r2 = await planAutoProvision(deps, [], "/proj/a", new Set(), { forceSpawn: true });
	assert.ok(r2.ok && r2.plan.mode === "spawn" && r2.plan.targetCwd === "/proj/a");
});

test("fresh-role: routeRoleError 校验（只有 pm；不传 = 现行为）", () => {
	assert.equal(routeRoleError(undefined), undefined);
	assert.equal(routeRoleError(""), undefined);
	assert.equal(routeRoleError("PM"), undefined, "case-insensitive pm accepted");
	assert.ok(routeRoleError("worker")?.includes('only accepts "pm"'));
	assert.ok(routeRoleError("freshRole")?.includes('only accepts "pm"'));
});
