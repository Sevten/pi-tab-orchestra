/**
 * pm-row-minimal 单断言（2026-11-29 用户拍板）：跨项目管家行瘦身——
 * 他会话管家行（filterBoardRowsByScope 放行的 isPmRoleRow 行）渲染为极简单行，
 * 只保留「活着没有」（身份/标签/角色标/状态），工作列（任务/待处置/最后回复）与
 * wallclock 派生列（轮数/运行时长/上下文）全去；本域管家行（@0 自会话）全列照旧。
 * 唤醒指纹联动：boardChangeKey 瘦身列集——他会话管家行只留 标签|状态，工作列变化
 * 不再翻转呈现面判变键（瘦身不引入新的指纹漂移源）。
 */
import "./setup-guard.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { filterBoardRowsByScope } from "../domain/scope.ts";
import { renderBoard, type TabRecord } from "../domain/board/board-render.ts";
import { buildBoardModel, modelChangeKey } from "../domain/board/model.ts";
import { identityTagResolver } from "../domain/board/board-render.ts";
import { makeHubFixture } from "./helpers/manifest-hub.ts";
import { openRegistry } from "../domain/registry.ts";

process.env.PI_PPS_TEST = "1";
process.env.PI_TAB_ORCHESTRA_STATE_ROOT = mkdtempSync(join(tmpdir(), "pps-pmrow-state-"));

test("两链一致性含瘦身形态样本：注入线 ≡ 装配线（他会话管家行极简形态逐字节一致）", async () => {
	const { mkdirSync } = await import("node:fs");
	const h = await (async () => {
		// 复用 board.test 的 live harness 形态（本文件轻量重建：PM + 他会话管家行 + 事件）。
		const dir = mkdtempSync(join(tmpdir(), "pps-pmrow-live-"));
		const sent: { customType: string; content: string }[] = [];
		const handlers = new Map<string, (e: unknown, c: unknown) => Promise<unknown> | unknown>();
		const entries: unknown[] = [];
		const fakePi = {
			on: (ev: string, fn: (e: unknown, c: unknown) => Promise<unknown> | unknown) => handlers.set(ev, fn),
			sendUserMessage: () => {},
			sendMessage: (m: { customType: string; content: string }) => {
				sent.push({ customType: m.customType, content: m.content });
				entries.push({ id: `c${sent.length}`, type: "custom_message", customType: m.customType, content: m.content });
			},
			registerMessageRenderer: () => {},
			registerCommand: () => {},
		};
		const prevReg = process.env.PI_TAB_ORCHESTRA_REGISTRY;
		process.env.PI_TAB_ORCHESTRA_REGISTRY = join(dir, "tabs.json");
		process.env.PI_TAB_ORCHESTRA_STATE_ROOT = dir; // 快照/台账同根（与 registry 同目录隔离）
		openRegistry(join(dir, "tabs.json")).upsert({
			windowId: "@0", label: "home-pm", project: process.cwd(), createdAt: "t", sessionId: "sess-slim", role: "pm",
		} as never);
		// 他会话管家 + 他会话工人行（工人行应被域滤除，不出现在看板）。
		// guard-unify 腿 A 步骤③：registry PM 记录带 sessionId（行属性规则 isPmRoleRow
		// sessionId 主键对账；无 sid 行 fail-closed 不判 PM）。
		openRegistry(join(dir, "tabs.json")).upsert({ windowId: "@9", label: "far-pm", project: "adaptixc2", createdAt: "t", sessionId: "far-sid", role: "pm" } as never);
		// 快照行源（collectRecords 的行集来自台账/快照，事件投影只叠加相位）：far-pm 快照 = 真实行源形状。
		const { writeSnapshotFile } = await import("../domain/snapshot.ts");
		writeSnapshotFile(dir, {
			v: 1, sessionId: "far-sid", label: "far-pm", project: "adaptixc2", dispatched: false, phase: "idle",
			turnCount: 41, startedAt: new Date().toISOString(), lastEventAt: new Date().toISOString(),
			lastAgentEndAt: null, lastTools: [], failStreak: 0, voidStreak: 0, apiFailStreak: 0,
			usage: { turns: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costUsd: 0, contextLevel: 0.6 },
		} as never);
		try { rmSync(join(dir, "events"), { recursive: true, force: true }); } catch { /* 无则跳过 */ }
		const evDir = join(dir, "events", "adaptixc2");
		mkdirSync(evDir, { recursive: true });
		writeFileSync(join(evDir, "events.jsonl"), [
			JSON.stringify({ v: 1, at: new Date().toISOString(), project: "adaptixc2", id: "e1", type: "spawn", tab: "far-pm", sessionId: "far-sid" }),
		].join("\n") + "\n");
		const mod = await import("../board/board.ts") as unknown as {
			default: (pi: unknown) => void;
			assembleBoardWithTmux: (e: unknown[], s: string, o?: Record<string, unknown>) => Promise<{ text: string }>;
			collectRecords: (e: unknown[], s: string, o?: unknown) => { records: unknown[] };
			assembleRenderInputs: (s: string, o: unknown, n: number, x?: Record<string, unknown>) => { inputs: Record<string, unknown> };
		};
		mod.default(fakePi);
		const ctx = { sessionManager: { getSessionId: () => "sess-slim", getEntries: () => entries } };
		await handlers.get("session_start")!({}, ctx);
		const own = { windowIdByLabel: new Map(), aliveWindowIds: new Set(), available: false };
		const assembly = (await mod.assembleBoardWithTmux(entries, "sess-slim", { ownershipOverride: own })).text;
		const { records } = mod.collectRecords(entries, "sess-slim", own) as unknown as { records: import("../domain/board/board-render.ts").TabRecord[] };
		return { dir, assembly, own, records, prevReg, assembleRenderInputs: mod.assembleRenderInputs };
	})();
	try {
		const asmLine = h.assembly.split("\n").find((l: string) => l.includes("far-pm")) ?? "";
		assert.ok(asmLine, "装配线：他会话管家行放行在场");
		assert.match(asmLine, /(^|\| )管家( +\||$)/, "装配线：角色标在场");
		assert.ok(!/\d+步/.test(asmLine), "装配线：瘦身行无步数列");
		// 注入线同参复现（同 assembleRenderInputs + 同 renderBoard ⇒ 逐字节一致）：
		// homeProject 同参注入线自取——pushBoard 侧与装配体同判（scope.kind==pm）。
		const { renderBoard: rb } = await import("../domain/board/board-render.ts");
		const injected = rb(h.records, h.assembleRenderInputs("sess-slim", h.own, Date.now(), { homeProject: process.cwd() }).inputs);
		const injLine = injected.split("\n").find((l: string) => l.includes("far-pm")) ?? "";
		assert.equal(normRow(injLine), normRow(asmLine), "两链他会话管家行瘦身形态逐行一致");
	} finally {
		if (h.prevReg === undefined) delete process.env.PI_TAB_ORCHESTRA_REGISTRY; else process.env.PI_TAB_ORCHESTRA_REGISTRY = h.prevReg;
		delete process.env.PI_TAB_ORCHESTRA_STATE_ROOT;
		rmSync(h.dir, { recursive: true, force: true });
	}
});

