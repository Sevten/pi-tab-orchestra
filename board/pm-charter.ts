/**
 * pm-charter — P2 第二单：项目管家章程常驻块注入（DESIGN-STEWARDS §13.5c，
 * docs/CHARTER-PM.md 附录 A 案 (a) 用户拍板）。
 *
 * 席位三分法（复用 1.3 供给签名与 1.5 镜头判定的既有零件）：
 *   origin 席（无派遣身份 dispatchedForm=false）        → 不注入（大管家镜头管）；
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
 * 块内容为指针形态（2026-11-17 削薄拍板）：席位判定 + 核心职责 + 正本指针；
 * 细则以 CHARTER-PM.md 全文为准。行数锁 ≤80（test/pm-charter.test.ts）。
 */
import { existsSync, readFileSync } from "node:fs";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { selfTabRecordBySession, markerFromIdentity, type SelfTabIdentity } from "../core/self-tab.ts";
import { listDownlinksFor } from "../delivery/downlink.ts";
import { openRegistry, pinnedSeatOf, type PinnedSeat } from "../domain/ownership.ts";
import type { ExtensionState } from "../context.ts";
import { Box, Text } from "@earendil-works/pi-tui";

export const MSG_PM_CHARTER = "pm-charter";
/** 章程全文正本（枢纽仓 docs；读不到时 /pm-charter 退化为内置块）。 */
export const CHARTER_DOC_PATH = "/opt/workspace/projects/pi-project-switcher/docs/CHARTER-PM.md";

export type Seat = "origin" | "worker" | "pm";

/**
 * 缺省钉座读点：读用户级 registry（tabs.json），按 sessionId 找本会话记录的
 * seat 字段。测试可注入替身；读不到（老记录无 seat/读文件失败）→ undefined。
 */
export const readPinnedSeat = (sessionId: string | undefined): PinnedSeat | undefined => {
	try {
		return pinnedSeatOf(openRegistry().load(), sessionId);
	} catch {
		return undefined;
	}
};

/**
 * 席位判定（纯函数；listDownlinks/readPin 均可注入便于单测）。
 * 补录三十·方案 2（2026-11-17 拍板）：registry 有钉座（seat 字段）时席位恒
 * 定——来件形态只决定任务内容，不再决定席位（PM 收 task:true 任务书仍是
 * pm；worker 收无任务书 route 仍是 worker）。无钉座（老记录/读不到）→ 保守
 * 维持既有 env+邮箱机械判据，不误判。
 * 判据：任务书 = 邮箱里 address 到本会话且 task:true 的下行（dispatchToTab 在
 * spawn 前落账，session_start 时必已就位；PM 供给无任务书 = 无此件）。
 */
/**
 * 席位判定（纯函数；self/readPin 均可注入便于单测）。
 * 身份单账本迁移（2026-11-22，BACKLOG 3b45982）：判定入参从 env 标记改为
 * self-tab 身份行（selfTabRecordBySession 结果）——marker 非空 ⇔ 行有
 * originSessionId（dispatchedForm）。优先级不变：registry 有钉座/显席时席位恒定；
 * 无钉座（老记录/读不到）→ 保守维持既有邮箱机械判据，不误判。
 */
export function seatOf(
	self: SelfTabIdentity | null,
	mySessionId: string | undefined,
	listDownlinks: (dir: string, sessionId: string) => { task?: boolean }[] = listDownlinksFor as never,
	readPin: (sessionId: string | undefined) => PinnedSeat | undefined = readPinnedSeat,
): "origin" | "pm" | "worker" {
	const marker = markerFromIdentity(self);
	if (!marker) return "origin";
	const pinned = self?.seatExplicit ?? self?.seat ?? readPin(mySessionId);
	if (pinned) return pinned;
	const dir = marker.mailbox;
	const mails = mySessionId ? listDownlinks(dir, mySessionId) : [];
	const hasTaskBook = mails.some((m) => m.task === true);
	return hasTaskBook ? "worker" : "pm";
}

/**
 * 章程常驻块（2026-11-17 削薄拍板）：指针形态——只留席位判定说明 + 核心职责一句
 * + 正本指针。正文文本副本已清空（消灭副本漂移面：正本 CHARTER-PM.md 更新时
 * 无需再同步代码）；席位判定（seatOf）本身依赖的是 env+邮箱机械判据，与章程
 * 具体条文无代码依赖，无可删条款。
 */
export function buildPmCharterBlock(): string {
	return [
		"[项目管家章程·常驻块]（指针形态，2026-11-17 削薄：细则以全文为准）",
		"",
		"你是项目管家（PM 席）：registry 钉座 seat=pm 的对话席位——协调者不是工人，",
		"无钉座时＝有派遣标记且无任务书的供给形态；钉座后收任务书只改任务不降席。",,
		"具体干活的只有 tab；你的产出物是判断、任务书、催办、验收、向上汇报。",
		"",
		"接 route / 派人纪律 / 向上汇报 / 禁区等全部细则，以章程正本全文为准，动手前先读：",
		CHARTER_DOC_PATH,
	].join("\n");
}

/** 注入章程块（triggerTurn:false；显示层失败静默，与看板卡同纪律）。 */
const injectPmCharter = (pi: ExtensionAPI, ctx: ExtensionContext): void => {
	const sid = ctx.sessionManager.getSessionId();
	const seat = seatOf(selfTabRecordBySession(sid), sid);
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
