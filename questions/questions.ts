/**
 * questions — tab→用户→tab 的零 token 直达问答通道。
 *
 * 场景：被派遣的 tab 缺事实/要决策时，不必 return（return 意味着交回控制权）。
 * 问题经 mailbox 投递到 origin（管家）会话，以自定义消息卡片呈现（不触发管家
 * LLM 回合）；用户的下一条普通输入直接经 ctl steer 送回提问的 tab，管家 LLM
 * 全程零消耗。
 *
 * 通道分工（复用既有基建，不新造传输）：
 * - 去程（tab→origin）：mailbox 文件（durable：origin 不在也能等，问题不过期）；
 * - 回程（origin→tab）：ctl socket 的 steer（保持 [steer from dispatcher] 语义）；
 * - 呈现：pi.sendMessage + registerMessageRenderer（自定义消息，不触发回合）；
 * - 路由：pi.on("input") 的 {action:"handled"}（零 LLM 消费输入）。
 *
 * 本模块只做纯逻辑（看板、路由判定、文案、去程投递、重启重建）；pi API 的
 * 接线全在 index.ts，便于单测。
 */

import { findLastEnter, type EntryLike } from "../core/breadcrumbs.ts";
import { MAILBOX_DIR, writeMailChecked, type Mail, type QuestionPayload, type SystemNotice } from "../delivery/mailbox.ts";
import { fmtDuration } from "../core/ui-util.ts";
import type { TabMarker } from "../dispatch/dispatch.ts";

/** 自定义消息类型（registerMessageRenderer + 重启重建共用）。 */
export const MSG_QUESTION = "tab-question";
export const MSG_RELAY = "tab-relay";
/** tab 空闲自退留痕卡片（零 token 告知，不起管家回合）。 */
export const MSG_TOMBSTONE = "tab-tombstone";
/** 补录十三②：settle 投递直通卡片（原文进 details 只给渲染器，上下文零占用）。 */
export const MSG_DELIVERY = "tab-delivery";
/** 补录十五（§8-9）：origin→tab 消息也渲染给用户——用户可掌握所有窗口对话。 */
export const MSG_DOWNLINK = "tab-downlink";
/** 状态栏 key（ctx.ui.setStatus）。 */
export const STATUS_KEY = "tab-questions";

/* ------------------------------------------------------------------ */
/* 数据形状                                                            */
/* ------------------------------------------------------------------ */

/** 一条挂起的问题（origin 侧视角）。 */
export interface PendingQuestion {
	/** 本会话内的展示编号（@N 路由用），由 origin 收到时分配。 */
	n: number;
	/** mailbox 邮件 id，用于溯源。 */
	mailId: string;
	/** 提问 tab 的会话 id —— 回程 ctl socket 的寻址依据。 */
	tabSessionId: string;
	/** 提问 tab 的标签（如 api-1a2b3c4d）。 */
	tabLabel: string;
	/** 提问 tab 的项目名。 */
	tabProject: string;
	/** 问题正文。 */
	text: string;
	/** 提问时间（ISO）。 */
	at: string;
}

/** tab-question 自定义消息的 details（渲染 + 重启重建）。 */
export interface QuestionDetails {
	n: number;
	mailId: string;
	tabSessionId: string;
	tabLabel: string;
	tabProject: string;
	text: string;
	at: string;
}

/** tab-relay 自定义消息的 details（送达回执，含失败回执）。 */
export interface RelayDetails {
	n: number;
	tabSessionId: string;
	tabLabel: string;
	answer: string;
	at: string;
	delivered: boolean;
	error?: string;
}

/** tab-delivery 卡片 details（原文只进渲染器，不进上下文）。 */
export interface DeliveryDetails {
	/** 展示编号：提问用 @n（路由用，与 QuestionBoard 同号），其余 #n。 */
	n: number;
	mailId: string;
	kind: "结论" | "提问" | "中间叙述" | "系统通知";
	unclassified: boolean;
	/** 直通用户的原文。 */
	text: string;
	tabSessionId: string;
	tabLabel: string;
	tabProject: string;
	at: string;
	/** 正文所在轮次（对账摘要的轮数基线）。 */
	turn?: number;
	/** 系统通知子类事实（§8-4；kind = 系统通知时必有）。 */
	system?: SystemNotice;
	// ---- 补录十七：结构化信封字段（缺 = 事实不可得，渲染端诚实留 —） ----
	/** tab 所在 tmux 窗口 id。 */
	windowId?: string;
	/** 机械相位（在跑/已停/已退/已关闭）。 */
	phase?: string;
	/** settle 时 git HEAD。 */
	commit?: string;
	/** 上下文水位（0..1）。 */
	ctxPercent?: number | null;
	/** 投递序号（本会话第 N 封）。 */
	seq?: number;
	/** 模型 id。 */
	model?: string;
	/** 正文总行数（截断标记账目基数）。 */
	totalLines?: number;
	/** 本次呈现行数（< totalLines 时附截断标记）。 */
	shownLines?: number;
}

