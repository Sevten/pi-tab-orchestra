/**
 * SEAT-SINGLE-PM 拍板落地（2026-11-16，路径 A）三件套测试：
 * ① 席位唯一：派遣路径硬拒新管家席位（branch 不可覆盖）；route 多窗同项目只认正席。
 * ② route message 可选：纯切现场零下行 + 返回显式声明。
 * ③ 席位标记：seat=pm/worker 落 registry；adopt 过滤（worker 标记/启发式命中永不
 *    复活为管家，次优=次新合格者）；老记录无 seat 字段向后兼容。
 * 附：副席标注（渲染层）。
 */
import assert from "node:assert/strict";
import { test, after } from "node:test";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const STATE_ROOT = mkdtempSync(join(tmpdir(), "pps-seat-state-"));
process.env.PI_PPS_TEST = "1";
process.env.PI_PROJECT_SWITCHER_STATE_ROOT = STATE_ROOT;
process.env.PI_PROJECT_SWITCHER_MAILBOX = mkdtempSync(join(tmpdir(), "pps-seatsingle-mailbox-")); // 邮箱根隔离（2026-11-23 假提问事故防线）：downlink 不落生产邮箱

after(() => rmSync(STATE_ROOT, { recursive: true, force: true }));

import { dispatchToTab, seatOfPlan, type DispatchPlan } from "../dispatch/dispatch.ts";
import { openRegistry, deputyLabels, type TabRecord } from "../domain/ownership.ts";
import { identityTagResolver } from "../board/board.ts";
import { pmSeatHolder } from "../core/guards.ts";
import { resolveRouteTarget, planAutoProvision, runRoute, qualifiesForPmSeat, emptyEnvelopeError } from "../tools/route.ts";
import { annotateDeputies } from "../board/board.ts";
import { readdirSync } from "node:fs";
import { renderBoard } from "../domain/board-core.ts";
import { BREADCRUMB_ENTER } from "../core/breadcrumbs.ts";
import type { GitRunner } from "../domain/evidence.ts";

const noGit: GitRunner = async () => null;

/* seatOfPlan（拍板③判定基准） ------------------------------------------ */

const plan = (over: Partial<DispatchPlan> = {}): DispatchPlan => ({
	mode: "clean",
	targetCwd: "/proj/b",
	briefing: "fix the bug",
	...over,
});

test("seatOfPlan: 有任务书 = worker；无任务书供给 = pm；carry 恒 worker", () => {
	assert.equal(seatOfPlan(plan()), "worker");
	assert.equal(seatOfPlan(plan({ briefing: undefined })), "pm");
	assert.equal(seatOfPlan(plan({ briefing: "  " })), "pm");
	assert.equal(seatOfPlan(plan({ mode: "adopt", briefing: undefined, kickoff: "continue" })), "worker");
	assert.equal(seatOfPlan(plan({ mode: "adopt", briefing: undefined })), "pm");
	assert.equal(seatOfPlan(plan({ mode: "carry", briefing: undefined })), "worker");
});

/* ① 席位唯一硬拒（branch 不可覆盖） ------------------------------------ */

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

