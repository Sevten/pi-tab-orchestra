/**
 * pm-charter — P2 第二单：项目管家章程常驻块注入（DESIGN-STEWARDS §13.5c，
 * docs/CHARTER-PM.md 附录 A 案 (a) 用户拍板）。
 *
 * 角色三分法（复用 1.3 供给签名与 1.5 镜头判定的既有零件）：
 *   origin（无派遣身份 dispatchedForm=false）        → 不注入（大管家镜头管）；
 *   工人（有派遣标记 且 邮箱里有 task:true 任务书）  → 不注入（tab 保持既有行为）；
 *   PM（有派遣标记 且 无任务书 = 1.3 供给的 clean 无 briefing /
 *          adopt 无 kickoff 对话角色）                → 注入章程块。
 * 边界：手工 reopen 无标记 → origin 不注入；adopt 到曾是工人的会话 → 旧任务书
 * 已在消费时删除（mailbox onDownlink deleteMail）→ 无任务书 → PM，正确。
 *
 * 注入机制照抄 steward-card 模式：session_start 注入 + session_compact 确定性
 * 重注（「不参与压缩」实现形态），全部 triggerTurn:false，零 LLM。不注册 input
 * ——与 1.5 的 input 注册序契约无关；与 1.4 before_compact（改写摘要物）正交；
 * session_compact 各自 sendMessage 追加，互不覆盖。
 *
 * 块内容为全文注入形态（2026-11-22 拍板）：运行时读 CHARTER_DOC_PATH 全文注入；
 * 读不到时退化为内置指针块。行数锁 ≤120（test/pm-charter.test.ts，含关键节标题断言）。
 */
import { existsSync, readFileSync } from "node:fs";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { selfTabRecordBySession, markerFromIdentity, type SelfTabIdentity } from "../core/self-tab.ts";
import { listDownlinksFor } from "../delivery/downlink.ts";
import {openRegistry} from "../domain/registry.ts";
import { pinnedRoleOf, type PinnedRole } from "../domain/role.ts";
import type { ExtensionState } from "../context.ts";
import { Box, Text } from "@earendil-works/pi-tui";

export const MSG_PM_CHARTER = "pm-charter";
/** 章程全文正本（枢纽仓 docs；读不到时 /pm-charter 退化为内置块）。
 *  env 覆盖（PI_PPS_CHARTER_DOC，测试缝/非本机部署缝）：逐调用读——与
 *  STATE_ROOT 同族口径，测试用 fixture 章程文件密封，不依赖本机绝对路径。 */
/** 章程全文正本缺省路径（枢纽仓 docs）。 */
export const CHARTER_DOC_PATH_DEFAULT = "/opt/workspace/projects/pi-tab-orchestra/docs/CHARTER-PM.md";
/**
 * 章程正本解析（env 缝 PI_PPS_CHARTER_DOC）：**逐调用读**——本模块被多个测试文件
 * 顶层 import，模块级常量会在测试装配 fixture env 之前冻结（STeward home 同款教训）。
 * 与 resolveStateRoot（domain/dispositions.ts）同族口径。
 */
export function charterDocPath(env: Record<string, string | undefined> = process.env): string {
	return env["PI_PPS_CHARTER_DOC"] || CHARTER_DOC_PATH_DEFAULT;
}
/** 兼容面：既有消费点仍按常量形态引用（值 = 缺省正本路径）。 */
export const CHARTER_DOC_PATH = CHARTER_DOC_PATH_DEFAULT;

export type Role = "origin" | "worker" | "pm";

/**
 * 缺省钉定角色读点：读用户级 registry（tabs.json），按 sessionId 找本会话记录的
 * role 字段。测试可注入替身；读不到（老记录无 role/读文件失败）→ undefined。
 */
export const readPinnedRole = (sessionId: string | undefined): PinnedRole | undefined => {
	try {
		return pinnedRoleOf(openRegistry().load(), sessionId);
	} catch {
		return undefined;
	}
};

/**
 * 角色判定（纯函数；listDownlinks/readPin 均可注入便于单测）。
 * 角色单字段化（2026-11-25）：registry 单字段 role 现势优先——来件
 * 形态只决定任务内容（PM 收 task:true 任务书仍是 pm；worker 收无任务书
 * route 仍是 worker）。无 role 字段（缺省 worker 老记录/读不到）→ 保守
 * 维持既有邮箱机械判据，不误判。
 * 判据：任务书 = 邮箱里 address 到本会话且 task:true 的下行（dispatchToTab 在
 * spawn 前落账，session_start 时必已就位；PM 供给无任务书 = 无此件）。
 */
