/**
 * Report mailbox (DESIGN-v2.md §4.2/§4.3).
 *
 * A tab's pi cannot hand its report to the origin process directly; it
 * writes a mail file named after the origin session. Every pi process
 * running this extension polls for its own session id and injects mail as
 * a followUp user message (queued until the current turn ends — streaming
 * is never interrupted). Files make delivery durable: if the origin
 * process died, the report is picked up when that session resumes.
 */

import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	statSync,
	unlinkSync,
	writeFileSync,
	appendFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { formatEvidence, type Evidence } from "./evidence.ts";
import { resolveKickTtlMs } from "./kickoff.ts";
import {
	cleanStaleDownlinks,
	discardDownlink,
	listDownlinksFor,
	resolveDownlinkTtlMs,
	type DownlinkEnvelope,
} from "./downlink.ts";

export const MAILBOX_DIR = join(
	homedir(),
	".pi",
	"agent",
	"pi-project-switcher",
	"mailbox",
);

/** 整体覆盖邮箱目录（场地隔离/集成测试用；per-dispatch 目录另走 tab env 标记）。 */
export const MAILBOX_DIR_ENV_VAR = "PI_PROJECT_SWITCHER_MAILBOX";
/** 轮询间隔覆盖（毫秒）；非法值回退默认 3s。 */
export const MAILBOX_INTERVAL_ENV_VAR = "PI_PROJECT_SWITCHER_MAILBOX_INTERVAL_MS";

/** Question channel payload (tab→origin 提问；答案经 ctl steer 回 tab）。 */
export interface QuestionPayload {
	/** 问题正文。 */
	text: string;
	/** 提问 tab 的会话 id —— origin 回程 ctl socket 的寻址依据。 */
	tabSessionId: string;
}

/**
 * 补录十三（通信架构 v2）：settle 自动投递信封的 kind 字段。
 * 忘标兜底按「结论」处理并标「未分类」——错标零损失，禁止丢弃或延迟。
 */
/**
 * 补录十七（§8-4）：系统通知子类——tombstone/watchdog/tab-error 三类事件迁入
 * 统一队列后经 delivery 信封投递（sender=system, kind=系统通知）；system 字段
 * 携带机械侧效果所需的子类事实（如 tombstone 的 sessionId/exitedAt）。
 */
export type SystemNotice =
	| { type: "tombstone"; sessionId: string; exitedAt: string; idleMinutes: number }
	| { type: "watchdog" }
	| { type: "tab-error"; streak: number; startedAt: string };

/**
 * 补录十三（通信架构 v2）：settle 自动投递信封的 kind 字段。
 * 忘标兜底按「结论」处理并标「未分类」——错标零损失，禁止丢弃或延迟。
 * 补录十七（§8-4）：新增「系统通知」（仅扩展生产，tab 侧 LLM 永远取不到此值）。
 */
export type DeliveryKind = "结论" | "提问" | "中间叙述" | "系统通知";

export const DELIVERY_KINDS: readonly DeliveryKind[] = ["结论", "提问", "中间叙述", "系统通知"];

/** settle 自动投递信封正文（tab→origin，kind 任取其一）。 */
export interface DeliveryPayload {
	/** 信封种类。 */
	kind: DeliveryKind;
	/** 最后一条正文原文（直通用户，不加工）。 */
	text: string;
	/** true = tab 忘标 kind，兜底按结论处理；系统通知（扩展生产）无此字段。 */
	unclassified?: boolean;
	/** 投递 tab 的会话 id（回程 @tab 直回的寻址依据）。 */
	tabSessionId: string;
	/** 正文所在轮次（1 起；对账摘要的轮数基线）。 */
	turn?: number;
	/** 系统通知子类事实（kind = 系统通知时必有；§8-4）。 */
	system?: SystemNotice;
}

/** tab 空闲自退留痕（tab→origin：告知“我走了”，含 sessionId 与退出时间）。 */
export interface TombstonePayload {
	/** 自退 tab 的会话 id（origin 侧据此清理它的挂起问题）。 */
	sessionId: string;
	/** 退出时间（ISO）。 */
	exitedAt: string;
	/** 生效的空闲阈值（分钟）。 */
	idleMinutes: number;
}

