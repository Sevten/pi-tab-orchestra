/**
 * smoke-retire — 补录十三④冒烟：return_project / harvest / ask_user 退役。
 *
 * 零模型、零 tmux：打印新契约全文（kind 标记指引 + 退役声明），校验三个
 * 退役面都已接线（工具顾问文案、harvest 调度不再存在），并机械
 * 校验 harvest.ts 已删除。真机全回路 = 派遣小单后 tab 回合收尾自动投递
 * （脚本 smoke-delivery.ts 已覆盖投递机制本体）。
 *
 * 2026-11-17 修复（冒烟脚本体检）：旧断言 grep `index.ts`——该文件已瘦身为纯入口
 * （2026-11-14 index 巨石拆分单：业务代码全部下沉各模块），断言必然恒假。
 * 现按现状定位到真实接线处：`tools/communication.ts`（return_project/ask_user 顾问
 * 工具）、`commands.ts`（/return-project 退役命令 + --close 保留）、
 * `handlers.ts`（settle 自动投递接线）。
 *
 * 跑法：npx tsx scripts/smoke-retire.ts
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import { contractReturn, ASK_USER_DESCRIPTION, RETURN_PROJECT_DESCRIPTION } from "../dispatch/templates.ts";
import { readFileSync } from "node:fs";

console.log("== 新契约（contractReturn）==");
console.log(contractReturn("steward"));
console.log("\n== 退役工具描述（schema 兼容期保留，行为=顾问）==");
console.log("return_project:", RETURN_PROJECT_DESCRIPTION.slice(0, 80) + "…");
console.log("ask_user:      ", ASK_USER_DESCRIPTION.slice(0, 80) + "…");

const root = join(import.meta.dirname, "..");
const commSrc = readFileSync(join(root, "tools", "communication.ts"), "utf8");
const commandsSrc = readFileSync(join(root, "commands.ts"), "utf8");
const handlersSrc = readFileSync(join(root, "handlers.ts"), "utf8");
const indexSrc = readFileSync(join(root, "index.ts"), "utf8");
const checks: [string, boolean][] = [
	["tools/communication: return_project 工具=退役顾问", commSrc.includes('name: "return_project"') && commSrc.includes("return_project is retired")],
	["tools/communication: ask_user 工具=退役顾问", commSrc.includes('name: "ask_user"') && commSrc.includes("ask_user is retired")],
	["commands: /return-project 命令=退役顾问（--close 保留）", commandsSrc.includes("return-project is retired") && commandsSrc.includes('includes("--close")')],
	["index+handlers: harvest 调度已撤除", !indexSrc.includes("scheduleHarvest") && !handlersSrc.includes("scheduleHarvest") && !indexSrc.includes("harvestTab") && !handlersSrc.includes("harvestTab")],
	["handlers: settle 自动投递已接线", handlersSrc.includes("void settleDelivery()")],
];
let fail = false;
for (const [name, ok] of checks) {
	console.log(`${ok ? "✔" : "✖"} ${name}`);
	if (!ok) fail = true;
}
const harvestGone = !existsSync(join(import.meta.dirname, "..", "harvest.ts"));
console.log(`${harvestGone ? "✔" : "✖"} harvest.ts 已删除（board-core.parseHarvestMessage 保留，旧台账回放兼容）`);
if (!harvestGone) fail = true;
if (fail) process.exit(1);
console.log("\nsmoke-retire: OK");
