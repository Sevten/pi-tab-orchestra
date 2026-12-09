/**
 * tab_history entryId 寻址（2026-11-22 拍板单，来源 adaptixc2 PM 会话实例）：
 * 手动 /compact 后轮次自压缩点重排，调用方持旧 fromStep 得到误导性空区间。
 * entryId 全局唯一、免疫压缩重排——提升为查询入参 + fromStep 空区间的压缩感知报错。
 */
import "./setup-guard.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { loadReading, renderHistory } from "../domain/session-reader.ts";

/** 含压缩点的会话 fixture：两轮 → compaction(firstKept=e1) → 两轮（压缩后轮号重排形态）。 */
function build(): { content: string; ids: { comp: string; pre: string; post: string } } {
	const lines: unknown[] = [{ type: "session", version: 3, id: "s1", timestamp: "t0", cwd: "/tmp" }];
	let seq = 0;
	let last: string | null = null;
	const add = (obj: Record<string, unknown>) => {
		seq++;
		const id = `e${seq}`;
		lines.push({ id, parentId: last, timestamp: `ts${seq}`, ...obj });
		last = id;
		return id;
	};
	add({ type: "message", message: { role: "user", content: [{ type: "text", text: "压缩前问题" }] } });
	add({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "压缩前回答" }] } });
	const pre = "e1";
	const comp = add({
		type: "compaction",
		summary: "压缩摘要首行",
		firstKeptEntryId: pre,
		tokensBefore: 48000,
	});
	add({ type: "message", message: { role: "user", content: [{ type: "text", text: "压缩后问题" }] } });
	const post = add({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "压缩后回答" }] } });
	return { content: lines.map((l) => JSON.stringify(l)).join("\n"), ids: { comp, pre, post } };
}

test("entryId 直达：压缩后条目定位起点轮（messages 视图）", () => {
	const { content, ids } = build();
	const r = loadReading(content);
	const out = renderHistory(r, { view: "messages", entryId: ids.post }).text;
	assert.ok(out.includes("压缩后问题"));
	// 步窗只过滤 assistant/toolResult 条目；回合标签行（user 边界）保留为上下文（history-step 单：歧义 fail-closed 少显示为原则下的统一标签口径）
	assert.ok(!out.includes("压缩前回答"));
	// 带 # 前缀等价
	const out2 = renderHistory(r, { view: "messages", entryId: `#${ids.post}` }).text;
	assert.ok(out2.includes("压缩后问题"));
});

test("entryId + q 组合（messages 视图）", () => {
	const { content, ids } = build();
	const r = loadReading(content);
	const out = renderHistory(r, { view: "messages", entryId: ids.post, q: "压缩后问题" }).text;
	assert.ok(out.includes("压缩后问题"));
	const miss = renderHistory(r, { view: "messages", entryId: ids.post, q: "压缩前回答" }).text;
	assert.ok(miss.includes("无命中"));
});

test("entryId + tail/raw 组合", () => {
	const { content, ids } = build();
	const r = loadReading(content);
	const out = renderHistory(r, { view: "raw", entryId: ids.comp }).text;
	assert.ok(out.includes("tokensBefore=48000"));
	const raw = renderHistory(r, { view: "raw", entryId: "e1", q: "压缩前" }).text;
	assert.ok(raw.includes("压缩前问题"));
});

