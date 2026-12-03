/**
 * renderers — 自定义消息卡片渲染器（自 index.ts 巨石拆出，2026-11-14 重构单）。
 *
 * 五张卡的呈现层：tab 提问卡、settle 投递卡、origin→tab 下行回显卡、
 * 提问直答回执卡、tab 自退墓碑卡。只动 UI 呈现，零机械侧效果；
 * content 同时是 LLM 上下文里的文本（自带一行抬头），渲染时把抬头换成
 * 带样式的表头，不重复展示。
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Box, Text } from "@earendil-works/pi-tui";
import {
	MSG_QUESTION,
	MSG_RELAY,
	MSG_DELIVERY,
	MSG_DOWNLINK,
	MSG_TOMBSTONE,
	type DeliveryDetails,
	type DownlinkDetails,
	type QuestionDetails,
	type RelayDetails,
	type TombstoneDetails,
} from "./questions/questions.ts";
import type { ExtensionState } from "./context.ts";

/** content 自带一行抬头时剥掉（渲染层换带样式的表头）。 */
const cardBody = (content: string, header: string): string =>
	content.startsWith(header) ? content.slice(header.length).replace(/^\n+/, "") : content;

export function registerRenderers(pi: ExtensionAPI, _s: ExtensionState): void {
	pi.registerMessageRenderer<QuestionDetails>(MSG_QUESTION, (message, { outputPad }, theme) => {
		const d = message.details;
		const raw = typeof message.content === "string" ? message.content : "";
		const head = theme.fg(
			"warning",
			`🙋 tab 提问 @${d?.n ?? "?"} · ${d?.tabLabel ?? "?"} (${d?.tabProject ?? "?"})`,
		);
		const body = d ? cardBody(raw, `[tab 提问 @${d.n} · ${d.tabLabel} (${d.tabProject})]`) : raw;
		const hint = theme.fg(
			"dim",
			`↳ @${d?.n ?? "N"} <答复> 直回 tab · 直接输入=回管家（默认 origin）`,
		);
		const box = new Box(outputPad, 1, (t: string) => theme.bg("customMessageBg", t));
		box.addChild(new Text(`${head}\n${body}\n${hint}`, 0, 0));
		return box;
	});

	/** 补录十三②③：settle 投递渲染器。BOARD-EVENTS-UNIFY §8 P2 拉模式：只有
	 *  提问/系统通知走一行唤起（details.text 为空即不渲染正文）；渲染路径
	 *  永不读 blob 正文（§11-2 红线）。 */
	pi.registerMessageRenderer<DeliveryDetails>(MSG_DELIVERY, (message, { outputPad }, theme) => {
		const d = message.details;
		const kindColor = d?.kind === "提问" ? "warning" : d?.kind === "结论" ? "success" : "dim";
		const id = d?.kind === "提问" ? `@${d.n}` : `#${d?.n ?? "?"}`;
		const head = theme.fg(
			kindColor as "warning" | "success" | "dim",
			`📮 tab 邮件 ${id} · ${d?.tabLabel ?? "?"} (${d?.tabProject ?? "?"}) · kind:${d?.kind ?? "?"}${d?.unclassified ? " · 未分类" : ""}`,
		);
		const hint = theme.fg(
			"dim",
			d?.kind === "提问"
				? `↳ @编号 <答复> 直回 tab · 直接输入=回管家 · 拉模式：正文不进对话（/tab-board / tab_history）`
				: "↳ 一行唤起（拉模式）：明细 /tab-board",
		);
		const body = d?.text ? `\n${d.text}` : "";
		const box = new Box(outputPad, 1, (t: string) => theme.bg("customMessageBg", t));
		box.addChild(new Text(`${head}${body}\n${hint}`, 0, 0));
		return box;
	});

	/** 补录十五（COMM-ARCH-V2 §8-9）：origin→tab 消息也渲染给用户；原文进
	 *  details，进上下文的正文仅信封头一行。 */
	pi.registerMessageRenderer<DownlinkDetails>(MSG_DOWNLINK, (message, { outputPad }, theme) => {
		const d = message.details;
		const raw = typeof message.content === "string" ? message.content : "";
		const head = theme.fg(
			"success",
			// winid-residue 单：渲染头不带窗 id（T 号不在 details 里，会话 id 锚定身份）。
			`→ tab ${d?.tabLabel ?? "?"}${d?.tabProject ? ` (${d.tabProject})` : ""} · ${d?.task ? "任务书" : "下行消息"}`,
		);
		const hint = theme.fg("dim", "↳ 用户可见回显；原文未入管家上下文");
		const box = new Box(outputPad, 1, (t: string) => theme.bg("customMessageBg", t));
		box.addChild(new Text(`${head}\n${d ? d.text : raw.replace(/^\[[^\]]*\]\s*/, "")}\n${hint}`, 0, 0));
		return box;
	});

	pi.registerMessageRenderer<RelayDetails>(MSG_RELAY, (message, { outputPad }, theme) => {
		const d = message.details;
		const raw = typeof message.content === "string" ? message.content : "";
		const head = d?.delivered
			? theme.fg("success", `✓ 已送达 @${d.n}（${d.tabLabel}）`)
			: theme.fg("error", `✗ 送达失败 @${d?.n ?? "?"}（${d?.tabLabel ?? "?"}）：${d?.error ?? "未知错误"}`);
		const body = d
			? cardBody(
				raw,
				`${d.delivered ? "已送达" : "送达失败"} @${d.n}（${d.tabLabel}）${d.delivered ? "" : `：${d.error ?? "未知错误"}`}`,
			)
			: raw;
		const box = new Box(outputPad, 1, (t: string) => theme.bg("customMessageBg", t));
		box.addChild(new Text(`${head}\n${body}`, 0, 0));
		return box;
	});

	pi.registerMessageRenderer<TombstoneDetails>(MSG_TOMBSTONE, (message, { outputPad }, theme) => {
		const d = message.details;
		const head = theme.fg(
			"muted",
			`⚰ tab 自退 ${d?.tabLabel ?? "?"} (${d?.tabProject ?? "?"}) · 空闲 ${d?.idleMinutes ?? "?"}min 无追问 @ ${d?.exitedAt ?? "?"}`,
		);
		const note =
			d && d.droppedQuestions > 0
				? theme.fg("dim", `↳ 带走 ${d.droppedQuestions} 条未答问题`)
				: theme.fg("dim", "↳ 窗口已关；要继续就在原项目重开一个会话");
		const box = new Box(outputPad, 1, (t: string) => theme.bg("customMessageBg", t));
		box.addChild(new Text(`${head}\n${note}`, 0, 0));
		return box;
	});
}
