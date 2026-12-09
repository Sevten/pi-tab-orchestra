/**
 * tab_history 查询面全面改进（单 B，2026-11-23 拍板，12 项逐项断言）。
 * 域逻辑 domain/session-reader.ts / domain/board/board-render.ts / domain/watchdog-core.ts；
 * 工具面 tools/board.ts（q 视图白名单扩展）随本文件域断言覆盖。
 */
import "./setup-guard.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

import {
	loadReading,
	renderHistory,
	fmtLocalTime,
	clipToolResult,
	TOOL_RESULT_MAX_CHARS,
} from "../domain/session-reader.ts";
import { mergeSnapshots, toolRunningTag, type LiveStat } from "../domain/board/board-render.ts";
import { evaluateSignals, resolveThresholds } from "../domain/watchdog-core.ts";

// ---- 会话拼装器：带时间戳与工具调用 ----
function buildSession(): string {
	let seq = 0;
	const lines: unknown[] = [{ type: "session", version: 3, id: "s1", timestamp: "2026-11-23T02:00:00.000Z", cwd: "/tmp" }];
	const add = (obj: Record<string, unknown>) => {
		seq++;
		lines.push({ id: `e${seq}`, parentId: seq === 1 ? null : `e${seq - 1}`, timestamp: `2026-11-23T02:00:${String(seq).padStart(2, "0")}.000Z`, ...obj });
	};
	add({ type: "message", message: { role: "user", content: [{ type: "text", text: "跑测试" }] } });
	add({
		type: "message",
		message: {
			role: "assistant",
			content: [
				{ type: "toolCall", name: "bash", arguments: { command: "npm test", timeout: 320 } },
			],
			stopReason: "toolUse",
		},
	});
	add({ type: "message", message: { role: "toolResult", toolName: "bash", isError: false, content: [{ type: "text", text: `ok\n${"x".repeat(9000)}` }] } });
	add({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "全绿" }] } });
	return lines.map((l) => JSON.stringify(l)).join("\n");
}

