/**
 * 冒烟：无配置文件场地默认启用；达阈纪律警告卡分级文案纯函数验证。
 *
 * 纯机械验证（不发模型请求）：无文件 + 无 env →
 * resolveOriginBudget 落到 DEFAULT_ORIGIN_BUDGET；达阈文案分级
 *（一档点动作/升级档加重）；长动作永不拦截（无 block 路径）。
 * 同时验老配置文件（带退役字段）容忍忽略不报错不警告。
 *
 * 跑法：cd code && npx tsx scripts/smoke-origin-budget.ts
 */
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import {
	DEFAULT_ORIGIN_BUDGET,
	ORIGIN_BUDGET_CONFIG_FILE,
	ORIGIN_BUDGET_ENV_VAR,
	OriginBudget,
	budgetReminderText,
	resolveOriginBudget,
} from "../domain/origin-budget.ts";

// 场地接线（与 handlers.ts 同构）：读文件 + env，默认兜底
let fileRaw: string | undefined;
try {
	fileRaw = readFileSync(ORIGIN_BUDGET_CONFIG_FILE, "utf8");
} catch {
	/* 无配置文件 = 走内置默认 */
}
const budget = resolveOriginBudget({
	envRaw: process.env[ORIGIN_BUDGET_ENV_VAR],
	fileRaw,
	defaultConfig: DEFAULT_ORIGIN_BUDGET,
});

assert.ok(budget.config, "无配置文件场地应默认启用");
assert.equal(budget.config.enabled, true);
assert.equal(budget.config.softThreshold, 3);
assert.deepEqual(budget.warnings, []);
assert.ok(!("hardThreshold" in (budget.config as Record<string, unknown>)), "归一化配置不含退役字段");

const b = new OriginBudget(budget.config);
for (let i = 0; i < 4; i++) b.onToolCall("bash"); // 计数路径不含拦截分支；第 N 次照常放行
// 纪律提醒通道改造（2026-11-22）：tool_result 钩子退役，提醒改独立系统卡；
// smoke 改验达阈文案分级（通道接线属单测/真机面，纯函数面在此验）。
const t3 = budgetReminderText(3, 3);
const t5 = budgetReminderText(5, 3);
assert.match(t3, /系统纪律警告/);
assert.match(t3, /后台/);
assert.doesNotMatch(t3, /预算|origin|长动作|软阈值/, "禁词");
assert.match(t5, /系统纪律警告·再次/);
assert.match(t5, /tab_spawn/);

// 老格式场地文件容忍忽略
const old = resolveOriginBudget({ fileRaw: '{"softThreshold":3,"hardThreshold":999,"maxConsecutiveBlocks":3}', defaultConfig: DEFAULT_ORIGIN_BUDGET });
assert.ok(old.config && old.config.softThreshold === 3);
assert.deepEqual(old.warnings, []);

console.log("smoke OK: 无配置文件场地默认启用；达阈纪律警告卡分级文案（一档点动作/升级档加重），老配置字段容忍忽略");
console.log("提醒样例:", t3);