const normRow = (l: string): string => l.replace(/@ .*/, "@ NOW").replace(/\d+m\b/g, "Nm").replace(/\s+/g, " ").trim();

/** registry 样本：他项目 adaptixc2 的管家 + 本域 demo 管家。 */
function withRegistry(tabs: Record<string, unknown>[]): string {
	const dir = mkdtempSync(join(tmpdir(), "pps-pmrow-reg-"));
	const f = join(dir, "tabs.json");
	writeFileSync(f, JSON.stringify({ tabs }));
	process.env.PI_TAB_ORCHESTRA_REGISTRY = f; // identityTagResolver 读现势（isTestEnv 守卫默认不读生产，显式指向隔离样本）
	return f;
}

// Declared hub fixture (manifest leg 2): identity resolves via declaration;
// undeclared fake paths would be FOREIGN by design (self rows would slim out).
const HOME = makeHubFixture("manifest-pmr-").root;

function pmRow(over: Record<string, unknown>): TabRecord {
	return {
		label: "a-pm",
		project: "adaptixc2",
		sessionId: "far-sid", // guard-unify 腿 B：行身份对账主键 = sessionId（label 回落分支已删）
		status: "running",
		lastAt: "2026-11-29T10:00:00.000Z",
		...over,
	} as unknown as TabRecord;
}

test("域收窄放行他会话管家行（foreign-pm-row-identity 单回归：行身份对账）", () => {
	const reg = withRegistry([
		{ windowId: "@9", label: "a-pm", project: "adaptixc2", role: "pm", createdAt: "t", sessionId: "far-sid" },
	]);
	try {
		// guard-unify 腿 A 步骤③：活窗行携带 sessionId（identity-key-unify 单）；无 sid 行为考古形态，fail-closed 不判 PM。
		const res = filterBoardRowsByScope(
			[pmRow({ sessionId: "far-sid" })],
			{ scope: { kind: "pm", project: HOME }, callerSessionId: "P", registryPath: reg },
		);
		assert.equal(res.narrowed, true);
		assert.deepEqual(res.rows.map((r: { label: string }) => r.label), ["a-pm"]);
	} finally {
		rmSync(reg, { force: true });
	}
});

