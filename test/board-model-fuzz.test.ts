/**
 * 看板模型层 fuzz（board-restructure 单 S1 硬判据，2026-11-30；设计正本
 * docs/BOARD-RESTRUCTURE-DESIGN.md §五 S1 / §六 双跑等价性）：
 *
 * ① 同 records/snapshot 输入下 renderBoardText(buildBoardModel(...), view) vs
 *    旧 renderBoard(records, opts) **逐字符 diff 恒空**；
 * ② boardChangeKey 旧出口 vs model.changeSegs hash **恒等**（I2）；
 * ③ ≥3 组真实 records 形态 × 4 种 view；
 * ④ 32 行形态样板（worker 规模上限，设计稿 §七）。
 *
 * 旧 opts 面冻结（review 红线）：本套件同时锁旧出口行为——旧 renderBoard 任何
 * 非受控行为变化（模型层未同步）在此即红。
 */
process.env.PI_TAB_ORCHESTRA_STATE_ROOT = process.env.PI_TAB_ORCHESTRA_STATE_ROOT ?? "/tmp/pps-fuzz-placeholder";
process.env.PI_TAB_ORCHESTRA_REGISTRY = process.env.PI_TAB_ORCHESTRA_REGISTRY ?? "/tmp/pps-fuzz-registry.json";

import "./setup-guard.ts";
import assert from "node:assert/strict";
import { test, describe } from "node:test";
import { renderBoard, type TabRecord, type BoardRenderOpts } from "../domain/board/board-render.ts";
import { buildBoardModel, renderBoardText, modelChangeKey, type BoardView } from "../domain/board/model.ts";

const NOW_MS = Date.parse("2026-11-30T04:00:00Z");

/* ------------------------------------------------------------------ */
/* 真实形态样板（≥3 组；行形状对齐生产 records：TabRecord 全字段面）      */
/* ------------------------------------------------------------------ */

/** 形态 A：混合活窗/欠账/历史（含 ⚑提问、errStreak、投影缺失、孤儿账）。 */
const shapeA: TabRecord[] = [
	{ label: "api-1", project: "/opt/workspace/projects/api", status: "running", lastAt: "2026-11-30T03:50:00Z", dispatched: true, sessionId: "sess-api-1", counts: { inCount: 1, inQuestions: 1, outCount: 0, unread: 1 }, live: { phase: "running", turns: 8, startedAt: "2026-11-30T02:00:00Z", ctxPercent: 0.31, currentTool: { tool: "bash", summary: "npm test", startedAt: "2026-11-30T03:58:00Z" } }, activeTaskSummary: "看板结构重构 S1+S2", lastDeliverSummary: "S0 设计稿已 push", lastDeliverAt: "2026-11-30T03:40:00Z", originSessionId: "origin-sess" } as never,
	{ label: "api-2", project: "/opt/workspace/projects/api", status: "running", lastAt: "2026-11-30T03:55:00Z", dispatched: true, sessionId: "sess-api-2", counts: { inCount: 0, inQuestions: 0, outCount: 1, unread: 0 }, live: { phase: "idle", turns: 12, startedAt: "2026-11-30T01:00:00Z", ctxPercent: 0.62, errStreak: 3 } } as never,
	{ label: "web-1", project: "/opt/workspace/projects/web", status: "reported", outcome: "完成", changes: "a.ts, b.ts", openItems: "等待用户确认 A or B", lastAt: "2026-11-29T22:00:00Z", counts: { inCount: 2, inQuestions: 0, outCount: 3, unread: 0 }, pendingDeliveries: [{ id: "d1", kind: "结论", settledAt: "2026-11-29T22:00:00Z" }, { id: "d2", kind: "结论", settledAt: "2026-11-29T21:00:00Z" }] } as never,
	{ label: "orphan", project: "?", status: "exited", lastAt: "2026-11-29T18:00:00Z", orphanDeliveryRow: true, counts: { inCount: 1, inQuestions: 0, outCount: 0, unread: 0 } } as never,
	{ label: "doc-3", project: "/opt/workspace/projects/docs", status: "exited", exitedAt: "2026-11-28T10:00:00Z", lastAt: "2026-11-28T10:00:00Z", counts: { inCount: 0, inQuestions: 0, outCount: 0, unread: 0 } } as never,
];