/**
 * 投递卡片进上下文的正文（补录十七：结构化信封头）：第一行保留路由头
 * （@N/#N 直回肌肉记忆不变）；二三行为结构化字段（窗口/会话/相位/结算+龄/
 * 轮/commit/ctx/序号/模型），缺字段诚实留 —；截断时附「全文 N 行，本次呈现
 * M 行」。原文在 details 里，渲染器直通用户。
 */
export function deliveryCardText(d: DeliveryDetails): string {
	const id = d.kind === "提问" ? `@${d.n}` : `#${d.n}`;
	const head = `[tab 邮件 ${id} · ${d.tabLabel} (${d.tabProject}) · kind:${d.kind}${d.unclassified ? " · 未分类" : ""} · 拉模式·唤起]`;
	const dash = "—";
	const o = (v: string | number | null | undefined) => (v === undefined || v === null || v === "" ? dash : String(v));
	const age = (() => {
		const t = Date.parse(d.at);
		return Number.isFinite(t) ? fmtDuration(Math.max(0, Date.now() - t)) : dash;
	})();
	const lines = [
		head,
		`窗口 ${o(d.windowId)} · 会话 ${o(d.tabSessionId)} · 相位 ${o(d.phase)} · 结算 ${o(d.at)}（龄 ${age}）`,
		`轮 ${o(d.turn)} · commit ${o(d.commit)} · ctx ${typeof d.ctxPercent === "number" ? `${Math.round(d.ctxPercent * 100)}%` : dash} · 第 ${o(d.seq)} 封 · 模型 ${o(d.model)}`,
	];
	if (typeof d.totalLines === "number" && typeof d.shownLines === "number" && d.shownLines < d.totalLines) {
		lines.push(`全文 ${d.totalLines} 行，本次呈现 ${d.shownLines} 行`);
	}
	return lines.join("\n");
}

/** tab-downlink 卡片 details（origin→tab 消息回显；原文只给渲染器）。 */
export interface DownlinkDetails {
	/** 目标 tab 标签。 */
	tabLabel: string;
	/** 目标 tab 项目（可选，来自 registry）。 */
	tabProject?: string;
	/** 目标窗口 id（可选）。 */
	windowId?: string;
	/** 消息正文。 */
	text: string;
	/** true = 任务书（tab_spawn 的下行任务），false/缺省 = 追加任务。 */
	task?: boolean;
	/** 投递时间（ISO）。 */
	at: string;
}

/**
 * 进上下文的正文：只留一行信封头（§8-9 的回显是给用户的，原文在 details）。
 * 任务书由 origin 自己撰写/工具调用已可见，故不带正文，只记「已下行」。
 */
export function downlinkCardText(d: DownlinkDetails): string {
	return `[→ tab ${d.tabLabel}${d.task ? " · 任务书" : " · 消息"} · 已下行，原文已呈现给用户]`;
}

/* ------------------------------------------------------------------ */
/* 看板（origin 进程内状态；重启由 rebuildPending 重建）                */
/* ------------------------------------------------------------------ */

export class QuestionBoard {
	private readonly items = new Map<number, PendingQuestion>();
	private seq = 0;
	private defaultN: number | undefined;

	/** 收信：自动分配编号，并把默认目标指向最新一条。 */
	add(q: Omit<PendingQuestion, "n">): PendingQuestion {
		this.seq += 1;
		const full: PendingQuestion = { ...q, n: this.seq };
		this.items.set(full.n, full);
		this.defaultN = full.n;
		return full;
	}

	/** 重建：沿用原编号（不改变默认目标语义，调用方按需 setDefault）。 */
	seed(q: PendingQuestion): void {
		this.items.set(q.n, q);
		if (q.n > this.seq) this.seq = q.n;
	}

