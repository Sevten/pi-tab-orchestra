import { test } from "node:test";
import assert from "node:assert/strict";
import {
	OriginBudget,
	DEFAULT_ORIGIN_BUDGET,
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
	const note = b.onToolResult("edit"); // 第 3 次：附提醒
	assert.ok(note && note.includes("3") && note.includes("tab_spawn"));
	// 软提醒一行、不含已退役的硬阈值措辞
	assert.ok(!note.includes("硬阈值") && !note.includes("拦") && !note.includes("不该派遣"));
	assert.equal(note.split("\n").filter((l) => l.trim()).length, 1);
	b.onToolCall("write");
	assert.ok(b.onToolResult("write")?.includes("4")); // 第 4 次仍提醒（计数递增）
});

test("软提醒只加长动作工具的结果，轻只读不加", () => {
	const b = new OriginBudget(cfg());
	b.onToolCall("bash");
	b.onToolCall("bash");
	b.onToolCall("bash"); // 3 次
	b.onToolResult("bash");
	assert.equal(b.onToolResult("read"), null); // read 不是长动作，不附提醒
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
	assert.deepEqual("config" in r && r.config.longTools, ["bash", "edit", "write"]);
	const r2 = parseOriginBudgetConfig({ softThreshold: 5, longTools: ["bash"] });
	assert.ok("config" in r2 && r2.config.softThreshold === 5 && r2.config.longTools.length === 1);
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