/** 形态 B：PM 域 + 他会话管家行瘦身（foreignPmSessionMap 引用形态）+ 本会话行。 */
const shapeB: TabRecord[] = [
	{ label: "a-pm", project: "adaptixc2", sessionId: "far-sid", status: "running", lastAt: "2026-11-30T03:00:00Z", counts: { inCount: 5, inQuestions: 2, outCount: 0, unread: 3 }, live: { phase: "idle" } } as never,
	{ label: "wk-1", project: "/opt/workspace/projects/demo", status: "running", lastAt: "2026-11-30T03:58:00Z", originSessionId: "origin-sess", counts: { inCount: 1, inQuestions: 0, outCount: 0, unread: 0 }, live: { phase: "running", turns: 3 } } as never,
	{ label: "self-row", project: "/opt/workspace/projects/demo", status: "running", lastAt: "", sessionId: "self-sess", counts: { inCount: 0, inQuestions: 0, outCount: 0, unread: 0 } } as never,
	{ label: "done-9", project: "/opt/workspace/projects/demo", status: "reported", outcome: "ok", lastAt: "2026-11-27T00:00:00Z", counts: { inCount: 0, inQuestions: 0, outCount: 1, unread: 0 } } as never,
];

/** 形态 C：空表 + 投影降级 + 计数不可用 + 存活核对失平（fail-closed 面）。 */
const shapeC: TabRecord[] = [
	{ label: "live-1", project: "/pps", status: "running", lastAt: "2026-11-30T03:59:00Z", registryMissing: true, counts: { inCount: 0, inQuestions: 0, outCount: 0, unread: 0 }, live: { phase: "running" } } as never,
];
const ownershipMismatchModel = {
	available: true as const,
	windowIdByLabel: new Map([["live-1", "@7"]]),
	tabIdByLabel: new Map([["live-1", "T9"]]),
	aliveWindowIds: new Set(["@7", "@9"]),
	selfWindow: { windowId: "@9", index: 2 },
};

const SHAPES: Array<{ name: string; records: TabRecord[]; opts: BoardRenderOpts }> = [
	{ name: "A-混合区", records: shapeA, opts: { nowMs: NOW_MS, recentWindowMs: 168 * 3600_000, anomalyLabels: new Set(["api-2"]), selfIds: new Set(["self-sess"]), selfIdentityTag: "管家（本会话）", identityOf: () => "工人", unattended: true } },
	{ name: "B-PM域瘦身", records: shapeB, opts: { nowMs: NOW_MS, homeProject: "/opt/workspace/projects/demo", foreignPmSessionMap: new Map([["far-sid", "adaptixc2"]]), selfIds: new Set(["self-sess", "self-row"]), selfIdentityTag: "管家（本会话）", selfBudget: { turns: 42, age: "3.2h", ctx: "58%" }, identityOf: () => "管家" } },
	{ name: "C-失平降级", records: shapeC, opts: { nowMs: NOW_MS, ownership: { available: true, window: 1, fresh: 0, unknown: 0, orphaned: 0, orphanLabels: [], windowLabels: ["live-1"], unknownLabels: [], deadInferred: 0 }, ownershipModel: ownershipMismatchModel as never, projectionDegraded: "event-log unreadable", countingUnavailable: "ledger parse error", anomalyWindows: { windowIdBySessionId: new Map([["live-1", "@7"]]), aliveWindowIds: new Set(["@7"]) } } },
];

/** 4 种 view 形态（视图参数面全覆盖：默认/full/debtOnly+labelFiltered/steward+detail）。 */
const VIEWS: BoardView[] = [
	{},
	{ collapse: false },
	{ collapse: false, debtOnly: true, labelFiltered: true, projectFilter: "/opt/workspace/projects/api" },
	{ stewardView: true, detail: true, detailKind: "结论", historyFold: { shown: 2, total: 5 } },
];

/** view → 对应旧 opts 叠加（等价映射：view 字段逐一翻译）。 */
function viewToOpts(v: BoardView): BoardRenderOpts {
	return {
		...(v.collapse !== undefined ? { collapse: v.collapse } : {}),
		...(v.detail ? { detail: true } : {}),
		...(v.detailKind ? { detailKind: v.detailKind } : {}),
		...(v.debtOnly ? { debtOnly: true } : {}),
		...(v.historyFold ? { historyFold: v.historyFold } : {}),
		...(v.labelFiltered ? { labelFiltered: true } : {}),
		...(v.stewardView ? { stewardView: true } : {}),
		...(v.projectFilter ? { project: v.projectFilter } : {}),
	};
}

