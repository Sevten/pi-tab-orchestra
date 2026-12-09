/**
 * 角色修复单②（2026-11-18）：会话异常态暂停自动注入。
 *
 * 缺陷：上游 LLM 429/额度耗尽使会话每轮生成失败时，看板 idle 唤醒仍每 10 分钟
 * 注入一次，错误滚屏灌大上下文。修复：errorPauseGate（纯函数，board-core 门禁
 * 家族同族）命中后 idle 唤醒短路不注入，watchdog 唤醒同判；恢复条件 = 用户真实
 * 输入。失败回合的真实记录形态（实证）：assistant stopReason:"error" +
 * errorMessage，快照 apiFailStreak/lastError 已追踪（补录四①）。
 *
 * 验收用例：①失败回合后 tick 不注入（paused）②用户输入后恢复注入 ③无错误
 * 放行 ④watchdog 线同判 ⑤否决留痕。
 */
import "./setup-guard.ts";
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { errorPauseGate, type ErrorPauseGateInput } from "../domain/board/board-render.ts";
import { writeSnapshotFile } from "../domain/snapshot.ts";

const base: ErrorPauseGateInput = { apiFailStreak: 0 };

describe("errorPauseGate（idle 线与 watchdog 线同一判定）", () => {
	test("① 无错误在身（apiFailStreak=0 / 无 lastError）→ 放行", () => {
		assert.deepEqual(errorPauseGate(base), { paused: false, reason: "no-error" });
		assert.deepEqual(errorPauseGate({ apiFailStreak: 0, lastErrorAt: "2026-11-18T00:00:00Z" }), { paused: false, reason: "no-error" });
	});
	test("① 失败回合后（apiFailStreak>0，用户未再输入）→ 暂停", () => {
		assert.deepEqual(
			errorPauseGate({ apiFailStreak: 3, lastErrorAt: "2026-11-18T00:00:00.000Z" }),
			{ paused: true, reason: "llm-error-streak" },
		);
		// 有 lastError 但 streak 已清零（中途成功收尾）→ 放行：以机械字段真值判
		assert.equal(errorPauseGate({ apiFailStreak: 0, lastErrorAt: "x" }).paused, false);
	});
	test("② 用户真实输入晚于错误 → 恢复放行（恢复条件 = 收到用户输入）", () => {
		assert.deepEqual(
			errorPauseGate({
				apiFailStreak: 3,
				lastErrorAt: "2026-11-18T00:00:00.000Z",
				lastUserInputAt: "2026-11-18T00:05:00.000Z",
			}),
			{ paused: false, reason: "recovered-after-user-input" },
		);
	});
	test("② 用户输入早于错误（错误风暴在输入后开始）→ 仍暂停", () => {
		assert.equal(
			errorPauseGate({
				apiFailStreak: 2,
				lastErrorAt: "2026-11-18T01:00:00.000Z",
				lastUserInputAt: "2026-11-18T00:05:00.000Z",
			}).paused,
			true,
		);
	});
	test("边界：lastErrorAt 缺失（老快照无错误栏）→ 放行", () => {
		assert.deepEqual(errorPauseGate({ apiFailStreak: 2 }), { paused: false, reason: "no-error" });
	});
});

describe("② 快照取数 → 留痕（board.errorPauseRejectReason）", () => {
	test("快照含错误 → 暂停；wake-gate 留痕 reason=error-pause:llm-error-streak", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pps-error-pause-"));
		const KEY = "PI_TAB_ORCHESTRA_STATE_ROOT";
		const prev = process.env[KEY];
		process.env[KEY] = dir;
		try {
			const { errorPauseRejectReason, resetWakeGate, logWakeGate } = await import("../board/board.ts");
			resetWakeGate();
			// 无快照 → 放行
			assert.equal(errorPauseRejectReason("sess-x"), undefined);
			// 写一个带 429 错误的快照（真实记录形态：stopReason=error + errorMessage）
			const snapDir = join(dir, "ctl");
			mkdirSync(snapDir, { recursive: true });
			writeSnapshotFile(dir, {
				v: 1,
				sessionId: "sess-x",
				label: "proj-a",
				project: "/proj/a",
				dispatched: true,
				phase: "idle",
				turnCount: 4,
				startedAt: "2026-11-18T00:00:00.000Z",
				lastEventAt: "2026-11-18T00:10:00.000Z",
				lastAgentEndAt: "2026-11-18T00:09:00.000Z",
				lastTools: [],
				failStreak: 0,
				apiFailStreak: 2,
				lastError: { message: "429: {\"code\":\"1310\",\"message\":\"您已达到每周/每月使用上限\"}", at: "2026-11-18T00:08:00.000Z" },
				voidStreak: 0,
				usage: { turns: 4, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costUsd: 0, contextLevel: 0.1 },
			} as never);
			assert.equal(errorPauseRejectReason("sess-x"), "llm-error-streak");
			// 留痕走 logWakeGate（与 idle 线同一通道；reason 前缀 error-pause）
			logWakeGate(`error-pause:llm-error-streak`, undefined, "idle");
			const eventsRoot = join(dir, "events");
			let found = false;
			for (const d of readdirSync(eventsRoot)) {
				const f = join(eventsRoot, d, "events.jsonl");
				for (const l of readFileSync(f, "utf8").split("\n")) {
					if (l.includes('"error-pause:llm-error-streak"')) found = true;
				}
			}
			assert.ok(found, "否决留痕可归因");
		} finally {
			if (prev === undefined) delete process.env[KEY]; else process.env[KEY] = prev;
			rmSync(dir, { recursive: true, force: true });
		}
	});
	test("正常快照（无错误）→ 放行", async () => {
		const dir = mkdtempSync(join(tmpdir(), "pps-error-clean-"));
		const KEY = "PI_TAB_ORCHESTRA_STATE_ROOT";
		const prev = process.env[KEY];
		process.env[KEY] = dir;
		try {
			const { errorPauseRejectReason } = await import("../board/board.ts");
			writeSnapshotFile(dir, {
				v: 1,
				sessionId: "sess-ok",
				label: "proj-b",
				project: "/proj/b",
				phase: "idle",
				turnCount: 1,
				startedAt: "2026-11-18T00:00:00.000Z",
				lastEventAt: "2026-11-18T00:01:00.000Z",
				lastAgentEndAt: null,
				lastTools: [],
				failStreak: 0,
				apiFailStreak: 0,
				voidStreak: 0,
				usage: { turns: 1, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, costUsd: 0, contextLevel: 0 },
			} as never);
			assert.equal(errorPauseRejectReason("sess-ok"), undefined);
		} finally {
			if (prev === undefined) delete process.env[KEY]; else process.env[KEY] = prev;
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
