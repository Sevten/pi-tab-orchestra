/**
 * delivery-details — 投递卡片结构化字段装配（watchdog 邮件卡字段填充单，
 * 2026-11-24 追加任务 B）。
 *
 * 现象：拉模式唤起的 [tab 邮件 #N] 卡窗口/会话/commit/ctx 全是「—」。排查
 * 结论：装配点（handlers.receiveDelivery）只用 registry 行 + currentSnapshots()
 * 内存快照——watchdog 系统通知的信封 from.label = "watchdog"，registry/快照都
 * 按它找自然全空；且快照按 label 匹配在重名/退出场景会失配。
 *
 * 修法：装配抽成纯函数，数据源三个（全部机械事实）：
 *   ① registry 行（windowId）——按 tabSessionId 精确配对（label 兜底）；
 *   ② 收方快照（phase/model/turnCount/ctx）——按 sessionId 直接读快照文件，
 *      含已退 tab 的快照残留（退场不清快照，只是关窗）；
 *   ③ 事件投影退场集合（exit/close 在案）——快照也读不到时相位如实标「已退」
 *      而非「—」（收方不存在是可判定的事实，不该渲染成「不可得」）。
 *
 * 零 LLM、只读；缺字段仍诚实留 —（真不可得），不伪造。
 */

import type { EntryLike } from "../core/breadcrumbs.ts";
import { physicalKeyOf } from "./registry.ts";
import { readEvents, resolveEventsRoot } from "../core/events.ts";
import type { RegistryRowPhysicalKey } from "./registry.ts";

/** 装配所需的最小 registry 行形状。 */
export interface EnvelopeRegistryRow {
	/** Physical key re-exported from the Layer-1 door (gate 2 scan 2). */
	windowId: RegistryRowPhysicalKey;
	label: string;
	sessionFile?: string;
	sessionId?: string;
}

/** 装配所需的收方快照最小形状（StatusSnapshot 子集）。 */
export interface EnvelopeSnapshot {
	phase?: string;
	model?: string;
	turnCount?: number;
	usage?: { contextLevel?: number | null };
}

/** 装配结果（全部可选：缺 = 事实不可得，渲染端留 —）。 */
export interface EnvelopeFacts {
	/** physical tmux key (internal; renderer never shows it as identity) */
	tmuxWindowId?: string;
	/** 机械相位；收方已退（投影 exit/close 在案且无快照）时为「已退」。 */
	phase?: string;
	model?: string;
	/** 收方轮次（快照 turnCount；对账摘要轮数基线口径同源）。 */
	turn?: number;
	ctxPercent?: number | null;
}

export interface EnvelopeFactsDeps {
	registryRows: readonly EnvelopeRegistryRow[];
	/** 按收方会话 id 读快照（生产 = readSnapshotFile(root, id)；测试可注入）。 */
	readSnapshot(sessionId: string): EnvelopeSnapshot | null;
	/** 事件投影已退会话 id 集（exit/close 在案；生产从 readProjection 取，测试注入）。 */
	exitedSessionIds?: ReadonlySet<string>;
}

/** sessionIdFromSessionFile 的最小依赖（避免引 domain/snapshot 整链；测试注入）。 */
export type SessionFileIdOf = (sessionFile: string) => string | undefined;

/**
 * 从会话事件日志判退场（轻量替代整链 readProjection）：该 sessionId 最新
 * exit/close 事件晚于最新 spawn/adopt/reopen 即已退。时间戳相同（同毫秒落盘）
 * 时按日志顺序判（后落盘者胜——文件序是真实发生序）。日志读失败 = 不可判定
 * （返回空集，保守不标已退）。
 */
export function collectExitedSessionIds(stateRoot: string): Set<string> {
	const out = new Set<string>();
	try {
		const events = readEvents(resolveEventsRoot(undefined, stateRoot));
		const last: Record<string, { terminal: number; lifecycle: number; terminalIdx: number; lifecycleIdx: number }> = {};
		for (const [idx, e] of events.entries()) {
			const sid = typeof e.sessionId === "string" ? e.sessionId : "";
			if (!sid) continue;
			const t = Date.parse(e.at);
			if (!Number.isFinite(t)) continue;
			const rec = (last[sid] ??= { terminal: 0, lifecycle: 0, terminalIdx: -1, lifecycleIdx: -1 });
			if (e.type === "exit" || e.type === "close") {
				rec.terminal = Math.max(rec.terminal, t);
				rec.terminalIdx = idx;
			} else if (e.type === "spawn" || e.type === "adopt" || e.type === "reopen") {
				rec.lifecycle = Math.max(rec.lifecycle, t);
				rec.lifecycleIdx = idx;
			}
		}
		for (const [sid, r] of Object.entries(last)) {
			if (r.terminal > r.lifecycle || (r.terminal === r.lifecycle && r.terminalIdx > r.lifecycleIdx)) out.add(sid);
		}
	} catch {
		/* 事件日志不可读：不可判定，保守不标已退 */
	}
	return out;
}

/**
 * 装配投递卡片结构化字段（纯函数）：
 * - windowId：registry 按 sessionId 配对（sessionFile/sessionId 两路），
 *   失配再按 label 兜底（旧行为）；都不中 = 缺。
 * - phase/model/turn/ctx：收方快照按 sessionId 直接取（含已退残留快照——
 *   退场不清快照，phase 留最后一次机械值，比「—」信息量大）。
 * - 快照完全没有（从未起过 tab/快照被 GC）但投影判退 → phase = "已退"。
 */
export function assembleEnvelopeFacts(
	i: { tabSessionId: string; tabLabel: string; sessionIdOf?: SessionFileIdOf },
	deps: EnvelopeFactsDeps,
): EnvelopeFacts {
	const bySession = deps.registryRows.find(
		(t) =>
			t.sessionId === i.tabSessionId ||
			(Boolean(i.sessionIdOf) && Boolean(t.sessionFile) && i.sessionIdOf!(t.sessionFile!) === i.tabSessionId),
	);
	const byLabel = deps.registryRows.find((t) => t.label === i.tabLabel);
	// Physical key extraction via the Layer-1 controlled exit (gate 2 scan 3).
	const physKey = (bySession && physicalKeyOf(bySession)) ?? (byLabel && physicalKeyOf(byLabel));
	const snap = deps.readSnapshot(i.tabSessionId);
	const facts: EnvelopeFacts = {
		...(physKey ? { tmuxWindowId: physKey } : {}),
		...(snap?.phase ? { phase: snap.phase } : {}),
		...(snap?.model ? { model: snap.model } : {}),
		...(typeof snap?.turnCount === "number" && Number.isFinite(snap.turnCount) ? { turn: snap.turnCount } : {}),
		...(snap && snap.usage?.contextLevel != null ? { ctxPercent: snap.usage.contextLevel } : {}),
	};
	if (!facts.phase && deps.exitedSessionIds?.has(i.tabSessionId)) {
		facts.phase = "已退";
	}
	return facts;
}

/** 测试辅助：从会话条目提取 label（与 handlers 同款查找的纯化版，供单测）。 */
export function findSnapshotBySession<T extends { sessionId?: string }>(
	snapshots: readonly T[],
	sessionId: string,
): T | undefined {
	return snapshots.find((s) => s.sessionId === sessionId);
}

/** EntryLike 再出口（测试用例类型标注用）。 */
export type { EntryLike };
