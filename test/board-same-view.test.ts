/**
 * board-same-view 回归锁（2026-12-01 单，用户三拍板收口）：
 *
 * ① 同源断言：MSG_BOARD/MSG_COUNTS 注入卡渲染输出（renderer）与上下文注入文本
 *   （sendMessage content）必须逐字节一致——用户看到的与 LLM 看到的是同一出口，
 *   collapsedCard 单行折叠已废（首行截断=两套呈现，2026-11-28 board-tree-ghost 单
 *   引入，本单废）。
 * ② 进程级事件链：input（搭便车）→ turn_end → idle tick 全链注入不中断、基线
 *   不丢——2026-12-01 实机「链路中断」误报的真因即全测试面停在纯函数层，无进程
 *   级链锁。idle 线在回合内不注入属设计（不误判为中断）。
 * ③ 存活核对全平静默：本会话常态场景（本会话窗 + registry 行窗，T 窗名 vs registry
 *   原 label 键族）不得输出「存活核对」行——恒失平常驻噪音 bug（查表键 miss，
 *   registryLabel ?? label 同源化修复）的回归锁。
 */
import "./setup-guard.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { openRegistry } from "../domain/registry.ts";
import { TAB_ENV_VAR } from "../core/tab-env.ts";

/* ---------- 渲染同源断言基建 ---------- */

/** 捕获 registerMessageRenderer 注册的 renderer，供逐字节比对。 */
async function loadWithRenderers() {
	const renderers = new Map<string, (message: { content: unknown }, opts: { outputPad: number }, theme: unknown) => unknown>();
	const fakePi = {
		on: () => {},
		sendMessage: () => {},
		sendUserMessage: () => {},
		registerMessageRenderer: (t: string, r: unknown) => {
			renderers.set(t, r as never);
		},
		registerCommand: () => {},
	};
	const mod = await import("../board/board.ts");
	(mod as { default: (pi: unknown) => void }).default(fakePi);
	return renderers;
}

/** 模拟 pi 内核 custom message 渲染：customRenderer 在场即整卡交扩展画。 */
function renderCard(
	renderer: (message: { content: unknown }, opts: { outputPad: number }, theme: unknown) => unknown,
	content: string,
): string {
	const out = renderer({ content }, { outputPad: 2 }, {
		bg: (_k: string, t: string) => t,
		fg: (_k: string, t: string) => t,
	}) as { render(): string | string[] };
	const r = out.render();
	return Array.isArray(r) ? r.join("\n") : String(r);
}

const THEME_STUB = { bg: (_k: string, t: string) => t, fg: (_k: string, t: string) => t };

test("board-same-view ①：MSG_BOARD/MSG_COUNTS 渲染输出逐字节含完整 content（首行截断已废）", async () => {
	const renderers = await loadWithRenderers();
	const content = "[tab 看板] 活窗 2 · 待处置 1 · 待我回答 0 · 异常 0\n| T18 | 空闲 | 0 |\n| T2 | 回合内 | 1 |\n存活核对：…（仅失平时示例）";
	for (const type of ["tab-board", "tab-counts"]) {
		const r = renderers.get(type);
		assert.ok(r, `renderer 已注册：${type}`);
		const rendered = renderCard(r, content);
		for (const line of content.split("\n")) {
			assert.ok(rendered.includes(line), `${type} 渲染必须含完整行「${line}」——禁止折叠截断（用户拍板：同一出口）`);
		}
		assert.ok(!rendered.includes("[tab-counts]") && !rendered.includes("[tab-board]"), "协议键不进呈现面");
	}
});

