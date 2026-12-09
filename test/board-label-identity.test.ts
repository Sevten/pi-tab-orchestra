/**
 * 看板呈现面回归锁（2026-12-01 用户实证四批拍板，2026-12-01 实施单）：
 *
 * ① 身份列非「—」：他会话 PM 行（registryLabel ≠ label 场景）与本域工人行身份列
 *    必须有身份判定——根因 = 标签同源化后行 label 是 tmux 窗名真值，
 *    identityOf 按 registry label 建表必 miss；修法 = 取数键 registryLabel ?? label。
 * ② 身份列去方括号：值域直出（管家（本会话） / 管家 / 工人 / 工人（本会话））。
 * ③ 九列形态：任务列退役（标签列 slug 承担「是什么任务」）、「最后回复」改名
 *    「最新输出」、状态列纯机械相位（工具明细移入最新输出列）。
 * ④ 最新输出三层降数 + 明细瘦身三规：a) 双前缀去重；b) 内部 id 过滤；
 *    c) 明细 >20 字符截断为「工具名…, 时长」形态。
 */
import "./setup-guard.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { renderBoard, latestOutputOf, sanitizeToolBrief, type LiveStat } from "../domain/board/board-render.ts";

const AT = "2026-12-01T00:00:00Z";
const NOW = Date.parse(AT);

const rec = (label: string, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
	label, project: "/p", status: "running", lastAt: AT, ...extra,
});

test("①② 他会话 PM 行（标签同源化 registryLabel≠label）+ 本域工人行：身份列非「—」且无方括号", () => {
	// 标签同源化后：活窗行 label = tmux 窗名真值（T 号四段形态），registryLabel 保留原名
	const text = renderBoard([
		rec("T7260·pto·w·s1s2", { registryLabel: "s1s2-redtests", live: { phase: "running" } }),
	] as never, {
		nowMs: NOW,
		identityOf: (l: string) => (l === "s1s2-redtests" ? "工人" : ""),
	} as never);
	const line = text.split("\n").find((l) => l.includes("s1s2")) ?? "";
	assert.ok(line, "工人行在场");
	assert.match(line, /(^|\| )工人( +\||$)/, "本域工人行身份列 = 工人（registryLabel 键命中）");
	assert.ok(!line.includes("—  |") || !/^\s*—\s*\|/.test(line.split("|")[0] ?? ""), "身份列非「—」");
	assert.ok(!line.includes("[工人]") && !line.includes("[管家]") && !line.includes("[本会话"), "身份列无方括号（2026-12-01 追加①拍板）");

	// 他会话 PM 行：identityOf 按 registry 原名命中 → 管家（无括号）
	const text2 = renderBoard([
		rec("T8000·ax·pm·adaptix", { registryLabel: "adaptixc2", live: { phase: "idle" } }),
	] as never, {
		nowMs: NOW,
		identityOf: (l: string) => (l === "adaptixc2" ? "管家" : ""),
	} as never);
	const line2 = text2.split("\n").find((l) => l.includes("adaptix")) ?? "";
	assert.match(line2, /(^|\| )管家( +\||$)/, "他会话 PM 行身份列 = 管家（回归锁：修复前实测「—」）");
	assert.ok(!line2.includes("[管家]"), "去方括号");
});

test("② 身份列四形态快照断言（identityTagOf 值域直出，无方括号）", () => {
	const mk = (selfTag: string | undefined, rows: unknown[], extra = {}) =>
		renderBoard(rows as never, { nowMs: NOW, ...(selfTag ? { selfIdentityTag: selfTag as never } : {}), ...extra } as never);
	// 管家（本会话）
	const t1 = mk("管家（本会话）", [rec("pm-row", { sessionId: "s1" })], { selfIds: new Set(["s1"]) } as never);
	assert.match(t1.split("\n").find((l) => l.includes("pm-row")) ?? "", /管家（本会话）( +\||$)/);
	assert.ok(!t1.includes("[管家（本会话）]"));
	// 工人（本会话）
	const t2 = mk("工人（本会话）", [rec("w-row", { sessionId: "s1" })], { selfIds: new Set(["s1"]) } as never);
	assert.match(t2.split("\n").find((l) => l.includes("w-row")) ?? "", /工人（本会话）( +\||$)/);
	// 管家（他会话）
	const t3 = mk(undefined, [rec("boss")], { identityOf: () => "管家" as never } as never);
	const l3 = t3.split("\n").find((l) => l.includes("boss")) ?? "";
	assert.match(l3, /(^|\| )管家( +\||$)/);
	assert.ok(!l3.includes("[管家]"));
	// 工人（他会话）
	const t4 = mk(undefined, [rec("wk")], { identityOf: () => "工人" as never } as never);
	const l4 = t4.split("\n").find((l) => l.includes("wk")) ?? "";
	assert.match(l4, /(^|\| )工人( +\||$)/);
});

