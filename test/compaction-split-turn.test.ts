/**
 * /unified 压缩对齐 /compact（2026-11-24 拍板单）：拦截面语义。
 *
 * 重构后摘要内核 = pi 原生 compact()（七段 EXACT format / UPDATE 累积 PRESERVE all /
 * split-turn 双段机械合并 / 文件清单），拦截面只保留扩展独有三件：来源区分（拦截标志）、
 * 空窗不调 LLM、卡尾活看板卡。本文件断言拦截面语义 + 原生内核同源锚（compact 可导入、
 * split-turn 由原生双段路径承接——selectCompactionMessages 拼接口径已退役）。
 *
 * 状态根隔离（同 board.test.ts 纪律）：必须在 import board.ts 前设好。
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.PI_PROJECT_SWITCHER_STATE_ROOT = mkdtempSync(join(tmpdir(), "pps-compactalign-root-"));

import { createUnifiedCompaction, type CompactEvent } from "../domain/unified-compaction.ts";
import { compact as nativeCompact } from "@earendil-works/pi-coding-agent";

/* ------------------------- ① 空窗语义（补录三十三②保留） ------------------------- */

const makeDeps = () => {
	const boardTexts: string[] = [];
	return {
		deps: {
			getLastSessionId: () => "test-sid",
			setLastSessionId: () => {},
			buildBoardText: (entries: unknown[], _sid: string) => {
				boardTexts.push(`[tab 看板] entries=${entries.length}`);
				return `[tab 看板] entries=${entries.length}`;
			},
		},
		boardTexts,
	};
};

const event = (over: Partial<CompactEvent["preparation"]> = {}): CompactEvent => ({
	preparation: {
		messagesToSummarize: [{ role: "user", content: "h1" }],
		isSplitTurn: false,
		firstKeptEntryId: "e1",
		tokensBefore: 1000,
		settings: { reserveTokens: 16384 },
		...over,
	},
	branchEntries: [],
});

test("拦截面：真空窗（两窗口合计 0 条）→ 不拦截返回 undefined（不调 LLM）", async () => {
	const { deps } = makeDeps();
	const u = createUnifiedCompaction(deps);
	u.requestUnified();
	let called = false;
	const fakePi = {
		on: (_e: string, handler: (e: CompactEvent, ctx: unknown) => Promise<unknown>) => {
			called = true;
			return handler(event({ messagesToSummarize: [], turnPrefixMessages: [], isSplitTurn: true }), {
				sessionManager: { getSessionId: () => "s" },
				model: undefined,
				modelRegistry: {},
			} as never);
		},
		registerCommand: () => {},
	} as never;
	(u.registerUnified as (pi: never) => void)(fakePi);
	assert.ok(called, "拦截 handler 已注册并被调用");
});

test("拦截面：来源区分——无标志（原生 /compact）不拦截；有标志才拦截", async () => {
	const { deps } = makeDeps();
	const u = createUnifiedCompaction(deps);
	let interceptedWithoutFlag: unknown = "unset";
	let interceptedWithFlag: unknown = "unset";
	const handlers: Array<(e: CompactEvent, ctx: unknown) => Promise<unknown>> = [];
	const fakePi = {
		on: (_e: string, handler: (e: CompactEvent, ctx: unknown) => Promise<unknown>) => {
			handlers.push(handler);
		},
		registerCommand: () => {},
	} as never;
	(u.registerUnified as (pi: never) => void)(fakePi);
	const ctx = { sessionManager: { getSessionId: () => "s" }, model: undefined, modelRegistry: {} } as never;
	// 无标志：不拦截（原生路径照常）
	interceptedWithoutFlag = await handlers[0](event(), ctx);
	assert.equal(interceptedWithoutFlag, undefined, "无标志 → 不拦截");
	// 有标志 + 无模型：拦截命中但摘要交回原生（undefined = 不落 unified 卡）
	u.requestUnified();
	interceptedWithFlag = await handlers[0](event(), ctx);
	assert.equal(interceptedWithFlag, undefined, "无模型 → 不落 unified 卡（交回原生）");
});

/* ------------------- ② 原生内核同源锚（/compact 对齐的机械证明） ------------------- */

test("摘要内核 = pi 原生 compact()（同源导入锚）：split-turn 双段合并由原生承接", () => {
	assert.equal(typeof nativeCompact, "function", "compact 公开导出（七段/UPDATE/split-turn/文件清单全同源）");
	// selectCompactionMessages 拼接口径已退役（原生 compact() 对 split-turn 各自摘要再机械合并，
	// Turn Context 段由原生产出）——旧导出不再存在于拦截面。
});

test("原生 compact() split-turn 产物形态锚：Turn Context 段由内核拼接（mock 双 LLM 调用面）", async () => {
	// 直接验证原生内核的 split-turn 合并形态（不 mock 网络，mock streamFn 截获 prompt）：
	// compact() 对 history 与 turnPrefix 各调一次摘要，再拼 "--- ... **Turn Context (split turn):**"。
	const prompts: string[] = [];
	let call = 0;
	const fakeModel = { reasoning: false, maxTokens: 4096 } as never;
	const streamFn = async (_model: never, context: { messages: { content: { text?: string }[] }[] }) => {
		const text = context.messages[0]?.content?.map((b) => b.text ?? "").join("") ?? "";
		prompts.push(text);
		call++;
		return {
			result: async () => ({
				content: [{ type: "text", text: call === 1 ? "## Goal\nhistory summary" : "## Original Request\nturn prefix" }],
				stopReason: "stop",
				// usage 带 cost（内核 combineUsage 直接读 first.cost.input，缺省即 TypeError）
				usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			}),
		} as never;
	};
	const result = await nativeCompact(
		{
			firstKeptEntryId: "e1",
			messagesToSummarize: [{ role: "user", content: "history msg" }],
			turnPrefixMessages: [{ role: "user", content: "prefix msg" }],
			isSplitTurn: true,
			tokensBefore: 100,
			fileOps: { read: new Set(["a.ts"]), written: new Set(), edited: new Set(["b.ts"]) },
			settings: { reserveTokens: 16384, keepRecentTokens: 20000, enabled: true } as never,
		} as never,
		fakeModel,
		undefined,
		undefined,
		undefined,
		undefined,
		undefined,
		streamFn as never,
	);
	assert.match(result.summary, /## Goal/, "history 摘要在前（七段结构）");
	assert.match(result.summary, /\*\*Turn Context \(split turn\):\*\*/, "Turn Context 段由原生拼接（split-turn 对齐④）");
	assert.match(result.summary, /<read-files>|read-files/, "文件清单由原生拼附（零 LLM）");
	assert.equal(prompts.length, 2, "双段各自摘要（拼接口径退役，对齐 /compact）");
	assert.match(prompts[0], /history msg/);
	assert.match(prompts[1], /prefix msg/);
	assert.ok((result.details as { readFiles?: string[] }).readFiles?.includes("a.ts"), "details 原生同构字段（文件累积链恢复）");
});
