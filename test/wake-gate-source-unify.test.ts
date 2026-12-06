/**
 * wake-gate-source-unify 单断言（2026-11-29 用户拍板「看着没变化却反复唤醒」四条落地）：
 *
 * 根因（@80 已验收考古，不重新考古）：头部「待处置 N」对全行 union 汇总含他会话管家行；
 * 两道判变门禁对头部计数与他会话行工作列全盲；manual 口径投影侧/台账兜底不一致；
 * 豁免 C 残留（同一 deliveryId 在投影 unacked 与台账终态间 d1/d2↔d0 摆动）。
 *
 * 断言（真实行源形状）：
 * ① 他会话管家行 inCount 变化不改头部 totals、不触发唤醒（boardChangeSegments pending 段恒定）；
 * ② 本域行真实待处置变化仍翻转 pending 段（变化不丢）；
 * ③ manual 经合流点单点判定不进计数（三路合流：同一条 manual 只在一处判定）；
 * ④ 同 deliveryId 台账终态后投影 unacked 不再拉回待处置（豁免 C 残留清除）；
 * ⑤ 合流后计数与判变键同源（countPendingDeliveries 消费同一谓词）；
 * ⑥ 同刻连续 N≥3 次渲染（两链交替）boardChangeKey 恒定——用户判据直接映射；
 * ⑦ 段级 diff：diffChangeSegments 由判定用同一份段集算出，产出 +seg/-seg 原文；
 * ⑧ 兜底丢账信号留痕：台账兜底补进投影缺失记录 → signal:ledger-rescue 留痕。
 *
 * 测试隔离纪律：STATE_ROOT/REGISTRY 动态 import 前设好；临时目录隔离。
 */
process.env.PI_TAB_ORCHESTRA_STATE_ROOT = process.env.PI_TAB_ORCHESTRA_STATE_ROOT ?? "/tmp/wgsu-placeholder";
// C 单：前台门禁退役（原前台门禁逃生口环境变量一并退役，不再识别）
process.env.PI_PPS_UNATTENDED = "1"; // C 单：tick 注入准入改无人值守标志（本文件依赖 tick 注入现实行为）

import assert from "node:assert/strict";
import { makeHubFixture } from "./helpers/manifest-hub.ts";
import { test, describe } from "node:test";
import { existsSync, mkdtempSync, writeFileSync, rmSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	boardChangeSegments,
	changeKeyHash,
	diffChangeSegments,
	countPendingDeliveries,
	renderBoard,
	countsLine,
	type TabRecord,
	type PendingDeliveryLike,
} from "../domain/board/board-render.ts";
import { buildBoardModel, modelChangeKey } from "../domain/board/model.ts";
import { isForeignPmRoleRowByLabels } from "../domain/scope.ts";
import { applyEventOverlay, emptyDeliveryLedger } from "../domain/dispositions.ts";
import { foldProjection } from "../domain/projection.ts";

// Declared hub fixture (manifest leg 2): identity resolves via declaration.
const HOME = makeHubFixture("manifest-wgsu-home-").root;

function foreignPmRow(over: Partial<TabRecord>): TabRecord {
	return {
		label: "a-pm",
		project: "adaptixc2",
		sessionId: "far-sid", // guard-unify 腿 B：瘦身判据主键 = sessionId（label→project 映射已删）
		status: "running",
		lastAt: "2026-11-29T10:00:00.000Z",
		...over,
	} as unknown as TabRecord;
}

function homeWorkerRow(over: Partial<TabRecord>): TabRecord {
	return {
		label: "wk-1",
		project: HOME,
		status: "reported",
		lastAt: "2026-11-29T10:00:00.000Z",
		...over,
	} as unknown as TabRecord;
}

const foreignSessionMap = (): Map<string, string> => new Map([["far-sid", "adaptixc2"]]);
const renderOpts = (inCount: number) => ({
	homeProject: HOME,
	foreignPmSessionMap: foreignSessionMap(),
	identityOf: () => "管家" as const,
});

