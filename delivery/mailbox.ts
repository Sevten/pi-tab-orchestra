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

import { assertNotProductionStateRoot } from "../core/test-guard.ts";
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
import { shortBusId, decodeBusIdMs } from "../core/events.ts";
import { formatEvidence, type Evidence } from "../domain/evidence.ts";
import { resolveKickTtlMs } from "../dispatch/kickoff.ts";
import {
	cleanStaleDownlinks,
	discardDownlink,
	listDownlinksFor,
	resolveDownlinkTtlMs,
	type DownlinkEnvelope,
} from "./downlink.ts";
import { debugLog } from "../core/debug.ts";
import { MAILBOX_DIR } from "../core/tab-env.ts";

export {
	MAILBOX_DIR,
	MAILBOX_DIR_ENV_VAR,
	MAILBOX_INTERVAL_ENV_VAR,
} from "../core/tab-env.ts";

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
	| {
			type: "watchdog";
			subtype?: "anomaly" | "urge";
			/** 产生这条告警的 watchdog 代码版本（单 4：旧进程发的旧格式一眼可辨）。 */
			version?: string;
	  }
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
	/** 派遣上下文回带单②（2026-11-25）：本封回执对应的任务书 downlinkId（tab 侧机械盖，零 LLM）。 */
	inReplyTo?: string;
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
	kind?: "report" | "question" | "delivery" | "tombstone" | "watchdog" | "tab-error" | "downlink" | "urgent";
	/** Session id of the origin — the mailbox "address". */
	originSessionId: string;
	/**
	 * 接收人列表（补录十三/COMM-ARCH-V2 §8-1：一条消息一个路由表）。
	 * 现取值："用户面"（直通渲染）、"origin(lazy)"（懒注入随车）；
	 * "tab"（立即消费）由 steer/kick 路径承担，不经队列。
	 */
	to?: string[];
	/** Sending tab identification, for the injected prefix line. */
	from: { label: string; project: string; sessionId?: string };
	/** Report body (kind = report). */
	report?: string;
	/** Question body (kind = question). */
	question?: QuestionPayload;
	/** settle 自动投递信封正文（kind = delivery，补录十三）。 */
	delivery?: DeliveryPayload;
	/** 紧急唤醒（kind = urgent，2026-11-12 讨论留痕落地）：tab 侧唯一允许直接
	 *  唤醒 origin 回合的通道。自由布尔 wake 已删（膨胀入口）——唤醒只能以封闭
	 *  理由码发起（见 urgent.ts，节流 + 每日上限在 tab 侧机械判定）。 */
	urgent?: UrgentPayload;
	/** 作废标记（单 1 必修 4）：来信方无法核实的投递转死信后打标，不再参与消费。 */
	voided?: { at: string; reason: string };
	/** Self-exit notice body (kind = tombstone). */
	tombstone?: TombstonePayload;
	/** Tab-side provider-error notice body (kind = tab-error). */
	error?: ErrorMailPayload;
	/** P1 git-state companion of a report (mechanically collected). */
	evidence?: Evidence | null;
	at: string;
}

/** 紧急唤醒信封正文（kind = urgent）：封闭理由码 + 一句话客观事实。 */
export interface UrgentPayload {
	/** 封闭理由码（URGENT_REASONS 四值之一）。 */
	reason: string;
	/** 一句话事实（发生了什么，不是「我觉得多急」）。 */
	fact: string;
	/** 发信 tab 会话 id（事件归属 + 事后复盘定位）。 */
	tabSessionId: string;
}

/** 封闭理由码枚举（2026-11-12 紧急唤醒通道；正本在此，urgent.ts 转出口）。 */
export const URGENT_REASONS = [
	"evidence-expiring", // ① 现场会过期：日志在滚、进程在崩，晚醒就查不清
	"irreversible-half-open", // ② 半开着的门：不可逆操作做了一半停住
	"deadline-approaching", // ③ 窗口将关闭：维护/凭据/发布窗口
	"data-loss-in-progress", // ④ 数据正在丢：磁盘满、备份轮转、队列积压
] as const;