	get(n: number): PendingQuestion | undefined {
		return this.items.get(n);
	}

	/** 按编号升序。 */
	list(): PendingQuestion[] {
		return [...this.items.values()].sort((a, b) => a.n - b.n);
	}

	get size(): number {
		return this.items.size;
	}

	remove(n: number): void {
		this.items.delete(n);
		if (this.defaultN === n) this.defaultN = undefined;
	}

	/** 会话切换/重建前清空（看板属于单个会话，不跟进程）。 */
	clear(): void {
		this.items.clear();
		this.seq = 0;
		this.defaultN = undefined;
	}

	/** tab 自退/死透：抹掉它的问题（状态栏不该再招揽发给死人的答案）。返回条数。 */
	removeByTabSession(tabSessionId: string): number {
		let removed = 0;
		for (const q of this.list()) {
			if (q.tabSessionId === tabSessionId) {
				this.remove(q.n);
				removed++;
			}
		}
		return removed;
	}

	/** 当前默认目标：显式选过的仍在册则用它，否则最新一条（需求：默认回最新）。 */
	get defaultTarget(): PendingQuestion | undefined {
		if (this.defaultN != null) {
			const explicit = this.items.get(this.defaultN);
			if (explicit) return explicit;
		}
		const all = this.list();
		return all.length ? all[all.length - 1] : undefined;
	}

	setDefault(n: number): void {
		if (this.items.has(n)) this.defaultN = n;
	}

	/** 状态栏文案；无挂起问题时 undefined（清除）。 */
	statusText(): string | undefined {
		const all = this.list();
		if (all.length === 0) return undefined;
		const list = all.map((q) => `@${q.n} ${q.tabLabel}`).join(" ");
		return `⚑ ${this.size} 条待答：@N 直回 tab（${list}） · 直接输入=回管家`;
	}
}

/* ------------------------------------------------------------------ */
/* 输入路由判定（纯函数）                                              */
/* ------------------------------------------------------------------ */

export type Routing =
	/** 无挂起问题：完全放行，管家正常处理。 */
	| { kind: "passthrough" }
	/** 剥掉 @N 前缀后的答案送达该问题；explicit = 用户点名（非默认）。 */
	| { kind: "answer"; target: PendingQuestion; text: string; explicit: boolean }
	/** 只输入 @N：不回答，仅把默认目标切到它。 */
	| { kind: "select"; target: PendingQuestion }
	/** @me 前缀：剥掉前缀后交给管家 LLM（transform，正常起回合）。 */
	| { kind: "mine"; text: string }
	/** 消费输入但不送达（用法提示/无效编号），零 LLM。 */
	| { kind: "notice"; message: string };

const ME_RE = /^@me(?:[ \t]+([\s\S]+))?$/;
const NUM_RE = /^@(\d+)(?:[ \t]+([\s\S]+))?$/;

/**
 * 真人输入路由（补录十三③：默认 origin，显式 @tab 直回 tab）。
 *
 * - `@N <答复>` / `@N`：直回提问的 tab（显式点名，唯一进 tab 的通道）；
 * - `@me <...>`：兼容旧肌肉记忆，语义与默认相同（剥前缀后交给管家）；
 * - 其余一切（含挂起问题时）：默认回 origin——管家带着懒注入的投递原文
 *   处理，不再被“默认答案是 tab”劫持。
 */
export function routeInput(raw: string, board: QuestionBoard): Routing {
	if (!raw.trim()) return { kind: "passthrough" };
	// 无挂起问题：完全放行（@N/@me 也不拦截——空看板绝不消费输入）。
	if (board.size === 0) return { kind: "passthrough" };

	const me = ME_RE.exec(raw);
	if (me) {
		const body = (me[1] ?? "").trim();
		if (!body) return { kind: "notice", message: "用法：@me <要管家处理的内容>（与直接输入同义）" };
		return { kind: "mine", text: body };
	}

	const num = NUM_RE.exec(raw);
	if (num) {
		const n = Number(num[1]);
		const hit = board.get(n);
		if (!hit) {
			const pending = board
				.list()
				.map((q) => `@${q.n} ${q.tabLabel}`)
				.join("、");
			return { kind: "notice", message: `没有挂起的 @${n}。当前待答：${pending || "（无）"}` };
		}
		const body = (num[2] ?? "").trim();
		if (!body) return { kind: "select", target: hit };
		return { kind: "answer", target: hit, text: body, explicit: true };
	}

	// 默认 origin（补录十三③）：直接放行，管家 LLM 正常处理。
	return { kind: "passthrough" };
}

