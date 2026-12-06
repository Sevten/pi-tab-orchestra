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

import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { MAILBOX_DIR, writeMailChecked, DELIVERY_KINDS, type DeliveryKind, type DeliveryPayload, type Mail } from "./mailbox.ts";
import { writeDeliverEvent, fixedStateRoot, shortBusId } from "../core/events.ts";
import { debugLog } from "../core/debug.ts";
import { loadDeliveryLedger, recordDelivery, saveDeliveryLedger, withDeliveryLedgerLock } from "../domain/dispositions.ts";
import { readSessionReading, clipMessage } from "../domain/session-reader.ts";
import { sameRepo, type SameRepoDeps } from "../domain/repo-identity.ts";
import { projectOf } from "../domain/project-manifest.ts";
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

/* ------------------------------------------------------------------ */
/* 归属投递目标解析（origin-retire 单，2026-12-02 用户拍板）            */
/* ------------------------------------------------------------------ */

/** resolveDeliveryTarget 的 registry 查询面（注入化，纯函数可单测）。 */
export interface DeliveryRegistryLike {
	tabs: Array<{
		project?: string;
		sessionId?: string;
		role?: "pm" | "worker";
		releasedAt?: string;
	}>;
}

/**
 * 归属投递目标解析（origin-retire 单；delivery-routing-fix 单 2026-12-06 寻址归一；
 * manifest 腿 2 收编）：tab 活记录不再携带出身，投递收件人 =「tab 归属项目 → 该
 * 项目现任 PM 会话」的确定映射（一项目一 PM 硬规则）。
 *   - 主判据：声明解析身份相等——projectOf(工人) 与 projectOf(PM 行) 同一枢纽且
 *     非 undefined（declaredHubMatch；枢纽根⇄code/⇄worktree 同一声明域）
 *   - 回落（闸门 1 白名单，任务书⑤）：任一侧无声明（老枢纽不迁）→ sameRepo
 *     （枢纽根⇄code/ 嵌套归一 + worktree 归一），行为与 manifest 落地前等价。
 *     This is the ONLY sanctioned sameRepo attribution use outside dir-lock;
 *     gate-1 scan lists it explicitly.
 *   - （delivery-routing-fix 病灶修复：原裸字符串比较 basename 归属 vs 全路径
 *     PM 行永不相等 → 12-02 后 code/ 工人投递 100% dead-letter 静默丢失）
 *   - 多 PM 行命中：视为同一项目的多窗，取遍历序首个命中（可接受）
 *   - 无 PM 在位：返回 null —— 调用方 dead-letter（入账留痕 + ⚠ 事件）并留痕
 *     no-active-pm 事件（fail-closed，诚实降级）
 *   - registry 失明/异常由调用方注入面兜住（本函数不读盘）
 * PM 换人零迁移成本：归属只记项目，收件人每次投递现查现行 PM。
 * deps：sameRepo 注入面（git runner / realpath 可替，测试免真跑 git；缺省 =
 * 真跑 + 进程级签名缓存）。
 */
export function resolveDeliveryTarget(
	tabRecord: { project?: string } | null | undefined,
	registry: DeliveryRegistryLike | null | undefined,
	deps?: SameRepoDeps,
): string | null {
	if (!registry || !tabRecord?.project) return null;
	const workerId = projectOf(tabRecord.project!);
	const pm = registry.tabs.find(
		(t) => {
			if (t.role !== "pm" || t.releasedAt || !t.project) return false;
			// Primary: declared identity equality (both sides resolved).
			if (workerId !== undefined && projectOf(t.project) === workerId) return true;
			// Fallback (gate-1 whitelist, taskbook item 5): undeclared hub rows -
			// sameRepo keeps today's routing for hubs without a declaration.
			return workerId === undefined && sameRepo(tabRecord.project!, t.project, deps);
		},
	);
	return pm?.sessionId ?? null;
}

/**
 * origin 会话文件在盘定位（role-rename 单追加节②，纯 fs 探测可注入）：扫 sessions
 * 根下 `<ts>_<sessionId>.jsonl`。找不到 = origin 会话不在本机/已终结 → 投递无接收方。
 */
