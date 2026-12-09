/**
 * ROLE-SINGLE-PM 拍板落地（2026-11-16，路径 A）三件套测试：
 * ① 角色唯一：派遣路径硬拒新管家角色（branch 不可覆盖）；route 多窗同项目只认管家。
 * ② route message 可选：纯切现场零下行 + 返回显式声明。
 * ③ 角色标记：role=pm/worker 落 registry；adopt 过滤（worker 标记/启发式命中永不
 *    复活为管家，次优=次新合格者）；老记录无 role 字段向后兼容。
 * 附：副角色标注（渲染层）。
 */
import "./setup-guard.ts";
import assert from "node:assert/strict";
import { test, after } from "node:test";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const STATE_ROOT = mkdtempSync(join(tmpdir(), "pps-role-state-"));
process.env.PI_PPS_TEST = "1";
process.env.PI_TAB_ORCHESTRA_STATE_ROOT = STATE_ROOT;
process.env.PI_TAB_ORCHESTRA_MAILBOX = mkdtempSync(join(tmpdir(), "pps-rolesingle-mailbox-")); // 邮箱根隔离（2026-11-23 假提问事故防线）：downlink 不落生产邮箱

after(() => rmSync(STATE_ROOT, { recursive: true, force: true }));

import { dispatchToTab, roleOfPlan, type DispatchPlan } from "../dispatch/dispatch.ts";
import {openRegistry, type TabRecord} from "../domain/registry.ts";
import { identityTagResolver } from "../domain/board/board-render.ts";
import { pmRoleHolder } from "../core/guards.ts";
import { resolveRouteTarget, planAutoProvision, runRoute, qualifiesForPmRole, emptyEnvelopeError } from "../tools/route.ts";
import { readdirSync } from "node:fs";
import { renderBoard } from "../domain/board/board-render.ts";
import { BREADCRUMB_ENTER } from "../core/breadcrumbs.ts";
import type { GitRunner } from "../domain/evidence.ts";

const noGit: GitRunner = async () => null;

/* roleOfPlan（拍板③判定基准） ------------------------------------------ */

const plan = (over: Partial<DispatchPlan> = {}): DispatchPlan => ({
	mode: "clean",
	targetCwd: "/proj/b",
	briefing: "fix the bug",
	...over,
});

test("roleOfPlan: 有任务书 = worker；无任务书供给 = pm；carry 恒 worker", () => {
	assert.equal(roleOfPlan(plan()), "worker");
	assert.equal(roleOfPlan(plan({ briefing: undefined })), "pm");
	assert.equal(roleOfPlan(plan({ briefing: "  " })), "pm");
	assert.equal(roleOfPlan(plan({ mode: "adopt", briefing: undefined, kickoff: "continue" })), "worker");
	assert.equal(roleOfPlan(plan({ mode: "adopt", briefing: undefined })), "pm");
	assert.equal(roleOfPlan(plan({ mode: "carry", briefing: undefined })), "worker");
});

/* ① 角色唯一硬拒（branch 不可覆盖） ------------------------------------ */

function dispDeps(dir: string, tabs: unknown[], manual?: boolean, registry?: ReturnType<typeof openRegistry>) {
	return {
		tmux: {
			spawnTab: async () => ({ ok: true, windowId: "@9", paneId: "%9", message: "" }),
			sendText: async () => true,
		} as never,
		registry: registry ?? openRegistry(`${dir}/tabs.json`),
		tabs: tabs as never,
		origin: { cwd: "/a", sessionId: "origin-s1" },
		maxTabs: 5,
		git: noGit,
		mailboxDir: dir,
		...(manual ? { manual: true } : {}),
	};
}