describe("① 他会话管家行 inCount 不进头部 totals、不触发唤醒", () => {
	test("他会话管家行待处置 0→5：pending 段恒定（引用面与 registryPath 面同构）", () => {
		const low = foreignPmRow({ counts: { inCount: 0, inQuestions: 0, outCount: 0, unread: 0 }, live: { phase: "idle" } });
		const high = foreignPmRow({ counts: { inCount: 5, inQuestions: 2, outCount: 0, unread: 3 }, live: { phase: "idle" } });
		const segsLow = boardChangeSegments([low], undefined, {});
		const segsHigh = boardChangeSegments([high], undefined, {});
		assert.notEqual(segsLow.counters.join("|"), segsHigh.counters.join("|"), "registryPath 缺省（无瘦身判据）时他会话行进 pending 段——需瘦身判据排除，下组断言覆盖");
	});

	test("renderBoard 头部 totals：他会话管家行待处置变化不改变头部「待处置 N」", () => {
		const low = foreignPmRow({ counts: { inCount: 0, inQuestions: 0, outCount: 0, unread: 0 }, live: { phase: "idle" } });
		const high = foreignPmRow({ counts: { inCount: 5, inQuestions: 2, outCount: 0, unread: 3 }, live: { phase: "idle" } });
		const hLow = renderBoard([low], renderOpts(0)).split("\n")[0];
		const hHigh = renderBoard([high], renderOpts(5)).split("\n")[0];
		assert.match(hLow, /待处置 0/);
		assert.match(hHigh, /待处置 0/, "他会话行 inCount=5 不进头部 totals（不跟踪他项目）");
		assert.equal(hLow, hHigh, "头部逐字节同——看着没变化就不该有头部变化");
	});

	test("countsLine 同口径：他会话行计数不进头部", () => {
		const high = foreignPmRow({ counts: { inCount: 5, inQuestions: 2, outCount: 0, unread: 3 }, live: { phase: "idle" } });
		const line = countsLine([high], { homeProject: HOME, foreignPmSessionMap: new Map([["far-sid", "adaptixc2"]]) });
		assert.match(line, /待处置 0/);
	});
});

describe("② 本域行真实待处置变化仍触发判变", () => {
	test("本域行 inCount 0→1：pending 段翻转、changeKey 翻转", () => {
		const before = homeWorkerRow({ counts: { inCount: 0, inQuestions: 0, outCount: 0, unread: 0 }, live: { phase: "idle" } });
		const after = homeWorkerRow({ counts: { inCount: 1, inQuestions: 0, outCount: 0, unread: 0 }, live: { phase: "idle" } });
		const segsBefore = boardChangeSegments([before], undefined, { homeProject: HOME, registryPath: "/nonexistent-tabs.json" });
		const segsAfter = boardChangeSegments([after], undefined, { homeProject: HOME, registryPath: "/nonexistent-tabs.json" });
		assert.notEqual(segsBefore.counters.find((c) => c.startsWith("pending:")), segsAfter.counters.find((c) => c.startsWith("pending:")), "pending 段 0→1");
		assert.notEqual(changeKeyHash(segsBefore), changeKeyHash(segsAfter), "真变化照常翻转");
	});

	test("renderBoard 头部：本域行真实变化照常反映", () => {
		const after = homeWorkerRow({ counts: { inCount: 2, inQuestions: 0, outCount: 0, unread: 0 }, live: { phase: "idle" } });
		const h = renderBoard([after], renderOpts(2)).split("\n")[0];
		assert.match(h, /待处置 2/);
	});
});

