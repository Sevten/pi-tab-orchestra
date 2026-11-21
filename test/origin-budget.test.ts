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

test("计数：长动作（bash/edit/write）计数，轻只读（read/grep/ls）不计", () => {
	const b = new OriginBudget(cfg());
	// 轻只读一律 false：不计数
	for (const t of ["read", "grep", "find", "ls", "tab_board", "tab_spawn"]) {
		for (let i = 0; i < 20; i++) assert.equal(b.onToolCall(t), false, `${t} should not count`);
	}
	// 长动作计数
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
	// 黑名单时代的三种长动作照旧计数
	for (const t of ["bash", "edit", "write"]) assert.equal(b.onToolCall(t), true, `${t} 应计数`);
	// 第三方扩展工具（旧黑名单口径下完全不计 = 实证盲区）：一律计数
	for (const t of ["web_search", "fetch_content", "mcp__github__search", "custom_thing"]) {
		assert.equal(b.onToolCall(t), true, `${t}（未豁免）应计数`);
	}
	// 第三方工具的结果尾部同样会拿到软提醒（提醒面与计数面同口径）
	const b2 = new OriginBudget(cfg({ softThreshold: 1 }));
	// 软阈 1 → 第 1 次提醒 = 一档（点动作，后台跑）；连吃 3 次达升级档（≥阈值+2）仍含派 tab 指引
	assert.equal(b2.onToolCall("web_search"), true);
	assert.ok(b2.onToolResult("web_search")?.includes("后台跑"), "一档文案点动作");
	for (const _ of [1, 2]) b2.onToolCall("fetch_content");
	assert.ok(b2.onToolResult("fetch_content")?.includes("tab_spawn"), "升级档文案仍指引派 tab");
	assert.equal(b2.onToolResult("read"), null);
});

test("计数：codemode 嵌套子调用不计数（父调用已计）", () => {
	const b = new OriginBudget(cfg({ softThreshold: 1 }));
	assert.equal(b.onToolCall("bash", { nested: true }), false);
	assert.equal(b.onToolCall("bash", { nested: true }), false);
	// 嵌套的没算进来，第 1 次真实长动作计数
	assert.equal(b.onToolCall("bash"), true);
});

/* ------------------------------ 软阈值 ------------------------------ */

test("软阈值：第 3 次起在工具结果尾部附提醒，之前不附", () => {
	const b = new OriginBudget(cfg()); // soft=3
	b.onToolCall("bash");
	assert.equal(b.onToolResult("bash"), null); // 第 1 次：无提醒
	b.onToolCall("bash");
	assert.equal(b.onToolResult("bash"), null); // 第 2 次：无提醒
	b.onToolCall("edit");
	const note = b.onToolResult("edit"); // 第 3 次：附提醒（一档：点动作，无 tab_spawn）
	assert.ok(note && note.includes("×3") && note.includes("后台跑"));
	// 软提醒一行、不含已退役的硬阈值措辞
	assert.ok(!note.includes("硬阈值") && !note.includes("拦") && !note.includes("不该派遣"));
	assert.equal(note.split("\n").filter((l) => l.trim()).length, 1);
	b.onToolCall("write");
	assert.ok(b.onToolResult("write")?.includes("×4")); // 第 4 次仍提醒（计数递增）
});

/* --- 看板呈现修复单 C：软提醒分级（1 次=点动作；≥软阈+2 次=纪律原文） --- */

import { budgetReminderText } from "../domain/origin-budget.ts";

test("分级：软阈 3 下 ×3/×4 一档点动作，×5 起升级档切三要素直白版", () => {
	const one = budgetReminderText(3, 3);
	assert.ok(one.includes("长动作 ×3") && one.includes("后台跑") && one.includes("/tmp/xxx.log"), one);
	assert.ok(!one.includes("tab_spawn"), "一档不点派 tab");
	const two = budgetReminderText(4, 3);
	assert.ok(two.includes("长动作 ×4") && two.includes("后台跑"), two);
	const three = budgetReminderText(5, 3);
	assert.ok(three.includes("你在替工人干活") && three.includes("已连跑 5 条命令") && three.includes("派 tab_spawn") && three.includes("改后台"), three);
	assert.ok(!three.includes("CHARTER-PM") && !three.includes("长动作仍前台硬扛"), "升级档去黑话（改写单 2026-11-22）");
	const four = budgetReminderText(6, 3);
	assert.ok(four.includes("已连跑 6 条命令") && four.includes("替工人干活"), four);
	// 执行器同源：onToolResult 第 softThreshold+2 次起给升级档
	const b = new OriginBudget(cfg()); // soft=3
	for (let i = 0; i < 5; i++) b.onToolCall("bash");
	for (let i = 0; i < 4; i++) b.onToolResult("bash");
	assert.ok(b.onToolResult("bash")?.includes("你在替工人干活"), "第 5 次起升级档（三要素版）");
});