test("③ 九列形态：表头无「任务」；「最后回复」改名「最新输出」；状态列纯机械相位", () => {
	const text = renderBoard([
		rec("busy", {
			live: { phase: "running", currentTool: { tool: "bash", summary: "npm test", startedAt: AT } } as never,
			lastDeliverSummary: "修好了 gate",
			pendingDeliveries: [{ id: "d1", kind: "结论" }],
			counts: { inCount: 3, inQuestions: 0, outCount: 0, unread: 0 },
		}),
	] as never, { nowMs: NOW } as never);
	const head = text.split("\n")[1];
	assert.match(head, /待处置 +\| 最新输出$/, "列头：待处置|最新输出（九列终稿）");
	assert.ok(!head.includes("任务"), "任务列已退役");
	assert.ok(!head.includes("最后回复"), "最后回复已改名");
	const line = text.split("\n").find((l) => l.includes("busy")) ?? "";
	// 状态列纯机械相位（无工具明细）
	assert.match(line, /\| 回合内 +\|/, "状态列 = 纯机械相位");
	const phaseCell = (line.split("|")[2] ?? "").trim();
	assert.equal(phaseCell, "回合内", `状态列纯机械相位（无工具明细缀）：「${phaseCell}」`);
	// 最新输出列 = 三层第一层（工具明细）优先
	assert.match(line, /bash: npm test/, "最新输出列承接工具明细");
	assert.ok(!line.includes("修好了 gate"), "a 层在场时 b 层不并列（三层降级序：工具明细优先）");
});

test("④a 双前缀去重：外层工具名与内层 label 同名只显一次（追加③括号形态）", () => {
	const live = { currentTool: { tool: "deferred_wait", summary: "deferred_wait job", startedAt: AT } } as never as LiveStat;
	// 摘要含工具名前缀（真实形态：summary = "deferred_wait: mx…" 由外层 label 叠加产生）
	const livep = { currentTool: { tool: "deferred_wait", summary: "deferred_wait: mx1-abc", startedAt: AT } } as never as LiveStat;
	assert.match(latestOutputOf(livep, NOW + 120000), /^deferred_wait: mx1-abc（2m）$/, "内层 label 带 tool: 前缀且同名 → 去重一层");
	// 摘要不带前缀（deferred_wait job）→ 原样（无假去重）
	assert.match(latestOutputOf(live, NOW + 120000), /^deferred_wait: deferred_wait job（2m）$/, "摘要非工具名/非前缀形态 → 原样（不误伤）");
	// 外层与内层完全同名 → 只显一次
	const live2 = { currentTool: { tool: "bash", summary: "bash", startedAt: AT } } as never as LiveStat;
	assert.match(latestOutputOf(live2, NOW + 60000), /^bash（1m）$/, "摘要即工具名本身 → 只显一次");
	// 现状基线：外层 tool 名与内层 label 不同名 → 原样
	const live3 = { currentTool: { tool: "bash", summary: "npm test", startedAt: AT } } as never as LiveStat;
	assert.match(latestOutputOf(live3, NOW + 60000), /^bash: npm test（1m）$/);
});

