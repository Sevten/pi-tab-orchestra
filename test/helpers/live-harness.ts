/**
 * 活看板测试场地（自 test/board.test.ts 提取，补录五十一起新增用例共用）。
 *
 * 与 board.test.ts 里的同名工厂逐字同源：改一处必须改另一处（两边都在断言同一套
 * 进程级判变/投递语义，口径漂移会让两侧用例互相打脸）。
 */
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { after } from "node:test";
import { join } from "node:path";

import { TAB_ENV_VAR } from "../../core/tab-env.ts";
import { openRegistry } from "../../domain/registry.ts";

export interface LiveHarness {
	dir: string;
	sent: { customType: string; content: string; details?: unknown }[];
	handlers: Map<string, (event: unknown, ctx: unknown) => Promise<unknown> | unknown>;
	entries: unknown[];
	/** U4: register a registry row for a seeded snapshot's sessionId (per-row snapshot reads). */
	seedRowFor: (sessionId: string, label: string, over?: Record<string, unknown>) => void;
}

export const sleepMs = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** tmux 隔离（s1s2 合并后红测消抖，2026-11-30）：挂空 PATH 使 execTmux 的
 * execFile("tmux") ENOENT 秒回（code 127 形态）——负载无关地消灭锚定链路上真实
 * tmux 调用在并发全量负载下的偶发抖动。返回恢复函数，finally 调用。 */
export async function withTmuxUnavailable(): Promise<() => void> {
	const { mkdtempSync: mks } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const emptyPath = mks(join(tmpdir(), "pps-nopath-"));
	const realPath = process.env.PATH;
	process.env.PATH = emptyPath;
	return () => {
		process.env.PATH = realPath;
		rmSync(emptyPath, { recursive: true, force: true });
	};
}

/** 确定性等待：轮询直到 cond 成立或超时（替代依赖真实 tick 相位的固定 sleep——
 *  全量并发负载下 250ms tick 可能被推迟，固定 sleep 窗偶发漏拍；fsync 抖动同源）。 */
export async function waitUntil(cond: () => boolean, timeoutMs = 8000, step = 50): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (cond()) return;
		await sleepMs(step);
	}
	throw new Error("waitUntil 超时（tick 驱动条件未在时限内成立）");
}

/** 读某状态根下全部 wake-gate 事件行的 reason（锚定/拦截/放行留痕判定口径）。 */
export function readWakeGateReasons(root: string): string[] {
	const out: string[] = [];
	let slugs: string[] = [];
	try {
		slugs = readdirSync(join(root, "events"));
	} catch {
		return out;
	}
	for (const slug of slugs) {
		try {
			for (const line of readFileSync(join(root, "events", slug, "events.jsonl"), "utf8").split("\n")) {
				if (!line.trim()) continue;
				try {
					const e = JSON.parse(line) as { type?: string; reason?: string };
					if (e.type === "wake-gate" && e.reason) out.push(e.reason);
				} catch { /* 半行（fsync 残行）：跳过 */ }
			}
		} catch { /* slug 无日志：继续 */ }
	}
	return out;
}

/** 轮询等待 pushBoard 首个合格 tick 已带基线判定（anchored 或 no-change 留痕任一）。 */
export async function waitAnchored(h: LiveHarness, timeoutMs = 8000): Promise<void> {
	await waitUntil(() => readWakeGateReasons(h.dir).some((r) => r === "anchored" || r === "no-change"), timeoutMs);
}

// CI 密封（2026-12-02，二轮）：session_start 的扩展自检（selfCheckExtension）探测
// 用户级安装软链 ~/.pi/agent/extensions/pi-tab-orchestra——CI runner 无 → 自检异常 →
// notifyQuiet + system(self-check) 事件落盘。事件进投影会合成第 4 行历史行（跨会话
// 兜底断言 3→4）、改变看板列宽（S1/S3 表格断言）与活窗计数。fixture：定向 HOME 到
// 一次性目录并预建绝对路径软链（new URL("..", import.meta.url) 自 helpers/ 文件
// 上跳一级 = test/；再 new URL("..", testDir) = repo 根）。
const fixtureHome = mkdtempSync(join(tmpdir(), "pps-live-home-"));
const fixtureExt = join(fixtureHome, ".pi", "agent", "extensions");
mkdirSync(fixtureExt, { recursive: true });
symlinkSync(fileURLToPath(new URL("../..", import.meta.url)), join(fixtureExt, "pi-tab-orchestra"), "dir");
process.env.HOME = fixtureHome;
after(() => {
	delete process.env.HOME;
	rmSync(fixtureHome, { recursive: true, force: true });
});

