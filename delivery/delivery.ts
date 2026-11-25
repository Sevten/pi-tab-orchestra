/**
 * delivery — 补录十三（通信架构 v2）：邮箱 = 唯一通信总线，tab 侧自动投递。
 *
 * 定稿①：tab 每次回合结束（agent_settled），tab 侧扩展零 LLM 打包最后一条
 * 正文为信封投邮箱——投递是扩展的机械职责，不是 LLM 的自觉义务。
 *
 * 定稿②：信封 kind 字段 = 结论 | 提问 | 中间叙述，由 tab 在最终消息自带
 * 标记行（`kind: 提问` 或 `[kind: 提问]`，取行内唯一语义）；忘标兜底按
 * 「结论」处理并标「未分类」。所有投递直通用户原文，错标零损失，禁止丢弃
 * 或延迟。授权分级档位仅立档，暂不实施（DESIGN-final 补录十三）。
 *
 * 本模块只做纯逻辑（kind 标记解析、最后回复抓取、信封组装、settle 投递）；
 * pi API 的接线全在 index.ts。补录十三④退役 harvest 后，本模块接管其
 * lastFormalReply / oneLineOutcome（同一取数口径）。
 */

import { MAILBOX_DIR, writeMailChecked, DELIVERY_KINDS, type DeliveryKind, type DeliveryPayload, type Mail } from "./mailbox.ts";
import { writeDeliverEvent, fixedStateRoot } from "../core/events.ts";
import { readSessionReading, clipMessage } from "../domain/session-reader.ts";
import { collectEvidence, execGit, type GitRunner } from "../domain/evidence.ts";
import { findLastEnter, type EntryLike } from "../core/breadcrumbs.ts";
import type { TabMarker } from "../dispatch/dispatch.ts";

/* ------------------------------------------------------------------ */
/* kind 标记解析（定稿②：忘标兜底 = 结论 + 未分类）                     */
/* ------------------------------------------------------------------ */

export { DELIVERY_KINDS };

/** 标记行：整行 `kind: 提问` / `[kind:提问]`（全半角冒号皆收），取最后一处。 */
const KIND_MARKER_RE = /^\s*\[?kind\s*[:：]\s*(结论|提问|中间叙述)\s*\]?\s*$/;

export function parseKindMarker(text: string): {
	kind: DeliveryKind;
	unclassified: boolean;
} {
	const lines = text.split("\n");
	for (let i = lines.length - 1; i >= 0; i--) {
		const m = KIND_MARKER_RE.exec(lines[i]);
		if (m) return { kind: m[1] as DeliveryKind, unclassified: false };
	}
	return { kind: "结论", unclassified: true };
}

/* ------------------------------------------------------------------ */
/* 最后一条正式 assistant 回复（原 harvest 口径，补录十三④后归此）      */
/* ------------------------------------------------------------------ */

export interface HarvestedReply {
	/** 正文（trim 后）；错误回合为错误原文。 */
	text: string;
	/** 所在轮次（1 起）。 */
	turn: number;
	/** true = 错误回合兜底（无正文，取错误原文）。 */
	errored: boolean;
}

/**
 * 机械抓取会话活动路径上最后一条正式 assistant 回复（零 LLM）。正文为空时
 * 退错误原文（与 tab_history summary 视图同口径）；继续往前找最后一条有内容的。
 */
export function lastFormalReply(sessionFile: string): HarvestedReply | null {
	try {
		const reading = readSessionReading(sessionFile);
		for (let t = reading.turns.length - 1; t >= 0; t--) {
			const turn = reading.turns[t];
			for (let i = turn.messages.length - 1; i >= 0; i--) {
				const m = turn.messages[i];
				if (m.role !== "assistant") continue;
				if (m.text.trim()) return { text: m.text.trim(), turn: turn.turn, errored: false };
				if (m.errorMessage) return { text: m.errorMessage, turn: turn.turn, errored: true };
			}
		}
	} catch {
		return null; // 会话文件读不到/解析失败：诚实放弃，不猜
	}
	return null;
}

/** Outcome 行（台账/看板只要一行结论）：回复首个非空行压成单行。 */
export function oneLineOutcome(reply: string, max = 200): string {
	const first = reply.split("\n").map((l) => l.trim()).find(Boolean) ?? "";
	const line = first.replace(/\s+/g, " ").trim();
	return line.length > max ? `${line.slice(0, max)}…` : line;
}

/* ------------------------------------------------------------------ */
/* origin 身份解析（与 ask_user / returnFromTab 同源：面包屑优先）      */
/* ------------------------------------------------------------------ */

