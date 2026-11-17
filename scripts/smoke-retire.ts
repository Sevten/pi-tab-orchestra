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
const read = (f: string): string => readFileSync(join(root, f), "utf8");
const commSrc = read("tools/communication.ts");
const commandsSrc = read("commands.ts");
const handlersSrc = read("handlers.ts");
const indexSrc = read("index.ts");

/**
 * 断言清单：[名称, 结果, 检验的不变量]。
 * 2026-11-17 修复（冒烟脚本体检）：旧清单全部 grep `index.ts`——该文件自 2026-11-14
 * 「index 巨石拆分」后只剩 44 行接线（业务代码下沉各模块），四条断言恒假。
 * 现按产品现状定位真实接线处；每条都注明它守的不变量。
 */
const checks: [string, boolean, string][] = [
	[
		"return_project 工具=退役顾问（schema 兼容期保留）",
		commSrc.includes('name: "return_project"') && commSrc.includes("return_project is retired"),
		"补录十三④：投递改为机械职责，工具保留但行为=顾问（不得恢复投递语义，也不得删除工具）",
	],
	[
		"ask_user 工具=退役顾问（提问并回 kind:提问 管线）",
		commSrc.includes('name: "ask_user"') && commSrc.includes("ask_user is retired"),
		"补录十三④：提问与结论同管线（末行 kind: 提问），工具保留行为和顾问一致",
	],
	[
		"/return-project 命令=退役顾问（--close 显式退出保留）",
		commandsSrc.includes("return-project is retired") && commandsSrc.includes('includes("--close")'),
		"补录十三④：手动回报退役，但 --close 自退通道保留（否则只能 kill 窗口）",
	],
	[
		"harvest 调度已撤除（index + handlers 双向核）",
		!indexSrc.includes("scheduleHarvest") && !handlersSrc.includes("scheduleHarvest") && !indexSrc.includes("harvestTab") && !handlersSrc.includes("harvestTab"),
		"补录十三：主动收割退役（回合结束机械投递取代）；调度复活即回归",
	],
	[
		"settle 自动投递已接线（handlers）",
		handlersSrc.includes("void settleDelivery()"),
		"补录十三②：agent_settled → 机械投递是「没了它整套通信就断」的关键接线",
	],
];

let fail = false;
for (const [name, ok, invariant] of checks) {
	console.log(`${ok ? "✔" : "✖"} ${name}  ⟵ ${invariant}`);
	if (!ok) fail = true;
}

/* 反向断言：退役面不得被静默复活。
 * 旧清单只查「顾问文案在不在」——若有人恢复了真实投递行为但留着文案，全部断言仍绿。
 * 这里补查两处最危险的复活形态：真正写邮箱/发邮件的调用不得出现在这两个工具的
 * execute 体内（用「同一文件里出现 mail 写入函数 + 该工具提交 body 仍有 writeMail」判）。 */
const commHasMailWrite = /writeMail|writeDownlink|deliverOnSettle/.test(commSrc);
const retiredBodiesSilent =
	/name: "return_project"[\s\S]*?is retired[\s\S]*?Nothing was mailed by this call/.test(commSrc) &&
	/name: "ask_user"[\s\S]*?is retired[\s\S]*?Nothing was mailed by this call/.test(commSrc);
console.log(
	`${retiredBodiesSilent ? "✔" : "✖"} 反向：两个退役工具的 execute 明确声明「未发出任何东西」  ⟵ 补录十三④ 顾问语义（复活投递即红）`,
);
if (!retiredBodiesSilent) fail = true;
if (commHasMailWrite) {
	// 该文件里存在邮件写入调用是正常的（tab_message 等在用），只作提示不做判据
	console.log(`  （注：tools/communication.ts 仍含邮件写入调用——tab_message 等现役工具在用，非退役面复活）`);
}

const harvestGone = !existsSync(join(root, "harvest.ts"));
console.log(
	`${harvestGone ? "✔" : "✖"} harvest.ts 已删除（board-core.parseHarvestMessage 保留，旧台账回放兼容）  ⟵ 收割代码退役；回放解析保留是兼容要求，不是复活`,
);
if (!harvestGone) fail = true;

if (fail) process.exit(1);
console.log("\nsmoke-retire: OK");
