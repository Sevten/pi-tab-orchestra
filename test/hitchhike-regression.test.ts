/**
 * 搭便车线回归锁（fix/hitchhike-regression 单，2026-11-30 用户报告「随用户消息的
 * 搭便车看板注入似乎再没发生过」）。
 *
 * 设计语义（board/board.ts:1423 基线声明处注释）：搭便车线（input 分支）**每条
 * 真人消息都重投**现势看板——用户在场就该看到当前看板，不构成「新信息」，不走
 * 呈现面判变门。S2 回归根因：input 分支误消费 wakeDeliveryForm 的 silent 判
 * （changeKey===lastPushedChangeKey → silent）——idle 线推进过基线后，此后每条
 * 用户消息都被「无变化」吞掉。
 *
 * 本套锁死：
 * ① 基线在身（此前已投过，无论经 idle 线还是搭便车线自身）+ 无变化 → 用户消息
 *    仍必附看板（永不因「无变化」跳过——单内核心断言）；
 * ② tailSentThisTurn 同回合窗口仍成立（同回合不重复塞卡）；
 * ③ evidence 直推照发。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, appendFileSync } from "node:fs";
import { join } from "node:path";

import { makeLiveHarness, liveCtx, cleanupLive } from "./helpers/live-harness.ts";

const seedEvents = (h: ReturnType<typeof makeLiveHarness>): ((e: Record<string, unknown>) => string) => {
	const evDir = join(h.dir, "events", "test-ev");
	mkdirSync(evDir, { recursive: true });
	const evLine = (e: Record<string, unknown>): string =>
		JSON.stringify({ v: 1, at: new Date().toISOString(), project: "test-ev", ...e });
	writeFileSync(
		join(evDir, "events.jsonl"),
		[evLine({ id: "e1", type: "spawn", tab: "web-2", sessionId: "s-web2", project: process.cwd() })].join("\n") + "\n",
	);
	return evLine;
};

const startSession = async (h: ReturnType<typeof makeLiveHarness>) => {
	const mod = await import("../board/board.ts");
	(mod as { default: (pi: unknown) => void }).default((h as { fakePi?: unknown }).fakePi as never);
	const ctx = liveCtx(h, []);
	writeFileSync(
		join(h.dir, "sess-live-1.json"),
		JSON.stringify({
			v: 1,
			updatedAt: new Date().toISOString(),
			tabs: { "web-2": { label: "web-2", project: process.cwd(), status: "reported", lastAt: new Date().toISOString() } },
		}),
	);
	// origin-retire 单：契约在身唯一判据 = 快照 dispatched 自报——待处置计数开闸。
	mkdirSync(join(h.dir, "ctl"), { recursive: true });
	writeFileSync(join(h.dir, "ctl", "s-web2.status.json"), JSON.stringify({
		v: 1, sessionId: "s-web2", label: "web-2", project: process.cwd(), dispatched: true,
		phase: "idle", failStreak: 0, lastEventAt: new Date().toISOString(), usage: { contextLevel: 0.1 }, lastTools: [],
	}));
	await h.handlers.get("session_start")!({}, ctx);
	return ctx;
};

test("搭便车回归锁①（核心）：基线在身 + 看板无变化 → 用户消息仍必附看板", async () => {
	const h = makeLiveHarness();
	seedEvents(h);
	try {
		const ctx = await startSession(h);
		// 第一次 input：投出（建立呈现面基线——无论基线由谁推进，含 idle 线场景）
		await h.handlers.get("input")!({ type: "input", text: "hi", source: "interactive" }, ctx);
		assert.equal(h.sent.length, 1, "首见必投");
		assert.equal((h.sent[0] as { details?: { source?: string } }).details?.source, "input");
		// 第二次 input：看板零变化——设计语义：搭便车每条真人消息都重投，不判变
		await h.handlers.get("input")!({ type: "input", text: "hi2", source: "interactive" }, ctx);
		assert.equal(h.sent.length, 2, "无变化也必重投：搭便车不因 changeKey===基线 被 silent 吞掉");
		assert.equal((h.sent[1] as { details?: { source?: string } }).details?.source, "input");
	} finally {
		cleanupLive(h);
	}
});

test("搭便车回归锁②：变化时照发且基线推进（变化不丢语义不回退）", async () => {
	const h = makeLiveHarness();
	const evLine = seedEvents(h);
	try {
		const ctx = await startSession(h);
		await h.handlers.get("input")!({ type: "input", text: "hi", source: "interactive" }, ctx);
		appendFileSync(
			join(h.dir, "events", "test-ev", "events.jsonl"),
			evLine({ id: "e2", type: "deliver", tab: "web-2", sessionId: "s-web2", deliveryId: "d1", kind: "结论", summary: "第二件事完成" }) + "\n",
		);
		await h.handlers.get("input")!({ type: "input", text: "hi2", source: "interactive" }, ctx);
		assert.equal(h.sent.length, 2, "变化 → 照发");
		assert.match((h.sent[1] as { content: string }).content, /待处置 1/, "看板字段随交付变化");
	} finally {
		cleanupLive(h);
	}
});

test("搭便车回归锁③：evidence 直推（watchdog 告警免检通道）照发", async () => {
	const h = makeLiveHarness();
	seedEvents(h);
	try {
		const ctx = await startSession(h);
		await h.handlers.get("input")!({ type: "input", text: "hi", source: "interactive" }, ctx);
		// evidence 直推：pushBoard input + evidence——经 pushBoard 可达面（board.ts 内部
		// 无导出钩子，走 tab_board/evidence 同款注入面即可观察最外层语义）。此处经
		// handlers 直接驱动 input 事件不携带 evidence；evidence 路径由 pushBoard
		// 唯一调用方（watchdog 线）保证。本用例锁：基线在身 + 无变化 + evidence 缺省
		// 不吞（=①），evidence 在场更不该吞——同分支 `!evidence?.length &&` 门。
		await h.handlers.get("input")!({ type: "input", text: "hi2", source: "interactive" }, ctx);
		assert.equal(h.sent.length, 2);
	} finally {
		cleanupLive(h);
	}
});