export function resolveOriginSessionId(
	getEntries: () => EntryLike[],
	marker: TabMarker | null,
): string | null {
	return findLastEnter(getEntries())?.from.sessionId ?? marker?.origin.sessionId ?? null;
}

/* ------------------------------------------------------------------ */
/* settle 自动投递（tab 侧，agent_settled 接线）                        */
/* ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ */
/* 发射层自产豁免（2026-11-22 自产回执零 deliver 事件单）                */
/* ------------------------------------------------------------------ */

/**
 * 发射层自产豁免判定（纯函数）：投递目标会话（origin）== 发起会话自身 → 抑制投递
 * ——零邮件、零 deliver 事件、零台账、零 deliverCount。自产回执对账面零信息增量
 * （正文本就在本会话 session 文件），一刀清掉所有观察者视角的 deliverCount 噪音
 *（读侧三处排除保留为防御纵深）。origin 取值由调用方供给（面包屑优先、身份行
 * 兜底，禁直读 env）；selfSessionId 缺 = 非会话场地，不抑制。
 */
export function selfDeliverSuppressed(i: {
	selfSessionId?: string | null;
	origin: string | null;
}): boolean {
	if (!i.selfSessionId) return false;
	return Boolean(i.origin) && i.origin === i.selfSessionId;
}

/**
 * origin 身份修正器（chokepoint 同单，2026-11-22 漏网审计）：PM 供给席的 registry
 * 行 originSessionId 恒为本席自身会话 id（供给时刻 originate 上下文 == 本席），是
 * 「行值身份」而非「血统身份」——直接兜底会把自产投递的 origin 解析成 self，令
 * selfDeliverSuppressed 恒 false（2c76dbe 后 15:29–15:51 四条漏网 deliver 的根因）。
 * 面包屑（会话文件内持久 enter 标记）才是血统真值；身份行不再兜底，缺面包屑 =
 * 无血统指针（null，诚实降级不猜）。纯函数。
 */
export function resolveTrueOrigin(i: {
	breadcrumbOrigin?: string | null;
	identityOrigin?: string | null;
}): string | null {
	return i.breadcrumbOrigin ?? null;
}

export interface SettleDeliveryDeps {
	/** origin 会话 id（血统面包屑解析结果，resolveTrueOrigin 修正后；null = 无血统指针，不投）。 */
	originSessionId: string | null;
	/** 本 tab 会话 id（回程 @tab 路由寻址）。 */
	tabSessionId: string;
	/** 本 tab cwd（evidence 收集 + project 名）。 */
	tabCwd: string;
	label?: string;
	mailboxDir?: string;
	/** 本会话文件（抓最后一条正式回复）。 */
	sessionFile: string;
	/** Git runner（commit 证据）；缺省真 git。 */
	git?: GitRunner;
	now?: () => string;
	/** 上一封已投正文：相同则跳过（连续 settle 不重复投同一段话）。 */
	skipSameAs?: string | undefined;
	/** 本 tab 最后认领的 downlink id（②in-reply-to 机械关联）：有则盖在 deliver 事件上。 */
	lastClaimedDownlinkId?: string | undefined;
}

export interface SettleDeliveryOutcome {
	ok: boolean;
	message: string;
	delivered?: boolean;
	kind?: DeliveryKind;
	unclassified?: boolean;
	/** 本次投递的正文（供调用方记 skipSameAs）。 */
	text?: string;
	/** ②关联面：本封回执盖的 downlink id（供调用方呈现/对账）。 */
	inReplyTo?: string;
}

/**
 * agent_settled 的机械投递：抓最后一条正式回复 → 解析 kind 标记（忘标兜底
 * 结论+未分类）→ 附 git 证据 → 投 mailbox。零 LLM，无网络等待（本地文件）。
 */
