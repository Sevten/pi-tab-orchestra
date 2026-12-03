/**
 * 假唤醒修复 A+B+C 三方案断言（wake-gate-fix-abc 单，2026-11-28 用户拍板）。
 *
 * 根因（@43·wake-gate-false-wake 报告三层）：
 * ① 判变双口径分叉：指纹=行键 vs 呈现面=渲染全文（嵌 wallclock/轮数/ctx 易变列）
 *    → 17:44 形态：轮数/最后回复列漂移被全文比对误判「变」（搭便车照发）；
 * ② 基线 undefined「首见必投」：tree-switch/session_start 重置呈现面基线后，
 *    no-change 早退不重锚，首个指纹翻转被 wakeDeliveryForm 判成 turn（19:00 形态）；
 * ③ 自伤翻转不豁免：PM 自己 ack 清账（d1→d0）翻转指纹，经前台门禁延迟以 idle
 *    形态送达——「变化是本会话自己的处置，不是世界的新事态」。
 *
 * 修复三件：
 * A（基线重锚）：呈现面基线重置点同步标记 needsReanchor，下个 idle tick 锚定不投；
 * B（行键判变）：wakeDeliveryForm 判变改用 boardChangeKey 稳定列键（与渲染面同源、
 *   剥离 wallclock 派生列），lastPushedBoardText 只保留投递内容/搭便车去重职责；
 * C（自伤豁免）：fold 层剔除本会话 ack/void 的观察面贡献（unacked/lastDisposition/
 *   voidedIds 前态保持）——deliverCount/ackCount 照记（账面可追溯），指纹不翻转。
 *
 * 测试隔离纪律（与 wake-gate-tighten 同款）：STATE_ROOT 动态 import 前设好；
 * 前台门禁逃生口关闭；每用例自建临时状态根 + harness。
 */
process.env.PI_TAB_ORCHESTRA_STATE_ROOT = process.env.PI_TAB_ORCHESTRA_STATE_ROOT ?? "/tmp/wake-fix-abc-placeholder";
// C 单：前台门禁退役（原前台门禁逃生口环境变量一并退役，不再识别）
process.env.PI_PPS_UNATTENDED = "1"; // C 单：tick 注入准入改无人值守标志（本文件依赖 tick 注入现实行为）

import assert from "node:assert/strict";
import { test, describe } from "node:test";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TAB_ENV_VAR } from "../core/tab-env.ts";
import { wakeDeliveryForm, type TabRecord } from "../domain/board/board-render.ts";
import { buildBoardModel, modelChangeKey } from "../domain/board/model.ts";
import { foldProjection } from "../domain/projection.ts";

const sleepMs = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function waitUntil(cond: () => boolean, timeoutMs = 5000, step = 40): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (cond()) return;
		await sleepMs(step);
	}
	throw new Error("waitUntil 超时");
}

function readWakeGateEvents(root: string): { reason: string; source?: string }[] {
	const out: { reason: string; source?: string }[] = [];
	const evRoot = join(root, "events");
	let slugs: string[] = [];
	try { slugs = readdirSync(evRoot); } catch { return out; }
	for (const slug of slugs) {
		try {
			const t = readFileSync(join(evRoot, slug, "events.jsonl"), "utf8");
			for (const line of t.split("\n")) {
				if (!line.trim()) continue;
				try {
					const e = JSON.parse(line);
					if (e.type === "wake-gate") out.push({ reason: e.reason, source: e.source });
				} catch { /* 跳过坏行 */ }
			}
		} catch { /* slug 无日志 */ }
	}
	return out;
}

interface Harness {
	dir: string;
	sent: { customType: string; content: string }[];
	handlers: Map<string, (event: unknown, ctx: unknown) => Promise<unknown> | unknown>;
	entries: unknown[];
	/** fakePi 注册面（makeHarness 装配；测试经 default(h.fakePi) 装载扩展）。 */
	fakePi: unknown;
}