test("用户侧 notify 同源分级（补录五十一补记之一）：≥软阈+2 档不再说「考虑派 tab」，与模型侧同口径", async () => {
	const { budgetNoticeText } = await import("../domain/origin-budget.ts");
	// 一档（未升级）：保留「考虑 tab_spawn 派遣」的温和措辞 + 明示软阈值
	for (const n of [3, 4]) {
		const t = budgetNoticeText(n, 3);
		assert.ok(t.includes(`本回合已 ${n} 次非只读工具调用`) && t.includes("考虑 tab_spawn"), t);
	}
	// 升级档（≥ softThreshold+2）：三要素直白版（改写单 2026-11-22）——角色错位+数字事实+明确动作
	for (const n of [5, 6]) {
		const t = budgetNoticeText(n, 3);
		assert.ok(t.includes(`你在替工人干活`) && t.includes(`已连跑 ${n} 条命令`), t);
		assert.ok(t.includes("改后台") && t.includes("tab_spawn"), t);
		assert.ok(!t.includes("考虑 tab_spawn 派遣"), "升级档不得回退旧温和措辞");
		assert.ok(!t.includes("CHARTER-PM"), "升级档去黑话");
	}
	// 软阈值不是 3 时同域：阈 5 → ×6 仍一档、×7 升级
	assert.ok(budgetNoticeText(6, 5).includes("考虑 tab_spawn"), budgetNoticeText(6, 5));
	assert.ok(budgetNoticeText(7, 5).includes("替工人干活"), budgetNoticeText(7, 5));
});

test("软提醒只加计数工具的结果，轻只读不加", () => {
	const b = new OriginBudget(cfg());
	b.onToolCall("bash");
	b.onToolCall("bash");
	b.onToolCall("bash"); // 3 次
	b.onToolResult("bash");
	assert.equal(b.onToolResult("read"), null); // read 豁免，不附提醒
});

test("纯软模式：长动作永不拦截（连续多次也只提醒）", () => {
	const b = new OriginBudget(cfg());
	for (let i = 0; i < 30; i++) assert.equal(b.onToolCall("bash"), true);
	// 30 次长动作全部放行：只会在结果尾部提醒，无 block/release 路径存在
	const note = b.onToolResult("bash");
	assert.ok(note && note.includes("tab_spawn"));
});

/* ------------------------------ 回合清零 ------------------------------ */

test("回合清零：onInput 后计数复位，提醒从新回合重新算", () => {
	const b = new OriginBudget(cfg());
	for (let i = 0; i < 5; i++) b.onToolCall("bash");
	assert.ok(b.onToolResult("bash"));
	b.onInput(); // 新回合
	b.onToolCall("bash");
	assert.equal(b.onToolResult("bash"), null); // 新回合第 1 次：无提醒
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

test("⑤ 用户可见形态：状态栏预算行随计数产出，0 次不占位，达阈带 ⚠", () => {
	assert.equal(budgetStatusText(0, 3), null, "0 次不占状态栏");
	assert.equal(budgetStatusText(1, 3), "预算 1/3");
	assert.equal(budgetStatusText(2, 3), "预算 2/3");
	assert.equal(budgetStatusText(3, 3), "预算 3/3 ⚠", "达软阈值有可见标记（用户能看见我被提醒过）");
	assert.equal(budgetStatusText(7, 3), "预算 7/3 ⚠");
	// 执行器同源透出（状态栏与计数同一份数）
	const b = new OriginBudget(cfg());
	assert.equal(b.statusText, null);
	b.onToolCall("bash");
	b.onToolCall("bash");
	b.onToolCall("bash");
	assert.equal(b.statusText, "预算 3/3 ⚠");
	b.onInput();
	assert.equal(b.statusText, null, "新回合归零");
});

test("⑤ 用户可见提醒文案：与模型侧提醒同数同阈值，单行", () => {
	const note = budgetNoticeText(3, 3);
	assert.ok(note.includes("3") && note.includes("tab_spawn"));
	assert.equal(note.split("\n").filter((l) => l.trim()).length, 1);
});

test("豁免清单可用导出常量核对（单一真源，工具实现自查用）", () => {
	assert.ok(DEFAULT_EXEMPT_READONLY.includes("read"));
	assert.ok(DEFAULT_EXEMPT_SELF_TOOLS.includes("tab_board") && DEFAULT_EXEMPT_SELF_TOOLS.includes("route"));
	assert.deepEqual(DEFAULT_EXEMPT_TOOLS, [...DEFAULT_EXEMPT_READONLY, ...DEFAULT_EXEMPT_SELF_TOOLS]);
});