export async function deliverOnSettle(deps: SettleDeliveryDeps): Promise<SettleDeliveryOutcome> {
	if (!deps.originSessionId) {
		return { ok: false, message: "no dispatch breadcrumb/env marker: settle delivery only works in a dispatched tab" };
	}
	// 发射层自产豁免（2026-11-22 自产回执零 deliver 事件单）：目标 == 发起方自身
	// → 零邮件（下游零 deliver 事件/零台账/零 deliverCount）。判定纯函数可单测。
	if (selfDeliverSuppressed({ selfSessionId: deps.tabSessionId, origin: deps.originSessionId })) {
		return { ok: false, message: "self-delivery suppressed at emit layer: target session == origin (own session); no mail, no deliver event, no ledger" };
	}
	if (!deps.tabSessionId) {
		return { ok: false, message: "current session has no id; cannot route replies back" };
	}
	const reply = lastFormalReply(deps.sessionFile);
	if (!reply || !reply.text.trim()) {
		return { ok: false, message: "no assistant reply to deliver" };
	}
	if (deps.skipSameAs !== undefined && reply.text === deps.skipSameAs) {
		return { ok: false, message: "same text as the last delivery, skipped" };
	}
	const { kind, unclassified } = parseKindMarker(reply.text);
	const at = (deps.now ?? (() => new Date().toISOString()))();
	const evidence = await collectEvidence(deps.git ?? execGit, deps.tabCwd);
	const payload: DeliveryPayload = {
		kind,
		text: reply.text,
		unclassified,
		tabSessionId: deps.tabSessionId,
		turn: reply.turn,
		...(deps.lastClaimedDownlinkId ? { inReplyTo: deps.lastClaimedDownlinkId } : {}),
	};
	const mail = writeMailChecked({
		kind: "delivery",
		originSessionId: deps.originSessionId,
		// COMM-ARCH-V2 §8-1（按建议值）：接收人列表——一封消息一个路由表：
		// 直通用户面渲染 + origin 懒注入随车（cc）。
		to: ["用户面", "origin(lazy)"],
		from: { label: deps.label ?? "tab", project: projectNameOf(deps.tabCwd) },
		delivery: payload,
		evidence,
		at,
	}, { dir: deps.mailboxDir ?? MAILBOX_DIR });
	if (!mail) {
		// chokepoint 拦截（自产/无血统）：与前置 selfDeliverSuppressed 同口径的诚实报告
		return { ok: false, message: "self-delivery suppressed at chokepoint: no mail, no deliver event, no ledger" };
	}
	// 总线统一单①（2026-11-26 迁移期双写）：tab 侧直写 deliver 事件（正文外置
	// blob，同现行事件双写路径）——PM 侧 mailbox poller 退役后读侧照常投影。
	// 同 id 双写：信封 id = 事件 deliveryId，对账面单账。事件写失败按 emitEvent
	// 口径降级（degraded 记录，不阻断投递）。
	try {
		writeDeliverEvent({
			deliveryId: mail.id,
			tabLabel: mail.from.label,
			tabSessionId: deps.tabSessionId,
			kind,
			summary: oneLineOutcome(reply.text, 40),
			text: reply.text,
			commit: evidence?.head ?? null,
			...(deps.lastClaimedDownlinkId ? { inReplyTo: deps.lastClaimedDownlinkId } : {}),
			settledAt: at,
			stateRoot: fixedStateRoot(),
		});
	} catch {
		/* 事件写失败不阻断投递（emitEvent 内部已降级留证） */
	}
	return {
		ok: true,
		delivered: true,
		kind,
		unclassified,
		text: reply.text,
		...(deps.lastClaimedDownlinkId ? { inReplyTo: deps.lastClaimedDownlinkId } : {}),
		message:
			`delivered to the origin mailbox (kind: ${kind}${unclassified ? " · 未分类，按结论处理" : ""}; ` +
			"rendered directly to the user there; answers come back as [steer from dispatcher] messages).",
	};
}

function projectNameOf(cwd: string): string {
	const norm = cwd.replace(/\/+$/, "");
	return (norm.split("/").pop() || norm) || "/";
}

/* ------------------------------------------------------------------ */
/* 懒注入预算折叠（COMM-ARCH-V2 §8-2 建议值 + §7 机械折叠）             */
/* ------------------------------------------------------------------ */

export const LAZY_INJECTION = {
	/** 单封最多注入前 30 行。 */
	perMailLines: 30,
	/** 全批最多 200 行，超出折叠为仅存摘要。 */
	totalLines: 200,
} as const;

/**
 * 行级裁剪：超限附显式截断标记（补录十七拍板：「全文 N 行，本次呈现 M 行」，
 * 不许静默丢行）；全文走 tab_history。
 */
export function clipLines(text: string, max: number): string {
	const lines = text.split("\n");
	if (lines.length <= max) return text;
	const total = lines.length;
	return `${lines.slice(0, max).join("\n")}\n…[全文 ${total} 行，本次呈现 ${max} 行，全文走 tab_history]`;
}

export interface LazyDeliveryItem {
	/** 展示编号（提问 @n / 其余 #n），懒注入头与卡片同构用。 */
	n?: number;
	unclassified?: boolean;
	tabLabel: string;
	tabProject: string;
	tabSessionId: string;
	kind: string;
	text: string;
	turn?: number;
}