test("单B#1 时区渲染：全视图时间戳本地时区化（fmtLocalTime 形态 HH:MM:SS+H）", () => {
	// 固定时区下断言偏移与形态（+08 场地）
	const out = fmtLocalTime("2026-11-23T01:54:40.000Z");
	assert.match(out, /^\d{2}:\d{2}:\d{2}[+-]\d{1,2}$/);
	assert.ok(out.includes("+") || out.includes("-"), "带时区偏移");
	assert.equal(fmtLocalTime(undefined), "?");
	assert.equal(fmtLocalTime("not-a-date"), "not-a-date");
	// raw 视图行用本地时间而非原 ISO
	const raw = renderHistory(loadReading(buildSession()), { view: "raw" }).text;
	assert.ok(!raw.includes("2026-11-23T02:00"), "raw 行不再暴露原 ISO");
	assert.match(raw, /\[\#e2\] \[T1·S1\] \d{2}:\d{2}:\d{2}[+-]\d/);
});

test("单B#2 raw 视图 assistant 摘要补 toolCall（名+timeout）——僵死 vs 长调用根治", () => {
	const raw = renderHistory(loadReading(buildSession()), { view: "raw" }).text;
	assert.match(raw, /role=assistant stopReason=toolUse toolCall: bash\(timeout 320s\)/);
});

test("单B#3 看板行调用态：mergeSnapshots 带出 currentTool，toolRunningTag 生成「（tool: 摘要, 时长）」", () => {
	const recs = mergeSnapshots([], [
		{ label: "t1", project: "p", phase: "streaming", lastEventAt: new Date().toISOString(), currentTool: { tool: "bash", summary: "bash: npm test", startedAt: new Date(Date.now() - 4 * 60000).toISOString() } },
	]);
	const tag = toolRunningTag(recs[0].live, Date.now());
	// 追加②a（2026-12-01）：双前缀去重；追加③（同日拍板）：时间标记统一括号形态、不带逗号。
	assert.match(tag, /（bash: npm test（\d+m））/);
	// 无 currentTool / 空闲 tab 不缀
	assert.equal(toolRunningTag(undefined, Date.now()), "");
	const recs2 = mergeSnapshots([], [{ label: "t2", project: "p", phase: "idle", lastEventAt: new Date().toISOString() }]);
	assert.equal(toolRunningTag(recs2[0].live, Date.now()), "");
});

test("单B#4 watchdog timeout 感知：带长 timeout 未超不判 hung；无 timeout 声明照报", () => {
	const now = Date.now();
	const base = { sessionId: "s", label: "t", project: "p", dispatched: true, phase: "streaming", lastEventAt: new Date(now - 30 * 60000).toISOString() };
	// 带长 timeout 且未超：不产生 turn-hung
	const withTimeout = evaluateSignals([], [{ ...base, currentTool: { tool: "bash", summary: "bash: sleep 300 (timeout 320s)", startedAt: new Date(now - 5 * 60000).toISOString() } }], resolveThresholds({}), now);
	assert.ok(!withTimeout.some((s) => s.kind === "turn-hung"));
	// 无 timeout 声明又无事件：照报，且 detail 带无 timeout 声明标注
	const noTimeout = evaluateSignals([], [{ ...base, currentTool: { tool: "bash", summary: "bash: npm test", startedAt: new Date(now - 5 * 60000).toISOString() } }], resolveThresholds({}), now);
	const hung = noTimeout.find((s) => s.kind === "turn-hung");
	assert.ok(hung);
	assert.match(hung!.detail, /无 timeout 声明/);
	// 超 timeout：恢复告警并标注超时未回
	const expired = evaluateSignals([], [{ ...base, currentTool: { tool: "bash", summary: "bash: sleep 5 (timeout 10s)", startedAt: new Date(now - 5 * 60000).toISOString() } }], resolveThresholds({}), now);
	assert.ok(expired.some((s) => s.kind === "turn-hung"));
	assert.match(expired.find((s) => s.kind === "turn-hung")!.detail, /超时未回/);
	// 无 currentTool：基线行为不变（照报）
	const plain = evaluateSignals([], [base], resolveThresholds({}), now);
	assert.ok(plain.some((s) => s.kind === "turn-hung"));
});

test("单B#5 summary 支持 q 过滤：命中轮的末条回复；无命中诚实说", () => {
	const out = renderHistory(loadReading(buildSession()), { view: "summary", q: "全绿" }).text;
	assert.match(out, /第 1 轮/);
	assert.match(out, /q="全绿"/);
	const miss = renderHistory(loadReading(buildSession()), { view: "summary", q: "不存在的词" }).text;
	assert.match(miss, /无命中轮/);
});

test("单B#6 footer 头部化：总轮数+增量游标出现在结果头（第一行区）", () => {
	const out = renderHistory(loadReading(buildSession()), { view: "messages" }).text;
	const lines = out.split("\n");
	const idx = lines.findIndex((l) => l.includes("增量游标"));
	assert.ok(idx >= 0 && idx <= 2, `游标行在头部（第 ${idx + 1} 行）`);
	assert.match(lines[idx], /当前共 2 步 · 1 回合.*下次 fromStep=3/);
});

test("单B#7 体积省略透明化：省略标注附原因（预算上限）与绕行建议（raw/entryId）", () => {
	let seq = 0;
	const lines: unknown[] = [{ type: "session", version: 3, id: "s1", timestamp: "t0", cwd: "/tmp" }];
	const add = (o: Record<string, unknown>) => { seq++; lines.push({ id: `e${seq}`, parentId: seq === 1 ? null : `e${seq - 1}`, timestamp: `t${seq}`, ...o }); };
	for (let i = 1; i <= 5; i++) {
		add({ type: "message", message: { role: "user", content: [{ type: "text", text: `问题${i}` }] } });
		add({ type: "message", message: { role: "assistant", content: [{ type: "text", text: `回答${i}` }] } });
	}
	const content = lines.map((l) => JSON.stringify(l)).join("\n");
	// 12 回合大块文本压总量上限 → 丢最老块 + 分页游标注记
	for (let i = 6; i <= 12; i++) {
		add({ type: "message", message: { role: "user", content: [{ type: "text", text: `问题${i}` }] } });
		add({ type: "message", message: { role: "assistant", content: [{ type: "text", text: `${("块".repeat(200) + "\n").repeat(60)}${i}` }] } });
	}
	const content2 = lines.map((l) => JSON.stringify(l)).join("\n");
	const out = renderHistory(loadReading(content2), { view: "messages" }).text;
	assert.match(out, /最老块先丢/);
	assert.match(out, /fromStep\/toStep 分页/);
});

test("单B#8 toolResult 截断保护：超限截断 + entryId 拉取提示", () => {
	// 纯函数断言
	const big = "y".repeat(TOOL_RESULT_MAX_CHARS + 100);
	const clipped = clipToolResult(big, "e3");
	assert.ok(clipped.length < big.length);
	assert.match(clipped, /toolResult 截断：原 \d+ 字符/);
	assert.match(clipped, /entryId="e3"/);
	assert.equal(clipToolResult("short", "e3"), "short");
	// full 视图端到端：buildSession 的 toolResult >4000 字符被截断并带提示
	const full = renderHistory(loadReading(buildSession()), { view: "full" }).text;
	assert.match(full, /toolResult 截断/);
	assert.match(full, /entryId="e3"/);
});

test("单B#9 q 命中数大时主动建议收窄（q AND fromStep）", () => {
	// 40 回合全部含同一词且未给 fromStep → 命中注记附收窄建议
	let seq = 0;
	const lines: unknown[] = [{ type: "session", version: 3, id: "s1", timestamp: "t0", cwd: "/tmp" }];
	const add = (o: Record<string, unknown>) => { seq++; lines.push({ id: `e${seq}`, parentId: seq === 1 ? null : `e${seq - 1}`, timestamp: `t${seq}`, ...o }); };
	for (let i = 1; i <= 40; i++) {
		add({ type: "message", message: { role: "user", content: [{ type: "text", text: `关于部署的问题${i}` }] } });
		add({ type: "message", message: { role: "assistant", content: [{ type: "text", text: `部署回答${i}` }] } });
	}
	const content = lines.map((l) => JSON.stringify(l)).join("\n");
	const out = renderHistory(loadReading(content), { view: "messages", q: "部署" }).text;
	assert.match(out, /命中偏多，建议加 fromStep 收窄/);
	// 给了 fromStep 就不再唠叨
	const out2 = renderHistory(loadReading(content), { view: "messages", q: "部署", fromStep: 3 }).text;
	assert.ok(!out2.includes("命中偏多"));
});

test("单B#10 branchLeaf 前缀容错：8 位前缀唯一命中自动补全；多义/零命中不猜", () => {
	let seq = 0;
	const lines: unknown[] = [{ type: "session", version: 3, id: "s1", timestamp: "t0", cwd: "/tmp" }];
	const add = (o: Record<string, unknown>, parentId?: string) => { seq++; lines.push({ id: `branchleaf-${String(seq).padStart(6, "0")}-aaaaaaaa`, parentId: parentId ?? (seq === 1 ? null : `branchleaf-${String(seq - 1).padStart(6, "0")}-aaaaaaaa`), timestamp: `t${seq}`, ...o }); };
	add({ type: "message", message: { role: "user", content: [{ type: "text", text: "Q1" }] } });
	// 分支两条叶子，前缀不同
	const forkId = `branchleaf-000002-bbbbbbbb`;
	lines.push({ id: forkId, parentId: "branchleaf-000001-aaaaaaaa", timestamp: "t2", type: "message", message: { role: "assistant", content: [{ type: "text", text: "分支回答" }] } } as never);
	seq++; // 手工 push 的分支条目占号（对齐 add 的编号器）
	add({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "主回答" }] } }, "branchleaf-000001-aaaaaaaa");
	const content = lines.map((l) => JSON.stringify(l)).join("\n");
	// 主路径末条前缀唯一命中
	const r = loadReading(content, "branchleaf-000003");
	assert.equal(r.branchLeaf, "branchleaf-000003-aaaaaaaa");
	// 多义前缀（两条分支共同前缀段）报错不猜
	const two = lines.slice();
	two.push({ id: "branchleaf-000004-aaaaaaaa", parentId: "branchleaf-000001-aaaaaaaa", timestamp: "t4", type: "message", message: { role: "assistant", content: [{ type: "text", text: "第二条分支" }] } });
	const content2 = two.map((l) => JSON.stringify(l)).join("\n");
	assert.throws(() => loadReading(content2, "branchleaf-00000"));
	// 零命中报错（既有行为保留）
	assert.throws(() => loadReading(content, "zzzz"));
});