test("① 派遣路径：同项目活正席存在 → 无任务书供给硬拒，branch 声明不可覆盖", async () => {
	const fs = await import("node:fs/promises");
	const dir = await fs.mkdtemp("/tmp/pps-seat-unique-");
	try {
		const registry = openRegistry(`${dir}/tabs.json`);
		registry.upsert({ windowId: "@1", label: "proj-b-pm1", project: "/proj/b", seat: "pm", createdAt: "t" });
		const deps = dispDeps(dir, registry.load(), false, registry);
		// 无 branch
		let out = await dispatchToTab(deps as never, plan({ targetCwd: "/proj/b", briefing: undefined }));
		assert.equal(out.ok, false);
		assert.match(out.message, /project-manager seat/);
		assert.match(out.message, /proj-b-pm1/);
		// branch 隔离写权，不隔离「谁是管家」——此拒不允许被 branch 覆盖
		out = await dispatchToTab(deps as never, plan({ targetCwd: "/proj/b", briefing: undefined, branch: "worktree /tmp/wt" }));
		assert.equal(out.ok, false);
		assert.match(out.message, /project-manager seat/);
		// 尾斜杠归一
		out = await dispatchToTab(deps as never, plan({ targetCwd: "/proj/b/", briefing: undefined }));
		assert.equal(out.ok, false);
		// 未派出去：registry 未增
		assert.equal(registry.load().length, 1);
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
});

test("① 正席在场不拦工人派遣；released 正席不拦；手动开窗不拦；worker 正席不算", async () => {
	const fs = await import("node:fs/promises");
	const dir = await fs.mkdtemp("/tmp/pps-seat-pass-");
	try {
		const registry = openRegistry(`${dir}/tabs.json`);
		registry.upsert({ windowId: "@1", label: "proj-b-pm1", project: "/proj/b", seat: "pm", createdAt: "t" });
		// 工人派遣（带任务书 + branch 隔离写权）：席位唯一不拦工人（护栏 20 另行要求 branch）
		let out = await dispatchToTab(dispDeps(dir, registry.load(), false, registry) as never, plan({ targetCwd: "/proj/b", branch: "worktree /tmp/wt-b" }));
		assert.equal(out.ok, true);
		// released 正席：不拦
		registry.upsert({ windowId: "@2", label: "proj-c-pm1", project: "/proj/c", seat: "pm", releasedAt: "t2", createdAt: "t" });
		out = await dispatchToTab(dispDeps(dir, registry.load(), false, registry) as never, plan({ targetCwd: "/proj/c", briefing: undefined }));
		assert.equal(out.ok, true);
		// 手动路径：用户本人在场，不拦
		const r3 = openRegistry(`${dir}/t3.json`);
		r3.upsert({ windowId: "@3", label: "proj-d-pm1", project: "/proj/d", seat: "pm", createdAt: "t" });
		out = await dispatchToTab(dispDeps(dir, r3.load(), true, r3) as never, plan({ targetCwd: "/proj/d", briefing: undefined }));
		assert.equal(out.ok, true);
		// 同项目只有 worker（无 pm）→ 无正席；工人占仓需 branch 隔离写权（护栏 20），
		// branch 对工人占仓有效（它只对「席位唯一」无效）
		const r4 = openRegistry(`${dir}/t4.json`);
		r4.upsert({ windowId: "@4", label: "proj-e-w1", project: "/proj/e", seat: "worker", createdAt: "t" });
		out = await dispatchToTab(dispDeps(dir, r4.load(), false, r4) as never, plan({ targetCwd: "/proj/e", briefing: undefined, branch: "worktree /tmp/wt-e" }));
		assert.equal(out.ok, true);
		// 新供给落 registry 后带 seat=pm
		const rec = r4.load().find((t) => t.windowId === "@9");
		assert.equal(rec?.seat, "pm");
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
});

test("① pmSeatHolder：路径归一 + seat=pm + 未 released", () => {
	const tabs = [
		{ windowId: "@1", project: "/proj/a/", seat: "pm", releasedAt: "x" },
		{ windowId: "@2", project: "/proj/a", seat: "pm" },
		{ windowId: "@3", project: "/proj/b", seat: "worker" },
		{ windowId: "@4", project: "/proj/c" }, // 老记录无 seat
	] as never[];
	assert.equal(pmSeatHolder(tabs as never, "/proj/a")?.windowId, "@2");
	assert.equal(pmSeatHolder(tabs as never, "/proj/b"), undefined, "worker 不算正席");
	assert.equal(pmSeatHolder(tabs as never, "/proj/c"), undefined, "无 seat = 普通会话，不判正席");
});

/* ① route 解析只认正席 -------------------------------------------------- */

const rec = (over: Partial<TabRecord> = {}): TabRecord => ({
	windowId: "@1",
	label: "proj-a-abc123",
	project: "/proj/a",
	createdAt: "t",
	...over,
});

test("① resolveRouteTarget：多窗同项目只认正席（seat=pm）；无正席仍歧义报错", () => {
	const live = new Set(["@1", "@2", "@3"]);
	const records = [
		rec(),
		rec({ windowId: "@2", label: "proj-a-def456" }),
		rec({ windowId: "@3", label: "proj-a-pm", seat: "pm" }),
	];
	const r = resolveRouteTarget(records, "/proj/a", live);
	assert.ok(r.ok && r.record.label === "proj-a-pm");
	// 无 seat 标记（老记录）→ 维持歧义报错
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
				rec({ windowId: "@tgt", label: "proj-a-abc123", project: "/proj/a", sessionId: "a-1", sessionFile: "/s/a.jsonl" }),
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

/* ③ 席位标记与 adopt 过滤 ---------------------------------------------- */

test("③ planAutoProvision：worker 标记永不复活为管家 → 次新合格者；全无合格者 → spawn", async () => {
	const deps = {
		existsDir: () => true,
		listSessionsFn: async () => [
			{ file: "/s/newest.jsonl", modified: "2026-11-16T00:00:00.000Z" }, // 最新但是工人
			{ file: "/s/second.jsonl", modified: "2026-11-15T00:00:00.000Z" }, // 次新，合格
			{ file: "/s/third.jsonl", modified: "2026-11-14T00:00:00.000Z" },
		],
		readSessionText: (f: string) => (f === "/s/second.jsonl" ? "普通会话历史" : "会话历史"),
	};
	// newest 带 worker 标记（registry 死记录）→ adopt 次新的合格会话
	const records = [rec({ windowId: "@dead", project: "/proj/a", sessionFile: "/s/newest.jsonl", seat: "worker" })];
	const out = await planAutoProvision(deps, records, "/proj/a", new Set());
	assert.ok(out.ok && out.plan.mode === "adopt" && out.plan.adoptFile === "/s/second.jsonl");
	// 全无合格者（worker 标记 + 启发式命中）→ spawn
	const depsAllBad = {
		existsDir: () => true,
		listSessionsFn: async () => [{ file: "/s/w1.jsonl", modified: "2026-11-16T00:00:00.000Z" }],
		readSessionText: () => `{"customType":"${BREADCRUMB_ENTER}"}`,
	};
	const out2 = await planAutoProvision(depsAllBad, [rec({ windowId: "@dead", project: "/proj/a", sessionFile: "/s/w1.jsonl", seat: "worker" })], "/proj/a", new Set());
	assert.ok(out2.ok && out2.plan.mode === "spawn");
});

test("③ 启发式：无标记但有派遣记录/任务书的会话永不作为管家复活；干净老会话合格", async () => {
	// 无标记（老记录），但文件里有 enter 面包屑（派遣记录）→ 拒
	assert.equal(qualifiesForPmSeat(undefined, `{"customType":"${BREADCRUMB_ENTER}","data":{}}`), false);
	// 任务书契约行 → 拒
	assert.equal(qualifiesForPmSeat(undefined, "user: ---- Dispatch contract: dispatched from project x"), false);
	// downlink 任务信封 → 拒
	assert.equal(qualifiesForPmSeat(undefined, "[downlink from dispatcher /p] task book"), false);
	// 干净普通会话 → 合格
	assert.equal(qualifiesForPmSeat(undefined, "用户和助手的历史对话"), true);
	// 读不到（空文本）→ 视为干净合格（保守可复活）
	assert.equal(qualifiesForPmSeat(undefined, ""), true);
});

test("③ pm 席位标记直通：seat=pm 免启发式（供给会话本就带供给痕迹）", async () => {
	const deps = {
		existsDir: () => true,
		listSessionsFn: async () => [{ file: "/s/pm.jsonl", modified: "2026-11-16T00:00:00.000Z" }],
		readSessionText: () => `{"customType":"${BREADCRUMB_ENTER}"}`,
	};
	const records = [rec({ windowId: "@dead", project: "/proj/a", sessionFile: "/s/pm.jsonl", seat: "pm" })];
	const out = await planAutoProvision(deps, records, "/proj/a", new Set());
	assert.ok(out.ok && out.plan.mode === "adopt" && out.plan.adoptFile === "/s/pm.jsonl");
});

test("③ 向后兼容：老记录无 seat 字段 → 合格普通会话，读路径零报错", async () => {
	const fs = await import("node:fs/promises");
	const dir = await fs.mkdtemp("/tmp/pps-seat-compat-");
	try {
		const file = `${dir}/tabs.json`;
		writeFileSync(file, JSON.stringify({ tabs: [{ windowId: "@old", label: "old-tab", project: "/proj/old", createdAt: "t" }] }));
		const registry = openRegistry(file);
		const loaded = registry.load();
		assert.equal(loaded.length, 1);
		assert.equal(loaded[0].seat, undefined);
		// 老 record 照常 adopt（无标记 + 干净文件）
		const deps = {
			existsDir: () => true,
			listSessionsFn: async () => [{ file: "/s/old.jsonl", modified: "2026-11-10T00:00:00.000Z" }],
			readSessionText: () => "干净历史",
		};
		const out = await planAutoProvision(deps, loaded, "/proj/old", new Set());
		assert.ok(out.ok && out.plan.mode === "adopt");
		// 新记录 upsert 带 seat，老读取端形状不变
		registry.upsert({ windowId: "@new", label: "new-tab", project: "/proj/old", seat: "worker", createdAt: "t" });
		assert.equal(openRegistry(file).load().find((t) => t.windowId === "@new")?.seat, "worker");
	} finally {
		await fs.rm(dir, { recursive: true, force: true });
	}
});

/* 副席标注（渲染层） ----------------------------------------------------- */

test("副席标注：同项目存在 seat=pm 正席 → 其余行项目名缀「·副席」；无正席不标", () => {
	const rows = [
		{ label: "pm-seat", project: "/proj/a", status: "running" as const, lastAt: "t" },
		{ label: "deputy-1", project: "/proj/a", status: "running" as const, lastAt: "t" },
		{ label: "solo", project: "/proj/b", status: "running" as const, lastAt: "t" },
	];
	const registryTabs = [
		rec({ windowId: "@1", label: "pm-seat", project: "/proj/a", seat: "pm" }),
		rec({ windowId: "@2", label: "deputy-1", project: "/proj/a" }),
		rec({ windowId: "@3", label: "solo", project: "/proj/b" }),
	];
	// renderBoard 层：deputy 行项目列带标注，正席与无正席项目不带
	const tmpReg = join(STATE_ROOT, "deputy-tabs.json");
	writeFileSync(tmpReg, JSON.stringify({ tabs: registryTabs }));
	process.env.PI_PROJECT_SWITCHER_REGISTRY = tmpReg;
	try {
		// 2026-11-21 看板合一：同项目单项目 → 项目列隐藏，副席标注缀到标签后（deputyLabels 判定不变）。
		assert.deepEqual([...deputyLabels(registryTabs)], ["deputy-1"]);
		const identityOf = identityTagResolver();
		assert.equal(identityOf("deputy-1"), "副席", "registry 机械取：副席行身份标签");
		assert.equal(identityOf("pm-seat"), "PM席", "正席行身份标签");
		const annotated = rows;
		const text = renderBoard(annotated as never, { identityOf });
		// 2026-11-21 看板合一：项目列仅在异构（多项目）视图显示；身份列标 PM席/副席。
		assert.match(text, /\[PM席\] +\| pm-seat/);
		assert.match(text, /\[副席\] +\| deputy-1/);
	} finally {
		delete process.env.PI_PROJECT_SWITCHER_REGISTRY;
	}
});

/* 席位修复单①（2026-11-18）：route 单记录捷径补 seat 校验 ------------------ */

test("① 修复单：单记录捷径是 worker → 拒绝且报 ambiguous 风格错误（不误投工人席）", () => {
	const live = new Set(["@1"]);
	// default-manage-all 误投事故形态：项目下唯一活记录是 worker
	const r = resolveRouteTarget([rec({ seat: "worker" })], "/proj/a", live);
	assert.equal(r.ok, false);
	assert.match(r.error, /ambiguous target/);
	assert.match(r.error, /worker seat/);
	assert.match(r.error, /pass the tab label|\/seat/);
	// label 命中同样受限？——不。label 精确指向是用户显式指定，仍允许（与拍板一致：
	// 「pass the tab label」是出路）。验证 worker 记录按 label 仍可达：
	const byLabel = resolveRouteTarget([rec({ seat: "worker", label: "w-1" })], "w-1", live);
	assert.ok(byLabel.ok, "显式 label 指向 worker 仍允许（用户显式出路）");
});

test("① 修复单：单记录捷径是 pm / 无 seat 干净老记录 → 照常放行", () => {
	const live = new Set(["@1"]);
	assert.ok(resolveRouteTarget([rec({ seat: "pm" })], "/proj/a", live).ok);
	// 老记录无 seat：sessionFile 读不到（缺省）→ 启发式按干净放行
	assert.ok(resolveRouteTarget([rec({})], "/proj/a", live).ok);
	// 老记录无 seat 但文件带任务书痕迹 → 拒
	const r = resolveRouteTarget(
		[rec({ sessionFile: "/s/worker-legacy.jsonl" })],
		"/proj/a",
		live,
		{ readSessionText: (f) => (f === "/s/worker-legacy.jsonl" ? "---- Dispatch contract: dispatched from x" : "") },
	);
	assert.equal(r.ok, false);
	assert.match(r.error, /seat=worker, source=heuristic/);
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
					rec({ windowId: "@w", label: "proj-a-w1", project: "/proj/a", seat: "worker", sessionId: "w-1", sessionFile: "/s/w.jsonl" }),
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
		assert.match(out.message, /worker seat/);
		// 误投防线：零下行 + 零面包屑 + 零焦点切换
		assert.equal(calls.length, 0, "不切窗");
		assert.equal(readdirSync(dir).filter((f) => f.startsWith("dl-")).length, 0, "不投递");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