/** §7 机械折叠行：发送人/kind/首行/轮数（不用小模型）。 */
export function foldDeliveryLine(d: LazyDeliveryItem): string {
	const first = d.text.split("\n").map((l) => l.trim()).find(Boolean) ?? "";
	const head = first.replace(/\s+/g, " ").slice(0, 80);
	return `- ${d.tabLabel} (${d.tabProject}) · kind:${d.kind}${d.turn != null ? ` · 第 ${d.turn} 轮` : ""} · ${head}`;
}

/**
 * 懒注入正文拼装（纯函数，index 接线用）：按 tab 分组；直接对话过且能取到
 * 会话文件的 tab 用对账摘要（§7），取不到时诚实降级（标注不可得 + 最后一封
 * 原文）；其余逐封注入（单封 ≤30 行）；全批超 200 行后余封折叠为摘要行
 * （「另有 N 封仅存摘要」）。§8-2 建议值。
 */
export function buildLazyInjection(
	items: LazyDeliveryItem[],
	opts: {
		/** 该 tab 是否处于「用户↔tab 直接对话」期（index 的 directTalkTabs）。 */
		directTalk?: (tabSessionId: string) => boolean;
		/** 直接对话期的对账摘要；null = 会话文件不可得。 */
		digest?: (tabSessionId: string, group: LazyDeliveryItem[]) => string | null;
	} = {},
): string {
	const parts: string[] = [`[tab 邮件懒注入 · ${items.length} 封未消化]`];
	const byTab = new Map<string, LazyDeliveryItem[]>();
	for (const d of items) {
		const g = byTab.get(d.tabSessionId);
		if (g) g.push(d);
		else byTab.set(d.tabSessionId, [d]);
	}
	let budget = LAZY_INJECTION.totalLines;
	const folded: LazyDeliveryItem[] = [];
	for (const [tabSessionId, group] of byTab) {
		if (opts.directTalk?.(tabSessionId)) {
			const digest = opts.digest?.(tabSessionId, group) ?? null;
			const last = group[group.length - 1];
			const section =
				digest ??
				`[对账摘要 ${last.tabLabel} (${last.tabProject}) · 机械拼] 会话文件不可得（tab 可能已关或未纳管），取最后一封投递：\n${clipLines(last.text, LAZY_INJECTION.perMailLines)}`;
			const lines = section.split("\n").length;
			if (budget - lines >= 0) {
				budget -= lines;
				parts.push(section);
				continue;
			}
			// 摘要本身超预算：整组折叠为摘要行
			folded.push(...group);
			continue;
		}
		for (const d of group) {
			const body = clipLines(d.text, LAZY_INJECTION.perMailLines);
			const section = `${deliveryCardHeader(d)}\n${body}`;
			const lines = section.split("\n").length;
			if (budget - lines >= 0) {
				budget -= lines;
				parts.push(section);
			} else {
				folded.push(d);
			}
		}
	}
	if (folded.length > 0) {
		parts.push(`（另有 ${folded.length} 封仅存摘要：\n${folded.map(foldDeliveryLine).join("\n")}）`);
	}
	return parts.join("\n\n");
}

/** 懒注入/折叠共用的信封头（与渲染卡 content 同构）。 */
export function deliveryCardHeader(d: LazyDeliveryItem & { n?: number; unclassified?: boolean }): string {
	const id = d.kind === "提问" ? `@${d.n ?? "?"}` : `#${d.n ?? "?"}`;
	return `[tab 邮件 ${id} · ${d.tabLabel} (${d.tabProject}) · kind:${d.kind}${d.unclassified ? " · 未分类" : ""} · 原文已直通用户]`;
}

/* ------------------------------------------------------------------ */
/* 用户↔tab 直接对话后的对账摘要（COMM-ARCH-V2 §7：机械拼，不用小模型） */
/* ------------------------------------------------------------------ */

/**
 * 对账摘要 = 轮数统计 + 最后回复（clip 预算内）。origin 需细节走 tab_history。
 * baselineTurn = 该 tab 最后一封投递所在轮次（0 = 无基线，全文轮数）。
 */
export function buildReconciliationDigest(facts: {
	label: string;
	project: string;
	sessionFile: string;
	baselineTurn?: number;
}): string | null {
	const reply = lastFormalReply(facts.sessionFile);
	if (!reply) return null;
	let turns = reply.turn;
	try {
		turns = readSessionReading(facts.sessionFile).totalRounds - (facts.baselineTurn ?? 0);
	} catch {
		/* 读不到就报最后回复所在轮次 */
	}
	return (
		`[对账摘要 ${facts.label} (${facts.project}) · 机械拼] 直接对话期间新增 ${Math.max(0, turns)} 轮；` +
		`最后回复（第 ${reply.turn} 轮）：\n${clipMessage(reply.text)}\n（细节用 tab_history 看）`
	);
}