export function isUrgentReason(v: unknown): v is (typeof URGENT_REASONS)[number] {
	return typeof v === "string" && (URGENT_REASONS as readonly string[]).includes(v);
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
	if (parsed.kind === "urgent") {
		const u = parsed.urgent;
		return (
			isUrgentReason(u?.reason) &&
			typeof u.fact === "string" &&
			Boolean(u.fact.trim()) &&
			typeof u.tabSessionId === "string" &&
			Boolean(u.tabSessionId)
		);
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
/* Write (tab side) — chokepoint（2026-11-22 漏网审计单）               */
/* ------------------------------------------------------------------ */

/**
 * 发射层 chokepoint——所有上行投递写点（deliverOnSettle / watchdog / error-watcher /
 * urgent，及未来新增）的**唯一**入箱口：writeMailChecked 判自产/无血统投递不入箱。
 *
 * 背景：2c76dbe 把豁免散布在 deliverOnSettle/settleDelivery 分支，PM 席“看板唤醒
 * 起回合”路径的 origin 兜底解析命中 registry 身份行（PM 行 originSessionId ==
 * 本席自身 id），origin==self 判定恒 false → 漏网（15:29–15:51 四条）。拍板：
 * 判定上收到 mailbox 写点这个全部投递的必经汇聚处——新分支天然继承豁免，
 * 不再逐路径打补丁。配合 resolveTrueOrigin（面包屑真值，身份行不再兜底）
 * 双保险。
 *
 * deps.selfSessionId 由 host（handlers session_start）注入；缺省（无会话场地）
 * 时仅无血统指针（originSessionId 缺）被拦，带 id 的投递照常落箱。
 */
export interface MailWriteDeps {
	/** 本进程会话 id（host 注入；测试可注入/复位）。 */
	selfSessionId?: string | null;
}

let mailWriteDeps: MailWriteDeps = {};

/** host（handlers session_start）注入本进程会话 id；测试可注入。 */
export function configureMailWrite(deps: MailWriteDeps): void {
	mailWriteDeps = { ...deps };
}

/** 测试复位。 */
export function resetMailWrite(): void {
	mailWriteDeps = {};
}

/**
 * chokepoint 判定（纯函数核心）：自产投递 = 收件会话 id 与发信进程会话 id 相同
 * （同会话回环）∨ 收件 origin 无血统指针（originSessionId 缺 = 无从证明不是
 * 自产，保守不入箱——真外席投递必带血统面包屑，见 resolveTrueOrigin）。
 */
export function mailWriteSuppressed(i: {
	originSessionId?: string | null;
	selfSessionId?: string | null;
}): boolean {
	if (!i.originSessionId) return true; // 无血统指针：保守不入箱
	return Boolean(i.selfSessionId) && i.originSessionId === i.selfSessionId;
}

/**
 * writeMail chokepoint：**所有**上行投递写点必须经此函数落邮箱（grep 纪律：
 * 禁 direct writeMail 调用到 mailbox 写路径——scripts/smoke-retire.ts 守卫）。
 * 自产/无血统投递静默不入箱（零邮件、零事件、零台账），返回 null 供调用方
 * 诚实报告；非自产投递原样落箱。
 */
export function writeMailChecked(
	mail: Omit<Mail, "id">,
	opts?: { dir?: string; now?: number },
): Mail | null {
	if (mailWriteSuppressed({ originSessionId: mail.originSessionId, selfSessionId: mailWriteDeps.selfSessionId })) {
		debugLog(
			"[pi-tab-orchestra mailbox]",
			`self-delivery suppressed at chokepoint: origin=${mail.originSessionId ?? "null"} kind=${mail.kind}`,
		);
		return null;
	}
	return writeMail(opts?.dir ?? MAILBOX_DIR, mail, opts?.now);
}

/**
 * watchdog 例外（2026-11-22 漏网审计单）：催办/首报邮件由 watchdog 管线**在本
 * origin 进程内**产生并定向到各 tab 的 origin——收件人可以是本进程自身（PM 席
 * 是工人 tab 的 origin，S6 催办合法自达），不算自产回环。allowSelf 跳过
 * selfSuppressed 判定（无血统指针拦截保留——watchdog 地址恒有 origin，不受影响）。
 */
export function writeWatchdogMail(
	mail: Omit<Mail, "id">,
	opts?: { dir?: string; now?: number },
): Mail | null {
	return writeMail(mailWatchdogDir(opts?.dir), mail, opts?.now);
}

function mailWatchdogDir(dir?: string): string {
	return dir ?? MAILBOX_DIR;
}

/* ------------------------------------------------------------------ */
/* Write (tab side) primitive                                          */
/* ------------------------------------------------------------------ */

export function writeMail(dir: string, mail: Omit<Mail, "id">, now = Date.now()): Mail {
	assertNotProductionStateRoot(dir);
	if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
	// 短总线 id（总线统一单追加面，2026-11-26）：`<毫秒36进制>-<hex4>`（~15 字符）。
	// 旧格式 `<originSessionId>-<ms>-<hex>` 三段冗余消失（终态一步到位，无兼容代码，
	// 历史 mailbox 数据不迁移不读取）。保序：毫秒段前缀字典序 = 时间序。
	const id = shortBusId(now);
	const full: Mail = { ...mail, id };
	writeFileSync(join(dir, `${id}.json`), JSON.stringify(full, null, "\t"));
	return full;
}

/* ------------------------------------------------------------------ */
/* Read / drain (origin side)                                          */
/* ------------------------------------------------------------------ */

export function listMailFor(dir: string, sessionId: string): Mail[] {
	if (!existsSync(dir)) return [];
	// 寻址 = 信封 originSessionId 字段（短 id 时代文件名不再嵌会话 id，前缀过滤
	// 只作粗筛：非 .json 不进；精确过滤靠信封字段判定）。
	const out: Mail[] = [];
	for (const name of readdirSync(dir).sort()) {
		if (!name.endsWith(".json")) continue;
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

/** 孤儿清收宽限期（2026-11-20 排查单补道实证）：信必须存活这么久才可作废。
 *  邮箱是全体 pi 进程共享的，而每个进程的「已知集合」只含自己的会话——
 *  真机实证：verify tab 的投递（origin 仍活着且正在 3s 轮询）落地 10 秒内
 *  被另一个进程的清收拍作废（unknown-origin）→ origin 永远收不到 deliver
 *  事件（@69 失账的另一半）。邮件文件名带落地毫秒时间戳，据此机械判定。 */
export const SWEEP_GRACE_MS = 30_000;

/**
 * 孤儿投递清收（单 1 必修 4，2026-11-11）：`kind=delivery` 的来信方
 * （originSessionId）不在已知集合（注册表手头会话 + 当前会话）时，转死信
 * 目录并作废（voided 标记），不再永久滞留邮箱、也不再被当成待处置。
 *
 * 之所以必须机械清收：这类投递的 origin 已经没了，永远等不到销读/处置，
 * 旧行为是粘住不删（cleanExpired 里 delivery 是 sticky）——积成假欠账。
 * 【宽限期（2026-11-20）】清收不再「立即」：邮件落地后 SWEEP_GRACE_MS 内
 * 不作废——已知集合是「本进程视角」，天然看不到其它活 origin；宽限窗给
 * 真正的收件 origin 足够的轮询拍（默认 3s）取信。跨进程竞态的观测口径：
 * 收件人在宽限窗内取信 = 正常投递；窗满仍无人取 = 孤儿，转死信留证。
 * 返回本轮清收的邮件；`onVoid` 供调用方落 void 事件（本模块不依赖事件层）。
 */
export function sweepOrphanDeliveries(
	dir: string,
	knownOriginIds: Iterable<string>,
	onVoid?: (mail: Mail) => void,
	now = Date.now(),
): Mail[] {
	if (!existsSync(dir)) return [];
	const known = new Set<string>();
	for (const id of knownOriginIds) if (id) known.add(id);
	const deadDir = join(dir, "dead-letter");
	const swept: Mail[] = [];
	for (const name of readdirSync(dir)) {
		if (!name.endsWith(".json")) continue;
		const path = join(dir, name);
		let mail: Mail;
		try {
			mail = JSON.parse(readFileSync(path, "utf8")) as Mail;
		} catch {
			continue; // 坏信：留给 listMailFor/cleanExpired 的既有处置
		}
		if (!mail || mail.kind !== "delivery") continue;
		if (mail.voided) continue;
		if (mail.originSessionId && known.has(mail.originSessionId)) continue;
		// 宽限期：落地时间取短 id 首段毫秒（shortBusId = `<ms36>-<hex4>`，36 进制）。
		// 解析失败保守当作刚落地（下一拍再判）。
		const mtime = decodeBusIdMs(name.replace(/\.json$/, ""));
		if (mtime == null || now - mtime < SWEEP_GRACE_MS) continue;
		const marked: Mail = {
			...mail,
			voided: { at: new Date(now).toISOString(), reason: "unknown-origin" },
		};
		try {
			mkdirSync(deadDir, { recursive: true });
			writeFileSync(join(deadDir, name), JSON.stringify(marked, null, "\t"));
			unlinkSync(path);
		} catch {
			continue; // 搬迁失败：留在原地下轮再试（不丢信）
		}
		swept.push(marked);
		onVoid?.(marked);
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
	 *  注入事务化（2026-11-20）：回调返回 "consumed" = 注入已确认落地（或
	 *  已在会话里）——tick 才删队列文件；返回 "retry" = 文件保留，下一 tick
	 *  幂等重注入（downlinkId/正文去重防双投）。事件对账由事务层负责。 */
	onDownlink?(downlink: DownlinkEnvelope): "consumed" | "retry";
	/** 注入事务事件落点（consume/downlink-retry 双写，损失可对账）；缺省 = 只删不落。 */
	onTxEvent?(ev: Record<string, unknown>): void;
	/** 每 tick 先跑一次的机械维护钩子（单 1 必修 4：孤儿投递清收等）。 */
	onTick?(sessionId: string): void;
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
	const onTxEvent = opts.onTxEvent;

	const tick = () => {
		const sessionId = opts.getSessionId();
		if (!sessionId) return;
		try {
			opts.onTick?.(sessionId);
			for (const mail of listMailFor(dir, sessionId)) {
				opts.onMail(mail);
				deleteMail(dir, mail.id);
			}
			if (opts.onDownlink) {
				for (const dl of listDownlinksFor(dir, sessionId)) {
					// 注入事务化（2026-11-20 事故单）：**确认后删**。旧实现
					// `finally { discardDownlink }` 消费即删——注入被 compaction
					// 吞掉/抛错时消息永久丢失且不可对账。现在：注入成功（会话
					// entries 已见落地证据或核销标记）才 discard；未确认的文件
					// 保留，下一 tick 重注入（downlinkId 去重防双投）。
					let outcome: "consumed" | "retry";
					try {
						outcome = opts.onDownlink(dl);
					} catch (err) {
						// 回调抛错 = 未注入：文件保留下一 tick 重试（不再吞账）。
						outcome = "retry";
						onTxEvent?.({
							type: "downlink",
							subtype: "retry",
							sessionId: dl.targetSessionId,
							tab: dl.sender.label,
							downlinkId: dl.id,
							by: "origin-poll",
							error: err instanceof Error ? err.message : String(err),
						});
					}
					if (outcome === "consumed") discardDownlink(dir, dl.id); // 确认后才删
					// retry：文件保留，下一 tick 幂等重注入（事件已由回调/事务层落）。
				}
			}
			cleanExpired(dir, ttl, Date.now(), kickTtl);
			// sweepDeadLetters 退役（2026-11-11 拍板）：死信扫停用——未决投递不再 24h
			// 转挂账出队；mailbox 目录仍承担 downlink 队列传输职能（listDownlinksFor/
			// takeDownlink 消费即删），未决下行由 cleanStaleDownlinks 按下行 TTL 收尾。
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

/**
 * 唤醒意图判据（单 1 必修 6，结构化、不看正文）：系统通知子类为 urge。
 * 正文里出现 "[watchdog·催办]" 之类的字符串**不算**——子串匹配曾
 * 让「文案改一个字就丢唤醒」成为真实故障模式。
 *
 * 自由布尔 wake 已删（2026-11-12 紧急唤醒通道落地：发方唤醒只能走封闭理由码
 * 的 tab_urgent/kind:"urgent" 通道，kind:"urgent" 在收侧不走本判定——它直接
 * 唤醒并落 urgent-wake 事件）。催办（urge）本身不直接唤醒：只落 wake-suppressed
 * （reason:"policy"）留痕，实际唤醒靠看板变化 + 空闲 ≥10min 间接路径。
 */
export function wantsWake(mail: Mail): boolean {
	return mail.delivery?.system?.type === "watchdog" && mail.delivery.system.subtype === "urge";
}

/** Format an injected message from a mail: report narrative + P1 evidence block.
 *  新格式头带 sid 段（2026-11-17 拍板：解析层据此精确归属 session，不做老格式兼容）。
 *  sid 取投递载荷 tabSessionId，缺省（无载荷的老式报告邮件）如实退回旧格式。 */
export function formatReportMessage(mail: Mail): string {
	const evidence =
		mail.evidence === undefined ? "" : `\n\n${formatEvidence(mail.evidence)}`;
	const sid = mail.delivery?.tabSessionId ?? mail.from.sessionId;
	const head = sid
		? `[report from tab ${mail.from.label} (${mail.from.project}) sid:${sid}]`
		: `[report from tab ${mail.from.label} (${mail.from.project})]`;
	return `${head}\n\n${mail.report ?? ""}${evidence}`;
}