test("entryId 命中压缩归档段：messages/full 明示指引，raw 直达归档原文", () => {
	// 归档形态：firstKeptEntryId 指向压缩后第一轮 → 压缩前 e1 在重建上下文之外
	const lines: unknown[] = [{ type: "session", version: 3, id: "s1", timestamp: "t0", cwd: "/tmp" }];
	let seq = 0;
	let last: string | null = null;
	const add = (obj: Record<string, unknown>) => {
		seq++;
		const id = `e${seq}`;
		lines.push({ id, parentId: last, timestamp: `ts${seq}`, ...obj });
		last = id;
		return id;
	};
	add({ type: "message", message: { role: "user", content: [{ type: "text", text: "归档轮问题" }] } });
	add({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "归档轮回答" }] } });
	add({
		type: "compaction",
		summary: "摘要",
		firstKeptEntryId: "e3", // 压缩后的首轮（e1/e2 被归档）
		tokensBefore: 1000,
	});
	add({ type: "message", message: { role: "user", content: [{ type: "text", text: "保留轮问题" }] } });
	const content = lines.map((l) => JSON.stringify(l)).join("\n");
	const r = loadReading(content);
	assert.equal(r.totalRounds, 1, "重建上下文只剩压缩后一轮");
	assert.ok(r.compaction, "压缩点可见");
	// archivedEntries 显影归档段
	assert.equal(r.archivedEntries.length, 2);
	assert.ok(r.archivedEntries.some((e) => e.text.includes("归档轮问题")));

	// messages 视图：明示错误，不输出误导空白
	const m = renderHistory(r, { view: "messages", entryId: "e1" }).text;
	assert.match(m, /压缩归档段/);
	assert.match(m, /view="raw"/);
	// raw 直达归档原文
	const raw = renderHistory(r, { view: "raw", entryId: "e1" }).text;
	assert.ok(raw.includes("归档轮问题"));
	assert.ok(raw.includes("归档轮回答"));
	assert.ok(raw.includes("归档原文"));
	// raw + q 组合在归档段内过滤
	const rawQ = renderHistory(r, { view: "raw", entryId: "e1", q: "回答" }).text;
	assert.ok(rawQ.includes("归档轮回答"));
	assert.ok(!rawQ.includes("归档轮问题"));
	// 压缩点之后的条目照常 messages 回放（不误伤）
	const post = renderHistory(r, { view: "messages", entryId: "e4" }).text;
	assert.ok(post.includes("保留轮问题"));
});

test("entryId 不存在时诚实报错", () => {
	const { content } = build();
	const r = loadReading(content);
	const out = renderHistory(r, { view: "messages", entryId: "no-such-id" }).text;
	assert.match(out, /entryId/);
	assert.match(out, /不存在/);
});

test("fromStep 旧值超出总步数：压缩感知报错替代误导空区间", () => {
	const { content } = build();
	const r = loadReading(content);
	// 旧 fromStep=11 超出总步数 → 落在范围外
	const out = renderHistory(r, { view: "messages", fromStep: 11, toStep: 11 }).text;
	assert.match(out, /无 assistant 消息/);
	assert.match(out, /压缩点/);
	assert.match(out, /entryId/);
	assert.match(out, /q/);
});

test("无压缩会话：空区间报错保持原样（不误导）", () => {
	const lines: unknown[] = [{ type: "session", version: 3, id: "s1", timestamp: "t0", cwd: "/tmp" }];
	lines.push({
		type: "message", id: "e1", parentId: null, timestamp: "t1",
		message: { role: "user", content: [{ type: "text", text: "唯一一轮" }] },
	});
	const r = loadReading(lines.map((l) => JSON.stringify(l)).join("\n"));
	const out = renderHistory(r, { view: "messages", fromStep: 5, toStep: 6 }).text;
	// 0 步会话（无 assistant 条目）：步窗过滤后仅回合标签行呈现，不误导（不报压缩）
	assert.ok(out.includes("唯一一轮"));
	assert.ok(!out.includes("压缩点"));
});

test("reading.compaction / archivedEntries：无压缩会话为空", () => {
	const lines: unknown[] = [{ type: "session", version: 3, id: "s1", timestamp: "t0", cwd: "/tmp" }];
	lines.push({
		type: "message", id: "e1", parentId: null, timestamp: "t1",
		message: { role: "user", content: [{ type: "text", text: "问" }] },
	});
	const r = loadReading(lines.map((l) => JSON.stringify(l)).join("\n"));
	assert.equal(r.compaction, null);
	assert.deepEqual(r.archivedEntries, []);
});
