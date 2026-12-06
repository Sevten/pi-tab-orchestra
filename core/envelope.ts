/**
 * envelope — 补录十七（COMM-ARCH-V2 §1/§3）：投递信封结构化。
 *
 * 信封头从「一行抬头」扩为结构化字段块。字段分三档：
 * - 必需：id（唯一，账目主键）、windowId、sessionId、相位、settledAt+龄、
 *   正文完整或显式截断标记（「全文 N 行，本次呈现 M 行」）；
 * - 有用：轮数、commit、ctx%、投递序号（本会话第 N 封）；
 * - 可选：模型、最近 origin 指令时间、收件人 to=[...]。
 * 缺字段诚实留空（渲染为 —），不得伪造。id 必有（mailbox writeMail 保证）。
 *
 * 纯文本拼装，零 LLM；消费方：MSG_DELIVERY 卡片内容（origin 上下文承载）、
 * tab_message 渲染、懒注入头。
 */

import { fmtDuration } from "./ui-util.ts";

/** 结构化信封字段。缺省字段 = 事实不可得，渲染端诚实留 —。 */
export interface DeliveryEnvelopeFields {
	/** 唯一 id（必需；= 邮件 id，§6 账目主键）。 */
	id: string;
	/** tab 会话 id（必需）。 */
	sessionId: string;
	/** tab 展示标签。 */
	label: string;
	/** tab 项目名。 */
	project: string;
	/** physical tmux key (internal; renderer shows the tab identity, not this) */
	tmuxWindowId?: string;
	/** 机械相位（在跑/已停/已退/已关闭）。 */
	phase?: string;
	/** 结算时间（ISO，必需）。 */
	settledAt: string;
	/** 龄（now - settledAt 的人读格式）；缺省由 formatEnvelopeHeader 现算。 */
	ageText?: string;
	/** 正文总行数（必需——截断标记的账目基数）。 */
	totalLines: number;
	/** 本次呈现行数；< totalLines 时必附截断标记。 */
	shownLines?: number;
	/** 正文所在轮次。 */
	turn?: number;
	/** settle 时 git HEAD。 */
	commit?: string;
	/** 上下文水位（0..1）。 */
	ctxPercent?: number | null;
	/** 投递序号（本会话第 N 封）。 */
	seq?: number;
	/** 模型 id。 */
	model?: string;
	/** 最近 origin 指令时间（ISO）。 */
	lastOriginAt?: string;
	/** 收件人列表（§8-1 路由表）。 */
	to?: string[];
	/** 信封 kind。 */
	kind?: string;
}

const DASH = "—";

/** 龄的人读格式（缺 settledAt 或解析失败诚实返回 —）。 */
export function envelopeAge(settledAt: string, nowMs = Date.now()): string {
	const t = Date.parse(settledAt);
	if (!Number.isFinite(t)) return DASH;
	return fmtDuration(Math.max(0, nowMs - t));
}

/** 显式截断标记（补录十七拍板：不许静默丢行）。 */
export function truncationMarker(totalLines: number, shownLines: number): string {
	return `全文 ${totalLines} 行，本次呈现 ${shownLines} 行`;
}

/** 可选字段的渲染：undefined/null → —（诚实留空，不伪造）。 */
function opt(v: string | number | null | undefined): string {
	return v === undefined || v === null || v === "" ? DASH : String(v);
}

function optPct(v: number | null | undefined): string {
	return typeof v === "number" ? `${Math.round(v * 100)}%` : DASH;
}

/**
 * 结构化信封头（3 行块）：
 *   [投递 <id> · <label> (<project>) · kind:<k> · to=[...]]
 *   会话 <sessionId> · 相位 <phase> · 结算 <settledAt>（龄 <age>）（winid-residue 单：窗 id 段移除）
 *   轮 <turn> · commit <commit> · ctx <p> · 第 <seq> 封 · 模型 <model> · 最近指令 <lastOriginAt>
 * 正文完整时无第四行；截断时必附「全文 N 行，本次呈现 M 行」。
 */
export function formatEnvelopeHeader(e: DeliveryEnvelopeFields, nowMs = Date.now()): string {
	const to = e.to?.length ? ` · to=[${e.to.join(",")}]` : "";
	const age = e.ageText ?? envelopeAge(e.settledAt, nowMs);
	const head = `[投递 ${e.id} · ${e.label} (${e.project}) · kind:${e.kind ?? "结论"}${to}]`;
	// winid-residue 单（2026-12-04）：信封头进入收方模型上下文——窗 id 段整体移除
	//（会话 id 已锚定身份；窗 id 不再示人）。
	const l2 = `会话 ${opt(e.sessionId)} · 相位 ${opt(e.phase)} · 结算 ${opt(e.settledAt)}（龄 ${age}）`;
	const l3 =
		`轮 ${opt(e.turn)} · commit ${opt(e.commit)} · ctx ${optPct(e.ctxPercent)} · 第 ${opt(e.seq)} 封 · ` +
		`模型 ${opt(e.model)} · 最近指令 ${opt(e.lastOriginAt)}`;
	const lines = [head, l2, l3];
	if (e.shownLines !== undefined && e.shownLines < e.totalLines) {
		lines.push(truncationMarker(e.totalLines, e.shownLines));
	}
	return lines.join("\n");
}
