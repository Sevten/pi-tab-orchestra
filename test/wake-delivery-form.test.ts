/**
 * Idle wake no longer starts empty turns (2026-11-18 source-session form, locked as wiring).
 *
 * Root cause: sendUserMessage always starts a turn, and that user message itself
 * triggers the input event (a hitchhike card). The change gate therefore must decide
 * on the board ROW, not only on the event projection. Since inject-judge leg 2 the
 * decision comes from the single judgeBoardInject (changeKey = stable segment-set
 * hash); the former pure three-form function is deleted and its cases are covered by
 * inject-judge.test.ts. This file keeps the live wiring locks.
 */
import "./setup-guard.ts";
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeLiveHarness, liveCtx, sleepMs, cleanupLive, waitUntil, waitAnchored, readWakeGateReasons, withTmuxUnavailable } from "./helpers/live-harness.ts";



// 前台门禁（2026-11-19）：本文件用例依赖 ticker idle 注入现实行为，测试进程非前台
// C 单（2026-11-30）：前台门禁退役；tick 注入准入改无人值守标志。
process.env.PI_PPS_UNATTENDED = "1";


/* ---- Wiring: the idle tick delivers by the single judge (inject-judge leg 2) ---- */

describe("idle wiring: empty wake never starts a turn (inject-judge leg 2: judge verdict)", () => {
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

	test("搭便车新语义（inject-judge 腿 1，2026-12-06）：idle 投递后无变化 → 用户 input 不再重投；变化后照发（72eab76「每条重投」病灶已除）", async () => {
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

			// ② idle 注入后无变化 → 用户 input（搭便车线）→ 不重投（inject-judge 新语义：
			// 无变化判变不投；原「仍重投」断言锁的是 72eab76 病灶，已删除）
			const cardsBefore = h.sent.filter((s) => s.customType === "tab-counts").length;
			await h.handlers.get("input")!({ source: "interactive" }, ctx);
			const cardsAfter = h.sent.filter((s) => s.customType === "tab-counts").length;
			assert.equal(cardsAfter, cardsBefore, "基线在身 + 无变化 → 搭便车不投（新语义）");

			// ③ 变化后 input → 照发（变化不丢）
			const beforeChange3 = h.sent.length;
			fs.appendFileSync(join(evDir, "events.jsonl"), ev({ id: "e4", type: "deliver", tab: "web-wdf2", sessionId: "s-wdf2", deliveryId: "d3", kind: "结论", summary: "第三笔" }) + "\n");
			await waitUntil(() => h.sent.length > beforeChange3); // idle 线可能先带出；无论谁带，基线都已推进
			const mid = h.sent.filter((s) => s.customType === "tab-counts").length + h.sent.filter((s) => s.customType === "user-message").length;
			assert.ok(mid > 0 + idleTurnCount, "变化后至少一条投递");
			const before2 = h.sent.length;
			await h.handlers.get("input")!({ source: "interactive" }, ctx);
			assert.ok(
				h.sent.slice(before2).every((s) => s.customType !== "tab-counts"),
				"基线已推进到现势态 → 同文本再 input 不重投（无变化判变不投）",
			);
		} finally {
			restorePath();
			delete process.env.PI_PPS_IDLE_PUSH_MIN;
			cleanupLive(h);
		}
	});
});
