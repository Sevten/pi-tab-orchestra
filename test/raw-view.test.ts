import "./setup-guard.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { loadReading, renderHistory, type HistoryView } from "../domain/session-reader.ts";

/** 手工拼会话 JSONL：user/assistant 消息 + compaction + custom + custom_message。 */
function build(): string {
	let seq = 0;
	const lines: unknown[] = [{ type: "session", version: 3, id: "s1", timestamp: "t0", cwd: "/tmp" }];
	const add = (obj: Record<string, unknown>) => {
		seq++;
		lines.push({ id: `e${seq}`, parentId: seq === 1 ? null : `e${seq - 1}`, timestamp: `ts${seq}`, ...obj });
	};
	add({ type: "message", message: { role: "user", content: [{ type: "text", text: "第一轮问题" }] } });
	add({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "第一轮回答" }] } });
	add({
		type: "compaction",
		summary: "压缩摘要首行\n第二行细节",
		firstKeptEntryId: "e1",
		tokensBefore: 48000,
		details: { artifacts: 3 },
	});
	add({ type: "custom", customType: "pps-board-snapshot", data: { unread: 2 } });
	add({ type: "custom_message", customType: "pps-card", content: "看板卡片首行", display: true });
	add({ type: "message", message: { role: "user", content: [{ type: "text", text: "第二轮问题" }] } });
	add({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "第二轮回答" }] } });
	return lines.map((l) => JSON.stringify(l)).join("\n");
}

test("raw 视图：compaction 条目显影（summary 首行/tokensBefore/firstKeptEntryId/details）", () => {
	const r = loadReading(build());
	const out = renderHistory(r, { view: "raw" }).text;
	assert.ok(out.includes("type compaction") || out.includes("compaction ·"));
	assert.ok(out.includes("tokensBefore=48000"));
	assert.ok(out.includes("firstKeptEntryId=e1"));
	assert.ok(out.includes("压缩摘要首行"));
	assert.ok(!out.includes("第二行细节")); // 只取首行
	assert.ok(out.includes("details="));
});

test("raw 视图：custom/custom_message 默认隐藏，rawCustom=true 显影（history-step 单③）", () => {
	const def = renderHistory(loadReading(build()), { view: "raw" }).text;
	assert.ok(!def.includes("customType=pps-board-snapshot"), "默认不显影 custom");
	const out = renderHistory(loadReading(build()), { view: "raw", rawCustom: true }).text;
	assert.ok(out.includes("customType=pps-board-snapshot"));
	assert.ok(out.includes('"unread": 2') || out.includes('"unread":2'));
	assert.ok(out.includes("customType=pps-card"));
});

test("raw 视图：message 条目显影（role + 内容首行）", () => {
	const out = renderHistory(loadReading(build()), { view: "raw" }).text;
	assert.ok(out.includes("role=user 第一轮问题"));
	assert.ok(out.includes("role=assistant 第一轮回答"));
});

test("raw 视图：q 过滤对 raw 生效（大小写不敏感，只留命中条目）", () => {
	const out = renderHistory(loadReading(build()), { view: "raw", q: "compaction" }).text;
	assert.ok(out.includes("tokensBefore=48000"));
	assert.ok(!out.includes("第一轮问题"));
	assert.ok(out.includes("命中"));
	const out2 = renderHistory(loadReading(build()), { view: "raw", q: "第一轮" }).text;
	assert.ok(out2.includes("第一轮问题"));
	assert.ok(!out2.includes("第二轮问题"));
});

test("raw 视图：步窗（fromStep/toStep）+ tail 组合", () => {
	const r = loadReading(build());
	const w1 = renderHistory(r, { view: "raw", fromStep: 2, toStep: 2 }).text;
	assert.ok(w1.includes("第二轮回答"), "步2 assistant 在窗内");
	assert.ok(!w1.includes("第一轮回答"));
	assert.ok(!w1.includes("tokensBefore=48000"));
	const w2 = renderHistory(r, { view: "raw", tail: 2 }).text;
	assert.ok(w2.includes("第二轮回答"));
	assert.ok(!w2.includes("第一轮问题"));
	// 首个 assistant 之前 compaction 步号为 0；步1 窗口含第一轮 assistant 条目
	const w3 = renderHistory(r, { view: "raw", fromStep: 1, toStep: 1 }).text;
	assert.ok(w3.includes("第一轮回答"));
	assert.ok(!w3.includes("第二轮回答"));
	assert.ok(!w3.includes("tokensBefore=48000")); // compaction 步号 0，不在窗口内
	const w4 = renderHistory(r, { view: "raw" }).text;
	assert.ok(w4.includes("tokensBefore=48000")); // 缺省窗口含 turn 0 摘要条目
});

test("raw 视图纳入 HistoryView 合法值；旧视图行为不变", () => {
	const views: HistoryView[] = ["summary", "messages", "full", "tree", "raw"];
	for (const v of views) {
		const out = renderHistory(loadReading(build()), { view: v });
		assert.equal(typeof out.text, "string");
	}
	const r = loadReading(build());
	assert.equal(r.totalRounds, 2);
	assert.equal(r.rawEntries.length, 7);
	// buildContextEntries 把压缩摘要条目排在 kept entries 之前（上下文重建顺序）
	assert.equal(r.rawEntries[0].type, "compaction");
	assert.equal(r.rawEntries[0].turn, 0); // 位于首个 user 消息之前 → turn 0
	assert.equal(r.rawEntries[2].type, "message");
	assert.equal(r.rawEntries[5].turn, 2); // 第二轮 user
});
