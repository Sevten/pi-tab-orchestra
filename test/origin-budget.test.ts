import { test } from "node:test";
import assert from "node:assert/strict";
import {
	OriginBudget,
	DEFAULT_ORIGIN_BUDGET,
	DEFAULT_EXEMPT_TOOLS,
	DEFAULT_EXEMPT_READONLY,
	DEFAULT_EXEMPT_SELF_TOOLS,
	budgetNoticeText,
	budgetStatusText,
	parseOriginBudgetConfig,
	resolveOriginBudget,
	type OriginBudgetConfig,
} from "../domain/origin-budget.ts";

const cfg = (over: Partial<OriginBudgetConfig> = {}) => ({ ...DEFAULT_ORIGIN_BUDGET, ...over });

/* ------------------------------- 计数 ------------------------------- */

test("计数：非豁免工具计数（bash/edit/write 及任意第三方），轻只读不计", () => {
	const b = new OriginBudget(cfg());
	// 轻只读一律 false：不计数
	for (const t of ["read", "grep", "find", "ls", "tab_board", "tab_spawn"]) {
		for (let i = 0; i < 20; i++) assert.equal(b.onToolCall(t), false, `${t} should not count`);
	}
	// 非豁免工具计数
	assert.equal(b.onToolCall("bash"), true);
	assert.equal(b.onToolCall("edit"), true);
	assert.equal(b.onToolCall("write"), true);
});

test("豁免制（2026-11-17 翻转）：只读与本扩展工具豁免，未列出一律计数（含第三方扩展工具）", () => {
	const b = new OriginBudget(cfg());
	// 纯只读 + 本扩展自有工具：不计数
	for (const t of ["read", "grep", "find", "ls", "tab_board", "tab_history", "portfolio", "tab_ack", "tab_spawn", "tab_message", "tab_steer", "tab_abort", "tab_close", "tab_note", "tab_urgent", "tab_handoff", "tab_reopen", "tab_remodel", "list_tabs", "list_sessions", "watchdog_events", "switch_here", "migrate_sessions", "route", "go"]) {
		assert.equal(b.onToolCall(t), false, `${t} 应在豁免清单内（不计数）`);
	}
	// 黑名单时代的三种工具照旧计数（非豁免即计）
	for (const t of ["bash", "edit", "write"]) assert.equal(b.onToolCall(t), true, `${t} 应计数`);
	// 第三方扩展工具（旧黑名单口径下完全不计 = 实证盲区）：一律计数
	for (const t of ["web_search", "fetch_content", "mcp__github__search", "custom_thing"]) {
		assert.equal(b.onToolCall(t), true, `${t}（未豁免）应计数`);
	}
	// 第三方工具的结果尾部不再拿提醒（通道改造 2026-11-22：工具结果纯净）；计数面不变
	const b2 = new OriginBudget(cfg({ softThreshold: 1 }));
	assert.equal(b2.onToolCall("web_search"), true);
	assert.equal(b2.onToolCall("fetch_content"), true);
	assert.equal(b2.onToolCall("read"), false);
});

test("计数：codemode 嵌套子调用不计数（父调用已计）", () => {
	const b = new OriginBudget(cfg({ softThreshold: 1 }));
	assert.equal(b.onToolCall("bash", { nested: true }), false);
	assert.equal(b.onToolCall("bash", { nested: true }), false);
	// 嵌套的没算进来，第 1 次真实非豁免工具计数
	assert.equal(b.onToolCall("bash"), true);
});

/* ------------------------------ 软阈值（计数面） ------------------------------ */

test("软阈值：第 3 次起达阈（count >= threshold），之前未达", () => {
	const b = new OriginBudget(cfg()); // soft=3
	b.onToolCall("bash");
	assert.ok(b.count < b.threshold); // 第 1 次：未达阈
	b.onToolCall("bash");
	assert.ok(b.count < b.threshold); // 第 2 次：未达阈
	b.onToolCall("edit");
	assert.ok(b.count >= b.threshold); // 第 3 次：达阈（提醒改走独立系统卡，接线层验）
	b.onToolCall("write");
	assert.equal(b.count, 4); // 第 4 次：仍计数
});

/* ------------------ 纪律警告卡文案（通道改造 2026-11-22） ------------------ */

import { budgetReminderText, disciplineRecallText } from "../domain/origin-budget.ts";

/* ------------------------- 禁词检查（纪律纪律） ------------------------- */
const FORBIDDEN = ["预算", "origin", "长动作", "软阈值", "非只读工具调用"];
const noForbidden = (t: string) => {
	for (const w of FORBIDDEN) assert.ok(!t.includes(w), `禁词「${w}」不得出现：${t}`);
};

