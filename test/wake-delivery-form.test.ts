/**
 * 补录五十一（2026-11-18）：收官静默期空唤醒 —— 投递形态门禁。
 *
 * 实证（源会话 `01a1e560…` 2026-11-17T19:42:36Z / 20:05:36Z / 20:16:36Z / 20:27:06Z，
 * 四笔同形态）：
 *
 *   条目 N     custom_message  customType=tab-counts  details.source="input"
 *              content="[tab 计数] 活窗 0 · 无欠账（明细 tab_board / tab_ledger）"
 *   条目 N+1   message user     content="[tab 计数] 活窗 0 · 无欠账…\n（看板唤醒：用户已沉默 ≥10 分钟且有看板变化，请处置或继续）"
 *
 * 即：**空唤醒 = 一次 ticker 起的 LLM 回合**，而注入走的是本扩展的 input 搭便车线
 * （而非常被怀疑的「pi 内核对 custom_message 的回合策略」）。
 *
 * 根因（内核原文可核）：`ExtensionAPI.sendUserMessage` → `AgentSession.prompt()`
 * —— `dist/core/agent-session.js` 的文档注释原文是 "Send a user message to the agent.
 * **Always triggers a turn.**"，`deliverAs` 只在流式中决定排队方式（steer/followUp），
 * 空闲时它就是一个普通用户消息。于是：
 *   ① 唤醒落盘形态是 `message:user`（不是 `custom_message`），起 LLM 回合；
 *   ② 这条 user 消息本身触发 `input` 事件 → 本扩展给它配一张 `tab-counts source=input` 卡；
 *   ③ 本次唤醒用掉唤醒预算，且回合结束后基线已推进；用户「回复」这次唤醒时是纯人话、
 *      零变化 → 新回合无变化可带，下次 tick 也判 no-change → 下一次空唤醒再起一轮。
 * 判变门禁（指纹）**没有坏**：它只判「投影指纹变了」（回执/销读这类过程事件也会翻转），
 * 没判「看板行本身变了」——这是语义补全，不是失效。
 *
 * 修复：`wakeDeliveryForm` 三选一（纯函数），idle 线发送前按「看板行是否真的变了」定形态：
 *   turn（起回合）/ tail（免检尾巴 sendMessage{triggerTurn:false}）/ silent（什么都不发）。
 */
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { wakeDeliveryForm } from "../domain/board/board-render.ts";
import { makeLiveHarness, liveCtx, sleepMs, cleanupLive, waitUntil, waitAnchored, readWakeGateReasons, withTmuxUnavailable } from "./helpers/live-harness.ts";

// 前台门禁（2026-11-19）：本文件用例依赖 ticker idle 注入现实行为，测试进程非前台
// C 单（2026-11-30）：前台门禁退役；tick 注入准入改无人值守标志。
process.env.PI_PPS_UNATTENDED = "1";


describe("wakeDeliveryForm（纯函数三选一）", () => {
	const BLANK = "[tab 计数] 活窗 0 · 无欠账（明细 tab_board / tab_ledger）";
	const ROW = "[tab 看板] 活窗 1 · 挂账 0 · 待处置 1 · 未读 0\nweb-1 (a) · 空闲 · 3 · 2m · 40% · 待处置";

	test("① 行有变化 → 起回合（唯一「有事发生」通道）", () => {
		assert.equal(wakeDeliveryForm({ boardText: ROW, lastPushed: undefined, tailSentThisTurn: false }), "turn");
		assert.equal(wakeDeliveryForm({ boardText: ROW, lastPushed: "OLD ROW", tailSentThisTurn: false }), "turn");
		// 本回合已投过尾巴也不影响：真有变化就起回合
		assert.equal(wakeDeliveryForm({ boardText: ROW, lastPushed: "OLD ROW", tailSentThisTurn: true }), "turn");
	});

	test("② 行没变 → 呈现面去重 silent（2026-11-22 拍板：两条投递线共用呈现面基线，同文本不重投）", () => {
		assert.equal(wakeDeliveryForm({ boardText: ROW, lastPushed: ROW, tailSentThisTurn: false }), "silent");
	});

	test("②′ 行没变且本回合已投过 → 彻底静默（收官静默期正确形态）", () => {
		assert.equal(wakeDeliveryForm({ boardText: ROW, lastPushed: ROW, tailSentThisTurn: true }), "silent");
	});

	test("②″ 首见必投：lastPushed undefined 非空行恒 turn（起回合），不落 tail 分支", () => {
		assert.equal(wakeDeliveryForm({ boardText: ROW, lastPushed: undefined, tailSentThisTurn: true }), "turn");
	});

	test("④ 空白看板（用户已销账）永不起回合——最多一次尾巴，之后静默", () => {
		assert.equal(wakeDeliveryForm({ boardText: "", lastPushed: BLANK, tailSentThisTurn: false }), "tail");
		assert.equal(wakeDeliveryForm({ boardText: "   ", lastPushed: ROW, tailSentThisTurn: false }), "tail", "缩进/空白行同样按「无信息」处理");
		assert.equal(wakeDeliveryForm({ boardText: "", lastPushed: undefined, tailSentThisTurn: false }), "tail", "首次也按「无信息」处理，不起回合");
		// 接线层传的是 boardZones 判空后的 ""（不是计数行原文）——契约只认空白文本，别传计数行
		void BLANK;
		assert.equal(wakeDeliveryForm({ boardText: "", lastPushed: undefined, tailSentThisTurn: true }), "silent");
		assert.equal(wakeDeliveryForm({ boardText: "", lastPushed: BLANK, tailSentThisTurn: true }), "silent");
	});
});