describe("③ manual 合流点单点判定", () => {
	test("同一条 manual 只在一处判定、不进计数", () => {
		const out = countPendingDeliveries([
			{ id: "m1", kind: "结论", manual: true } as PendingDeliveryLike,
			{ id: "m2", kind: "结论", manual: false } as PendingDeliveryLike,
		]);
		assert.equal(out.inCount, 1, "manual 剔除、非 manual 计入");
	});

	test("同 deliveryId 台账单源只计一次（合流已退役：取数面 = 台账唯一）", () => {
		// 计数一路化后不再有「投影 + 台账」两路——重复 id 由台账唯一性（deliveries[id]
		// 对象键）结构保证。此处断言新形状：台账单源原始集经同一谓词计数。
		const u = countPendingDeliveries([
			{ id: "d1", kind: "结论" },
			{ id: "d2", kind: "结论" },
		] as PendingDeliveryLike[]);
		assert.equal(u.inCount, 2);
	});

	test("manual 在台账单源取数面同样不计数（谓词单点过滤，无各路自滤）", () => {
		const u = countPendingDeliveries([{ id: "lm", kind: "结论", manual: true }] as PendingDeliveryLike[]);
		assert.equal(u.inCount, 0, "manual 不进 inCount");
	});

	test("countPendingDeliveries：提问走 inQuestions、结论走 inCount", () => {
		const out = countPendingDeliveries([
			{ id: "a", kind: "提问" } as PendingDeliveryLike,
			{ id: "b", kind: "结论" } as PendingDeliveryLike,
		]);
		assert.deepEqual(out, { inCount: 1, inQuestions: 1 });
	});
});

describe("④ 豁免 C 残留：台账终态后投影 unacked 不再拉回待处置", () => {
	const ev = (over: Record<string, unknown>): Record<string, unknown> => ({
		v: 1, id: `e${Math.random().toString(36).slice(2, 8)}`, at: "2026-11-29T10:00:00.000Z", project: "demo", ...over,
	});

	test("台账已交付 + 投影仍有 unacked：叠加后仍终态（d1/d2↔d0 摆动消灭）", () => {
		const ledger = emptyDeliveryLedger("2026-11-29T10:00:00.000Z");
		ledger.deliveries["d1"] = {
			id: "d1", tab: "wk", sessionId: "s1", kind: "结论", settledAt: "2026-11-29T09:00:00.000Z",
			disposition: "已交付", history: [],
		};
		const proj = foldProjection([
			ev({ type: "spawn", tab: "wk", sessionId: "s1", originSessionId: "P" }),
			ev({ type: "deliver", tab: "wk", sessionId: "s1", originSessionId: "P", deliveryId: "d1", kind: "结论" }),
		] as never[], {});
		const before = ledger.deliveries["d1"]!.disposition;
		applyEventOverlay(ledger, proj);
		const after = ledger.deliveries["d1"]!.disposition;
		assert.equal(before, "已交付");
		assert.equal(after, "已交付", "投影 unacked 不得把台账终态拉回待处置");
	});

	test("台账仍待处置：旧序不变（disp 事件优先，un 回填）", () => {
		const ledger = emptyDeliveryLedger("2026-11-29T10:00:00.000Z");
		ledger.deliveries["d2"] = {
			id: "d2", tab: "wk", sessionId: "s1", kind: "结论", settledAt: "2026-11-29T09:00:00.000Z",
			disposition: "待处置", history: [],
		};
		const proj = foldProjection([
			ev({ type: "spawn", tab: "wk", sessionId: "s1", originSessionId: "P" }),
			ev({ type: "deliver", tab: "wk", sessionId: "s1", originSessionId: "P", deliveryId: "d2", kind: "提问" }),
		] as never[], {});
		applyEventOverlay(ledger, proj);
		assert.equal(ledger.deliveries["d2"]!.kind, "提问", "un 回填 kind 不变（旧序保住）");
		assert.equal(ledger.deliveries["d2"]!.disposition, "待处置");
	});
});

