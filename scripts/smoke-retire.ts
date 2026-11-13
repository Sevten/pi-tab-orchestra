/**
 * smoke-retire — 补录十三④冒烟：return_project / harvest / ask_user 退役。
 *
 * 零模型、零 tmux：打印新契约全文（kind 标记指引 + 退役声明），校验三个
 * 退役面都已接线（工具顾问文案在 index、harvest 调度不再存在），并机械
 * 校验 harvest.ts 已删除。真机全回路 = 派遣小单后 tab 回合收尾自动投递
 * （脚本 smoke-delivery.ts 已覆盖投递机制本体）。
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

const indexSrc = readFileSync(join(import.meta.dirname, "..", "index.ts"), "utf8");
const checks: [string, boolean][] = [
	["index: return_project 工具=退役顾问", indexSrc.includes('name: "return_project"') && indexSrc.includes("return_project is retired")],
	["index: ask_user 工具=退役顾问", indexSrc.includes('name: "ask_user"') && indexSrc.includes("ask_user is retired")],
	["index: /return-project 命令=退役顾问（--close 保留）", indexSrc.includes("return-project is retired") && indexSrc.includes('"--close"')],
	["index: harvest 调度已撤除", !indexSrc.includes("scheduleHarvest") && !indexSrc.includes("harvestTab")],
	["index: settle 自动投递已接线", indexSrc.includes("void settleDelivery()")],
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