function makeHarness(): Harness {
	const dir = mkdtempSync(join(tmpdir(), "pps-wake-abc-"));
	const sent: Harness["sent"] = [];
	const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<unknown> | unknown>();
	const entries: unknown[] = [];
	const fakePi = {
		on: (event: string, handler: (event: unknown, ctx: unknown) => Promise<unknown> | unknown) => { handlers.set(event, handler); },
		sendUserMessage: (content: string) => { sent.push({ customType: "user-message", content }); },
		sendMessage: (msg: { customType: string; content: string }) => { sent.push({ customType: msg.customType, content: msg.content }); },
		registerMessageRenderer: () => {},
		registerCommand: () => {},
	};
	const h: Harness = { dir, sent, handlers, entries, fakePi };
	delete process.env[TAB_ENV_VAR];
	process.env.PI_TAB_ORCHESTRA_STATE_ROOT = dir;
	process.env.PI_TAB_ORCHESTRA_BOARD_DIR = dir;
	process.env.PI_TAB_ORCHESTRA_BOARD_TTL_MS = String(7 * 24 * 3600 * 1000);
	process.env.PI_PPS_BOARD_TICK_MS = "250";
	return h;
}

function cleanup(h: Harness): void {
	delete process.env.PI_TAB_ORCHESTRA_STATE_ROOT;
	delete process.env.PI_TAB_ORCHESTRA_BOARD_DIR;
	delete process.env.PI_TAB_ORCHESTRA_BOARD_TTL_MS;
	delete process.env.PI_PPS_BOARD_TICK_MS;
	rmSync(h.dir, { recursive: true, force: true });
}

function ctxOf(h: Harness): unknown {
	return {
		sessionManager: { getSessionId: () => "sess-abc", getEntries: () => h.entries, getSessionFile: () => undefined },
		ui: { notify: () => {} },
		cwd: process.cwd(),
	};
}

function pinPmRole(h: Harness): void {
	process.env.PI_TAB_ORCHESTRA_REGISTRY = join(h.dir, "tabs.json");
	writeFileSync(join(h.dir, "tabs.json"), JSON.stringify({
		tabs: [{ label: "pm-harness", project: process.cwd(), windowId: "@pm-harness", sessionId: "sess-abc", role: "pm" }],
	}));
}

/** 派遣快照种子（origin-retire 单）：契约在身唯一判据 = 快照 dispatched 自报。 */
function seedDispatched(h: Harness, sessionId: string, label: string): void {
	mkdirSync(join(h.dir, "ctl"), { recursive: true });
	writeFileSync(join(h.dir, "ctl", `${sessionId}.status.json`), JSON.stringify({
		v: 1, sessionId, label, project: process.cwd(), dispatched: true,
		phase: "idle", failStreak: 0, lastEventAt: new Date().toISOString(), usage: { contextLevel: 0.1 }, lastTools: [],
	}));
}

const evLine = (project: string, e: Record<string, unknown>): string =>
	JSON.stringify({ v: 1, at: new Date().toISOString(), project, ...e }) + "\n";

async function waitAnchored(h: Harness): Promise<void> {
	await waitUntil(() => {
		const evs = readWakeGateEvents(h.dir);
		return evs.some((e) => e.reason === "anchored" || e.reason === "no-change" || e.reason.startsWith("anchored:"));
	});
}

/* ---------------- B：boardChangeKey 稳定列键（纯函数面） ---------------- */

describe("B：boardChangeKey 稳定列键——wallclock/轮数漂移不判变", () => {
	const base: TabRecord = {
		label: "wk-1",
		project: "demo",
		status: "reported",
		lastAt: new Date().toISOString(),
		live: { phase: "running", turns: 3, startedAt: new Date(Date.now() - 120_000).toISOString(), ctxPercent: 40 },
	};

	test("对话轮数/运行时长/上下文漂移 → 同一 changeKey（wallclock 派生列剥离）", () => {
		const before = modelChangeKeyOfRecords([base]);
		const drifted: TabRecord = {
			...base,
			live: { ...base.live!, turns: 17, startedAt: new Date(Date.now() - 600_000).toISOString(), ctxPercent: 88 },
		};
		assert.equal(modelChangeKeyOfRecords([drifted]), before, "轮数/时长/ctx 漂移不翻转呈现面判变键（17:44 形态修复）");
	});

	test("行集实质变化 → changeKey 翻转（真变化不丢）", () => {
		const before = modelChangeKeyOfRecords([base]);
		const delivered: TabRecord = { ...base, status: "reported", lastDeliverSummary: "结论落地", lastDeliverAt: new Date().toISOString() };
		assert.notEqual(modelChangeKeyOfRecords([delivered]), before, "最后回复列变化 = 真变化，照常翻转");
		const exited: TabRecord = { ...base, status: "exited" };
		assert.notEqual(modelChangeKeyOfRecords([exited]), before, "退场变化照常翻转");
	});

	test("wakeDeliveryForm：changeKey 路径取代全文比对；无 changeKey 退回全文（兼容）", () => {
		const ROW = "[tab 看板] 活窗 1";
		// 行键同而全文漂移 → silent（B 主口径）
		assert.equal(
			wakeDeliveryForm({ boardText: "漂移后的全文", lastPushed: "漂移前的全文", tailSentThisTurn: false, changeKey: "K1", lastPushedChangeKey: "K1" }),
			"silent",
			"changeKey 同 → wallclock 漂移不重投",
		);
		// 行键异 → turn（真变化）
		assert.equal(
			wakeDeliveryForm({ boardText: ROW, lastPushed: ROW, tailSentThisTurn: false, changeKey: "K2", lastPushedChangeKey: "K1" }),
			"turn",
			"changeKey 翻转 → 照常起回合",
		);
		// 首见（lastPushedChangeKey undefined）→ turn（首见必投语义不破）
		assert.equal(
			wakeDeliveryForm({ boardText: ROW, lastPushed: undefined, tailSentThisTurn: false, changeKey: "K1" }),
			"turn",
			"首见恒 turn",
		);
		// 旧调用方（不带 changeKey）退回全文比对
		assert.equal(wakeDeliveryForm({ boardText: ROW, lastPushed: ROW, tailSentThisTurn: false }), "silent");
		assert.equal(wakeDeliveryForm({ boardText: "B", lastPushed: "A", tailSentThisTurn: false }), "turn");
	});
});