test("纪律警告卡文案：达阈起每次（系统纪律警告），禁词检查 + 具体动作", () => {
	const one = budgetReminderText(3, 3);
	noForbidden(one);
	assert.ok(one.includes("系统纪律警告") && one.includes("连续执行 3 次") && one.includes("替工人干活"), one);
	assert.ok(one.includes("cmd > /tmp/xxx.log 2>&1 &") && one.includes("tab_spawn"), "动作指令必须具体");
	const two = budgetReminderText(4, 3);
	noForbidden(two);
	assert.ok(two.includes("连续执行 4 次"), two);
});

test("纪律警告卡文案：≥阈值+2 次升级级（再次警告，语气加重）", () => {
	const three = budgetReminderText(5, 3);
	noForbidden(three);
	assert.ok(three.includes("系统纪律警告·再次") && three.includes("连续执行 5 次"), three);
	assert.ok(three.includes("秒级返回") && three.includes("tab_spawn") && three.includes("转后台"), three);
	const four = budgetReminderText(6, 3);
	noForbidden(four);
	assert.ok(four.includes("连续执行 6 次"), four);
});

test("回合开头回顾卡文案：上回合纪律回顾，禁词检查 + 决策前移", () => {
	const t = disciplineRecallText(7);
	noForbidden(t);
	assert.ok(t.includes("上回合纪律回顾") && t.includes("连续执行了 7 次操作没有派遣"), t);
	assert.ok(t.includes("tab_spawn") && t.includes("只留协调与验收在前台"), t);
});

test("用户侧 notify 同源分级：第一级/升级级去黑话定稿，禁词检查", async () => {
	const { budgetNoticeText } = await import("../domain/origin-budget.ts");
	// 第一级
	for (const n of [3, 4]) {
		const t = budgetNoticeText(n, 3);
		noForbidden(t);
		assert.ok(t.includes(`连续执行 ${n} 次操作未派遣`) && t.includes("tab_spawn"), t);
	}
	// 升级级：角色错位 + 明确动作
	for (const n of [5, 6]) {
		const t = budgetNoticeText(n, 3);
		noForbidden(t);
		assert.ok(t.includes("替工人干活") && t.includes(`连续执行 ${n} 次操作未派遣`), t);
		assert.ok(t.includes("改后台") && t.includes("tab_spawn"), t);
	}
	// 阈值不是 3 时同域
	noForbidden(budgetNoticeText(6, 5));
	noForbidden(budgetNoticeText(7, 5));
});

test("执行器退役 onToolResult：计数器不再暴露结果尾部追加通道", () => {
	const b = new OriginBudget(cfg());
	assert.equal((b as unknown as { onToolResult?: unknown }).onToolResult, undefined, "onToolResult 已删除（工具结果纯净）");
});

test("工具结果纯净：豁免与非豁免工具结果均不再被改写（onToolResult 已退役）", () => {
	// 通道改造 2026-11-22：tool_result 钩子不再追加提醒（handlers 层已验），
	// 计数器层面 = onToolResult 方法已删除；此处验豁免工具计数面不变。
	const b = new OriginBudget(cfg());
	b.onToolCall("bash");
	b.onToolCall("bash");
	b.onToolCall("bash"); // 3 次
	assert.equal(b.onToolCall("read"), false); // read 豁免，不计数
	assert.equal(b.count, 3);
});
test("纯软模式：连续多次也只计数提醒，永不拦截（无 block 路径）", () => {
	const b = new OriginBudget(cfg());
	for (let i = 0; i < 30; i++) assert.equal(b.onToolCall("bash"), true);
	assert.ok(budgetReminderText(b.count, b.threshold).includes("tab_spawn"));
});

/* ------------------------------ 回合清零 ------------------------------ */

test("回合清零：onInput 后计数复位，新回合重新算", () => {
	const b = new OriginBudget(cfg());
	for (let i = 0; i < 5; i++) b.onToolCall("bash");
	assert.ok(b.count >= b.threshold);
	b.onInput(); // 新回合
	b.onToolCall("bash");
	assert.ok(b.count < b.threshold, "新回合第 1 次：未达阈");
});

/* ------------------------------ 配置解析 ------------------------------ */

