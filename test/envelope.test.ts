/**
 * envelope — 补录十七：投递信封结构化单元测试。
 */

import "./setup-guard.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { formatEnvelopeHeader, truncationMarker, envelopeAge } from "../core/envelope.ts";

const SETTLED = "2026-11-09T11:00:00.000Z";

test("必需字段齐备：id/会话/相位/结算+龄 全部入头（窗 id 段已退役不示人）", () => {
	const nowMs = Date.parse(SETTLED) + 5 * 60 * 1000;
	const head = formatEnvelopeHeader(
		{
			id: "m-1",
			sessionId: "sess-tab",
			label: "api-abc",
			project: "api",
			windowId: "@3",
			phase: "已停",
			settledAt: SETTLED,
			totalLines: 10,
			kind: "结论",
			nowMs: undefined as never,
			to: ["用户面", "origin(lazy)"],
		} as never,
		nowMs,
	);
	const lines = head.split("\n");
	assert.match(lines[0], /^\[投递 m-1 · api-abc \(api\) · kind:结论 · to=\[用户面,origin\(lazy\)\]\]$/);
	assert.match(lines[1], /会话 sess-tab · 相位 已停 · 结算 2026-11-09T11:00:00\.000Z（龄 /);
	assert.ok(!lines[1].includes("@3"), "窗 id 不示人（winid-residue 单）");
	assert.match(lines[1], /龄 5m）/);
});

test("缺字段诚实留 —，不伪造", () => {
	const head = formatEnvelopeHeader(
		{ id: "m-2", sessionId: "s", label: "l", project: "p", settledAt: SETTLED, totalLines: 1 },
	);
	assert.match(head, /会话 s · 相位 — ·/);
	assert.match(head, /轮 — · commit — · ctx — · 第 — 封 · 模型 — · 最近指令 —/);
	assert.ok(!head.includes("undefined") && !head.includes("null"));
});

test("截断标记显式：shown < total 必附「全文 N 行，本次呈现 M 行」；完整时无", () => {
	const clipped = formatEnvelopeHeader({
		id: "m-3", sessionId: "s", label: "l", project: "p", settledAt: SETTLED,
		totalLines: 40, shownLines: 30,
	});
	assert.match(clipped, /全文 40 行，本次呈现 30 行/);
	const full = formatEnvelopeHeader({
		id: "m-4", sessionId: "s", label: "l", project: "p", settledAt: SETTLED,
		totalLines: 30, shownLines: 30,
	});
	assert.ok(!full.includes("全文"));
	assert.equal(truncationMarker(40, 30), "全文 40 行，本次呈现 30 行");
});

test("envelopeAge：解析失败诚实 —；有用字段（轮/commit/ctx/序号/模型）齐时全渲染", () => {
	assert.equal(envelopeAge("not-a-date"), "—");
	const head = formatEnvelopeHeader({
		id: "m-5", sessionId: "s", label: "l", project: "p", settledAt: SETTLED,
		totalLines: 3, turn: 7, commit: "abc1234", ctxPercent: 0.42, seq: 2,
		model: "glm-5.3-flash", lastOriginAt: SETTLED,
	});
	assert.match(head, /轮 7 · commit abc1234 · ctx 42% · 第 2 封 · 模型 glm-5\.3-flash · 最近指令 2026-11-09T11:00:00\.000Z/);
});