/* ---------------- C：fold 层自伤豁免 ---------------- */

describe("C：fold 层自伤豁免——本会话 ack/void 不翻转指纹观察面", () => {
	const ev = (over: Record<string, unknown>): Record<string, unknown> => ({
		v: 1, id: `e${Math.random().toString(36).slice(2, 8)}`, at: "2026-11-28T10:00:00.000Z", project: "demo", ...over,
	});

	test("本会话 ack（originSessionId = 本会话）→ ackCount 豁免（观察面计数不涨），账面态读法无关（board-ledger-single-read 单 2026-11-30）", () => {
		const base = [ev({ type: "spawn", tab: "wk", sessionId: "s-wk", originSessionId: "ME" }), ev({ type: "deliver", tab: "wk", sessionId: "s-wk", originSessionId: "ME", deliveryId: "d1", kind: "结论" })];
		const withSelfAck = [...base, ev({ type: "ack", tab: "wk", sessionId: "s-wk", originSessionId: "ME", deliveryId: "d1", disposition: "已交付" })];
		const self = foldProjection(withSelfAck as never[], { selfOrigin: "ME" });
		const full = foldProjection(withSelfAck as never[], {});
		// 账面态（lastDisposition/unacked）读法无关——豁免只豁 ackCount。
		// 旧口径（修复单 C）连账面一起豁免：selfOrigin fold 留 unacked、full fold
		// 落已交付并写快照 → 同一账面在两种读法/快照命中间摆动（18:36 已退行
		// 待处置 1↔0 反复翻转→判变→无新事项唤醒的实证根因，board-ledger-single-read 单根治）。
		assert.equal(self.tabs.get("s-wk")!.unacked.size, 0, "本会话 ack 清 unacked（账面态读法无关）");
		assert.deepEqual([...self.tabs.get("s-wk")!.lastDisposition.entries()].sort(), [...full.tabs.get("s-wk")!.lastDisposition.entries()].sort(), "lastDisposition 两读法一致");
		assert.equal(self.tabs.get("s-wk")!.ackCount, 0, "本会话 ackCount 豁免（指纹计数面稳定）");
		assert.equal(full.tabs.get("s-wk")!.ackCount, 1, "full fold ackCount 照记");
	});

	test("他会话 ack 照常清账（真世界变化不吞）", () => {
		const base = [ev({ type: "spawn", tab: "wk", sessionId: "s-wk", originSessionId: "ME" }), ev({ type: "deliver", tab: "wk", sessionId: "s-wk", originSessionId: "ME", deliveryId: "d1", kind: "结论" })];
		const withOtherAck = [...base, ev({ type: "ack", tab: "wk", sessionId: "s-wk", originSessionId: "OTHER", deliveryId: "d1", disposition: "已交付" })];
		const after = foldProjection(withOtherAck as never[], { selfOrigin: "ME" });
		assert.equal(after.tabs.get("s-wk")!.unacked.size, 0, "他会话 ack 照常清账（指纹翻转）");
	});

	test("项目键回退判据：无 origin 的 ack 落在本会话项目 → 豁免；他项目 → 照常", () => {
		const base = [ev({ type: "spawn", tab: "wk", sessionId: "s-wk", originSessionId: "ME" }), ev({ type: "deliver", tab: "wk", sessionId: "s-wk", originSessionId: "ME", deliveryId: "d1", kind: "结论" })];
		const selfProject = foldProjection([...base, ev({ type: "ack", tab: "wk", sessionId: "s-wk", deliveryId: "d1", disposition: "已交付", project: "/home/me/proj" })] as never[], { selfOrigin: "ME", selfProject: "/home/me/proj" });
		assert.equal(selfProject.tabs.get("s-wk")!.ackCount, 0, "项目键同源回退豁免（basename 归一）——豁免只落 ackCount");
		const otherProject = foldProjection([...base, ev({ type: "ack", tab: "wk", sessionId: "s-wk", deliveryId: "d1", disposition: "已交付", project: "/other/place" })] as never[], { selfOrigin: "ME", selfProject: "/home/me/proj" });
		assert.equal(otherProject.tabs.get("s-wk")!.unacked.size, 0, "他项目 ack 照常 fold");
	});

	test("不传 selfOrigin/selfProject → 全量 fold（旧口径不变）", () => {
		const base = [ev({ type: "spawn", tab: "wk", sessionId: "s-wk", originSessionId: "ME" }), ev({ type: "deliver", tab: "wk", sessionId: "s-wk", originSessionId: "ME", deliveryId: "d1", kind: "结论" })];
		const withAck = [...base, ev({ type: "ack", tab: "wk", sessionId: "s-wk", originSessionId: "ME", deliveryId: "d1", disposition: "已交付" })];
		const after = foldProjection(withAck as never[], {});
		assert.equal(after.tabs.get("s-wk")!.unacked.size, 0, "旧口径：ack 照常清账（调用方未声明豁免）");
	});
});

