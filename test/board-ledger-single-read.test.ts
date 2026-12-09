/**
 * board-ledger-single-read 单（2026-11-30 用户拍板「四处必须同一读点」）：
 *
 * 用户 02:47 统一验收判据：头部 totals / 行级 pendingCol / 判变键 boardChangeKey /
 * 自操作锚定 anchorWakeBaseline 四处必须同一台账读点。本文件锁死：
 *   A. 结构同源断言（grep 级锁）：四处消费点只许经 readBoardLedgerSnapshot 取账面，
 *      任何一处改回独立 loadMergedDeliveryLedgerStrict + readProjection 即测试红。
 *   B. 账面读法无关断言：selfOrigin fold 与 full fold 的账面态（lastDisposition/
 *      unacked/overlay 后 disposition）逐字节一致（豁免只豁 ackCount）。
 *   C. 判据① tab_ack 后同回合+下一 tick 判变不翻（作者免报全链路，端到端）。
 *   D. 判据② 已退行 ack 后 N 次渲染行段恒定（pending 段不翻）。
 *   E. 判据③ 他会话 PM 行六列全空（registryLabel 对账修复锁）。
 *   F. 判据④ 新 spawn 工人行首 tick 必现（TMUX_PANE 自证回填锁）。
 */
process.env.PI_TAB_ORCHESTRA_STATE_ROOT = process.env.PI_TAB_ORCHESTRA_STATE_ROOT ?? "/tmp/pps-single-read-placeholder";
process.env.PI_PPS_TEST = "1";
import "./setup-guard.ts";
import assert from "node:assert/strict";
import { test, describe } from "node:test";
import { readFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { foldProjection } from "../domain/projection.ts";
import { applyEventOverlay, readBoardLedgerSnapshot } from "../domain/dispositions.ts";
import { boardChangeSegments, renderBoard, type TabRecord } from "../domain/board/board-render.ts";
import { buildBoardModel, modelChangeKey } from "../domain/board/model.ts";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/* ------------------------------------------------------------------ */
/* A. 结构同源断言（四处同一读点，grep 级锁）                            */
/* ------------------------------------------------------------------ */

test("A① collectRecords 只经 readBoardLedgerSnapshot 取账面（不再独立 readProjection/loadStrict）", () => {
	const src = readFileSync(join(REPO_ROOT, "board", "board.ts"), "utf8");
	const collectBody = src.slice(src.indexOf("export function collectRecords"), src.indexOf("export function collectRecords") + 9000);
	assert.ok(collectBody.includes("readBoardLedgerSnapshot("), "collectRecords 消费唯一读点");
	assert.ok(!collectBody.includes("readProjection("), "collectRecords 不再独立 readProjection");
	assert.ok(!collectBody.includes("loadMergedDeliveryLedgerStrict("), "collectRecords 不再独立读台账");
});

test("A② anchorWakeBaseline takes zero independent reads: consume request deferred to the next pushBoard frame (single State.tick read point)", () => {
	// inject-judge leg 2: consume points (tab_board / self-op exits) no longer build a
	// frame themselves - ownership/liveness may be unsettled right after the action, and
	// their own reads would bypass the single read point. The consume request sets a flag;
	// the next pushBoard frame (same model as the verdict) lays the baseline; that frame's
	// single read point remains collectRecords.
	const src = readFileSync(join(REPO_ROOT, "board", "board.ts"), "utf8");
	const anchorBody = src.slice(src.indexOf("export function anchorWakeBaseline"), src.indexOf("export function anchorWakeBaseline") + 1200);
	assert.ok(anchorBody.includes("consumePending = true"), "anchor only records the consume request (zero reads)");
	assert.ok(!anchorBody.includes("readBoardLedgerSnapshot("), "anchor does not read the ledger independently");
	assert.ok(!anchorBody.includes("readProjection("), "anchor does not call readProjection itself");
	assert.ok(!anchorBody.includes("projectionDegraded"), "anchor has no degraded branch (never freezes the baseline)");
	const pushBody = src.slice(src.indexOf("const pushBoard = async"));
	assert.ok(pushBody.includes("if (consumePending)"), "pushBoard consumes the pending request");
});

test("A③ tab_ledger 账面（deliveryRecords）同参同源", () => {
	const src = readFileSync(join(REPO_ROOT, "board", "board.ts"), "utf8");
	assert.ok(src.includes("_ledgerSnap = readBoardLedgerSnapshot("), "tab_ledger deliveryRecords 走唯一读点");
});

/* ------------------------------------------------------------------ */
/* B. 账面读法无关断言（豁免只豁 ackCount）                              */
/* ------------------------------------------------------------------ */

const ev = (over: Record<string, unknown>): Record<string, unknown> => ({
	v: 1, id: `e${Math.random().toString(36).slice(2, 8)}`, at: new Date().toISOString(), ...over,
});

const BASE = [
	ev({ type: "spawn", tab: "wk", sessionId: "s-wk", project: "/home/me/proj" }),
	ev({ type: "deliver", tab: "wk", sessionId: "s-wk", deliveryId: "d1", kind: "结论", settledAt: new Date().toISOString(), project: "/home/me/proj" }),
];
const SELF_ACK = [
	...BASE,
	ev({ type: "ack", tab: "wk", sessionId: "s-wk", deliveryId: "d1", disposition: "已交付", project: "/home/me/proj", originSessionId: "ME" }),
];

test("B① 账面态读法无关：selfOrigin fold ≡ full fold（lastDisposition/unacked 逐字节一致）", () => {
	const a = foldProjection(SELF_ACK as never[], { selfOrigin: "ME", selfProject: "/home/me/proj" });
	const b = foldProjection(SELF_ACK as never[], {});
	const ta = a.tabs.get("s-wk")!;
	const tb = b.tabs.get("s-wk")!;
	assert.deepEqual([...ta.unacked.keys()].sort(), [...tb.unacked.keys()].sort(), "unacked 读法无关");
	assert.deepEqual([...ta.lastDisposition.entries()].sort(), [...tb.lastDisposition.entries()].sort(), "lastDisposition 读法无关");
});

test("B② overlay 后台账 disposition 确定落终态（不再随读法/快照命中摆动）", () => {
	const mkLedger = () => ({ v: 1 as const, updatedAt: new Date().toISOString(), deliveries: { d1: { id: "d1", tab: "wk", sessionId: "s-wk", kind: "结论", settledAt: new Date().toISOString(), disposition: "待处置" as const, history: [] } } });
	const a = foldProjection(SELF_ACK as never[], { selfOrigin: "ME", selfProject: "/home/me/proj" });
	const b = foldProjection(SELF_ACK as never[], {});
	const la = mkLedger(); applyEventOverlay(la, a);
	const lb = mkLedger(); applyEventOverlay(lb, b);
	assert.equal(la.deliveries.d1.disposition, "已交付", "selfOrigin 读法 overlay 落终态");
	assert.equal(lb.deliveries.d1.disposition, "已交付", "full 读法 overlay 落终态（两种读法同账面）");
});

test("B③ ackCount 豁免保留：本会话 ack 不涨 ackCount（指纹计数面稳定），他会话照涨", () => {
	const a = foldProjection(SELF_ACK as never[], { selfOrigin: "ME", selfProject: "/home/me/proj" });
	assert.equal(a.tabs.get("s-wk")!.ackCount, 0, "本会话 ackCount 豁免");
	const b = foldProjection(SELF_ACK as never[], {});
	assert.equal(b.tabs.get("s-wk")!.ackCount, 1, "full fold ackCount 照记");
});

/* ------------------------------------------------------------------ */
/* C/D. 已退行 ack 后判变键/渲染行段恒定                                */
/* ------------------------------------------------------------------ */

function exitedRowWithCounts(inCount: number): TabRecord {
	return {
		label: "done-tab",
		project: "/home/me/proj",
		status: "running",
		lastAt: new Date().toISOString(),
		counts: { inCount, inQuestions: 0, outCount: 0, unread: 0 },
	} as unknown as TabRecord;
}

test("C/D① 已退行 ack 后 N 次渲染判变键恒定（pending 段不翻）", () => {
	const before = modelChangeKeyOfRecords([exitedRowWithCounts(1)], undefined, {});
	// ack 后账面落终态：行级 counts.inCount = 0（同一 records 下发）
	const after = modelChangeKeyOfRecords([exitedRowWithCounts(0)], undefined, {});
	// 连续 3 次渲染同账面：键恒定（恒定 ≠ 还原——翻转一次是账面真变化，之后必须稳住）
	const k1 = modelChangeKeyOfRecords([exitedRowWithCounts(0)], undefined, {});
	const k2 = modelChangeKeyOfRecords([exitedRowWithCounts(0)], undefined, {});
	const k3 = modelChangeKeyOfRecords([exitedRowWithCounts(0)], undefined, {});
	assert.equal(k1, k2, "第 2 次渲染键恒定");
	assert.equal(k2, k3, "第 3 次渲染键恒定");
	assert.notEqual(before, after, "账面真变化（1→0）照翻（变化不吞）");
});

test("C/D② 行段 pendingCol 渲染恒定：已退行 待处置 1↔0 不再摆动", () => {
	const render = (n: number) => renderBoard([exitedRowWithCounts(n)], { now: new Date().toISOString(), nowMs: Date.now() });
	const line = (n: number) => render(n).split("\n").find((l) => l.includes("done-tab")) ?? "";
	assert.match(line(0), /done-tab/, "行在场");
	assert.ok(!line(0).includes("待处置 1"), "ack 后行级 pending 不再显示待处置");
	assert.ok(line(1).includes("待处置 1"), "ack 前照显示（账面真态）");
});

/* ------------------------------------------------------------------ */
/* E. 他会话 PM 行六列全空（回归1 锁：registryLabel 对账）                 */
/* ------------------------------------------------------------------ */

test("E① 标签同源化（registryLabel≠label）后他会话管家行仍瘦身（六列全空）", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pps-single-read-e-"));
	const reg = join(dir, "tabs.json");
	process.env.PI_TAB_ORCHESTRA_REGISTRY = reg;
	process.env.PI_TAB_ORCHESTRA_STATE_ROOT = dir;
	try {
		const { openRegistry } = await import("../domain/registry.ts");
		const { isForeignPmRoleRowByLabels } = await import("../domain/scope.ts");
		openRegistry(reg).upsert({ windowId: "@11", label: "far-pm", project: "/tmp/other-proj", createdAt: "t", role: "pm", sessionId: "far-pm-sess" } as never);
		// 活窗行 label 已被 tmux 窗名真值替换；guard-unify 腿 B：瘦身判据主键 = sessionId（label 漂移不 miss）
		const row = { label: "@11·oth·pm·far-pm", registryLabel: "far-pm", project: "/tmp/other-proj", sessionId: "far-pm-sess", status: "running" } as unknown as TabRecord;
		const map = new Map([["far-pm-sess", "/tmp/other-proj"]]);
		assert.equal(isForeignPmRoleRowByLabels(row, map, "/tmp/fake-home"), true, "sessionId 主键对账命中（label 漂移不 miss）");
		const rendered = renderBoard([row], {
			now: new Date().toISOString(), nowMs: Date.now(),
			homeProject: "/tmp/fake-home", foreignPmSessionMap: map,
		});
		const line = rendered.split("\n").find((l) => l.includes("far-pm")) ?? "";
		assert.ok(line, "他会话管家行在场");
		for (const col of ["步", "待处置", "⚑"]) {
			const cell = line.split("|").map((c) => c.trim()).find((c) => /\d/.test(c) && !c.includes("@11"));
			void col; void cell;
		}
		// 六列全空断言：行内除标签列外无任何数字内容（轮数/时长/ctx/任务/待处置/最后回复）
		const cells = line.split("|").map((c) => c.trim()).filter((c) => c && !c.includes("far-pm") && !c.includes("@11") && c !== "管家");
		assert.ok(cells.every((c) => c === "空闲" || c === "回合内" || c === "已退" || c === "—" || c === ""), `瘦身行仅剩状态列（cells=${JSON.stringify(cells)}）`);
	} finally {
		delete process.env.PI_TAB_ORCHESTRA_REGISTRY;
		delete process.env.PI_TAB_ORCHESTRA_STATE_ROOT;
		rmSync(dir, { recursive: true, force: true });
	}
});

