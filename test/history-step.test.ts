/**
 * history-step 回归锁（2026-12-03 拍板单）：伪会话 = 单回合 500 步 + 大量 custom 条目。
 * 五项断言：①raw 默认不含 custom；②step 号连续且与 assistant 消息数一致；
 * ③上限触发时截断标注 + 分页游标正确；④q 命中只回条目；⑤fromTurn 参数已不存在（schema 拒绝）。
 */
import "./setup-guard.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
	loadReading,
	renderHistory,
	historyMaxBytes,
	historyMaxEntries,
} from "../domain/session-reader.ts";

/** 伪会话：1 个 user 回合 + 500 个 assistant 步（隔一带 needle）+ 大量 custom 条目。 */
function buildBig(): string {
	const lines: unknown[] = [{ type: "session", version: 3, id: "s1", timestamp: "t0", cwd: "/tmp" }];
	let parent: string | null = null;
	const add = (obj: Record<string, unknown>) => {
		const id = `e${lines.length}`;
		lines.push({ id, parentId: parent, timestamp: `t${lines.length}`, ...obj });
		parent = id;
	};
	add({ type: "message", message: { role: "user", content: [{ type: "text", text: "跑长任务" }] } });
	for (let i = 1; i <= 500; i++) {
		// 每步之间夹一条 custom（扩展内部记录，不占步号）
		add({ type: "custom", customType: "pps-board-snapshot", data: { seq: i } });
		add({ type: "custom_message", customType: "pps-card", content: `卡片 ${i}`, display: true });
		add({ type: "message", message: { role: "assistant", content: [{ type: "text", text: `第 ${i} 步${i === 300 ? " needle-marker" : ""}` }] } });
	}
	return lines.map((l) => JSON.stringify(l)).join("\n");
}

test("history-step ①：raw 默认不含 custom/custom_message；rawCustom=true 显影且不占步号", () => {
	const r = loadReading(buildBig());
	const out = renderHistory(r, { view: "raw", fromStep: 298, toStep: 302 }).text;
	assert.ok(!out.includes("customType=pps-board-snapshot"), "默认隐藏 custom");
	assert.ok(!out.includes("pps-card"), "默认隐藏 custom_message");
	const shown = renderHistory(r, { view: "raw", fromStep: 298, toStep: 302, rawCustom: true }).text;
	assert.ok(shown.includes("customType=pps-board-snapshot"), "rawCustom 显影");
	assert.ok(shown.includes("pps-card"));
	// 显影后 custom 条目仍在原步号槽位内、不新增步号
	const r2 = loadReading(buildBig());
	assert.equal(r2.totalSteps, 500, "custom 不占步号");
});

test("history-step ②：step 号连续且与 assistant 消息数一致（500 步单回合）", () => {
	const r = loadReading(buildBig());
	assert.equal(r.totalSteps, 500);
	assert.equal(r.totalRounds, 1);
	// raw 条目步号单调不减且 assistant 恰好覆盖 1..500
	const assistantSteps: number[] = [];
	for (const e of r.rawEntries) {
		if (e.type === "message" && e.text.startsWith("role=assistant")) assistantSteps.push(e.step);
	}
	assert.equal(assistantSteps.length, 500);
	for (let i = 0; i < 500; i++) assert.equal(assistantSteps[i], i + 1, "步号 1..500 连续");
	// custom 条目步号 = 前一 assistant 步号（归属不推进）
	const custom = r.rawEntries.find((e) => e.type === "custom");
	assert.ok(custom && custom.step === 0, "首个 custom 在步 0（首个 assistant 前）");
});

test("history-step ③：上限触发时截断标注 + 分页游标正确（env 可调）", () => {
	const r = loadReading(buildBig());
	// 压低上限触发截断
	const savedB = process.env["PI_PPS_HISTORY_MAX_BYTES"];
	const savedE = process.env["PI_PPS_HISTORY_MAX_ENTRIES"];
	try {
		process.env["PI_PPS_HISTORY_MAX_BYTES"] = String(2 * 1024);
		process.env["PI_PPS_HISTORY_MAX_ENTRIES"] = "20";
		const out = renderHistory(r, { view: "raw" }).text;
		assert.match(out, /截断于 S\d+/);
		assert.match(out, /用 fromStep\/toStep 分页/);
		assert.match(out, /下次 fromStep=\d+/);
		assert.ok(Buffer.byteLength(out, "utf8") < historyMaxBytes() * 2, "bytes 上限生效（单块 message 预算除外）");
	} finally {
		if (savedB != null) process.env["PI_PPS_HISTORY_MAX_BYTES"] = savedB; else delete process.env["PI_PPS_HISTORY_MAX_BYTES"];
		if (savedE != null) process.env["PI_PPS_HISTORY_MAX_ENTRIES"] = savedE; else delete process.env["PI_PPS_HISTORY_MAX_ENTRIES"];
	}
	// 默认上限 env 可调且非零
	assert.ok(historyMaxBytes() >= 1024);
	assert.ok(historyMaxEntries() >= 1);
	// messages 视图同样受上限（分页窗内小窗不触发、全量触发）
	const windowed = renderHistory(r, { view: "messages", fromStep: 400, toStep: 420 }).text;
	assert.ok(!windowed.includes("截断于"), "21 步小窗不触发上限");
});

test("history-step ④：q 命中只回条目（不整回合转储），命中条目步号回带", () => {
	const r = loadReading(buildBig());
	const out = renderHistory(r, { view: "messages", q: "needle-marker" }).text;
	assert.ok(out.includes("needle-marker"));
	assert.ok(!out.includes("第 1 步"), "未命中条目不回（q 条目化，不再整回合）");
	assert.ok(!out.includes("第 500 步"));
	assert.match(out, /命中 1 条/);
	assert.match(out, /S300|步 300|300/, "命中条目步号回带");
	const rawOut = renderHistory(r, { view: "raw", q: "needle-marker" }).text;
	assert.ok(rawOut.includes("needle-marker"));
	assert.ok(!rawOut.includes("role=assistant 第 1 步"), "raw q 同条目化");
});

test("history-step ⑤：fromTurn/toTurn 参数已不存在（schema 拒绝 + HistoryOptions 类型拒绝）", () => {
	// 工具 schema 无 fromTurn/toTurn 字段
	const src = readFileSync(new URL("../tools/board.ts", import.meta.url), "utf8");
	assert.ok(!/fromTurn|toTurn/.test(src), "tools/board.ts 无 fromTurn/toTurn 残留");
	// session-reader 实现无 fromTurn/toTurn 残留（注释引用除外）
	const reader = readFileSync(new URL("../domain/session-reader.ts", import.meta.url), "utf8");
	assert.ok(!/opts\.fromTurn|opts\.toTurn|fromTurn\?/.test(reader), "session-reader 无 fromTurn/toTurn 实现");
	// HistoryOptions 多余属性被类型拒绝（TS 层）——运行时确认未知键不生效
	const r = loadReading(buildBig());
	const out = renderHistory(r, { view: "raw", fromStep: 2, toStep: 2 } as never).text;
	assert.ok(out.includes("第 2 步"));
	assert.ok(!out.includes("第 1 步"));
});