test("单B#11 tail 语义按视图：raw=条目数（域渲染已分口径）；描述面文字断言", () => {
	// raw: tail=2 保留末 2 条 entry
	const raw = renderHistory(loadReading(buildSession()), { view: "raw", tail: 2 }).text;
	assert.ok(raw.includes("显示 2 条"));
	// messages: tail 统一条目数（history-step 单③：尾部 1 条 = 末条消息）
	let seq = 0;
	const lines: unknown[] = [{ type: "session", version: 3, id: "s1", timestamp: "t0", cwd: "/tmp" }];
	const add = (o: Record<string, unknown>) => { seq++; lines.push({ id: `e${seq}`, parentId: seq === 1 ? null : `e${seq - 1}`, timestamp: `t${seq}`, ...o }); };
	for (let i = 1; i <= 3; i++) {
		add({ type: "message", message: { role: "user", content: [{ type: "text", text: `问题${i}` }] } });
		add({ type: "message", message: { role: "assistant", content: [{ type: "text", text: `回答${i}` }] } });
	}
	const content = lines.map((l) => JSON.stringify(l)).join("\n");
	const msgs = renderHistory(loadReading(content), { view: "messages", tail: 1 }).text;
	assert.ok(msgs.includes("回答3"));
	assert.ok(!msgs.includes("回答2"));
	// 描述面：工具 schema 的 tail 描述写明双口径
	const src = readFileSync(new URL("../tools/board.ts", import.meta.url), "utf8");
	assert.match(src, /counted in ENTRIES uniformly across all views/);
});

test("单B#12 liveness 元信号：末条 entry 时间 + 文件仍在增长提示", () => {
	const out = renderHistory(loadReading(buildSession()), { view: "messages" }).text;
	assert.match(out, /末条 entry：\d{2}:\d{2}:\d{2}[+-]\d+（本地时区/);
	assert.match(out, /文件可能已停增/);
});

test("单B 附加：LiveStat.currentTool 经 mergeSnapshots 透传（数据链完整）", () => {
	const recs = mergeSnapshots([], [
		{ label: "t", project: "p", phase: "streaming", lastEventAt: new Date().toISOString(), currentTool: { tool: "bash", summary: "bash: x", startedAt: "2026-11-23T02:00:00.000Z" } },
	]);
	const live = recs[0].live as LiveStat;
	assert.ok(live.currentTool);
	assert.equal(live.currentTool!.tool, "bash");
});