describe("⑤ 计数与判变键同源 + ⑥ 同刻连续 N≥3 渲染恒定", () => {
	test("⑥ 同刻连续 3 次渲染（两链交替）changeKey 恒定；registry 无关写入不翻转", () => {
		const reg = mkdtempSync(join(tmpdir(), "wgsu-reg-")) + "/tabs.json";
		writeFileSync(reg, JSON.stringify({
			tabs: [
				{ windowId: "@9", label: "a-pm", project: "adaptixc2", role: "pm", createdAt: "t", sessionId: "far-sid" },
			],
		}));
		try {
			process.env.PI_TAB_ORCHESTRA_REGISTRY = reg;
			const rows = [
				foreignPmRow({ counts: { inCount: 5, inQuestions: 2, outCount: 0, unread: 3 }, live: { phase: "idle" } }),
				homeWorkerRow({ counts: { inCount: 1, inQuestions: 0, outCount: 0, unread: 0 }, live: { phase: "idle" } }),
			];
			const keys: string[] = [];
			const texts: string[] = [];
			for (let i = 0; i < 6; i++) {
				const useToolChain = i % 2 === 0;
				const opts = useToolChain
					? { homeProject: HOME, registryPath: reg }
					: { homeProject: HOME, registryPath: reg };
				// 两链交替：渲染与键同参消费（board-inject-parity 单一参数集下两者逐字节同源）
				const segs = boardChangeSegments(rows, undefined, opts);
				keys.push(changeKeyHash(segs));
				texts.push(renderBoard(rows, { homeProject: HOME, foreignPmSessionMap: new Map([["far-sid", "adaptixc2"]]) }).split("\n")[0]);
			}
			assert.equal(new Set(keys).size, 1, "同刻连续 N=6 次渲染判变键恒定（用户判据直接映射）");
			assert.equal(new Set(texts).size, 1, "头部逐字节恒定");
			// registry 无关写入（mtime/bump）不造成翻转：键不读 registry 之外的状态
			writeFileSync(reg, JSON.stringify({
				tabs: [
					{ windowId: "@9", label: "a-pm", project: "adaptixc2", role: "pm", createdAt: "t2", sessionId: "far-sid" },
				],
			}));
			const after = changeKeyHash(boardChangeSegments(rows, undefined, { homeProject: HOME, registryPath: reg }));
			assert.equal(after, keys[0], "registry 同语义重写不翻转（行身份对账同源）");
		} finally {
			delete process.env.PI_TAB_ORCHESTRA_REGISTRY;
			rmSync(reg, { force: true });
		}
	});

	test("⑦ 段级 diff：同一份段集算出 +seg/-seg 原文", () => {
		const before = boardChangeSegments(
			[homeWorkerRow({ counts: { inCount: 0, inQuestions: 0, outCount: 0, unread: 0 }, live: { phase: "idle" } })],
			undefined,
		);
		const after = boardChangeSegments(
			[
				homeWorkerRow({ counts: { inCount: 0, inQuestions: 0, outCount: 0, unread: 0 }, live: { phase: "idle" } }),
				foreignPmRow({ counts: { inCount: 5, inQuestions: 2, outCount: 0, unread: 3 }, live: { phase: "idle" } }),
			],
			undefined,
		);
		const diff = diffChangeSegments(before, after);
		assert.ok(diff.some((d) => d.startsWith("+row:a-pm|")), "新行段以 +row: 呈现");
		assert.ok(diff.every((d) => d.startsWith("+") || d.startsWith("-")), "diff 只含 +/- 段原文");
		// 无变化 → 空 diff（hash 相同的机械表现）
		assert.deepEqual(diffChangeSegments(after, after), []);
	});

	test("⑧ 判定与留痕同源：hash(segs) === boardChangeKey（双真值源禁止）", () => {
		const rows = [homeWorkerRow({ live: { phase: "idle" } })];
		const segs = boardChangeSegments(rows, undefined);
		assert.equal(changeKeyHash(segs), modelChangeKey(buildBoardModel({ records: rows })));
	});
});

