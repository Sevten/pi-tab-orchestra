/**
 * 冒烟：无配置文件场地，第三次长动作出现软提醒（不拦截）。
 *
 * 纯机械验证（不发模型请求）：模拟 handlers.ts 的接线——无文件 + 无 env →
 * resolveOriginBudget 落到 DEFAULT_ORIGIN_BUDGET → OriginBudget 计数，
 * 第 1/2 次 tool_result 无提醒，第 3 次有；长动作永不拦截。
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
const results: (string | null)[] = [];
for (let i = 0; i < 4; i++) {
	b.onToolCall("bash"); // 计数路径不含拦截分支；第 N 次照常放行
	results.push(b.onToolResult("bash"));
}
assert.equal(results[0], null);
assert.equal(results[1], null);
// 看板呈现修复单 C：分级文案——×3/×4 一档（点动作），第 5 次起升级档（CHARTER-PM 三·9）
assert.match(results[2]!, /长动作 ×3/);
assert.match(results[2]!, /后台跑/);
assert.match(results[3]!, /长动作 ×4/);
assert.doesNotMatch(results[3]!, /tab_spawn/, "一档不点派 tab");

// 老格式场地文件容忍忽略
const old = resolveOriginBudget({ fileRaw: '{"softThreshold":3,"hardThreshold":999,"maxConsecutiveBlocks":3}', defaultConfig: DEFAULT_ORIGIN_BUDGET });
assert.ok(old.config && old.config.softThreshold === 3);
assert.deepEqual(old.warnings, []);

console.log("smoke OK: 无配置文件场地第 3 次长动作出现软提醒（不拦截，分级文案一档），老配置字段容忍忽略");
console.log("提醒样例:", results[2]!.trim());