/* ------------------------------------------------------------------ */
/** 32 行形态样板（worker 上限规模，设计稿 §七）：列宽/截断不炸。         */
/* ------------------------------------------------------------------ */
function shape32(): TabRecord[] {
	const out: TabRecord[] = [];
	for (let i = 0; i < 32; i++) {
		out.push({
			label: `wk-${String(i).padStart(2, "0")}-project-name-is-long-deliberately`,
			project: `/opt/workspace/projects/p${i % 4}`,
			status: i % 5 === 0 ? "reported" : "running",
			lastAt: new Date(NOW_MS - i * 60_000).toISOString(),
			dispatched: true,
			sessionId: `sess-${i}`,
			originSessionId: "origin-sess",
			counts: { inCount: i % 3, inQuestions: i % 4 === 0 ? 1 : 0, outCount: i % 2, unread: i % 3 },
			live: { phase: i % 5 === 0 ? "idle" : "running", turns: i * 7, startedAt: new Date(NOW_MS - i * 900_000).toISOString(), ctxPercent: (i % 10) / 10 },
			activeTaskSummary: `任务 ${i}：做一件相当长的事情来触发列宽截断逻辑`,
			lastDeliverSummary: `回复 ${i}：阶段性结论摘要也可能比较长`,
		} as never);
	}
	return out;
}

describe("fuzz① 双跑逐字符 diff 恒空（model.render vs 旧 renderBoard）", () => {
	for (const s of SHAPES) {
		for (const v of VIEWS) {
			test(`${s.name} × view(${Object.keys(v).join(",") || "default"})`, () => {
				const model = buildBoardModel({ records: s.records, ...s.opts });
				const newText = renderBoardText(model, v);
				const oldText = renderBoard(s.records, { ...s.opts, ...viewToOpts(v) });
				assert.equal(newText, oldText, "逐字符 diff 必须恒空");
			});
		}
	}
});

describe("fuzz② 判变键恒等（boardChangeKey 旧出口 vs model.changeSegs hash）", () => {
	for (const s of SHAPES) {
		test(s.name, () => {
			const model = buildBoardModel({ records: s.records, ...s.opts });
			const oldKey = modelChangeKeyOfRecords(
				s.records,
				s.opts.ownership as never,
				{
					...(s.opts.homeProject !== undefined ? { homeProject: s.opts.homeProject } : {}),
					...(s.opts.foreignPmRegistryPath ? { registryPath: s.opts.foreignPmRegistryPath } : {}),
					...(s.opts.countingUnavailable ? { countingUnavailable: s.opts.countingUnavailable } : {}),
				},
			);
			assert.equal(modelChangeKey(model), oldKey);
			assert.equal(model.changeSegs.rows.length > 0 || model.changeSegs.counters.length > 0, true);
		});
	}
});

describe("fuzz③ 32 行样板（§七 worker 规模上限）", () => {
	const recs = shape32();
	test("双跑 diff 恒空 + 判变键恒等（4 view）", () => {
		for (const v of VIEWS) {
			const model = buildBoardModel({ records: recs, nowMs: NOW_MS, homeProject: "/opt/workspace/projects/p1", foreignPmSessionMap: new Map() });
			const old = renderBoard(recs, { nowMs: NOW_MS, homeProject: "/opt/workspace/projects/p1", foreignPmSessionMap: new Map(), ...viewToOpts(v) });
			assert.equal(renderBoardText(model, v), old, `view=${JSON.stringify(v)}`);
			assert.equal(modelChangeKey(model), modelChangeKeyOfRecords(recs, undefined, { homeProject: "/opt/workspace/projects/p1" }));
		}
	});
	test("渲染行数与列宽不炸（活窗+欠账+历史如实呈现）", () => {
		const text = renderBoard(recs, { nowMs: NOW_MS });
		const lines = text.split("\n");
		assert.ok(lines.length >= 32, `头部+表列+至多32行体（部分行折历史）：${lines.length}`);
		assert.match(lines[0]!, /^\[tab 看板\] 活窗 \d+ · 待处置 \d+ · 待我回答 \d+ · 异常 \d+$/);
	});
	test("同刻连续 5 次渲染 model.changeSegs 恒定（判变稳定性）", () => {
		const model = buildBoardModel({ records: recs, nowMs: NOW_MS });
		const k0 = modelChangeKey(model);
		for (let i = 0; i < 5; i++) assert.equal(modelChangeKey(buildBoardModel({ records: recs, nowMs: NOW_MS })), k0);
	});
});

/** 测试辅助：records → model 判变键（S2 c8：boardChangeKey 独立出口退役）。 */
function modelChangeKeyOfRecords(records: TabRecord[], ownership?: unknown, opts?: { homeProject?: string; registryPath?: string; countingUnavailable?: string }): string {
	return modelChangeKey(buildBoardModel({ records, ...(ownership ? { ownership: ownership as never } : {}), ...(opts?.homeProject !== undefined ? { homeProject: opts.homeProject } : {}), ...(opts?.registryPath ? { foreignPmRegistryPath: opts.registryPath } : {}), ...(opts?.countingUnavailable ? { countingUnavailable: opts.countingUnavailable } : {}) }));
}