test("parseOriginBudgetConfig：默认值与合法覆盖", () => {
	const r = parseOriginBudgetConfig({});
	assert.ok("config" in r && r.config.softThreshold === 3 && r.config.enabled === true);
	assert.deepEqual("config" in r && r.config.exemptTools, DEFAULT_EXEMPT_TOOLS);
	assert.ok("config" in r && (r.config.exemptTools as string[]).includes("read") && (r.config.exemptTools as string[]).includes("tab_spawn"));
	const r2 = parseOriginBudgetConfig({ softThreshold: 5, exemptTools: ["read"] });
	assert.ok("config" in r2 && r2.config.softThreshold === 5 && r2.config.exemptTools.length === 1);
});

test("向后兼容：退役字段 hardThreshold/maxConsecutiveBlocks 容忍并静默忽略", () => {
	const r = parseOriginBudgetConfig({ softThreshold: 3, hardThreshold: 999, longTools: ["bash", "edit", "write"], maxConsecutiveBlocks: 3 });
	assert.ok("config" in r);
	if ("config" in r) {
		assert.equal(r.config.softThreshold, 3);
		// 归一化后的配置不再携带退役字段
		assert.ok(!("hardThreshold" in r.config) && !("maxConsecutiveBlocks" in r.config));
	}
	// 只有退役字段也照常启用默认
	const r2 = parseOriginBudgetConfig({ hardThreshold: 6, maxConsecutiveBlocks: 3 });
	assert.ok("config" in r2 && r2.config.softThreshold === 3);
});

test("parseOriginBudgetConfig：非法配置返回 error", () => {
	assert.ok("error" in parseOriginBudgetConfig(null));
	assert.ok("error" in parseOriginBudgetConfig([]));
	assert.ok("error" in parseOriginBudgetConfig({ enabled: "yes" }));
	assert.ok("error" in parseOriginBudgetConfig({ softThreshold: 0 }));
	assert.ok("error" in parseOriginBudgetConfig({ softThreshold: 1.5 }));
	assert.ok("error" in parseOriginBudgetConfig({ longTools: [] }));
	assert.ok("error" in parseOriginBudgetConfig({ longTools: ["bash", ""] }));
	assert.ok("error" in parseOriginBudgetConfig({ exemptTools: [1] }));
});

test("resolveOriginBudget：无任何来源 = 按默认启用（defaultConfig 兜底）", () => {
	const r = resolveOriginBudget({ defaultConfig: DEFAULT_ORIGIN_BUDGET });
	assert.ok(r.config && r.config.enabled && r.config.softThreshold === 3);
	assert.deepEqual(r.warnings, []);
	// 不传 defaultConfig（如 tab 场地）则不启用
	assert.equal(resolveOriginBudget({}).config, null);
});

test("resolveOriginBudget：enabled:false 显式关闭（文件或 env）", () => {
	assert.equal(resolveOriginBudget({ fileRaw: JSON.stringify({ enabled: false }), defaultConfig: DEFAULT_ORIGIN_BUDGET }).config, null);
	assert.equal(resolveOriginBudget({ envRaw: JSON.stringify({ enabled: false }), defaultConfig: DEFAULT_ORIGIN_BUDGET }).config, null);
});

test("resolveOriginBudget：文件为场地显式配置，env 整体覆盖，无文件走默认", () => {
	const file = JSON.stringify({ softThreshold: 3, hardThreshold: 999, maxConsecutiveBlocks: 3 }); // 老格式文件
	const env = JSON.stringify({ softThreshold: 10 });
	const both = resolveOriginBudget({ fileRaw: file, envRaw: env, defaultConfig: DEFAULT_ORIGIN_BUDGET });
	assert.ok(both.config && both.config.softThreshold === 10);
	const onlyFile = resolveOriginBudget({ fileRaw: file, defaultConfig: DEFAULT_ORIGIN_BUDGET });
	assert.ok(onlyFile.config && onlyFile.config.softThreshold === 3);
	assert.deepEqual(onlyFile.warnings, []); // 退役字段不产生警告
	const none = resolveOriginBudget({ envRaw: env, defaultConfig: DEFAULT_ORIGIN_BUDGET });
	assert.ok(none.config && none.config.softThreshold === 10);
});

test("resolveOriginBudget：非法来源如实警告并回落", () => {
	const good = JSON.stringify({ softThreshold: 4 });
	const r = resolveOriginBudget({ fileRaw: good, envRaw: "{ not json", defaultConfig: DEFAULT_ORIGIN_BUDGET });
	assert.ok(r.warnings.some((w) => w.includes("env")));
	assert.ok(r.config && r.config.softThreshold === 4); // 回落到文件
	const r2 = resolveOriginBudget({ envRaw: JSON.stringify({ softThreshold: 0 }), defaultConfig: DEFAULT_ORIGIN_BUDGET });
	assert.ok(r2.warnings.some((w) => w.includes("env")));
	assert.ok(r2.config && r2.config.softThreshold === 3); // 非法 env 忽略，回落默认
});