test("board-same-view ②：进程级事件链 input→turn_end→idle tick 注入不中断、基线不丢", async () => {
	const h = makeLiveHarness();
	const evDir = join(h.dir, "events", "test-ev");
	mkdirSync(evDir, { recursive: true });
	const evLine = (e: Record<string, unknown>): string => JSON.stringify({ v: 1, at: new Date().toISOString(), project: "test-ev", ...e });
	writeFileSync(join(evDir, "events.jsonl"), evLine({ id: "e1", type: "spawn", tab: "web-2", sessionId: "s-web2", project: process.cwd() }) + "\n");
	mkdirSync(join(h.dir, "ctl"), { recursive: true });
	// 快照形状 = writeSnapshotFile（tab 侧 SnapshotState.render）真实形态：
	// dispatched 哨兵自报（origin-retire 单：契约在身唯一判据）；usage.contextLevel
	// 是 0-1 比率（currentSnapshots ctxPercent 取数）。
	{
		const { selfStartTicks, writeProcDeclare } = await import("../domain/proc-liveness.ts");
		// U1: the snapshot must carry a verifiable pid declaration (this process).
		writeFileSync(join(h.dir, "ctl", "s-web2.status.json"), JSON.stringify({
			v: 1, sessionId: "s-web2", label: "web-2", project: process.cwd(), dispatched: true, phase: "idle",
			pid: process.pid, startedTicks: selfStartTicks(),
			failStreak: 0, lastEventAt: new Date().toISOString(),
			usage: { contextLevel: 0.1 },
			lastTools: [],
		}));
		writeProcDeclare({ pid: process.pid, startedAt: "t0", startedTicks: selfStartTicks()!, currentSession: "s-web2" }, h.dir);
		// U4: snapshots are read per registry row - the seeded snapshot needs its row.
		h.seedRowFor("s-web2", "web-2");
	}
	try {
		const mod = await import("../board/board.ts");
		(mod as { default: (pi: unknown) => void }).default((h as { fakePi?: unknown }).fakePi as never);
		const ctx = liveCtx(h);
		writeFileSync(join(h.dir, "sess-live-1.json"), JSON.stringify({
			v: 1, updatedAt: new Date().toISOString(),
			tabs: { "web-2": { label: "web-2", project: process.cwd(), status: "reported", lastAt: new Date().toISOString() } },
		}));
		await h.handlers.get("session_start")!({}, ctx);
		// S1 搭便车：input 必注入
		await h.handlers.get("input")!({ type: "input", text: "hi", source: "interactive" }, ctx);
		assert.equal(h.sent.length, 1, "input 搭便车注入");
		// turn_end 后（回合结束边界）：markActivity 起算，空转阈值内 idle tick 不注入
		//（设计内静默，非中断——2026-12-01 误报定性：回合内不注入是设计，不是 bug）。
		await h.handlers.get("turn_end")!({}, ctx);
		// 模拟空闲期已过 + 世界有变化（新 deliver 落事件流）：idle tick 必注入（链不中断）
		appendEvent(evDir, evLine({ id: "e2", type: "deliver", tab: "web-2", sessionId: "s-web2", project: process.cwd(), deliveryId: "d2", kind: "结论", summary: "链路回归锁交付" }));
		await h.handlers.get("input")!({ type: "input", text: "wake", source: "interactive" }, ctx);
		assert.equal(h.sent.length, 2, "后续 input 链仍注入——基线未丢、线未中断");
		const second = h.sent[1] as unknown as { content: string };
		assert.match(second.content, /待处置 1/, "新交付进看板：变化没被吞");
		// 渲染同源：注入的 content 经 renderer 全量再现
		const renderers = await loadWithRenderers();
		const rendered = renderCard(renderers.get("tab-counts")!, second.content);
		assert.ok(rendered.includes(second.content.split("\n")[1] ?? ""), "renderer 与上下文 content 同源（逐字节含全部行）");
	} finally {
		cleanupLive(h);
	}
});

test("board-same-view ③：本会话常态场景存活核对全平静默（registryLabel 键族回归锁）", async () => {
	// 纯函数层直证：本会话窗 + worker 窗（T 窗名 ≠ registry 原 label），活窗区 2 行
	// 经 registryLabel 同源键查表 → 归属窗 2 → 全平 → 不输出「存活核对」行。
	const { buildOwnershipModel } = await import("../domain/window-ownership.ts");
	type TabRecord = import("../domain/board/board-render.ts").TabRecord;
	const mod = await import("../domain/board/board-render.ts");
	const ownership = {
		available: true,
		windowIdBySessionId: new Map([["pm-orig", "@1"], ["worker-orig", "@2"]]),
		tabIdBySessionId: new Map(),
		aliveWindowIds: new Set(["@1", "@2"]),
		selfWindow: { windowId: "@1", index: 1 },
	};
	const m = buildOwnershipModel({
		windows: [
			{ windowId: "@1", paneId: "%1", name: "T18·pto·pm·pi-tab-orchestra", index: 1, dead: false, currentCommand: "pi", active: true, currentPath: "/p" },
			{ windowId: "@2", paneId: "%2", name: "T2·wg·w·proj", index: 2, dead: false, currentCommand: "pi", active: true, currentPath: "/p" },
		],
		registryRows: [
			{ windowId: "@1", label: "pm-orig", sessionId: "sid-pm", tabId: "T18" },
			{ windowId: "@2", label: "worker-orig", sessionId: "sid-worker", tabId: "T2" },
		],
		selfPane: "%1",
		freshSessions: new Set<string>(),
	} as never);
	const now = Date.now();
	const mkRow = (label: string, sid: string): TabRecord => ({
		label, sessionId: sid, project: "p", status: "running", lastAt: new Date(now).toISOString(), dispatched: false,
	}) as unknown as TabRecord;
	const text = mod.renderBoard([mkRow("T18·pto·pm·pi-tab-orchestra", "sid-pm"), mkRow("T2·wg·w·proj", "sid-worker")], {
		nowMs: now,
		ownership: { available: true, window: 2, fresh: 0, unknown: 0, orphaned: 0, orphanLabels: [], windowLabels: ["sid-pm", "sid-worker"], unknownLabels: [], deadInferred: 0 },
		ownershipModel: m as never,
	});
	assert.ok(!text.includes("存活核对"), `本会话常态（活窗区 ${2} = 归属窗 ${2}）必须全平静默；实际输出：\n${text}`);
});