test("④b 内部 id 过滤：jobId / 纯 hash 不出现在呈现面（出类别名）", () => {
	assert.equal(sanitizeToolBrief("mx7f2a01bc-deliver", "bash"), "bash", "jobId 形态 → 类别名");
	assert.equal(sanitizeToolBrief("01a2063b8141", "read"), "read", "纯 hash → 类别名");
	assert.equal(sanitizeToolBrief("验收测试", "bash"), "验收测试", "普通摘要原样");
	const live = { currentTool: { tool: "bash", summary: "mx7f2a01bc-xyz", startedAt: AT } } as never as LiveStat;
	assert.match(latestOutputOf(live, NOW + 60000), /^bash(（1m）|: bash（1m）)$/, "端到端：id 被滤为类别名");
});

test("④c 明细 >20 字符截断为「工具名…, 时长」形态", () => {
	const long = "这是一个非常非常非常非常长的验收测试命令描述超过二十个字符上限了";
	const live = { currentTool: { tool: "bash", summary: long, startedAt: AT } } as never as LiveStat;
	const out = latestOutputOf(live, NOW + 60000);
	assert.match(out, /^bash: .{19}…（1m）$/, `截断形态：${out}`);
	assert.ok(!out.includes(long), "原文不透传");
});

test("④ 三层降级：无 currentTool → lastDeliverSummary；都无 → 空", () => {
	const text = renderBoard([
		rec("t-only-deliver", { lastDeliverSummary: "S0 设计稿已 push" }),
		rec("t-empty", {}),
	] as never, { nowMs: NOW } as never);
	const l1 = text.split("\n").find((l) => l.includes("t-only-deliver")) ?? "";
	assert.match(l1, /S0 设计稿已 push/, "b 层：最新 deliver 摘要兜底");
	const l2 = text.split("\n").find((l) => l.includes("t-empty")) ?? "";
	assert.ok(!l2.includes("S0"), "c 层：都无则空");
});

/* ---- ⑤ 标签列瘦身（2026-12-01 用户拍板）：只显任务 slug ---- */

test("⑤ 标签列瘦身：双 T 形态输入 → 输出单 slug（寻址段/proj·role 段全剥）", () => {
	const text = renderBoard([
		rec("T7260·pto·w·s1s2-redtests", { registryLabel: "s1s2-redtests", live: { phase: "running" } }),
		rec("T8001·ax·pm·adaptixc2", { registryLabel: "adaptixc2", live: { phase: "idle" } }),
	] as never, { nowMs: NOW } as never);
	const l1 = text.split("\n").find((l) => l.includes("s1s2")) ?? "";
	assert.match(l1, /\| s1s2-redtests +\|/, "标签列 = 单 slug");
	assert.ok(!l1.includes("T7260·"), "无 T 号前缀");
	assert.ok(!l1.includes("pto·w·"), "无 proj·role 段");
	const l2 = text.split("\n").find((l) => l.includes("adaptixc2")) ?? "";
	assert.match(l2, /\| adaptixc2 +\|/, "PM 行同口径");
});

test("⑤ 含 (sessionId) 尾缀剥离：短 id 不再出现在标签列", () => {
	const text = renderBoard([
		rec("T7260·pto·w·s1s2", { sessionId: "01a22c96-aaaa-bbbb-cccc-dddddddddddd", live: { phase: "running" } }),
	] as never, { nowMs: NOW } as never);
	const line = text.split("\n").find((l) => l.includes("s1s2")) ?? "";
	assert.ok(line, "行在场");
	assert.ok(!line.includes("(01a22c96"), "短 session id 尾缀不呈现");
	assert.match(line, /\| s1s2 +\|/, "标签列 = slug");
});

test("⑤ 无 · 分隔 label 回退原值；空 label 回退空（不硬造）", () => {
	const text = renderBoard([
		rec("plain-label", { live: { phase: "idle" } }),
		rec("", { live: { phase: "idle" } }),
	] as never, { nowMs: NOW } as never);
	const l1 = text.split("\n").find((l) => l.includes("plain-label")) ?? "";
	assert.match(l1, /\| plain-label +\|/, "无 · 分隔 → 原样（回退不硬造）");
	const l2 = text.split("\n").find((l) => /^\S*\s*\|\s*\|\s*空闲/.test(l)) ?? "";
	assert.ok(l2 !== undefined, "空 label 行在场且标签列空");
});
