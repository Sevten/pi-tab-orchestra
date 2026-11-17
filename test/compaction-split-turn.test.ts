/**
 * 压缩空卡修复（补录三十三）：split-turn 取材窗口。
 *
 * **回归对象**（2026-11-17 实证，@167 根因报告）：pi 原生 `prepareCompaction`
 * 按轮次取材，cut 点落轮中（isSplitTurn）时 `historyEnd = turnStartIndex`，
 * 于是 `messagesToSummarize = 0`，真料全在 `turnPrefixMessages`（涉事会话 99 条）。
 * 本仓 buildUnified 只读前者 → 摘要 LLM 收到空对话 → 空卡落盘。
 *
 * 三件套：① 取材口径（split-turn / 只有轮前缀 / 真两空）② 真两空不调 LLM
 * ③ 审计交叉核对（取料 >0 而卡片自称对话为空 → 判失败）且不引入新误杀。
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// 状态根隔离（同 board.test.ts 纪律）：必须在 import board.ts 前设好
process.env.PI_PROJECT_SWITCHER_STATE_ROOT = mkdtempSync(join(tmpdir(), "pps-splitturn-root-"));

import { selectCompactionMessages } from "../domain/unified-compaction.ts";
import { auditSkeleton, EMPTY_CLAIM_RE, parseSkeleton } from "../domain/board-core.ts";

/* ------------------------- ① 取材口径（纯函数） ------------------------- */

test("取材口径：split-turn 取空 history 时用轮前缀（空卡主症状）", () => {
	// 涉事会话形态：historyEnd=turnStartIndex → messagesToSummarize 0 条，轮前缀 99 条
	const turnPrefix = Array.from({ length: 99 }, (_, i) => ({ role: "user", content: `m${i}` }));
	const m = selectCompactionMessages({
		messagesToSummarize: [],
		turnPrefixMessages: turnPrefix,
		isSplitTurn: true,
	});
	assert.equal(m.mode, "turn-prefix");
	assert.equal(m.messages.length, 99, "取到轮前缀全部料（原实现取到 0 条 → 空卡）");
	assert.equal(m.totalAvailable, 99);
	assert.deepEqual(m.messages[0], turnPrefix[0], "时间序不变：轮前缀原样送摘要");
});

test("取材口径：history + 轮前缀都有 → 按时间序拼接（对齐 pi 原生双段口径）", () => {
	const history = [{ role: "user", content: "h1" }, { role: "assistant", content: "h2" }];
	const turnPrefix = [{ role: "user", content: "p1" }];
	const m = selectCompactionMessages({ messagesToSummarize: history, turnPrefixMessages: turnPrefix, isSplitTurn: true });
	assert.equal(m.mode, "split-turn");
	assert.equal(m.messages.length, 3);
	assert.equal((m.messages[0] as { content: string }).content, "h1", "history 在前");
	assert.equal((m.messages[2] as { content: string }).content, "p1", "轮前缀接在后");
	assert.equal(m.totalAvailable, 3);
});

test("取材口径：非 split-turn 只有 history → 原行为零变化", () => {
	const history = [{ role: "user", content: "a" }];
	const m = selectCompactionMessages({ messagesToSummarize: history, turnPrefixMessages: [], isSplitTurn: false });
	assert.equal(m.mode, "history");
	assert.equal(m.messages.length, 1);
	// 老事件（旧版 pi）缺字段：同样按原行为
	const legacy = selectCompactionMessages({ messagesToSummarize: history });
	assert.equal(legacy.mode, "history");
	assert.equal(legacy.messages.length, 1);
});

test("取材口径：非 split-turn 时轮前缀不计入（pi 口径：turnPrefix 仅 split 时有值）", () => {
	const m = selectCompactionMessages({
		messagesToSummarize: [],
		turnPrefixMessages: [{ role: "user", content: "x" }],
		isSplitTurn: false,
	});
	assert.equal(m.mode, "empty", "非 split-turn 的轮前缀字段不可信 → 判空窗");
	assert.equal(m.totalAvailable, 0);
});