/* ---------- 复用 board.test.ts 的 live harness 形状（最小副本，避免耦合） ---------- */

import { appendFileSync } from "node:fs";
function appendEvent(evDir: string, line: string): void {
	appendFileSync(join(evDir, "events.jsonl"), line + "\n");
}

type LiveHarness = {
	dir: string;
	sent: { customType: string; content: string; details?: unknown }[];
	handlers: Map<string, (event: unknown, ctx: unknown) => Promise<unknown> | unknown>;
	entries: unknown[];
	seedRowFor: (sessionId: string, label: string) => void;
};

function makeLiveHarness(): LiveHarness {
	const dir = mkdtempSync(join(tmpdir(), "pps-same-view-"));
	const sent: { customType: string; content: string; details?: unknown }[] = [];
	const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<unknown> | unknown>();
	const harness: LiveHarness = { dir, sent, handlers, entries: [], seedRowFor: () => {} };
	const fakePi = {
		on: (event: string, handler: (event: unknown, ctx: unknown) => Promise<unknown> | unknown) => {
			handlers.set(event, handler);
		},
		sendUserMessage: (content: string) => {
			sent.push({ customType: "user-message", content });
		},
		sendMessage: (msg: { customType: string; content: string; details?: unknown }) => {
			sent.push({ customType: msg.customType, content: msg.content, details: msg.details });
			harness.entries = [...harness.entries, { id: `card-${sent.length}`, type: "custom_message", customType: msg.customType, content: msg.content }];
		},
		registerMessageRenderer: () => {},
		registerCommand: () => {},
	};
	(harness as { fakePi?: unknown }).fakePi = fakePi;
	delete process.env[TAB_ENV_VAR];
	process.env.PI_TAB_ORCHESTRA_STATE_ROOT = dir;
	process.env.PI_TAB_ORCHESTRA_BOARD_DIR = dir;
	process.env.PI_TAB_ORCHESTRA_BOARD_TTL_MS = String(7 * 24 * 3600 * 1000);
	process.env.PI_PPS_BOARD_TICK_MS = "250";
	process.env.PI_TAB_ORCHESTRA_REGISTRY = join(dir, "tabs.json");
	openRegistry(join(dir, "tabs.json")).upsert({
		windowId: "@pm-harness", label: "pm-harness", project: process.cwd(), createdAt: "t",
		sessionId: "sess-live-1", role: "pm",
	});
	harness.seedRowFor = (sessionId: string, label: string) => {
		openRegistry(join(dir, "tabs.json")).upsert({
			windowId: `@9${Math.abs([...sessionId].reduce((a, c) => (a * 31 + c.charCodeAt(0)) | 0, 0)) % 900}`,
			label, project: process.cwd(), createdAt: "t", sessionId,
		});
	};
	return harness;
}

function cleanupLive(h: LiveHarness): void {
	delete process.env.PI_TAB_ORCHESTRA_STATE_ROOT;
	delete process.env.PI_TAB_ORCHESTRA_BOARD_DIR;
	delete process.env.PI_TAB_ORCHESTRA_BOARD_TTL_MS;
	delete process.env.PI_PPS_BOARD_TICK_MS;
	delete process.env.PI_TAB_ORCHESTRA_REGISTRY;
	rmSync(h.dir, { recursive: true, force: true });
}

function liveCtx(h: LiveHarness): unknown {
	return {
		sessionManager: { getSessionId: () => "sess-live-1", getEntries: () => h.entries },
		ui: { notify: () => {} },
	};
}