/**
 * 源头即时推送（补录四②）：异常按「有无事件源」分通道——API 错误风暴有事件源
 * （tab 亲耳听见），达阈值即经既有 mailbox 投信携带错误原文；每 episode 仅一封
 * （自愈后可再发新封）。
 */
export interface ErrorMailPayload {
	/** 错误原文（截断）。 */
	message: string;
	/** 错误风暴起始时间（ISO）。 */
	at: string;
	/** 达阈时的连击次数。 */
	streak: number;
}

export interface Mail {
	/** Unique id (also the file basename without .json). */
	id: string;
	/** Mail channel; absent = report (the original, and still the default). */
	kind?: "report" | "question" | "delivery" | "tombstone" | "watchdog" | "tab-error" | "downlink";
	/** Session id of the origin — the mailbox "address". */
	originSessionId: string;
	/**
	 * 接收人列表（补录十三/COMM-ARCH-V2 §8-1：一条消息一个路由表）。
	 * 现取值："用户面"（直通渲染）、"origin(lazy)"（懒注入随车）；
	 * "tab"（立即消费）由 steer/kick 路径承担，不经队列。
	 */
	to?: string[];
	/** Sending tab identification, for the injected prefix line. */
	from: { label: string; project: string };
	/** Report body (kind = report). */
	report?: string;
	/** Question body (kind = question). */
	question?: QuestionPayload;
	/** settle 自动投递信封正文（kind = delivery，补录十三）。 */
	delivery?: DeliveryPayload;
	/** Self-exit notice body (kind = tombstone). */
	tombstone?: TombstonePayload;
	/** Tab-side provider-error notice body (kind = tab-error). */
	error?: ErrorMailPayload;
	/** P1 git-state companion of a report (mechanically collected). */
	evidence?: Evidence | null;
	at: string;
}

/** Is this mail body complete enough to deliver? Malformed files are dropped. */
function isDeliverable(parsed: Mail | null | undefined): boolean {
	if (!parsed || typeof parsed.originSessionId !== "string") return false;
	if (parsed.kind === "question") {
		return (
			typeof parsed.question?.text === "string" &&
			Boolean(parsed.question.text.trim()) &&
			typeof parsed.question.tabSessionId === "string" &&
			Boolean(parsed.question.tabSessionId)
		);
	}
	if (parsed.kind === "delivery") {
		const d = parsed.delivery;
		const bodyOk =
			typeof d?.text === "string" &&
			Boolean(d.text.trim()) &&
			DELIVERY_KINDS.includes(d.kind);
		if (!bodyOk) return false;
		// 系统通知（§8-4）：子类事实必备，tabSessionId 无路由意义（不回系统）。
		if (d.kind === "系统通知") {
			return typeof d.system?.type === "string" && Boolean(d.system.type);
		}
		return typeof d.tabSessionId === "string" && Boolean(d.tabSessionId);
	}
	if (parsed.kind === "tombstone") {
		return (
			typeof parsed.tombstone?.sessionId === "string" &&
			Boolean(parsed.tombstone.sessionId) &&
			typeof parsed.tombstone.exitedAt === "string"
		);
	}
	if (parsed.kind === "watchdog") {
		return typeof parsed.report === "string" && Boolean(parsed.report.trim());
	}
	if (parsed.kind === "tab-error") {
		return typeof parsed.error?.message === "string" && Boolean(parsed.error.message.trim());
	}
	return typeof parsed.report === "string";
}

function sanitizeId(id: string): string {
	return id.replace(/[^A-Za-z0-9._-]+/g, "_");
}

/* ------------------------------------------------------------------ */
/* Write (tab side)                                                    */
/* ------------------------------------------------------------------ */

export function writeMail(dir: string, mail: Omit<Mail, "id">, now = Date.now()): Mail {
	if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
	const id = `${sanitizeId(mail.originSessionId)}-${now}-${randomBytes(4).toString("hex")}`;
	const full: Mail = { ...mail, id };
	writeFileSync(join(dir, `${id}.json`), JSON.stringify(full, null, "\t"));
	return full;
}

/* ------------------------------------------------------------------ */
/* Read / drain (origin side)                                          */
/* ------------------------------------------------------------------ */

