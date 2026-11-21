/**
 * 活看板测试场地（自 test/board.test.ts 提取，补录五十一起新增用例共用）。
 *
 * 与 board.test.ts 里的同名工厂逐字同源：改一处必须改另一处（两边都在断言同一套
 * 进程级判变/投递语义，口径漂移会让两侧用例互相打脸）。
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { TAB_ENV_VAR } from "../../core/tab-env.ts";

export interface LiveHarness {
	dir: string;
	sent: { customType: string; content: string; details?: unknown }[];
	handlers: Map<string, (event: unknown, ctx: unknown) => Promise<unknown> | unknown>;
	entries: unknown[];
}

export const sleepMs = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

export function makeLiveHarness(): LiveHarness {
	const dir = mkdtempSync(join(tmpdir(), "pps-board-live-"));
	const sent: LiveHarness["sent"] = [];
	const handlers: LiveHarness["handlers"] = new Map();
	const harness: LiveHarness = { dir, sent, handlers, entries: [] };
	const fakePi = {
		on: (event: string, handler: (event: unknown, ctx: unknown) => Promise<unknown> | unknown) => {
			handlers.set(event, handler);
		},
		sendUserMessage: (content: string, options?: unknown) => {
			sent.push({ customType: "user-message", content, details: { options } });
		},
		sendMessage: (msg: { customType: string; content: string; details?: unknown }) => {
			sent.push({ customType: msg.customType, content: msg.content, details: msg.details });
			// 模拟 pi 落盘：卡片条目带 id 进会话
			harness.entries = [...harness.entries, { id: `card-${sent.length}`, type: "custom_message", customType: msg.customType, content: msg.content }];
		},
		registerMessageRenderer: () => {},
		registerCommand: () => {},
	};
	(harness as { fakePi?: unknown }).fakePi = fakePi;
	delete process.env[TAB_ENV_VAR]; // 隔离派遣标记：测试进程可能跑在被派遣 tab 里（环境继承），origin 用例一律按 origin 判
	process.env.PI_PROJECT_SWITCHER_STATE_ROOT = dir; // 隔离真实状态根：registry/ctl/legacy 扫描不读真机
	process.env.PI_PROJECT_SWITCHER_BOARD_DIR = dir;
	process.env.PI_PROJECT_SWITCHER_BOARD_TTL_MS = String(7 * 24 * 3600 * 1000);
	process.env.PI_PPS_BOARD_TICK_MS = "250";
	return harness;
}

export function cleanupLive(h: LiveHarness): void {
	delete process.env.PI_PROJECT_SWITCHER_STATE_ROOT;
	delete process.env.PI_PROJECT_SWITCHER_BOARD_DIR;
	delete process.env.PI_PROJECT_SWITCHER_BOARD_TTL_MS;
	delete process.env.PI_PPS_BOARD_TICK_MS;
	rmSync(h.dir, { recursive: true, force: true });
}

export function liveCtx(h: LiveHarness, compactCalls: number[]): unknown {
	return {
		sessionManager: { getSessionId: () => "sess-live-1", getEntries: () => h.entries },
		ui: { notify: () => {} },
		compact: () => compactCalls.push(1),
	};
}