test("① 派遣路径：同项目活管家存在 → 无任务书供给硬拒，branch 声明不可覆盖", async () => {
	const fs = await import("node:fs/promises");
	const dir = await fs.mkdtemp("/tmp/pps-role-unique-");
	try {
		const registry = openRegistry(`${dir}/tabs.json`);
		registry.upsert({ windowId: "@1", label: "proj-b-pm1", project: "/proj/b", role: "pm", createdAt: "t" });
		const deps = dispDeps(dir, registry.load(), false, registry);
		// 无 branch
		let out = await dispatchToTab(deps as never, plan({ targetCwd: "/proj/b", briefing: undefined }));
		assert.equal(out.ok, false);
		assert.match(out.message, /project-manager role/);
		assert.match(out.message, /proj-b-pm1/);
		// branch 隔离写权，不隔离「谁是管家」——此拒不允许被 branch 覆盖
		out = await dispatchToTab(deps as never, plan({ targetCwd: "/proj/b", briefing: undefined, branch: "worktree /tmp/wt" }));
		assert.equal(out.ok, false);
		assert.match(out.message, /project-manager role/);
		// 尾斜杠归一
		out = await dispatchToTab(deps as never, plan({ targetCwd: "/proj/b/", briefing: undefined }));
		assert.equal(out.ok, false);
		// 未派出去：registry 未增
		assert.equal(registry.load().length, 1);
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
});

test("① 管家在场不拦工人派遣；released 管家不拦；手动开窗不拦；worker 管家不算", async () => {
	const fs = await import("node:fs/promises");
	const dir = await fs.mkdtemp("/tmp/pps-role-pass-");
	try {
		const registry = openRegistry(`${dir}/tabs.json`);
		registry.upsert({ windowId: "@1", label: "proj-b-pm1", project: "/proj/b", role: "pm", createdAt: "t" });
		// 工人派遣（带任务书 + branch 隔离写权）：角色唯一不拦工人（护栏 20 另行要求 branch）
		let out = await dispatchToTab(dispDeps(dir, registry.load(), false, registry) as never, plan({ targetCwd: "/proj/b", branch: "worktree /tmp/wt-b" }));
		assert.equal(out.ok, true);
		// released 管家：不拦
		registry.upsert({ windowId: "@2", label: "proj-c-pm1", project: "/proj/c", role: "pm", releasedAt: "t2", createdAt: "t" });
		out = await dispatchToTab(dispDeps(dir, registry.load(), false, registry) as never, plan({ targetCwd: "/proj/c", briefing: undefined }));
		assert.equal(out.ok, true);
		// 手动路径：用户本人在场，不拦
		const r3 = openRegistry(`${dir}/t3.json`);
		r3.upsert({ windowId: "@3", label: "proj-d-pm1", project: "/proj/d", role: "pm", createdAt: "t" });
		out = await dispatchToTab(dispDeps(dir, r3.load(), true, r3) as never, plan({ targetCwd: "/proj/d", briefing: undefined }));
		assert.equal(out.ok, true);
		// 同项目只有 worker（无 pm）→ 无管家；工人占仓需 branch 隔离写权（护栏 20），
		// branch 对工人占仓有效（它只对「角色唯一」无效）
		const r4 = openRegistry(`${dir}/t4.json`);
		r4.upsert({ windowId: "@4", label: "proj-e-w1", project: "/proj/e", role: "worker", createdAt: "t" });
		out = await dispatchToTab(dispDeps(dir, r4.load(), false, r4) as never, plan({ targetCwd: "/proj/e", briefing: undefined, branch: "worktree /tmp/wt-e" }));
		assert.equal(out.ok, true);
		// 新供给落 registry 后带 role=pm
		const rec = r4.load().find((t) => t.windowId === "@9");
		assert.equal(rec?.role, "pm");
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
});

test("① pmRoleHolder：路径归一 + role=pm + 未 released", () => {
	const tabs = [
		{ windowId: "@1", project: "/proj/a/", role: "pm", releasedAt: "x" },
		{ windowId: "@2", project: "/proj/a", role: "pm" },
		{ windowId: "@3", project: "/proj/b", role: "worker" },
		{ windowId: "@4", project: "/proj/c" }, // 老记录无 role
	] as never[];
	assert.ok(pmRoleHolder(tabs as never, "/proj/a"), "hits the @2 row (pm and not released); identity column never exposes window ids");
	assert.equal(pmRoleHolder(tabs as never, "/proj/b"), undefined, "worker 不算管家");
	assert.equal(pmRoleHolder(tabs as never, "/proj/c"), undefined, "无 role = 普通会话，不判管家");
});

/* ① route 解析只认管家 -------------------------------------------------- */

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

test("① resolveRouteTarget：多窗同项目只认管家（role=pm）；无管家仍歧义报错", () => {
	const live = new Set(["T1", "T2", "T3"]);
	const records = [
		rec(),
		rec({ windowId: "@2", label: "proj-a-def456" }),
		rec({ windowId: "@3", label: "proj-a-pm", role: "pm" }),
	];
	const r = resolveRouteTarget(records, "/proj/a", live);
	assert.ok(r.ok && r.record.label === "proj-a-pm");
	// 无 role 标记（老记录）→ 维持歧义报错
	const r2 = resolveRouteTarget([rec(), rec({ windowId: "@2", label: "proj-a-def456" })], "/proj/a", live);
	assert.equal(r2.ok, false);
});

/* ② route 无消息 = 纯切现场 -------------------------------------------- */

function routeDeps(dir: string, extra: Partial<Parameters<typeof Object.assign>[1]> = {}) {
	const calls: string[] = [];
	const tmux = {
		listWindows: async () => [
			{ windowId: "@self", paneId: "%1", index: 0, name: "steward", dead: false, active: true, currentCommand: "pi", currentPath: "/steward" },
			{ windowId: "@tgt", paneId: "%2", index: 1, name: "proj-a-abc123", dead: false, active: false, currentCommand: "pi", currentPath: "/proj/a" },
		],
		focusTab: async (windowId: string) => {
			calls.push(`focus:${windowId}`);
			return true;
		},
	};
	const appended: { type: string; customType?: string; data?: unknown }[] = [];
	const deps = {
		tmux,
		registry: {
			load: () => [
				rec({ windowId: "@self", label: "steward", project: "/steward" }),
				rec({ windowId: "@tgt", label: "proj-a-abc123", project: "/proj/a", role: "pm", sessionId: "a-1", sessionFile: "/s/a.jsonl" }),
			],
		},
		mailboxDir: dir,
		self: { label: "steward", project: "/steward", sessionId: "steward-1", file: "/s/steward.jsonl", windowId: "@self" },
		appendRouteEntry: (type: string, data?: unknown) => {
			appended.push({ type: "custom", customType: type, data });
		},
		now: () => new Date("2026-11-16T10:00:00.000Z"),
		...(extra as object),
	};
	return { deps, calls, appended };
}

test("② go（纯切现场）：零下行 + 显式声明 + 面包屑/焦点照旧；route 空信封被拒并指引 go", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pps-route-nomsg-"));
	try {
		const { deps, calls, appended } = routeDeps(dir);
		// go 工具的机械内核：runRoute 无 message 形态（零投递）
		const out = await runRoute(deps as never, { target: "/proj/a" });

		assert.equal(out.ok, true);
		// 零下行：邮箱目录一个邮件都没有
		assert.equal(readdirSync(dir).filter((f) => f.startsWith("dl-")).length, 0);
		// 返回显式声明：已切现场，无投递
		assert.match(out.message, /NO message was delivered/);
		assert.match(out.message, /未投递任何消息/);
		// 焦点单跳 + 路由面包屑照旧（留痕可回切）
		assert.deepEqual(calls, ["focus:@tgt"]);
		assert.equal(appended.length, 1);
		assert.equal((appended[0].data as { target: { cwd: string } }).target.cwd, "/proj/a");

		// route 空信封拒绝：错误信息指引 go（schema 上不可表达「route 了但没带话」）
		const err = emptyEnvelopeError();
		assert.match(err, /envelope/);
		assert.match(err, /\bgo\b/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

/* ③ 角色标记与 adopt 过滤 ---------------------------------------------- */

test("③ planAutoProvision：角色单字段化——无 role=pm 候选（worker 死记录+无行历史会话）→ 全新 spawn", async () => {
	// 角色单字段化：无 role=pm 的候选（含 registry worker 死记录与无行
	// 历史会话）全不合格 → 全新 spawn；启发式文件痕迹判定已退役。
	const depsAllBad = {
		existsDir: () => true,
		listSessionsFn: async () => [
			{ file: "/s/newest.jsonl", modified: "2026-11-16T00:00:00.000Z" },
			{ file: "/s/second.jsonl", modified: "2026-11-15T00:00:00.000Z" },
		],
	};
	const records = [rec({ windowId: "@dead", project: "/proj/a", sessionFile: "/s/newest.jsonl", role: "worker" })];
	const out = await planAutoProvision(depsAllBad, records, "/proj/a", new Set());
	assert.ok(out.ok && out.plan.mode === "spawn", "无 role=pm 候选 → spawn");
});

test("③ 角色单字段化：启发式退役——复活合格只认 registry 单字段 role 现势", () => {
	assert.equal(qualifiesForPmRole("pm"), true);
	assert.equal(qualifiesForPmRole("worker"), false);
	assert.equal(qualifiesForPmRole(undefined), false, "无 role 字段（缺省 worker）不作为管家复活");
});

test("③ pm 角色标记直通：role=pm 即合格（无启发式参与）", async () => {
	const deps = {
		existsDir: () => true,
		listSessionsFn: async () => [{ file: "/s/pm.jsonl", modified: "2026-11-16T00:00:00.000Z" }],
	};
	const records = [rec({ windowId: "@dead", project: "/proj/a", sessionFile: "/s/pm.jsonl", role: "pm" })];
	const out = await planAutoProvision(deps, records, "/proj/a", new Set());
	assert.ok(out.ok && out.plan.mode === "adopt" && out.plan.adoptFile === "/s/pm.jsonl");
});

test("③ 向后兼容：老记录无 role 字段 → 读路径零报错（缺省 worker，不复活为管家）", async () => {
	const fs = await import("node:fs/promises");
	const dir = await fs.mkdtemp("/tmp/pps-role-compat-");
	try {
		const file = `${dir}/tabs.json`;
		writeFileSync(file, JSON.stringify({ tabs: [{ windowId: "@old", label: "old-tab", project: "/proj/old", createdAt: "t" }] }));
		const registry = openRegistry(file);
		const loaded = registry.load();
		assert.equal(loaded.length, 1);
		assert.equal(loaded[0].role, undefined);
		// 老 record 无 role（缺省 worker）→ 不复活为管家 → spawn
		const deps = {
			existsDir: () => true,
			listSessionsFn: async () => [{ file: "/s/old.jsonl", modified: "2026-11-10T00:00:00.000Z" }],
		};
		const out = await planAutoProvision(deps, loaded, "/proj/old", new Set());
		assert.ok(out.ok && out.plan.mode === "spawn");
		// 新记录 upsert 带 role，老读取端形状不变
		registry.upsert({ windowId: "@new", label: "new-tab", project: "/proj/old", role: "worker", createdAt: "t" });
		assert.equal(openRegistry(file).load().find((t) => t.windowId === "@new")?.role, "worker");
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
});

/* worker 身份列细分收平（2026-11-25 拍板）：原副角色标注断言收平为 [工人] ---- */

test("worker收平：同项目管家在场 → 其余行身份列 [工人]（不再显示副管家）；deputyLabels 显示面消费已退役", () => {
	const rows = [
		{ label: "pm-role", project: "/proj/a", status: "running" as const, lastAt: "t" },
		{ label: "deputy-1", project: "/proj/a", status: "running" as const, lastAt: "t" },
		{ label: "solo", project: "/proj/b", status: "running" as const, lastAt: "t" },
	];
	const registryTabs = [
		rec({ windowId: "@1", label: "pm-role", project: "/proj/a", role: "pm" }),
		rec({ windowId: "@2", label: "deputy-1", project: "/proj/a" }),
		rec({ windowId: "@3", label: "solo", project: "/proj/b" }),
	];
	// renderBoard 层：deputy 行项目列带标注，管家与无管家项目不带
	const tmpReg = join(STATE_ROOT, "deputy-tabs.json");
	writeFileSync(tmpReg, JSON.stringify({ tabs: registryTabs }));
	process.env.PI_TAB_ORCHESTRA_REGISTRY = tmpReg;
	try {
			// 2026-11-25 细分收平：deputyLabels 的唯一消费点（身份列）退役 → deputy 行与普通 worker 行同显 [工人]。
		const identityOf = identityTagResolver();
		assert.equal(identityOf("deputy-1"), "工人", "registry 机械取：管家同项目 worker 行恒 [工人]");
		assert.equal(identityOf("pm-role"), "管家", "管家行身份标签（角色标记全覆盖拍板：他会话 PM → 管家）");
		const text = renderBoard(rows as never, { identityOf });
		assert.match(text, /管家 +\| pm-role/);
		assert.match(text, /工人 +\| deputy-1/);
		assert.doesNotMatch(text, /\[副管家\]/, "副管家形态已从显示面收平");
	} finally {
		delete process.env.PI_TAB_ORCHESTRA_REGISTRY;
	}
});

/* 角色修复单①（2026-11-18）：route 单记录捷径补 role 校验 ------------------ */

test("① 修复单：单记录捷径是 worker → 拒绝且报 ambiguous 风格错误（不误投工人）", () => {
	const live = new Set(["T1"]);
	// default-manage-all 误投事故形态：项目下唯一活记录是 worker
	const r = resolveRouteTarget([rec({ role: "worker" })], "/proj/a", live);
	assert.equal(r.ok, false);
	assert.match(r.error, /ambiguous target/);
	assert.match(r.error, /worker role/);
	assert.match(r.error, /pass the tab label|\/role/);
	// label 命中同样受限？——不。label 精确指向是用户显式指定，仍允许（与拍板一致：
	// 「pass the tab label」是出路）。验证 worker 记录按 label 仍可达：
	const byLabel = resolveRouteTarget([rec({ role: "worker", label: "w-1" })], "w-1", live);
	assert.ok(byLabel.ok, "显式 label 指向 worker 仍允许（用户显式出路）");
});

test("① 修复单（阶段一口径）：单记录捷径 role=pm 放行；无 role 缺省 worker → 拒", () => {
	const live = new Set(["T1"]);
	assert.ok(resolveRouteTarget([rec({ role: "pm" })], "/proj/a", live).ok);
	// 无 role 字段（缺省 worker）→ 拒（启发式「干净判 pm」已退役）
	const r = resolveRouteTarget([rec({})], "/proj/a", live);
	assert.equal(r.ok, false);
	assert.match(r.error, /worker role/);
});

test("① 修复单：runRoute 全链路——唯一活记录为 worker 的项目 route 报错不投递", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pps-route-worker-"));
	try {
		const calls: string[] = [];
		const tmux = {
			listWindows: async () => [
				{ windowId: "@self", paneId: "%1", index: 0, name: "steward", dead: false, active: true, currentCommand: "pi", currentPath: "/steward" },
				{ windowId: "@w", paneId: "%2", index: 1, name: "proj-a-w1", dead: false, active: false, currentCommand: "pi", currentPath: "/proj/a" },
			],
			focusTab: async (windowId: string) => {
				calls.push(`focus:${windowId}`);
				return true;
			},
		};
		const deps = {
			tmux,
			registry: {
				load: () => [
					rec({ windowId: "@self", label: "steward", project: "/steward" }),
					rec({ windowId: "@w", label: "proj-a-w1", project: "/proj/a", role: "worker", sessionId: "w-1", sessionFile: "/s/w.jsonl" }),
				],
			},
			mailboxDir: dir,
			self: { label: "steward", project: "/steward", sessionId: "steward-1", file: "/s/steward.jsonl", windowId: "@self" },
			appendRouteEntry: () => {},
			now: () => new Date("2026-11-18T10:00:00.000Z"),
		};
		const out = await runRoute(deps as never, { target: "/proj/a", message: "用户原话" });
		assert.equal(out.ok, false);
		assert.match(out.message, /ambiguous target/);
		assert.match(out.message, /worker role/);
		// 误投防线：零下行 + 零面包屑 + 零焦点切换
		assert.equal(calls.length, 0, "不切窗");
		assert.equal(readdirSync(dir).filter((f) => f.startsWith("dl-")).length, 0, "不投递");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
