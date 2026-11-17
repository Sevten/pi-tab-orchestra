/**
 * smoke-retire — 补录十三④冒烟：return_project / ask_user / harvest 退役。
 *
 * 零模型、零 tmux：打印新契约全文（kind 标记指引 + 退役声明），并用**真实注册面**
 * 核对退役口径，机械校验 harvest.ts 已删除。真机全回路 = 派遣小单后 tab 回合收尾
 * 自动投递（脚本 smoke-delivery.ts 已覆盖投递机制本体）。
 *
 * ## 「退役 ≠ 移除」口径（本脚本的核心口径，改动前先读）
 *
 * 依据（按效力排序，冲突时前者为准）：
 * - **DESIGN-final 补录十三④**（2026-11-09，通信架构 v2 落地）：「return_project 退役
 *   （schema 兼容期保留）。投递是扩展的机械职责」——退役的是**行为**（不再靠它投递），
 *   不是**工具本身**；schema 兼容期保留，以免老会话/老提示词里残留的调用直接报错崩回合。
 * - 同一拍板对 ask_user：提问并入 kind:提问 同管线，工具保留、行为=顾问。
 * - `/return-project` 命令：退役为顾问，但 **`--close` 子选项保留**（用户显式自退的唯一
 *   非 kill 通道，杀掉它会逼人 kill 窗口）。
 * - COMM-ARCH-V2 §2/§4 与 code/README「纪律与边界：投递不靠模型自觉」同源。
 *
 * 由此「正确的产品现状」= **仍然注册 + 描述即退役 + 调用无任何投递副作用**。
 * 因此本脚本同时验**三面**，缺一不可（共 11 条断言）：
 *   ① 注册面（3 条）：return_project / ask_user / `/return-project` 命令真的出现在
 *      **运行时注册表**里（不是被删了）——「退役≠移除」的直接落点。
 *   ② 描述面（2 条）：工具 description 以 Retired 开头，模型第一眼就知道别用。
 *   ③ 行为面（2 条，判据见下）+ 命令侧落点（1 条 `--close` 保留）+ harvest/settle（3 条）。
 *
 * ## ③ 行为面为什么用「静态核 execute 体内投递原语」而不是「真调用后看邮箱」
 *
 * 初版只做「真调用 + 观察探针邮箱目录条目数」，实测**抓不住**真实复活：把
 * `writeMail("/tmp/x-mailbox", …)` 硬塞进 execute 而保留全部退役文案时，全部断言仍绿——
 * 因为投递写路径可能是模块加载期冻结的常量（`MAILBOX_DIR`，见 `core/tab-env.ts`），
 * 运行时 env 改不动它，探针目录根本收不到那封邮件。
 * 现用两道互补判据：(a) 真调用必须安全返回且自述「Nothing was mailed」；
 * (b) **execute 源码体内不得出现任何投递原语**（writeMail/writeDownlink/deliverOnSettle/
 * emitEvent/appendEvent/sendMail/appendFileSync）——与写路径无关，硬编码路径也躲不过。
 * 实测：硬编码 writeMail 注入被 (b) 抓获并指名原语。
 *
 * ## 历史修复（2026-11-17 冒烟脚本体检）
 *
 * 旧断言 grep `index.ts` 源码字符串——该文件自 2026-11-14「index 巨石拆分」后仅剩 44 行
 * 接线代码（`registerXxx(pi, s)` 调用），**不包含任何工具名/文案字面量**，故四条断言恒假。
 * 更根本的问题是：grep 源码只证明「某字符串出现在某文件里」，**不证明它被注册**。
 * 现改为**跑一次 index 的默认导出**、用假 pi 收集真实注册表（工具名 + 命令名），
 * 再逐条核对——这才是「核对实际注册状态」而非「核对源码里有没有这行字」。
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

/* ------------------------------------------------------------------ */
/* ① 真实注册面：跑一次扩展默认导出，收集 pi.registerTool/Command 实参   */
/* ------------------------------------------------------------------ */

interface RegisterCapture {
	tools: string[];
	commands: string[];
	toolDescriptions: Map<string, string>;
	/** 工具名 → 真实 execute 函数（③行为面真调用用）。 */
	executes: Map<string, () => Promise<unknown>>;
}

/** 用最小假 pi 驱动 index 默认导出，得到**运行时真实注册表**（非源码 grep）。 */
async function captureRegistrations(): Promise<RegisterCapture> {
	const out: RegisterCapture = { tools: [], commands: [], toolDescriptions: new Map(), executes: new Map() };
	const fakePi = {
		registerTool: (t: { name: string; description?: string; execute?: () => Promise<unknown> }) => {
			out.tools.push(t.name);
			if (t.description) out.toolDescriptions.set(t.name, t.description);
			if (typeof t.execute === "function") out.executes.set(t.name, t.execute);
		},
		registerCommand: (name: string) => {
			out.commands.push(name);
		},
		on: () => {},
		registerMessageRenderer: () => {},
		registerCommandRenderer: () => {},
		registerEventHandler: () => {},
		sendMessage: () => {},
		sendUserMessage: () => {},
	};
	const mod = (await import("../index.ts")) as { default: (p: unknown) => void };
	mod.default(fakePi as never);
	return out;
}

const reg = await captureRegistrations();
console.log(`== 真实注册面 ==\n工具 ${reg.tools.length} 个 / 命令 ${reg.commands.length} 个`);