/* ------------------------------------------------------------------ */
/* 文案                                                                */
/* ------------------------------------------------------------------ */

/**
 * 问题卡片正文。这段同时是管家 LLM 后续回合的上下文（自定义消息进上下文），
 * 所以写成模型能自解释的一行抬头 + 问题原文；操作提示只进渲染器，不污染上下文。
 */
export function questionCardText(q: PendingQuestion): string {
	return `[tab 提问 @${q.n} · ${q.tabLabel} (${q.tabProject})]\n${q.text}`;
}

/** 送达回执卡片正文（同样进上下文：管家模型应知道自己转发了什么）。 */
export function receiptText(d: RelayDetails): string {
	const head = d.delivered
		? `已送达 @${d.n}（${d.tabLabel}）`
		: `送达失败 @${d.n}（${d.tabLabel}）：${d.error ?? "未知错误"}`;
	return `${head}\n${d.answer}`;
}

/**
 * 送回 tab 的消息（COMM-ARCH-V2 §4 作者标记）：用户直通回复用 `[reply from user …]`
 * 前缀——与机器注入（`[steer from dispatcher …]` / 无标记的任务书）在会话文件里
 * 一眼可辨，tab_history from=user 按此前缀毫秒级顺序扫。
 */
export function answerForTab(q: PendingQuestion, answer: string, originProject: string): string {
	const summary = q.text.replace(/\s+/g, " ").trim().slice(0, 60);
	const suffix = q.text.replace(/\s+/g, " ").trim().length > 60 ? "…" : "";
	return `[reply from user ${originProject}] 回答你的问题「${summary}${suffix}」：${answer}`;
}

/** 用户直通回复的会话内前缀（tab_history from=user 的判据）。 */
export const USER_REPLY_PREFIX = "[reply from user ";

/** tab-tombstone 自定义消息的 details。 */
export interface TombstoneDetails {
	sessionId: string;
	tabLabel: string;
	tabProject: string;
	exitedAt: string;
	idleMinutes: number;
	/** 因此失效的挂起问题条数（卡片里说清楚，免得用户找了半天）。 */
	droppedQuestions: number;
}

/** 自退留痕卡片正文（同时进管家上下文：模型应知道这个 tab 不在了）。 */
export function tombstoneCardText(d: TombstoneDetails): string {
	const dropped =
		d.droppedQuestions > 0 ? `；带走 ${d.droppedQuestions} 条未答问题` : "";
	return `[tab 自退 ${d.tabLabel} (${d.tabProject})] 空闲 ${d.idleMinutes} 分钟无追问，于 ${d.exitedAt} 自行退出${dropped}。`;
}

/* ------------------------------------------------------------------ */
/* 去程（tab 侧）：把问题投递到 origin 的 mailbox                       */
/* ------------------------------------------------------------------ */

export interface AskDeps {
	question: string;
	/** 本 tab 的会话 id（回程 ctl 寻址）。 */
	tabSessionId: string;
	/** 本 tab 的项目 cwd。 */
	tabCwd: string;
	/** 派遣 env 标记（label / mailbox 目录），无则用默认。 */
	tabMeta: TabMarker | null;
	mailboxDir?: string;
	now?: string;
}

export interface AskOutcome {
	ok: boolean;
	message: string;
}

/**
 * 向派遣来源（管家）会话提问。origin 身份与 return_project 同源：enter 面包屑
 * 优先，env 标记兜底——没有面包屑就不是被派遣的 tab，无从投递。
 */