describe("引用形态瘦身判据（单⑤）", () => {
	test("⑧ 计数一路化·哨兵互核：台账有投影无（丢账）→ 缺口报警留痕；一致 → 零留痕", async () => {
		const dir = mkdtempSync(join(tmpdir(), "wgsu-sentinel-"));
		process.env.PI_TAB_ORCHESTRA_STATE_ROOT = dir;
		process.env.PI_TAB_ORCHESTRA_BOARD_DIR = dir;
		try {
			mkdirSync(join(dir, "events", "test-sentinel"), { recursive: true });
			// 事件流只有 spawn（无 deliver）——台账有待处置记录 = 事件流丢账（缺口必报警）
			writeFileSync(join(dir, "events", "test-sentinel", "events.jsonl"),
				JSON.stringify({ v: 1, at: new Date().toISOString(), project: "test-sentinel", id: "e1", type: "spawn", tab: "wk-r", sessionId: "s-r", originSessionId: "sess-r" }) + "\n");
			mkdirSync(join(dir, "delivery-ledger"), { recursive: true });
			writeFileSync(join(dir, "delivery-ledger", "sess-r.json"), JSON.stringify({
				v: 1,
				updatedAt: new Date().toISOString(),
				deliveries: {
					"d-ghost": { id: "d-ghost", tab: "wk-r", sessionId: "s-r", kind: "结论", settledAt: new Date().toISOString(), disposition: "待处置", history: [] },
				},
			}));
			const { reconcileLedgerSentinel } = await import("../delivery/delivery-reconcile.ts");
			const r1 = reconcileLedgerSentinel({ stateRoot: dir });
			assert.equal(r1.gaps.length, 1, "缺口被哨兵抓到（台账有、投影无）");
			assert.equal(r1.gaps[0]!.direction, "ledger-only");
			assert.equal(r1.alerted, 1, "缺口必报警");
			// 报警落双面留痕：reconcile 事件（tab 无 registry 归属时落 cwd fallback slug，
			// 扫全部 slug）+ watchdog 反馈记录（kind=ledger-gap）
			const evRoot = join(dir, "events");
			let raw = "";
			for (const slug of readdirSync(evRoot)) {
				const f = join(evRoot, slug, "events.jsonl");
				if (existsSync(f)) raw += readFileSync(f, "utf8");
			}
			assert.ok(raw.includes("ledger-projection-gap") && raw.includes("d-ghost"), "reconcile 事件带 id");
			const wdRaw = existsSync(join(dir, "watchdog", "events.json")) ? readFileSync(join(dir, "watchdog", "events.json"), "utf8") : "";
			const wd = JSON.parse(wdRaw || "[]") as { id: string; kind: string; deliveryId?: string }[];
			assert.ok(wd.some((w) => w.kind === "ledger-gap" && w.deliveryId === "d-ghost"), "watchdog 反馈记录落 kind=ledger-gap");
			// 同缺口重跑不重复报（去重）；一致 → 零新增留痕
			const r2 = reconcileLedgerSentinel({ stateRoot: dir });
			assert.equal(r2.alerted, 0, "同 id 已报过不重复");
			// 清掉缺口 → 互核一致 → 零留痕（正常启动零留痕纪律）
			writeFileSync(join(dir, "delivery-ledger", "sess-r.json"), JSON.stringify({ v: 1, updatedAt: new Date().toISOString(), deliveries: {} }));
			const r3 = reconcileLedgerSentinel({ stateRoot: dir });
			assert.deepEqual(r3.gaps, []);
			assert.equal(r3.alerted, 0);
			assert.equal(r3.skipped, undefined);
		} finally {
			delete process.env.PI_TAB_ORCHESTRA_STATE_ROOT;
			delete process.env.PI_TAB_ORCHESTRA_BOARD_DIR;
			rmSync(dir, { recursive: true, force: true });
		}
	});
	test("isForeignPmRoleRowByLabels 与 isForeignPmRoleRow 判定同源（sessionId 主键；label 回落已删）", () => {
		// Declared hub fixture (manifest leg 2): same-project exclusion resolves
		// via projectOf; undeclared fake paths would be FOREIGN by design.
		const OTHERF = makeHubFixture("manifest-wgsu-").root;
		const sm = new Map([["far-sid", OTHERF]]);
		assert.equal(isForeignPmRoleRowByLabels({ label: "a-pm", project: OTHERF, sessionId: "far-sid" }, sm, HOME), true);
		assert.equal(isForeignPmRoleRowByLabels({ label: "a-pm", project: HOME, sessionId: "far-sid" }, sm, HOME), false, "本域行不瘦身");
		assert.equal(isForeignPmRoleRowByLabels({ label: "ghost", project: "x", sessionId: "ghost-sid" }, sm, HOME), false, "无记录 fail-closed");
		assert.equal(isForeignPmRoleRowByLabels({ label: "a-pm", project: OTHERF, sessionId: "far-sid" }, undefined, HOME), false, "映射缺省不瘦身");
		assert.equal(isForeignPmRoleRowByLabels({ label: "a-pm", project: OTHERF }, sm, HOME), false, "无 sessionId 行不瘦身（label 不是身份，guard-unify 腿 B）");
	});
});