test("取材口径：两窗口皆空 → mode=empty（调用方不得调 LLM）", () => {
	const m = selectCompactionMessages({ messagesToSummarize: [], turnPrefixMessages: [], isSplitTurn: true });
	assert.equal(m.mode, "empty");
	assert.deepEqual(m.messages, []);
	assert.equal(m.totalAvailable, 0);
	// 老事件完全无字段
	assert.equal(selectCompactionMessages({}).mode, "empty");
});

/* --------------------- ② 审计交叉核对（取料 vs 卡片自述） --------------------- */

test("审计⑤：取料 >0 而卡片主线声称「对话为空」→ 判分拣失败（空卡不得落盘）", () => {
	// 涉事会话真实落盘的空卡主线（idx385 compaction 条目原文）
	const blankCard = [
		"【主线】",
		"本轮对话为空，无任何用户消息或AI回复。无阶段弧线、无讨论线头、无悬而未决的意图。仅需产出空白/初始状态的全量合并卡，等待下一轮实际对话内容。",
		"【工作台】",
		"无近期动手事项（对话为空）。BACKLOG.md 无可对账条目。",
		"【毕业】",
		"无已交付决定、无用户偏好、无线索可固化。无待写文件清单。",
		"【丢弃】",
		"无内容可丢弃——本轮无输入内容，无过时条目、无噪声。",
	].join("\n");
	const audit = auditSkeleton(blankCard, undefined, new Date("2026-11-17T10:11:12Z"), { materialCount: 99 });
	assert.equal(audit.ok, false, "取到 99 条料却报空 → 空卡，判失败");
	assert.match(audit.reason ?? "", /对话为空|空卡/);
	assert.equal(audit.failure, "empty-claim", "失败分类 = empty-claim（调用方据此产显式声明段而非 clamp 误导文本）");
	assert.equal(audit.skeleton, "", "失败骨架为空串（调用方转显式声明段，不落空卡）");
});

test("审计失败分类：缺段/缺主线记 failure=format（与非格式原因区分）", () => {
	const noMain = auditSkeleton("【工作台】修 AUTH-1", undefined, new Date("2026-11-17T12:00:00Z"));
	assert.equal(noMain.failure, "format");
	const noDest = auditSkeleton("【主线】只有主线", undefined, new Date("2026-11-17T12:00:00Z"));
	assert.equal(noDest.failure, "format");
});

test("审计⑤不误杀：取料 >0 且卡片正常 → 通过（原判据不变）", () => {
	const ok = auditSkeleton(
		"【主线】修压缩取材口径\n【工作台】- 跑 split-turn 回归",
		undefined,
		new Date("2026-11-17T12:00:00Z"),
		{ materialCount: 99 },
	);
	assert.equal(ok.ok, true);
	assert.equal(ok.staleCount, 0);
});

test("审计⑤不误杀：真空窗（materialCount=0）时模型如实说空 → 不判空卡", () => {
	const blank = "【主线】\n本轮对话为空，无任何用户消息或AI回复。\n【工作台】\n- ";
	// 未传 opts（旧调用口径）：行为与历史完全一致
	assert.equal(auditSkeleton(blank, undefined, new Date("2026-11-17T12:00:00Z")).ok, true);
	// 显式 materialCount=0：真空窗如实说空，不冤判
	assert.equal(auditSkeleton(blank, undefined, new Date("2026-11-17T12:00:00Z"), { materialCount: 0 }).ok, true);
});

test("审计⑤不误杀：「空」出现在正常叙事里不算空卡（判据只看主线自述）", () => {
	// 主线谈「空白卡」这个 bug 本身，不是声称输入为空
	const audit = auditSkeleton(
		"【主线】排查压缩空卡：取材窗口 split-turn 取空导致空白卡\n【工作台】- 修 buildUnified 取材",
		undefined,
		new Date("2026-11-17T12:00:00Z"),
		{ materialCount: 12 },
	);
	assert.equal(audit.ok, true, "「空卡」是讨论对象，不是自述输入为空");
});

