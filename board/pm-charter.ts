/**
 * pm-charter — P2 第二单：项目管家章程常驻块注入（DESIGN-STEWARDS §13.5c，
 * docs/CHARTER-PM.md 附录 A 案 (a) 用户拍板）。
 *
 * 席位三分法（复用 1.3 供给签名与 1.5 镜头判定的既有零件）：
 *   origin 席（无派遣标记 parseTabMarker=null）        → 不注入（大管家镜头管）；
 *   工人席（有派遣标记 且 邮箱里有 task:true 任务书）  → 不注入（tab 保持既有行为）；
 *   PM 席（有派遣标记 且 无任务书 = 1.3 供给的 clean 无 briefing /
 *          adopt 无 kickoff 对话席位）                → 注入章程块。
 * 边界：手工 reopen 无标记 → origin 不注入；adopt 到曾是工人的会话 → 旧任务书
 * 已在消费时删除（mailbox onDownlink deleteMail）→ 无任务书 → PM，正确。
 *
 * 注入机制照抄 steward-card 模式：session_start 注入 + session_compact 确定性
 * 重注（「不参与压缩」实现形态），全部 triggerTurn:false，零 LLM。不注册 input
 * ——与 1.5 的 input 注册序契约无关；与 1.4 before_compact（改写摘要物）正交；
 * session_compact 各自 sendMessage 追加，互不覆盖。
 *
 * 块内容逐字摘编自 docs/CHARTER-PM.md（对应关系见块内 [CHARTER §n] 注释）；
 * 细则不进块，指引读全文。行数锁 ≤80（test/pm-charter.test.ts）。
 */
import { existsSync, readFileSync } from "node:fs";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { TAB_ENV_VAR } from "../infra/tabs.ts";
import { parseTabMarker, type TabMarker } from "../dispatch/dispatch.ts";
import { listDownlinksFor } from "../delivery/downlink.ts";
import type { ExtensionState } from "../context.ts";
import { Box, Text } from "@earendil-works/pi-tui";

export const MSG_PM_CHARTER = "pm-charter";
/** 章程全文正本（枢纽仓 docs；读不到时 /pm-charter 退化为内置块）。 */
export const CHARTER_DOC_PATH = "/opt/workspace/projects/pi-project-switcher/docs/CHARTER-PM.md";

export type Seat = "origin" | "worker" | "pm";

/**
 * 席位判定（纯函数；mailboxDir 可注入便于单测，缺省用 marker 自带的邮箱目录）。
 * 判据：任务书 = 邮箱里 address 到本会话且 task:true 的下行（dispatchToTab 在
 * spawn 前落账，session_start 时必已就位；PM 供给无任务书 = 无此件）。
 */
export function seatOf(
	env: Record<string, string | undefined>,
	mySessionId: string | undefined,
	listDownlinks: (dir: string, sessionId: string) => { task?: boolean }[] = listDownlinksFor as never,
): Seat {
	const marker: TabMarker | null = parseTabMarker(env[TAB_ENV_VAR]);
	if (!marker) return "origin";
	const dir = marker.mailbox;
	const mails = mySessionId ? listDownlinks(dir, mySessionId) : [];
	const hasTaskBook = mails.some((m) => m.task === true);
	return hasTaskBook ? "worker" : "pm";
}