/* ------------------------------------------------------------------ */
/* 断言：每条 [名称, 结果, 所守不变量]                                  */
/* ------------------------------------------------------------------ */
const checks: [string, boolean, string][] = [
	[
		"①注册面：return_project 仍在注册表（退役≠移除）",
		reg.tools.includes("return_project"),
		"补录十三④：schema 兼容期保留——删掉会让老会话残留调用直接崩回合（退役的是行为不是工具）",
	],
	[
		"①注册面：ask_user 仍在注册表（退役≠移除）",
		reg.tools.includes("ask_user"),
		"补录十三④：提问并入 kind:提问 管线，工具保留以兼容老提示词",
	],
	[
		"①注册面：/return-project 命令仍注册（--close 通道）",
		reg.commands.includes("return-project"),
		"补录十三④：--close 是唯一非 kill 的自退通道，命令本身不得消失",
	],
	[
		"②行为面：return_project 描述=退役顾问口径",
		(reg.toolDescriptions.get("return_project") ?? "").includes("Retired"),
		"退役工具对模型的第一句话必须就是「别用它」，否则模型仍会尝试调用",
	],
	[
		"②行为面：ask_user 描述=退役顾问口径",
		(reg.toolDescriptions.get("ask_user") ?? "").includes("Retired"),
		"同上：ask_user 必须先声明退役，再指路 kind: 提问",
	],

	[
		"③反向面：/return-project 的 --close 子选项仍在",
		commandsSrc.includes("return-project is retired") && commandsSrc.includes('includes("--close")'),
		"「退役≠移除」在命令侧的落点：命令退役为顾问，但 --close 保留（否则只能 kill 窗口）",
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

/* ------------------------------------------------------------------ */
/* ③ 行为面（真调用）：execute 不得产生任何投递副作用                    */
/* ------------------------------------------------------------------ */

/**
 * 为什么不能只「真调用 + 看邮箱目录」：投递写路径可能是写死的模块常量
 * （`MAILBOX_DIR` 在 `core/tab-env.ts` 加载时冻结，不受运行时 env 影响），
 * 探针目录抓不到它——本脚本实测确认过这个假绿面（注入 `writeMail("/tmp/x-mailbox", …)`
 * 后全部断言仍绿）。故采用**两道互补判据**：
 *   (a) 真调用 execute：必须安全返回（不抛错）、返回值自述未发出；
 *   (b) **函数体静态核**：execute 源码中不得出现任何投递原语（writeMail / writeDownlink /
 *       deliverOnSettle / emitEvent …）——这是与写路径无关的判据，硬编码路径也躲不过。
 */
const MAIL_PRIMITIVES = [
	"writeMail",
	"writeDownlink",
	"deliverOnSettle",
	"emitEvent",
	"appendEvent",
	"sendMail",
	"appendFileSync",
] as const;

/** 取出某个工具的 execute 源码片段（从 name: 起到下一个 registerTool 为止）。 */
function executeBodyOf(name: string): string {
	const start = commSrc.indexOf(`name: "${name}"`);
	if (start < 0) return "";
	const next = commSrc.indexOf("pi.registerTool({", start);
	const body = commSrc.slice(start, next < 0 ? commSrc.length : next);
	const execAt = body.indexOf("async execute(");
	return execAt < 0 ? "" : body.slice(execAt);
}

for (const tool of ["return_project", "ask_user"] as const) {
	const exec = reg.executes.get(tool);
	if (!exec) {
		console.log(`✖ ③行为面：${tool} execute 不可调用（无法验证顾问语义）`);
		fail = true;
		continue;
	}
	let ret: unknown;
	let threw: unknown;
	try {
		// 真调用：不传参数——退役顾问实现必须无参也能安全返回（不得因缺参崩）。
		ret = await (exec as never)();
	} catch (e) {
		threw = e;
	}
	const text = typeof ret === "string" ? ret : JSON.stringify(ret ?? "");
	const declares = /Nothing was mailed/i.test(text);

	// (b) 静态核：execute 体内不得引用投递原语
	const body = executeBodyOf(tool);
	const hit = MAIL_PRIMITIVES.find((p) => body.includes(p));
	const bodyClean = body.length > 0 && !hit;

	const ok = declares && !threw && bodyClean;
	console.log(
		`${ok ? "✔" : "✖"} ③行为面：${tool} 无投递副作用（真调用安全返回 + execute 体内零投递原语）  ⟵ 补录十三④顾问语义（文案可留、行为不可复活；判据与写路径无关）`,
	);
	if (!ok) fail = true;
	if (threw) console.log(`    （execute 抛错：${String(threw).slice(0, 120)}）`);
	if (!declares) console.log("    （返回值未自述『Nothing was mailed』）");
	if (hit) console.log(`    （execute 体内出现投递原语「${hit}」→ 顾问语义被复活）`);
	if (!body.length) console.log("    （未能定位 execute 函数体：源码结构变化，需同步本脚本）");
}

const harvestGone = !existsSync(join(root, "harvest.ts"));
console.log(
	`${harvestGone ? "✔" : "✖"} harvest.ts 已删除（board-core.parseHarvestMessage 保留，旧台账回放兼容）  ⟵ 收割代码退役；回放解析保留是兼容要求，不是复活`,
);
if (!harvestGone) fail = true;

if (fail) process.exit(1);
console.log("\nsmoke-retire: OK");