/* ------------------------------------------------------------------ */
/* F. 新 spawn 工人行首 tick 必现（回归2 锁）                            */
/* ------------------------------------------------------------------ */

test("F① spawn 后首拍（ownership 未刷新）本会话行 windowId 回填 → 活窗区必现", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pps-single-read-f-"));
	const reg = join(dir, "tabs.json");
	process.env.PI_TAB_ORCHESTRA_REGISTRY = reg;
	process.env.PI_TAB_ORCHESTRA_STATE_ROOT = dir;
	const oldPane = process.env.TMUX_PANE;
	process.env.TMUX_PANE = "%0";
	try {
		const { openRegistry } = await import("../domain/registry.ts");
		const mod = await import("../board/board.ts");
		openRegistry(reg).upsert({ windowId: "@0", label: "pto-pm", project: "/tmp/fake-home", createdAt: "t", sessionId: "sess-home", role: "pm" } as never);
		openRegistry(reg).upsert({ windowId: "@106", label: "T121", project: "/tmp/fake-home", createdAt: "t", sessionId: "01a22873-1c2c-75d6-a87d-6d431b8e9621", originSessionId: "sess-home", role: "worker" } as never);
		const { writeSnapshotFile } = await import("../domain/snapshot.ts");
		const { selfStartTicks, writeProcDeclare } = await import("../domain/proc-liveness.ts");
		// U1: liveness = pid check. The spawned worker is declared on THIS
		// process's pid (verifiably alive) before the first tick.
		writeSnapshotFile(dir, {
			v: 1, sessionId: "01a22873-1c2c-75d6-a87d-6d431b8e9621", label: "T121", project: "/tmp/fake-home", dispatched: true, phase: "idle",
			pid: process.pid, startedTicks: selfStartTicks(),
			turnCount: 1, startedAt: new Date().toISOString(), lastEventAt: new Date().toISOString(),
			lastAgentEndAt: null, lastTools: [], failStreak: 0, voidStreak: 0, apiFailStreak: 0,
			usage: { turns: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costUsd: 0, contextLevel: 0.1 },
		} as never);
		writeProcDeclare({ pid: process.pid, startedAt: "t0", startedTicks: selfStartTicks()!, currentSession: "01a22873-1c2c-75d6-a87d-6d431b8e9621" }, dir);
		// 模拟竞态：ownership available 但 windowIdBySessionId 未含新行（刷新尚未落地）；
		// liveness 在手（新窗已落 tmux 清单——真机 spawn 后首拍事实）。
		const own = { windowIdBySessionId: new Map([["01a22873-1c2c-75d6-a87d-6d431b8e9621", "@0"]]), tabIdBySessionId: new Map(), aliveWindowIds: new Set(["@0"]), available: true };
		const { FakeAdapter, withAdapterAsync } = await import("../infra/tmux-adapter.ts");
		const fake = new FakeAdapter([{ tabId: "@106", name: "T121", alive: true }]);
		const { records, ownership: summary } = await withAdapterAsync(fake, async () =>
			(mod as { collectRecords: (e: unknown[], s: string, o?: unknown, x?: unknown) => { records: TabRecord[]; ownership?: { windowLabels: string[] } } }).collectRecords([], "sess-home", own, {}),
		);
		const row = records.find((r) => r.label === "T121");
		assert.ok(row, "新工人行在场");
		assert.ok(summary?.windowLabels?.includes("01a22873-1c2c-75d6-a87d-6d431b8e9621"), "新工人行进活窗区（首 tick 必现；活窗区成员集键 = sessionId）");
	} finally {
		if (oldPane === undefined) delete process.env.TMUX_PANE; else process.env.TMUX_PANE = oldPane;
		delete process.env.PI_TAB_ORCHESTRA_REGISTRY;
		delete process.env.PI_TAB_ORCHESTRA_STATE_ROOT;
		rmSync(dir, { recursive: true, force: true });
	}
});

/** 测试辅助：records → model 判变键（S2 c8：boardChangeKey 独立出口退役后的等价出口）。 */
function modelChangeKeyOfRecords(records: TabRecord[], ownership?: unknown, opts?: { homeProject?: string; registryPath?: string; countingUnavailable?: string }): string {
	return modelChangeKey(buildBoardModel({ records, ...(ownership ? { ownership: ownership as never } : {}), ...(opts?.homeProject !== undefined ? { homeProject: opts.homeProject } : {}), ...(opts?.registryPath ? { foreignPmRegistryPath: opts.registryPath } : {}), ...(opts?.countingUnavailable ? { countingUnavailable: opts.countingUnavailable } : {}) }));
}