export function listMailFor(dir: string, sessionId: string): Mail[] {
	if (!existsSync(dir)) return [];
	const prefix = `${sanitizeId(sessionId)}-`;
	const out: Mail[] = [];
	for (const name of readdirSync(dir).sort()) {
		if (!name.startsWith(prefix) || !name.endsWith(".json")) continue;
		try {
			const parsed = JSON.parse(readFileSync(join(dir, name), "utf8")) as Mail;
			if (parsed.originSessionId === sessionId && isDeliverable(parsed)) {
				out.push(parsed);
			}
		} catch {
			unlinkSync(join(dir, name)); // unreadable mail: drop rather than block
		}
	}
	return out;
}

export function deleteMail(dir: string, id: string): void {
	try {
		unlinkSync(join(dir, `${id}.json`));
	} catch {
		// already gone — delivery must be idempotent
	}
}

/* ------------------------------------------------------------------ */
/* 死信（COMM-ARCH-V2 §8-3：接收人已死的未决投递转挂账清单）            */
/* ------------------------------------------------------------------ */

/** 死信阈值：未决投递超过 24h 无人消费（接收人会话已死）→ 转挂账清单。 */
export const DEAD_LETTER_MS = 24 * 3600 * 1000;
/** env 覆盖（测试/冒烟用）。 */
export const DEAD_LETTER_ENV_VAR = "PI_PPS_DEAD_LETTER_MS";

export function resolveDeadLetterMs(env: NodeJS.ProcessEnv = process.env): number {
	const raw = env[DEAD_LETTER_ENV_VAR];
	if (raw !== undefined) {
		const n = Number(raw);
		if (Number.isFinite(n) && n >= 0) return n;
	}
	return DEAD_LETTER_MS;
}

export interface DeadLetterRecord {
	id: string;
	originSessionId: string;
	from: Mail["from"];
	kind?: Mail["kind"];
	firstLine: string;
	mailedAt: string;
	sweptAt: string;
}

/** 挂账清单（mailbox 目录内 dead-letters.jsonl，追加写；查看用，不注入任何会话）。 */
function fileDeadLetter(dir: string, mail: Mail, sweptAt: string): void {
	const record: DeadLetterRecord = {
		id: mail.id,
		originSessionId: mail.originSessionId,
		from: mail.from,
		kind: mail.kind,
		firstLine:
			(mail.delivery?.text ?? mail.report ?? (mail as { text?: string }).text ?? "")
				.split("\n")
				.map((l) => l.trim())
				.find(Boolean) ?? "",
		mailedAt: mail.at,
		sweptAt,
	};
	try {
		appendFileSync(join(dir, "dead-letters.jsonl"), JSON.stringify(record) + "\n");
	} catch {
		/* 清单写不进：邮件仍删（队列不留过期待办），挂账丢失如实接受 */
	}
}

/**
 * 死信回收：question/delivery 不过期（§2 消费策略），但接收人已死的未决
 * 投递不能永远躺在队列里——超 24h（env 可覆）转挂账清单后出队。
 */
export function sweepDeadLetters(dir: string, now = Date.now(), env: NodeJS.ProcessEnv = process.env): number {
	if (!existsSync(dir)) return 0;
	const ttl = resolveDeadLetterMs(env);
	let swept = 0;
	for (const name of readdirSync(dir)) {
		if (!name.endsWith(".json")) continue;
		const path = join(dir, name);
		try {
			if (now - statSync(path).mtimeMs <= ttl) continue;
			const parsed = JSON.parse(readFileSync(path, "utf8")) as Mail;
			if (parsed?.kind !== "delivery" && parsed?.kind !== "question" && parsed?.kind !== "downlink") continue;
			// 下行邮件（§2.1）按接收方寻址，没有 originSessionId；挂账时以 targetSessionId 代替。
			const target = (parsed as { targetSessionId?: string }).targetSessionId;
			fileDeadLetter(
				dir,
				target && typeof parsed.originSessionId !== "string"
					? ({ ...parsed, originSessionId: target } as Mail)
					: parsed,
				new Date(now).toISOString(),
			);
			unlinkSync(path);
			swept++;
		} catch {
			// vanished mid-sweep / unreadable: cleanExpired's own path handles it
		}
	}
	return swept;
}