/* ---------------- A + 端到端：tree-switch 后首翻转不 turn；19:00 形态复现 ---------------- */

describe("A + ③ 端到端：基线重锚与自 ack 不唤醒（19:00 形态回归）", () => {
	test("A：tree-switch 重置后首个 idle tick 重锚不投（anchored:reanchor）", async () => {
		const h = makeHarness();
		pinPmRole(h);
		seedDispatched(h, "s-a", "wk-a");
		seedDispatched(h, "s-e", "wk-e");
		process.env.PI_PPS_IDLE_PUSH_MIN = "0.001";
		try {
			const mod = await import("../board/board.ts");
			(mod as { resetWakeGate(): void }).resetWakeGate();
			(mod as { default: (pi: unknown) => void }).default(h.fakePi);
			const ctx = ctxOf(h);
			await h.handlers.get("session_start")!({}, ctx);
			const { resetWakeBudget } = await import("../domain/board/board-render.ts");
			resetWakeBudget();
			// 工人 + 交付先落盘并锚定基线（含待处置 1）
			mkdirSync(join(h.dir, "events", "abc-a"), { recursive: true });
			appendFileSync(join(h.dir, "events", "abc-a", "events.jsonl"), evLine("abc-a", { id: "e1", type: "spawn", tab: "wk-a", sessionId: "s-a", project: process.cwd() }));
			appendFileSync(join(h.dir, "events", "abc-a", "events.jsonl"), evLine("abc-a", { id: "e2", type: "deliver", tab: "wk-a", sessionId: "s-a", deliveryId: "d1", kind: "结论", summary: "活干完了" }));
			await waitAnchored(h);
			await sleepMs(300);
			// tree-switch：呈现面基线重置 + needsReanchor 标记
			await h.handlers.get("session_tree")!({ newLeafId: "b", oldLeafId: "a" }, ctx);
			await sleepMs(600); // 让重锚 tick 走完
			// 重锚留痕带独立 reason（anchored:reanchor），但与 anchored 共用 60s 节流键
			//（logWakeGate 按首段节流）——本用例紧跟 anchored 后触发，留痕可能被节流吞，
			// 故以行为断言为主（首翻转不 turn 即 A 生效的机械表现）。
			const evs = readWakeGateEvents(h.dir);
			assert.equal(h.sent.length, 0, "tree-switch 后无变化 tick 不投递（A 止血：不再首见必投）");
			// 重锚后的真变化照常唤醒（语义保住）
			appendFileSync(join(h.dir, "events", "abc-a", "events.jsonl"), evLine("abc-a", { id: "e3", type: "deliver", tab: "wk-a", sessionId: "s-a", deliveryId: "d2", kind: "结论", summary: "第二件事完成" }));
			await waitUntil(() => h.sent.length >= 1, 6000);
			assert.ok(h.sent.length >= 1, "重锚后真变化照常唤醒（变化不丢）");
		} finally {
			delete process.env.PI_PPS_IDLE_PUSH_MIN;
			delete process.env.PI_TAB_ORCHESTRA_REGISTRY;
			cleanup(h);
		}
	});

	test("③ 端到端（19:00 形态）：PM 自 ack → 延迟 tick → 不起回合；他会话交付照常唤醒", async () => {
		const h = makeHarness();
		pinPmRole(h);
		seedDispatched(h, "s-a", "wk-a");
		seedDispatched(h, "s-e", "wk-e");
		process.env.PI_PPS_IDLE_PUSH_MIN = "0.001";
		try {
			const mod = await import("../board/board.ts");
			(mod as { resetWakeGate(): void }).resetWakeGate();
			(mod as { default: (pi: unknown) => void }).default(h.fakePi);
			const ctx = ctxOf(h);
			await h.handlers.get("session_start")!({}, ctx);
			const { resetWakeBudget } = await import("../domain/board/board-render.ts");
			resetWakeBudget();
			// 场地：工人 + 一笔待处置结论，锚定基线（d1 态）
			mkdirSync(join(h.dir, "events", "abc-e2e"), { recursive: true });
			appendFileSync(join(h.dir, "events", "abc-e2e", "events.jsonl"), evLine("abc-e2e", { id: "e1", type: "spawn", tab: "wk-e", sessionId: "s-e", project: process.cwd() }));
			appendFileSync(join(h.dir, "events", "abc-e2e", "events.jsonl"), evLine("abc-e2e", { id: "e2", type: "deliver", tab: "wk-e", sessionId: "s-e", deliveryId: "d1", kind: "结论", summary: "验收清单" }));
			await waitAnchored(h);
			await sleepMs(300);
			const sentAfterAnchor = h.sent.length;
			// PM 自 ack（board-ledger-single-read 单 2026-11-30 全链路形态）：tab_ack 写点
			// = ack 事件带本会话 originSessionId + 出口锚定（anchorWakeBaseline 与事件写盘
			// 同点——账面读法无关后，「我清了自己的账」的指纹稳定由锚点③承担；
			// 旧「无 anchor 延迟 tick」时序在单一读点世界=账面真变化，照唤醒）。
			appendFileSync(join(h.dir, "events", "abc-e2e", "events.jsonl"), evLine("abc-e2e", { id: "e3", type: "ack", tab: "wk-e", sessionId: "s-e", deliveryId: "d1", disposition: "已交付" }));
			(mod as { anchorWakeBaseline(): void }).anchorWakeBaseline();
			await sleepMs(600);
			assert.equal(h.sent.length, sentAfterAnchor, "19:00 形态：PM 自 ack + 出口锚定 → idle tick 不起回合（作者免报全链路）");
			// 他会话交付照常唤醒（既有语义保住）
			appendFileSync(join(h.dir, "events", "abc-e2e", "events.jsonl"), evLine("abc-e2e", { id: "e4", type: "deliver", tab: "wk-e", sessionId: "s-e", deliveryId: "d2", kind: "结论", summary: "新事态发生" }));
			await waitUntil(() => h.sent.length > sentAfterAnchor, 6000);
			assert.ok(h.sent.length > sentAfterAnchor, "他会话交付照常唤醒（真变化不吞）");
		} finally {
			delete process.env.PI_PPS_IDLE_PUSH_MIN;
			delete process.env.PI_TAB_ORCHESTRA_REGISTRY;
			cleanup(h);
		}
	});
});

/** 测试辅助：records → model 判变键（S2 c8：boardChangeKey 独立出口退役后的等价出口）。 */
function modelChangeKeyOfRecords(records: TabRecord[], ownership?: unknown, opts?: { homeProject?: string; registryPath?: string; countingUnavailable?: string }): string {
	return modelChangeKey(buildBoardModel({ records, ...(ownership ? { ownership: ownership as never } : {}), ...(opts?.homeProject !== undefined ? { homeProject: opts.homeProject } : {}), ...(opts?.registryPath ? { foreignPmRegistryPath: opts.registryPath } : {}), ...(opts?.countingUnavailable ? { countingUnavailable: opts.countingUnavailable } : {}) }));
}