test("EMPTY_CLAIM_RE 判据：命中真实空卡话术，不命中普通叙事", () => {
	const blankMain = (parseSkeleton("【主线】\n本轮对话为空，无任何用户消息或AI回复。").sections["主线"] ?? []).join(" ");
	assert.ok(EMPTY_CLAIM_RE.test(blankMain));
	assert.ok(!EMPTY_CLAIM_RE.test("修压缩取材口径，split-turn 轮前缀不再丢"));
	// 其他常见空卡话术
	assert.ok(EMPTY_CLAIM_RE.test("本轮无任何对话内容"));
	assert.ok(EMPTY_CLAIM_RE.test("上下文为空，无摘要内容"));
});

/* --------------------------- ③ 接线：真两空不调 LLM --------------------------- */

test("接线：两窗口皆空 → 不拦截、不调 LLM（返回 undefined 走原生摘要）", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pps-splitturn-wire-"));
	try {
		delete process.env.PI_PROJECT_SWITCHER_TAB;
		process.env.PI_PROJECT_SWITCHER_BOARD_DIR = dir;
		process.env.PI_PROJECT_SWITCHER_BOARD_TTL_MS = String(7 * 24 * 3600 * 1000);
		// 直连工厂：拦截标志由 requestUnified() 同步置位，保证事件到达时确实走 unified 分支
		const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<unknown> | unknown>();
		const { createUnifiedCompaction } = await import("../domain/unified-compaction.ts");
		const unified = createUnifiedCompaction({
			getLastSessionId: () => "sess-empty",
			setLastSessionId: () => {},
			buildBoardText: () => "[tab 看板] 空",
		});
		unified.registerUnified({
			on: (event: string, handler: (e: unknown, c: unknown) => Promise<unknown> | unknown) => {
				handlers.set(event, handler);
			},
			registerCommand: () => {},
		} as never);

		let llmCalls = 0;
		const ctx = {
			sessionManager: { getSessionId: () => "sess-empty", getEntries: () => [] },
			ui: { notify: () => {} },
			model: { id: "fake-model" },
			thinkingLevel: "low",
			modelRegistry: {
				getApiKeyAndHeaders: async () => {
					llmCalls++;
					return { ok: true, apiKey: "k" };
				},
			},
		};
		unified.requestUnified(); // 标志置位 = /unified 或 TTL 维护发起
		const res = await handlers.get("session_before_compact")!(
			{
				preparation: {
					messagesToSummarize: [],
					turnPrefixMessages: [],
					isSplitTurn: true,
					firstKeptEntryId: "e1",
					tokensBefore: 100,
					settings: { reserveTokens: 4096 },
				},
				branchEntries: [],
				signal: undefined,
			},
			ctx,
		);
		assert.equal(res, undefined, "真两空：不拦截，交回原生摘要");
		assert.equal(llmCalls, 0, "真两空不调 LLM（空输入只会得空卡）");
		// 标志已撤销：后继原生压缩不被劫持
		assert.equal(unified.requestUnified(), true);
		const ok = await handlers.get("session_before_compact")!(
			{
				preparation: {
					messagesToSummarize: [{ role: "user", content: "hi" }],
					firstKeptEntryId: "e2",
					tokensBefore: 100,
					settings: { reserveTokens: 4096 },
				},
				branchEntries: [],
				signal: undefined,
			},
			ctx,
		);
		assert.ok(ok, "非空原料：照旧拦截为 unified 摘要（回归不破）");
	} finally {
		delete process.env.PI_PROJECT_SWITCHER_BOARD_DIR;
		delete process.env.PI_PROJECT_SWITCHER_BOARD_TTL_MS;
		rmSync(dir, { recursive: true, force: true });
	}
});