/* ---- 接线层：idle tick 真的按三形态投递（活看板 harness） ---- */

describe("idle 线接线：空唤醒不再起回合（源会话实证形态回归）", () => {
	test("同一看板行反复出现：至多一次尾巴（tab-counts 卡），绝不再起 user-message 回合", async () => {
		const { resetWakeBudget } = await import("../domain/board/board-render.ts");
		const { resetWakeGate } = await import("../board/board.ts");
		const h = makeLiveHarness();
		process.env.PI_PPS_IDLE_PUSH_MIN = "0.0001"; // 150ms 空闲阈 → 几乎每 tick 都进 idle 判定
		const evDir = join(h.dir, "events", "test-wdf");
		mkdirSync(evDir, { recursive: true });
		const ev = (e: Record<string, unknown>): string => JSON.stringify({ v: 1, at: new Date().toISOString(), project: "test-wdf", ...e });
		const restorePath = await withTmuxUnavailable(); // tmux 隔离：锚定链路确定性（消抖，同 board.test 公用 helper）
		try {
			const mod = await import("../board/board.ts");
			(mod as { default: (pi: unknown) => void }).default((h as { fakePi?: unknown }).fakePi as never);
			const ctx = liveCtx(h, []);
			// 场地：一笔真交付（看板行非空）
			writeFileSync(
				join(evDir, "events.jsonl"),
				[
					ev({ id: "e1", type: "spawn", tab: "web-wdf", sessionId: "s-wdf", project: process.cwd() }),
					ev({ id: "e2", type: "deliver", tab: "web-wdf", sessionId: "s-wdf", deliveryId: "d1", kind: "结论", summary: "首笔交付" }),
				].join("\n") + "\n",
			);
			writeFileSync(
				join(h.dir, "sess-live-1.json"),
				JSON.stringify({ v: 1, updatedAt: new Date().toISOString(), tabs: { "web-wdf": { label: "web-wdf", project: process.cwd(), status: "reported", lastAt: new Date().toISOString() } } }),
			);
			await h.handlers.get("session_start")!({}, ctx);
			resetWakeBudget();
			resetWakeGate();
			await waitAnchored(h); // 锚定 tick（首 tick 只锚基线；轮询等待，不依赖 tick 相位）
			assert.equal(h.sent.length, 0, "锚定 tick 不投递");

			// ① 真变化（新 deliver）→ 起回合一次
			const fs = await import("node:fs");
			fs.appendFileSync(join(evDir, "events.jsonl"), ev({ id: "e3", type: "deliver", tab: "web-wdf", sessionId: "s-wdf", deliveryId: "d2", kind: "结论", summary: "第二笔" }) + "\n");
			await waitUntil(() => h.sent.length >= 1); // 真变化 → idle 起回合（变化 tick 完成即满足）
			assert.equal(h.sent.length, 1, "真变化 → 起一次回合");
			assert.equal(h.sent[0]!.customType, "user-message", "起回合形态（sendUserMessage）");
			assert.match(h.sent[0]!.content, /看板唤醒/);

			// ② 此后无变化：多轮 tick 不得再起任何回合（最多一次免检尾巴）
			const turnsAfterChange = h.sent.filter((s) => s.customType === "user-message").length;
			await sleepMs(1200);
			const turnsLater = h.sent.filter((s) => s.customType === "user-message").length;
			assert.equal(turnsLater, turnsAfterChange, `无变化不得重复起回合（实发 ${turnsLater - turnsAfterChange} 次）`);
			const tails = h.sent.filter((s) => s.customType === "tab-counts");
			assert.ok(tails.length <= 1, `免检尾巴每回合至多一次（实发 ${tails.length}）`);
			for (const t of tails) assert.ok(!/看板唤醒/.test(t.content), "尾巴不带唤醒尾巴文案（它是卡片不是回合）");

			// ③ 尾巴形态细节：卡片带 details.tail=true（与搭便车卡区分，看板/日志可辨）
			for (const t of tails) assert.equal((t.details as { tail?: boolean } | undefined)?.tail, true, "免检尾巴卡自标 tail:true");
		} finally {
			restorePath();
			delete process.env.PI_PPS_IDLE_PUSH_MIN;
			cleanupLive(h);
		}
	});

	test("搭便车设计语义（fix/hitchhike-regression 单 2026-11-30）：idle 投递后无变化 → 用户 input 仍重投现势看板；变化后照发（原「呈现面去重」门已拆——它吞掉了 S2 后所有搭便车）", async () => {
		const { resetWakeBudget } = await import("../domain/board/board-render.ts");
		const { resetWakeGate } = await import("../board/board.ts");
		const h = makeLiveHarness();
		process.env.PI_PPS_IDLE_PUSH_MIN = "0.0001";
		const evDir = join(h.dir, "events", "test-wdf2");
		mkdirSync(evDir, { recursive: true });
		const ev = (e: Record<string, unknown>): string =>
			JSON.stringify({ v: 1, at: new Date().toISOString(), project: "test-wdf2", ...e });
		const restorePath = await withTmuxUnavailable(); // tmux 隔离：锚定链路确定性（消抖）
		try {
			const mod = await import("../board/board.ts");
			(mod as { default: (pi: unknown) => void }).default((h as { fakePi?: unknown }).fakePi as never);
			const ctx = liveCtx(h, []);
			// 场地：一笔真交付（看板行非空）
			writeFileSync(
				join(evDir, "events.jsonl"),
				[
					ev({ id: "e1", type: "spawn", tab: "web-wdf2", sessionId: "s-wdf2", project: process.cwd() }),
					ev({ id: "e2", type: "deliver", tab: "web-wdf2", sessionId: "s-wdf2", deliveryId: "d1", kind: "结论", summary: "首笔交付" }),
				].join("\n") + "\n",
			);
			writeFileSync(
				join(h.dir, "sess-live-1.json"),
				JSON.stringify({ v: 1, updatedAt: new Date().toISOString(), tabs: { "web-wdf2": { label: "web-wdf2", project: process.cwd(), status: "reported", lastAt: new Date().toISOString() } } }),
			);
			await h.handlers.get("session_start")!({}, ctx);
			resetWakeBudget();
			resetWakeGate();
			await waitAnchored(h); // 锚定 tick（轮询等待，不依赖 tick 相位）
			assert.equal(h.sent.length, 0, "锚定 tick 不投递");

			// ① idle 真变化 → 起回合一次（基线锁定为当前看板行）
			const fs = await import("node:fs");
			fs.appendFileSync(join(evDir, "events.jsonl"), ev({ id: "e3", type: "deliver", tab: "web-wdf2", sessionId: "s-wdf2", deliveryId: "d2", kind: "结论", summary: "第二笔" }) + "\n");
			await waitUntil(() => h.sent.length >= 1); // 真变化 → idle 起回合（变化 tick 完成即满足）
			assert.equal(h.sent.length, 1, "真变化 → idle 起一次回合");
			const idleTurnCount = h.sent.filter((s) => s.customType === "user-message").length;
			assert.equal(idleTurnCount, 1);

			// ② idle 注入后无变化 → 用户 input（搭便车线）→ 仍重投现势看板（设计语义：
			// 搭便车每条真人消息都重投，不判变——原「同文本不重投」断言是 S2 回归形态）
			const cardsBefore = h.sent.filter((s) => s.customType === "tab-counts").length;
			await h.handlers.get("input")!({ source: "interactive" }, ctx);
			const cardsAfter = h.sent.filter((s) => s.customType === "tab-counts").length;
			assert.equal(cardsAfter, cardsBefore + 1, "基线在身 + 无变化 → 搭便车仍重投（不判变）");

			// ③ 变化后 input → 照发（变化不丢）
			const beforeChange3 = h.sent.length;
			fs.appendFileSync(join(evDir, "events.jsonl"), ev({ id: "e4", type: "deliver", tab: "web-wdf2", sessionId: "s-wdf2", deliveryId: "d3", kind: "结论", summary: "第三笔" }) + "\n");
			await waitUntil(() => h.sent.length > beforeChange3); // idle 线可能先带出；无论谁带，基线都已推进
			const mid = h.sent.filter((s) => s.customType === "tab-counts").length + h.sent.filter((s) => s.customType === "user-message").length;
			assert.ok(mid > 0 + idleTurnCount, "变化后至少一条投递");
			const before2 = h.sent.length;
			await h.handlers.get("input")!({ source: "interactive" }, ctx);
			assert.ok(
				h.sent.slice(before2).some((s) => s.customType === "tab-counts"),
				"基线推进后同文本再 input 仍重投（搭便车永不因无变化跳过）",
			);
		} finally {
			restorePath();
			delete process.env.PI_PPS_IDLE_PUSH_MIN;
			cleanupLive(h);
		}
	});
});