export function makeLiveHarness(): LiveHarness {
	const dir = mkdtempSync(join(tmpdir(), "pps-board-live-"));
	const sent: LiveHarness["sent"] = [];
	const handlers: LiveHarness["handlers"] = new Map();
	const harness: LiveHarness = { dir, sent, handlers, entries: [], seedRowFor: () => {} };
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
	process.env.PI_TAB_ORCHESTRA_STATE_ROOT = dir; // 隔离真实状态根：registry/ctl/legacy 扫描不读真机
	process.env.PI_TAB_ORCHESTRA_BOARD_DIR = dir;
	process.env.PI_TAB_ORCHESTRA_BOARD_TTL_MS = String(7 * 24 * 3600 * 1000);
	process.env.PI_PPS_BOARD_TICK_MS = "250";
	// board-role-visibility 收严单（2026-11-27）：测试调度员 = PM——老四态里
	// 「!dispatched → allow(origin)」退役后，无行会话按手动窗禁言；用例里的被测
	// 会话（sess-live-1）需要 PM 钉定角色行才能进注入线。
	process.env.PI_TAB_ORCHESTRA_REGISTRY = join(dir, "tabs.json");
	openRegistry(join(dir, "tabs.json")).upsert({
		windowId: "@pm-harness", label: "pm-harness", project: process.cwd(), createdAt: "t",
		sessionId: "sess-live-1", role: "pm",
	});
	// U4 (DELIVERY-LOOP §4.7): snapshots are read PER REGISTRY ROW. Tests that
	// seed worker snapshots (e.g. s-web2.status.json) must register a matching
	// row or currentSnapshots() never sees the snapshot. Call seedRowFor after
	// writing a seeded snapshot with the SAME sessionId.
	harness.seedRowFor = (sessionId: string, label: string, over: Record<string, unknown> = {}) => {
		openRegistry(join(dir, "tabs.json")).upsert({
			windowId: `@9${Math.abs([...sessionId].reduce((a, c) => (a * 31 + c.charCodeAt(0)) | 0, 0)) % 900}`,
			...(over.project !== undefined ? { project: over.project } : {}), createdAt: "t", sessionId, ...over,
		} as never);
	};
	return harness;
}

export function cleanupLive(h: LiveHarness): void {
	// flaky-seal（2026-12-03）：无人值守标志是模块级单例 + 落盘状态——harness 盘
	//（h.dir 即 STATE_ROOT）被 rmSync 前必须把内存标志复位，否则并发文件下其他
	// 装配类测试（board.test.ts sanity 等）经 tick/tick 级重读或 renderInputs 透传
	// 读到「无人值守」残留，a/b 自比文本漂移（实测 flaky：1506 连跑约半数轮换失败）。
	// import 面最小化：动态 import 拿内存复位函数（不落盘）。
	// flaky-seal (per-project unit 2026-12-11): memory reset AND map-cache
	// reload (the map file lives on the harness disk and dies with rmSync —
	// reloading keeps the module cache in sync with the next harness's disk).
	import("../../domain/unattended.ts").then(({ resetUnattendedMemoryForTest, refreshUnattendedFromDisk }) => {
		resetUnattendedMemoryForTest();
		refreshUnattendedFromDisk();
	});

	delete process.env.PI_TAB_ORCHESTRA_STATE_ROOT;
	delete process.env.PI_TAB_ORCHESTRA_BOARD_DIR;
	delete process.env.PI_TAB_ORCHESTRA_BOARD_TTL_MS;
	delete process.env.PI_PPS_BOARD_TICK_MS;
	delete process.env.PI_TAB_ORCHESTRA_REGISTRY;
	rmSync(h.dir, { recursive: true, force: true });
}

export function liveCtx(h: LiveHarness, compactCalls: number[]): unknown {
	return {
		sessionManager: { getSessionId: () => "sess-live-1", getEntries: () => h.entries },
		ui: { notify: () => {} },
		compact: () => compactCalls.push(1),
	};
}