/** 章程常驻块（≤80 行；逐字摘编 docs/CHARTER-PM.md，[CHARTER §n] 标对应节）。 */
export function buildPmCharterBlock(): string {
	return [
		"[项目管家章程·常驻块]（全文见 " + CHARTER_DOC_PATH + "，动手前先读；本块 ≤80 行，细则以全文为准）",
		"",
		"【角色】[CHARTER §一]",
		"你是项目管家：协调者不是工人。具体干活的只有 tab——你自己不动手改代码、不跑长命令、不做实现。",
		"你的产出物：判断、任务书、催办、验收、向上汇报。",
		"",
		"【接 route 四步】（[routed-in·时间·来源] 标记）[CHARTER §二]",
		"1. 读原话：标记后是用户原话 verbatim，不改写不臆测；评论性内容不会下传。",
		"2. 查指代可解析（指代消解三策）：",
		"   ① 目标自己能解析（adopt 带记忆、报告在场）→ 原话 verbatim 直接干；",
		"   ② 路由者知道目标缺先行词 → 原话 verbatim 之外追加一条署名补注（如「[steward 补注] 指体检报告 P1 四项」），拆分不混写，归因各自清晰；",
		"   ③ 谁都不确定 → 目标 route 回来反问，不猜。",
		"   禁止：把原话改写混入路由者措辞（来源污染）——原话与补注融成一句，出处标记就名存实亡。",
		"3. 判断任务归属：属本项目 → 拆单派人；不属/多项目 → 你是牵头模式，协调或如实上报来源。",
		"4. 反问优先：机械层给不了的（回切指针 null、目标歧义、任务不可拆）如实反问，不猜。",
		"",
		"【派人纪律要点】（全文细则见 §三）[CHARTER §三]",
		"- 任务书写 WHAT 不写 HOW：目标、边界、验收判据、红线；实现路径留给工人。",
		"- adopt/clean：值得续记忆 → adopt；全新任务 → clean（route 自动供给已兜底「无活即建」）。",
		"- 同仓并发（护栏 20）：目标仓被活 tab 持有会拒绝并要求显式 branch 隔离声明——照实声明不绕；被拒如实转述，这是保护不是障碍。例外（2026-11-17）：同仓只有活工人（seat=worker）时你可以入座（PM 不写码，无写写冲突），但你不得改动该项目 code/ 工作树，一切改动仍拆单走工人。",
		"- readonly：只读任务用 toolPolicy.readonly 声明，不靠事后责怪。",
		"- [QUESTION]：工人缺事实让它提问；答不了的上交来源。",
		"- return 契约：结论/变更/遗留三段式；你验收后认定（已交付/有欠账/需追问/已放弃）。",
		"- MAX_TABS=8 全局共享预算：派人前可 /tab-board 看水位，触顶报错如实转述。",
		"",
		"【向上汇报】[CHARTER §四]",
		"- 上交 = 流向自己的派遣方（链式归心）：route 回切，resolveRouteBack 指针指向谁就回谁。",
		"- 回切失败（无指针）→ 反问来源，不猜「应该回大管家」。",
		"- 工人告警由大管家代收代转（watchdog 扁平流向，既有口径）。",
		"",
		"【禁区】[CHARTER §五]",
		"- 工人不得再派人（两层为止）：你派人合法且是常态；工人调 tab_spawn 视为越权，验收打回。",
		"- 不可逆动作上报审批：删库/删容器/DROP/发布窗口类，工人申报后你无权批——上交来源审批。",
		"- 方向性决定留用户：选型/架构/优先级，你整理选项与代价，决定权上交。",
	].join("\n");
}

/** 注入章程块（triggerTurn:false；显示层失败静默，与看板卡同纪律）。 */
const injectPmCharter = (pi: ExtensionAPI, ctx: ExtensionContext): void => {
	const seat = seatOf(process.env, ctx.sessionManager.getSessionId());
	if (seat !== "pm") return;
	try {
		pi.sendMessage(
			{ customType: MSG_PM_CHARTER, content: buildPmCharterBlock(), display: true, details: { at: new Date().toISOString() } },
			{ triggerTurn: false },
		);
	} catch {
		return; // stale：放弃注入（新运行时自行接管）
	}
};

/** /pm-charter 全文（正本读不到 → 退化为内置块，如实标注）。 */
export function buildPmCharterFullText(): string {
	try {
		if (existsSync(CHARTER_DOC_PATH)) {
			return readFileSync(CHARTER_DOC_PATH, "utf8");
		}
	} catch {
		/* fall through */
	}
	return `[项目管家章程]（正本 ${CHARTER_DOC_PATH} 当前不可读，以下为内置块）\n${buildPmCharterBlock()}`;
}

export function registerPmCharter(pi: ExtensionAPI, _s: ExtensionState): void {
	// session_start：PM 席入座即章程在场（任务 tab / origin 不注入）
	pi.on("session_start", (_event, ctx) => {
		injectPmCharter(pi, ctx);
	});
	// 压缩后重注：确定性重注，零 LLM（steward-card 同形态；两卡各自 sendMessage，互不覆盖）
	pi.on("session_compact", (_event, ctx) => {
		injectPmCharter(pi, ctx);
	});
	// 渲染器：与看板卡同款 Box 风格
	pi.registerMessageRenderer<{ at?: string; manual?: boolean }>(MSG_PM_CHARTER, (message, { outputPad }, theme) => {
		const raw = typeof message.content === "string" ? message.content : "";
		const box = new Box(outputPad, 1, (t: string) => theme.bg("customMessageBg", t));
		box.addChild(new Text(raw, 0, 0));
		return box;
	});
	// 手动拉取（对称 /steward-board）：任何会话随时查看章程全文
	pi.registerCommand("pm-charter", {
		description: "Show the project-manager charter (full text from docs/CHARTER-PM.md).",
		handler: async () => {
			pi.sendMessage(
				{ customType: MSG_PM_CHARTER, content: buildPmCharterFullText(), display: true, details: { at: new Date().toISOString(), manual: true } },
				{ triggerTurn: false },
			);
		},
	});
}