test("summary 透出回合内计数", () => {
	const b = new OriginBudget(cfg());
	b.onToolCall("bash");
	b.onToolCall("bash");
	assert.ok(b.summary.includes("2"));
});

/* --------------------- 老格式兼容（黑名单 → 豁免制） --------------------- */

test("老格式 longTools（黑名单语义）兼容：按并集转 exemptTools，不崩、不全豁免、语义与老场地一致", () => {
	// 老场地文件：只数 bash/edit/write（其余按老口径「不计」）
	const legacyFile = JSON.stringify({ softThreshold: 3, longTools: ["bash", "edit", "write"], hardThreshold: 999 });
	const r = resolveOriginBudget({ fileRaw: legacyFile, defaultConfig: DEFAULT_ORIGIN_BUDGET });
	assert.ok(r.config, "老格式不得导致不启用/崩溃");
	assert.deepEqual(r.warnings, [], "老字段静默容忍，不警告");
	const exempt = r.config!.exemptTools;
	// 老清单里的每一条都进了豁免集（并集语义），默认豁免也在
	for (const t of ["bash", "edit", "write", ...DEFAULT_EXEMPT_TOOLS]) assert.ok(exempt.includes(t), `${t} 应豁免`);
	// 老场地预期：老清单里的工具不计数、清单外的照常计数
	const b = new OriginBudget(r.config!);
	for (const t of ["bash", "edit", "write", "read", "tab_board"]) assert.equal(b.onToolCall(t), false, `${t} 按老配置豁免`);
	assert.equal(b.onToolCall("web_search"), true);
	// 不等于「全豁免」：未列出的仍计数
	assert.ok(!("web_search" in r.config!));
});

test("老格式 longTools 与 exemptTools 并存：并集（不覆盖、不丢）；重复项去重", () => {
	const r = parseOriginBudgetConfig({ exemptTools: ["read"], longTools: ["bash", "read"] });
	assert.ok("config" in r);
	if ("config" in r) {
		assert.deepEqual([...r.config.exemptTools].sort(), ["bash", "read"]);
	}
});

test("配置向后兼容：老配置仍能关闭（enabled:false + 老 longTools 并存）", () => {
	const r = resolveOriginBudget({
		envRaw: JSON.stringify({ enabled: false, longTools: ["bash"] }),
		defaultConfig: DEFAULT_ORIGIN_BUDGET,
	});
	assert.equal(r.config, null);
	assert.deepEqual(r.warnings, []);
});

/* ------------------ 用户可见形态（2026-11-17 拍板） ------------------ */

test("⑤ 用户可见形态：状态栏纪律行随计数产出，0 次不占位，达阈带 ⚠", () => {
	assert.equal(budgetStatusText(0, 3), null, "0 次不占状态栏");
	assert.equal(budgetStatusText(1, 3), "纪律 1/3");
	assert.equal(budgetStatusText(2, 3), "纪律 2/3");
	assert.equal(budgetStatusText(3, 3), "纪律 3/3 ⚠", "达阈有可见标记（用户能看见我被提醒过）");
	assert.equal(budgetStatusText(7, 3), "纪律 7/3 ⚠");
	// 执行器同源透出（状态栏与计数同一份数）
	const b = new OriginBudget(cfg());
	assert.equal(b.statusText, null);
	b.onToolCall("bash");
	b.onToolCall("bash");
	b.onToolCall("bash");
	assert.equal(b.statusText, "纪律 3/3 ⚠");
	b.onInput();
	assert.equal(b.statusText, null, "新回合归零");
});

test("⑤ 用户可见提醒文案：与模型侧提醒同数，单行", () => {
	const note = budgetNoticeText(3, 3);
	assert.ok(note.includes("3") && note.includes("tab_spawn"));
	assert.equal(note.split("\n").filter((l) => l.trim()).length, 1);
});

test("豁免清单可用导出常量核对（单一真源，工具实现自查用）", () => {
	assert.ok(DEFAULT_EXEMPT_READONLY.includes("read"));
	assert.ok(DEFAULT_EXEMPT_SELF_TOOLS.includes("tab_board") && DEFAULT_EXEMPT_SELF_TOOLS.includes("route"));
	assert.deepEqual(DEFAULT_EXEMPT_TOOLS, [...DEFAULT_EXEMPT_READONLY, ...DEFAULT_EXEMPT_SELF_TOOLS]);
});