export function askOrigin(deps: AskDeps, getEntries: () => EntryLike[]): AskOutcome {
	const question = deps.question.trim();
	if (!question) return { ok: false, message: "question must not be empty" };

	const enter = findLastEnter(getEntries());
	const originSessionId =
		enter?.from.sessionId ?? deps.tabMeta?.origin.sessionId ?? null;
	if (!originSessionId) {
		return {
			ok: false,
			message:
				"this session has no dispatch breadcrumb: ask_user only works in a tab dispatched via tab_spawn (otherwise talk to the user in this session)",
		};
	}
	if (!deps.tabSessionId) {
		return { ok: false, message: "current session has no id; cannot route the answer back" };
	}

	const payload: QuestionPayload = {
		text: question,
		tabSessionId: deps.tabSessionId,
	};
	const mail = writeMailChecked({
		kind: "question",
		originSessionId,
		from: {
			label: deps.tabMeta?.label ?? "tab",
			project: projectNameOf(deps.tabCwd),
		},
		question: payload,
		at: deps.now ?? new Date().toISOString(),
	}, { dir: deps.tabMeta?.mailbox ?? deps.mailboxDir ?? MAILBOX_DIR });
	if (!mail) {
		// chokepoint 拦截（自产/无血统）：PM 席问自己 = 零邮件，回复同话直谈
		return { ok: false, message: "question suppressed at chokepoint: this session is its own origin (talk to the user here)" };
	}

	return {
		ok: true,
		message:
			"question mailed to the dispatching (steward) session; it appears there as a card within a few seconds. The user's reply comes back to this session as a [steer from dispatcher] message. End this turn or keep working on something that does not depend on the answer — do not poll for it.",
	};
}

function projectNameOf(cwd: string): string {
	const norm = cwd.replace(/\/+$/, "");
	return (norm.split("/").pop() || norm) || "/";
}

/* ------------------------------------------------------------------ */
/* 重启重建：从会话里的卡片恢复挂起问题（问题不过期、不丢失）           */
/* ------------------------------------------------------------------ */

/**
 * 扫描会话条目：tab-question 卡片减去已送达的 tab-relay 回执 = 仍挂起的问题。
 * 用 getEntries()（与 policy 恢复同源），defensive 解析（旧/坏条目直接忽略）。
 */
/**
 * 重建：沿用原编号（不改变默认目标语义，调用方按需 setDefault）。
 *
 * 已解决提问的持久化过滤（⚑盲区单）：卡片区分子两路「不经过 @N 直答」的解决——
 * - ack 已处置：提问投递（mailId = 投递 id）已非待处置 → mailIds 命中即弃；
 * - 管家下行转达：该 tab 在提问之后收到过 downlink → downlinks 按 sessionId+时刻命中即弃。
 *   两者都直接清除内存看板，但会话历史里的问题卡片抹不掉；不在这里过滤，重启后 ⚑ 复活。
 */
export function rebuildPending(
	entries: unknown[],
	resolved?: {
		mailIds?: ReadonlySet<string>;
		downlinks?: ReadonlyArray<{ sessionId: string; at: string }>;
	},
): PendingQuestion[] {
	const questions = new Map<number, PendingQuestion>();
	const answered = new Set<number>();
	for (const raw of entries) {
		const e = raw as { type?: string; customType?: string; details?: unknown };
		if (e?.type !== "custom_message") continue;
		if (e.customType === MSG_QUESTION) {
			const q = parseQuestionDetails(e.details);
			if (q) questions.set(q.n, q);
		} else if (e.customType === MSG_RELAY) {
			const d = e.details as Partial<RelayDetails> | undefined;
			if (d && typeof d.n === "number" && d.delivered) answered.add(d.n);
		}
	}
	const downlinkAfter = (q: PendingQuestion): boolean =>
		Boolean(resolved?.downlinks?.some((d) => d.sessionId === q.tabSessionId && Number.isFinite(Date.parse(d.at)) && Date.parse(d.at) >= Date.parse(q.at)));
	return [...questions.values()]
		.filter(
			(q) =>
				!answered.has(q.n) &&
				!(q.mailId && resolved?.mailIds?.has(q.mailId)) &&
				!downlinkAfter(q),
		)
		.sort((a, b) => a.n - b.n);
}

function parseQuestionDetails(raw: unknown): PendingQuestion | null {
	const d = raw as Partial<QuestionDetails> | undefined;
	if (!d || typeof d.n !== "number" || typeof d.tabSessionId !== "string" || typeof d.text !== "string") {
		return null;
	}
	return {
		n: d.n,
		mailId: typeof d.mailId === "string" ? d.mailId : "",
		tabSessionId: d.tabSessionId,
		tabLabel: typeof d.tabLabel === "string" ? d.tabLabel : "tab",
		tabProject: typeof d.tabProject === "string" ? d.tabProject : "",
		text: d.text,
		at: typeof d.at === "string" ? d.at : "",
	};
}