/**
 * Drop mail older than ttl. Called opportunistically during polling.
 * Questions never expire: a question is a standing request for a user
 * decision, and dropping it would silently strand the tab (the tab-side
 * contract is "wait for the steer", not "retry"). Reports still expire —
 * a stale report is informational. Kick mails (kick-*.json, single-dispatch
 * pickup tickets) age on the shorter kickTtlMs (§5 backlog: watcher-abandoned
 * kick mail accumulation) — default handled by the caller via kickoff.ts.
 */
export function cleanExpired(
	dir: string,
	ttlMs: number,
	now = Date.now(),
	kickTtlMs?: number,
): number {
	if (!existsSync(dir)) return 0;
	const kickTtl = kickTtlMs ?? ttlMs;
	let removed = 0;
	for (const name of readdirSync(dir)) {
		if (!name.endsWith(".json")) continue;
		const path = join(dir, name);
		try {
			const ttl = name.startsWith("kick-") ? kickTtl : ttlMs;
			if (now - statSync(path).mtimeMs <= ttl) continue;
			if (isStickyMail(path)) continue;
			unlinkSync(path);
			removed++;
		} catch {
			// vanished meanwhile
		}
	}
	return removed;
}

/** 不过期邮件：问题（在等的决定）与 settle 投递（未消化的原文）都不丢。 */
function isStickyMail(path: string): boolean {
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as Mail;
		return parsed?.kind === "question" || parsed?.kind === "delivery";
	} catch {
		return false; // unreadable: let it be collected
	}
}

/* ------------------------------------------------------------------ */
/* Polling loop (origin side)                                          */
/* ------------------------------------------------------------------ */

export interface PollingOptions {
	dir?: string;
	intervalMs?: number;
	ttlMs?: number;
	/** Kick 邮件的老化 TTL（默认取 kickoff.resolveKickTtlMs 的 env 解析）。 */
	kickTtlMs?: number;
	/** Current session id; consulted fresh on every tick. */
	getSessionId(): string | undefined;
	onMail(mail: Mail): void;
	/** Tab-side downlink handler (messages addressed to this session as a tab).
	 *  Downlink is consumed immediately (§2 downlink direction): inject the
	 *  message into the session; the queue entry is deleted after the call. */
	onDownlink?(downlink: DownlinkEnvelope): void;
	/** Injected for tests; defaults to global setInterval. */
	setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setInterval>;
}

export interface PollingHandle {
	stop(): void;
}

export function startPolling(opts: PollingOptions): PollingHandle {
	const dir = opts.dir ?? MAILBOX_DIR;
	const interval = opts.intervalMs ?? 3000;
	const ttl = opts.ttlMs ?? 7 * 24 * 3600 * 1000;
	const kickTtl = opts.kickTtlMs ?? resolveKickTtlMs();
	const setTimer = opts.setTimer ?? setInterval;

	const tick = () => {
		const sessionId = opts.getSessionId();
		if (!sessionId) return;
		try {
			for (const mail of listMailFor(dir, sessionId)) {
				opts.onMail(mail);
				deleteMail(dir, mail.id);
			}
			if (opts.onDownlink) {
				for (const dl of listDownlinksFor(dir, sessionId)) {
					try {
						opts.onDownlink(dl);
					} finally {
						discardDownlink(dir, dl.id); // 消费即删（恰好一次）
					}
				}
			}
			cleanExpired(dir, ttl, Date.now(), kickTtl);
			sweepDeadLetters(dir, Date.now());
			cleanStaleDownlinks(dir, resolveDownlinkTtlMs());
		} catch {
			// mailbox dir missing / transient error: try again next tick
		}
	};

	const timer = setTimer(tick, interval);
	// Do not keep the pi process alive just for polling.
	timer.unref?.();
	tick(); // immediate first sweep
	return {
		stop() {
			clearInterval(timer);
		},
	};
}

/** Format an injected message from a mail: report narrative + P1 evidence block. */
export function formatReportMessage(mail: Mail): string {
	const evidence =
		mail.evidence === undefined ? "" : `\n\n${formatEvidence(mail.evidence)}`;
	return `[report from tab ${mail.from.label} (${mail.from.project})]\n\n${mail.report ?? ""}${evidence}`;
}