export function findOriginSessionFile(originSessionId: string, sessionsRoot: string): string | null {
	let dirs: string[];
	try {
		dirs = readdirSync(sessionsRoot);
	} catch {
		return null;
	}
	for (const dir of dirs) {
		const sub = join(sessionsRoot, dir);
		try {
			if (!statSync(sub).isDirectory()) continue;
			const hit = readdirSync(sub).find((n) => n.endsWith(`_${originSessionId}.jsonl`));
			if (hit) return join(sub, hit);
		} catch {
			continue;
		}
	}
	return null;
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
	/** role-rename 单追加节①（2026-12-02 用户拍板）：本回合由真人消息驱动（非任务书/
	 *  下行/steer）→ 该回合最终回复**不落 deliver 事件、不进台账**（对话不是交付，
	 *  连投递面都不进——与件三「manual 不进计数」相比收紧一层：零事件零账）。
	 */
	humanTurn?: boolean;
	/** role-rename 单追加节②（2026-12-02 用户拍板）：origin 会话文件在盘探测（可
	 * 注入 fake；缺省扫 sessions 根）。undefined = 不探测（向后兼容旧测试/调用方）。
	 */
	originSessionFileExists?: (originSessionId: string) => boolean;
}

export interface SettleDeliveryOutcome {
	ok: boolean;
	message: string;
	delivered?: boolean;
	/** 本封投递的短总线 id（deliver 事件 deliveryId；处置/对账键）。 */
	deliveryId?: string;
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
	// role-rename 单追加节①（2026-12-02）：真人对话回合不出账——回合驱动来源 =
	// 真人消息（interactive input）→ 该回合最终回复不落 deliver 事件、不进台账。
	// 对话不是交付：零事件零账（比件三 manual 更收紧一层），台账/事件/计数面全静默。
	if (deps.humanTurn) {
		return { ok: false, message: "human turn suppressed at emit layer: this turn was driven by a real user message — the reply is conversation, not a task delivery; no deliver event, no ledger" };
	}
	// role-rename 单追加节②（2026-12-02）：origin 无活窗不收账——origin 会话文件
	// 不在盘（会话已终结/不在本机）→ 投递无接收方，直接丢弃（不留死账：零事件
	// 零台账零信封）。探测可注入；未注入 = 不探测（旧测试/调用方向后兼容）。
	if (deps.originSessionFileExists && !deps.originSessionFileExists(deps.originSessionId)) {
		return { ok: false, message: "origin session gone at emit layer: no live session file on disk for the origin — delivery dropped (no dead ledger entry)" };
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
	// 总线统一单①（2026-11-26 终态）：tab 侧纯事件写侧——正文外置 blob，投影
	// 字段（kind/summary/commit/inReplyTo/settledAt）全随事件，零信封依赖。
	// deliveryId = 短总线 id（对账/处置键，≤20 字符）。写失败按 emitEvent 口径
	// 降级（degraded 留证，不阻断投递、不静默——失败可观测面三处可见）。
	const deliveryId = shortBusId();
	// 计数一路化（ledger-single-source-counting 单②，2026-11-29 拍板）：台账同步写
	// ——台账是唯一计数源，事件流只是投影/互核面。写台账与写事件**同 id 同刻**，
	// 哨兵（reconcileLedgerSentinel）据此互核两侧。台账写失败不静默：debugLog +
	// 投递照常（事件仍在，哨兵会把「台账缺」报出来——方向反转，缺口必报警）。
	try {
		syncDeliveryToLedger({
			id: deliveryId,
			tab: deps.label ?? "tab",
			sessionId: deps.tabSessionId,
			kind,
			summary: oneLineOutcome(reply.text, 40),
			...(deps.lastClaimedDownlinkId ? { inReplyTo: deps.lastClaimedDownlinkId } : {}),
			settledAt: at,
			...(deps.originSessionId ? { originSessionId: deps.originSessionId } : {}),
		});
	} catch (err) {
		debugLog("[delivery]", `delivery ledger sync failed (delivery continues, sentinel will alert the gap): ${err instanceof Error ? err.message : String(err)}`);
	}
	try {
		writeDeliverEvent({
			deliveryId,
			tabLabel: deps.label ?? "tab",
			tabSessionId: deps.tabSessionId,
			tabProject: projectNameOf(deps.tabCwd),
			...(deps.originSessionId ? { originSessionId: deps.originSessionId } : {}),
			kind,
			unclassified,
			summary: oneLineOutcome(reply.text, 40),
			text: reply.text,
			turn: reply.turn,
			commit: evidence?.head ?? null,
			...(deps.lastClaimedDownlinkId ? { inReplyTo: deps.lastClaimedDownlinkId } : {}),
			settledAt: at,
			stateRoot: fixedStateRoot(),
		});
	} catch (err) {
		debugLog("[delivery]", `deliver event write failed (delivery continues, degraded proof kept): ${err instanceof Error ? err.message : String(err)}`);
	}
	return {
		ok: true,
		delivered: true,
		deliveryId,
		kind,
		unclassified,
		text: reply.text,
		...(deps.lastClaimedDownlinkId ? { inReplyTo: deps.lastClaimedDownlinkId } : {}),
		message:
			`delivered as deliver event ${deliveryId} (kind: ${kind}${unclassified ? " · 未分类，按结论处理" : ""}; ` +
			"rendered directly to the user there; answers come back as [steer from dispatcher] messages).",
	};
}

function projectNameOf(cwd: string): string {
	const norm = cwd.replace(/\/+$/, "");
	return (norm.split("/").pop() || norm) || "/";
}

/**
 * 计数一路化（ledger-single-source-counting 单②）：投递即同步入处置台账——
 * 台账是唯一计数源，deliver 事件只是投影/互核面；两侧同 id 同刻，哨兵
 * （reconcileLedgerSentinel）据此互核。按 origin 会话文件归属落盘（与其他
 * 写点同源：dispatch 契约带 originSessionId；缺 origin 的投递不入台账，
 * 投影侧同样不建债——口径对称，哨兵不误报）。幂等：同 id 已在则跳过。
 */
export function syncDeliveryToLedger(rec: {
	id: string;
	tab: string;
	sessionId: string;
	kind: string;
	summary?: string;
	inReplyTo?: string;
	manual?: boolean;
	originSessionId?: string;
	settledAt: string;
}): void {
	// manual（真人键盘驱动的回合收尾）不入台账：件三口径——manual 不进任何计数
	// 面，入账只会制造哨兵噪声。派遣锚点 = dispatch 契约的 originSessionId；
	// 无 origin = 对话型投递，同样不入账（投影侧也不建债，口径对称）。
	if (rec.manual || !rec.originSessionId) return;
	const origin = rec.originSessionId;
	const at = rec.settledAt;
	const write = (): void => {
		const ledger = loadDeliveryLedger(origin);
		if (ledger.deliveries[rec.id]) return; // 幂等
		recordDelivery(
			ledger,
			{
				id: rec.id,
				tab: rec.tab,
				sessionId: rec.sessionId,
				kind: rec.kind,
				...(rec.summary ? { summary: rec.summary } : {}),
				...(rec.inReplyTo ? { inReplyTo: rec.inReplyTo } : {}),
				...(rec.manual ? { manual: true } : {}),
				settledAt: rec.settledAt,
			},
			at,
		);
		saveDeliveryLedger(origin, ledger);
	};
	withDeliveryLedgerLock(origin, write);
}

/**
 * dead-letter 入账（delivery-routing-fix 单②，2026-12-06）：无 PM 在位的投递
 * dead-letter 不再双盲——台账落一条可见记录（disposition 默认「待处置」，
 * note 标注 dead-letter 成因），PM 侧 tab_ledger/tab_board 可见、可显式处置。
 * 归属会话 = "unknown"：无 PM 在位时投递没有合法 origin，不能谎称归属；
 * 台账统一落 unknown 桶（合并读天然扫到）。幂等：同 id 已在则跳过。
 * 写失败由调用方 debugLog（不阻断主流程，fail-open 与 syncDeliveryToLedger 同口径）。
 */
export function recordDeadLetterToLedger(i: {
	id: string;
	tab: string;
	sessionId: string;
	kind?: string;
	summary?: string;
	note?: string;
	at: string;
}): void {
	const origin = "unknown"; // 无 PM 在位：无合法归属会话，台账统一落 unknown 桶
	const write = (): void => {
		const ledger = loadDeliveryLedger(origin);
		if (ledger.deliveries[i.id]) return; // 幂等
		const rec = recordDelivery(
			ledger,
			{
				id: i.id,
				tab: i.tab,
				sessionId: i.sessionId,
				kind: i.kind ?? "结论",
				...(i.summary ? { summary: i.summary } : {}),
				settledAt: i.at,
			},
			i.at,
		);
		if (i.note) rec.note = i.note;
		saveDeliveryLedger(origin, ledger);
	};
	withDeliveryLedgerLock(origin, write);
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