test("他会话管家行瘦身渲染：身份/标签/角色标/状态在场，工作列与 wallclock 列全空（有轮数形态无工作列值）", () => {
	const reg = withRegistry([
		{ windowId: "@9", label: "a-pm", project: "adaptixc2", role: "pm", createdAt: "t", sessionId: "far-sid" },
	]);
	try {
		const text = renderBoard(
			[
				pmRow({
					live: { phase: "idle" },
					turnCount: 41,
					activeTaskSummary: "重构 c2 模块",
					pendingDeliveries: [{ id: "d1", kind: "结论" } as never],
					lastDeliverSummary: "半开着的门已封",
				}),
			],
			{
				nowMs: Date.parse("2026-11-29T10:01:00.000Z"),
				tabIdBySessionId: new Map([["far-sid", "T9"]]),
				identityOf: identityTagResolver(),
				homeProject: HOME,
				foreignPmRegistryPath: reg,
			},
		);
		const line = text.split("\n").find((l) => l.includes("a-pm")) ?? "";
		assert.ok(line, "他会话管家行在场");
		assert.match(line, /(^|\| )管家( \||$)/, "角色标在场");
		assert.match(line, /T9/, "序号列在场（所见即所寻址，T 号口径）");
		assert.ok(!line.includes("41步"), "步数列去除");
		assert.ok(!line.includes("重构 c2 模块"), "任务列去除");
		assert.ok(!line.includes("半开着的门已封"), "最后回复去除");
		assert.ok(!/待处置/.test(line.replace(/表头|待处置 \d+/, "")), "本行无待处置值");
		// 状态列保留（活着没有）
		assert.match(line, /空闲/, "状态列在场");
	} finally {
		rmSync(reg, { force: true });
	}
});

test("本域管家行（自会话）不受影响：全列照旧", () => {
	const reg = withRegistry([
		{ windowId: "@0", label: "self-pm", project: HOME, role: "pm", createdAt: "t", sessionId: "SELF" },
	]);
	try {
		const text = renderBoard(
			[
				{
					label: "self-pm",
					project: HOME,
					status: "running",
					lastAt: "2026-11-29T10:00:00.000Z",
					sessionId: "SELF",
					live: { phase: "idle" },
					turnCount: 7,
					activeTaskSummary: "本域任务",
					lastDeliverSummary: "本域结论",
				} as never,
			],
			{
				nowMs: Date.parse("2026-11-29T10:01:00.000Z"),
				homeProject: HOME,
				foreignPmRegistryPath: reg,
				selfIds: new Set(["SELF", "self-pm"]),
				selfIdentityTag: "管家（本会话）" as never,
				selfBudget: { turns: 7, age: "3h", ctx: "50%" },
				tabIdBySessionId: new Map([["SELF", "T0"]]),
			},
		);
		const line = text.split("\n").find((l) => l.includes("self-pm")) ?? "";
		assert.match(line, /7步/, "本会话步数保留");
		// 任务列退役（2026-12-01 追加③修订拍板）——本会话行同样无任务列。
		assert.ok(!line.includes("本域任务"), "本会话任务列退役（九列终稿）");
		assert.match(line, /本域结论/, "本会话最新输出保留");
		assert.match(line, /50%/, "本会话 ctx 保留");
	} finally {
		rmSync(reg, { force: true });
	}
});

test("唤醒指纹联动：他会话管家行工作列变化不翻转呈现面判变键（瘦身列集=标签|状态）；状态变化照常翻转", () => {
	const reg = withRegistry([
		{ windowId: "@9", label: "a-pm", project: "adaptixc2", role: "pm", createdAt: "t", sessionId: "far-sid" },
	]);
	try {
		const base = pmRow({ live: { phase: "idle" } });
		const k0 = modelChangeKeyOfRecords([base], undefined, { homeProject: HOME, registryPath: reg });
		// 工作列漂移（任务/最后回复/待处置变化）：不翻转
		const drifted = pmRow({
			live: { phase: "idle" },
			activeTaskSummary: "新任务书",
			lastDeliverSummary: "新结论",
		});
		assert.equal(modelChangeKeyOfRecords([drifted], undefined, { homeProject: HOME, registryPath: reg } as never), k0, "瘦身行只剩状态列，工作列漂移不判变");
		// 状态变化：照常翻转（活着没有这一个事实变了）
		const busy = pmRow({ live: { phase: "turn" } });
		assert.notEqual(modelChangeKeyOfRecords([busy], undefined, { homeProject: HOME, registryPath: reg } as never), k0, "状态变化 = 真变化");
	} finally {
		rmSync(reg, { force: true });
	}
});

/** 测试辅助：records → model 判变键（S2 c8：boardChangeKey 独立出口退役后的等价出口）。 */
function modelChangeKeyOfRecords(records: TabRecord[], ownership?: unknown, opts?: { homeProject?: string; registryPath?: string; countingUnavailable?: string }): string {
	return modelChangeKey(buildBoardModel({ records, ...(ownership ? { ownership: ownership as never } : {}), ...(opts?.homeProject !== undefined ? { homeProject: opts.homeProject } : {}), ...(opts?.registryPath ? { foreignPmRegistryPath: opts.registryPath } : {}), ...(opts?.countingUnavailable ? { countingUnavailable: opts.countingUnavailable } : {}) }));
}