/**
 * 角色判定（纯函数；self/readPin 均可注入便于单测）。
 * 身份单账本迁移（2026-11-22，BACKLOG 3b45982）：判定入参从 env 标记改为
 * self-tab 身份行（selfTabRecordBySession 结果）——marker 非空 ⇔ 行有
 * dispatched 哨兵（dispatchedForm；origin-retire 单后出身不再参与）。优先级不变：registry 单字段 role 现势时
 * 角色恒定；无字段（缺省 worker 老记录/读不到）→ 保守维持既有邮箱机械判据。
 */
export function roleOf(
	self: SelfTabIdentity | null,
	mySessionId: string | undefined,
	listDownlinks: (dir: string, sessionId: string) => { task?: boolean }[] = listDownlinksFor as never,
	readPin: (sessionId: string | undefined) => PinnedRole | undefined = readPinnedRole,
): "origin" | "pm" | "worker" {
	const marker = markerFromIdentity(self);
	if (!marker) return "origin";
	const pinned = self?.role ?? readPin(mySessionId);
	if (pinned) return pinned;
	const dir = marker.mailbox;
	const mails = mySessionId ? listDownlinks(dir, mySessionId) : [];
	const hasTaskBook = mails.some((m) => m.task === true);
	return hasTaskBook ? "worker" : "pm";
}

/**
 * 内置降级块（正本读不到时才用）：指针形态，指向正本路径。
 */
export function buildPmCharterFallbackBlock(): string {
	return [
		"[项目管家章程·常驻块]（正本当前不可读，以下为内置降级块）",
		"",
		"你是项目管家（PM）：registry role=pm 的对话角色——协调者不是工人，",
		"无 role 字段时＝有派遣标记且无任务书的供给形态；升为管家后收任务书只改任务不降为工人。",,
		"具体干活的只有 tab；你的产出物是判断、任务书、催办、验收、向上汇报。",
		"",
		"接 route / 派人纪律 / 向上汇报 / 禁区等全部细则，以章程正本全文为准，动手前先读：",
		charterDocPath(),
	].join("\n");
}

/**
 * 章程常驻块（2026-11-22 拍板：全文注入形态）：运行时读正本全文，消除削薄指针
 * 形态的「动手前先读」二次跳转；读不到正本 → 退化为内置指针块（保留旧形态）。
 */
export function buildPmCharterBlock(): string {
	try {
		const docPath = charterDocPath();
		if (existsSync(docPath)) {
			return readFileSync(docPath, "utf8").trim();
		}
	} catch {
		/* fall through */
	}
	return buildPmCharterFallbackBlock();
}

/**
 * 幂等守卫（2026-11-22 拍板）：本会话已含同源 MSG_PM_CHARTER 条目（custom_message，
 * content 与本次将注入内容机械相等 = 正本未变）→ 跳过；内容不同（正本更新过）→ 照注。
 * 只挂 session_start 线——压缩重注路径无条件补注（旧条目已被收编）。
 */
const charterAlreadyPresent = (entries: unknown[], incoming: string): boolean => {
	for (let i = entries.length - 1; i >= 0; i--) {
		const e = entries[i] as { type?: string; customType?: string; content?: unknown };
		if (e?.type === "custom_message" && e.customType === MSG_PM_CHARTER && e.content === incoming) return true;
	}
	return false;
};

/** 注入章程块（triggerTurn:false；显示层失败静默，与看板卡同纪律）。idempotent：session_start 线查在场跳过。 */
const injectPmCharter = (pi: ExtensionAPI, ctx: ExtensionContext, idempotent = false): void => {
	const sid = ctx.sessionManager.getSessionId();
	const role = roleOf(selfTabRecordBySession(sid), sid);
	if (role !== "pm") return;
	const block = buildPmCharterBlock();
	if (idempotent && charterAlreadyPresent(ctx.sessionManager.getEntries(), block)) return;
	try {
		pi.sendMessage(
			{ customType: MSG_PM_CHARTER, content: block, display: true, details: { at: new Date().toISOString() } },
			{ triggerTurn: false },
		);
	} catch {
		return; // stale：放弃注入（新运行时自行接管）
	}
};

/** /pm-charter 全文（与常驻块同源；正本读不到 → 退化为内置块，如实标注）。 */
export function buildPmCharterFullText(): string {
	const block = buildPmCharterBlock();
	if (block !== buildPmCharterFallbackBlock()) return block;
	return `[项目管家章程]（正本 ${charterDocPath()} 当前不可读，以下为内置块）\n${block}`;
}

export function registerPmCharter(pi: ExtensionAPI, _s: ExtensionState): void {
	// session_start：PM入座即章程在场（任务 tab / origin 不注入）；
	// 幂等守卫：reload/adopt/reopen 亦发 session_start，同源条目在场则跳过（2026-11-22 拍板）
	pi.on("session_start", (_event, ctx) => {
		injectPmCharter(pi, ctx, true);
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
