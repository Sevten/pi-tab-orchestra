/**
 * dir-queue — B 单 §2.3：同仓目录锁排队（机械、持久、不看板判变）。
 *
 * 存储：<state-root>/queue.json：
 *   { next: 1, entries: [QueueEntry...] }
 * QueueEntry：{ id:"P1", lockKey, kind:"spawn"|"message"|"steer", payload,
 *   dispatcherSessionId, enqueuedAt, state:"waiting"|"blocked"|"orphan",
 *   blockReason?, dirtyOk? }
 *
 * 纪律（规格 §二）：
 * - FIFO per lockKey；跨项目共用一键也 FIFO；
 * - 持久：重启后由 tick 从盘恢复续排；派单方会话已死 → 标 orphan 保留不丢；
 * - 入队即立即返回回执（位置/前序/原因），出队由看板 tick 机械执行；
 * - queue.json 读写是模块内唯一 IO 点（其余纯函数可单测）。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { resolveStateRoot } from "./dispositions.ts";

/* ------------------------------------------------------------------ */
/* 数据形状                                                            */
/* ------------------------------------------------------------------ */

export const QUEUE_KINDS = ["spawn", "message", "steer"] as const;
export type QueueKind = (typeof QUEUE_KINDS)[number];

export const QUEUE_STATES = ["waiting", "blocked", "orphan"] as const;
export type QueueState = (typeof QUEUE_STATES)[number];

/** 各 kind 的可执行载荷（出队时机械执行）。 */
export type QueuePayload =
	| { kind: "spawn"; plan: Record<string, unknown>; origin: { cwd: string; sessionId: string; file?: string } }
	| { kind: "message"; tabRef: string; text: string; task?: boolean }
	| { kind: "steer"; tabRef: string; text: string };

export interface QueueEntry {
	id: string;
	lockKey: string;
	kind: QueueKind;
	payload: QueuePayload;
	dispatcherSessionId?: string;
	enqueuedAt: string;
	state: QueueState;
	blockReason?: string;
	/** 派单方显式放行脏树（§2.2 逃生口）：出队判定跳过干净检查，事件+看板留痕。 */
	dirtyOk?: boolean;
	/** 队首久等标记（>30m，看板呈现；不推送不告警）。 */
	waitingSince?: string;
}

export interface QueueFile {
	next: number;
	entries: QueueEntry[];
}

export function emptyQueue(): QueueFile {
	return { next: 1, entries: [] };
}

/* ------------------------------------------------------------------ */
/* IO（模块内唯一读写点）                                              */
/* ------------------------------------------------------------------ */

export function queuePath(root = resolveStateRoot()): string {
	return join(root, "queue.json");
}

/** 读队列（损坏/缺失 → 空队列；不抛——队列读失败不阻断主流程，tick 下拍重试）。 */
export function readQueue(root = resolveStateRoot()): QueueFile {
	try {
		const raw = readFileSync(queuePath(root), "utf8");
		const parsed = JSON.parse(raw) as QueueFile;
		if (!Array.isArray(parsed.entries)) return emptyQueue();
		return { next: Number.isFinite(parsed.next) && parsed.next > 0 ? parsed.next : parsed.entries.length + 1, entries: parsed.entries };
	} catch {
		return emptyQueue();
	}
}

/** Atomic write (tmp + rename): a crash mid-write leaves no half file. Write
 *  failures are no longer silent - they propagate to the caller (dqfix unit
 *  2026-12-08: a silently swallowed rename failure meant the drain ran but the
 *  mtime froze, making "never ran" and "ran but could not write"
 *  indistinguishable; the drain-side catch now emits a drain-error event, the
 *  tick is never interrupted). */
export function writeQueue(q: QueueFile, root = resolveStateRoot()): void {
	mkdirSync(root, { recursive: true });
	const tmp = `${queuePath(root)}.tmp`;
	writeFileSync(tmp, JSON.stringify(q, null, 1) + "\n");
	renameSync(tmp, queuePath(root));
}

/* ------------------------------------------------------------------ */
/* 纯操作（enqueue/dequeue/cancel/promote 的判定与变形）                */
/* ------------------------------------------------------------------ */

/** 下一队号（P1、P2…；next 永不回退——取消/出队不回收号）。 */
export function nextQueueId(q: QueueFile): string {
	return `P${q.next}`;
}

export interface EnqueueResult {
	queue: QueueFile;
	entry: QueueEntry;
	/** 回执数据：本键队内位置（1 起）与前序条目。 */
	position: number;
	ahead: QueueEntry[];
}

/** 入队（FIFO 追加；state 由调用方按放行判定给 waiting/blocked）。 */
export function enqueue(
	q: QueueFile,
	entry: Omit<QueueEntry, "id" | "enqueuedAt" | "state"> & { state?: QueueState },
	now: string = new Date().toISOString(),
): EnqueueResult {
	const id = nextQueueId(q);
	q.next += 1;
	const full: QueueEntry = { ...entry, id, enqueuedAt: now, state: entry.state ?? "waiting" };
	q.entries.push(full);
	const ahead = q.entries.filter((e) => e.lockKey === full.lockKey && e.id !== full.id);
	return { queue: q, entry: full, position: ahead.length + 1, ahead };
}

/** 按键队首（纯查询）。 */
export function headOf(q: QueueFile, lockKey: string): QueueEntry | undefined {
	return q.entries.find((e) => e.lockKey === lockKey);
}

/** 出队（物理移除队首条目）。返回移除的条目；非队首/不存在 → undefined。 */
export function dequeue(q: QueueFile, id: string): QueueEntry | undefined {
	const i = q.entries.findIndex((e) => e.id === id);
	if (i < 0) return undefined;
	return q.entries.splice(i, 1)[0];
}

/** 取消（派单方改主意/手动 promote 路径共用；找不到返回 false）。 */
export function cancelEntry(q: QueueFile, id: string): QueueEntry | undefined {
	return dequeue(q, id);
}

/**
 * 派单方死活判定（§2.3 orphan 标记）：给 dispatcherSessionId 但其会话文件已不存在
 * → orphan（保留不自动丢）。纯变形；调用方注入文件存在性探测。
 */
export function markOrphans(q: QueueFile, sessionFileOf: (sessionId: string) => string | undefined, fileExists: (p: string) => boolean, now: string = new Date().toISOString()): QueueEntry[] {
	const marked: QueueEntry[] = [];
	for (const e of q.entries) {
		if (e.state === "orphan" || !e.dispatcherSessionId) continue;
		const f = sessionFileOf(e.dispatcherSessionId);
		if (f && !fileExists(f)) {
			e.state = "orphan";
			e.blockReason = "dispatcher session gone";
			e.waitingSince = e.waitingSince ?? e.enqueuedAt ?? now;
			marked.push(e);
		}
	}
	return marked;
}

/* ------------------------------------------------------------------ */
/* 放行判定（§2.2 丙）                                                 */
/* ------------------------------------------------------------------ */

export interface HoldState {
	/** 持有者空闲（不在回合内）。 */
	idle: boolean | null;
	/** 持有者工作树干净（null = 判定不可用，保守按脏）。 */
	clean: boolean | null;
}

/**
 * 出队放行判定（纯）：空闲 ∧ 干净；dirtyOk 显式声明跳过干净检查（留痕由事件/看板层）。
 * - idle=false（回合内）→ blocked（等回合结束）；
 * - idle=true 但 clean=false → blocked「前序空闲但脏」（dirtyOk 放行）；
 * - clean=null（判定不可用）→ 保守 blocked（不假放行）。
 */
export function releaseDecision(
	hold: HoldState,
	dirtyOk?: boolean,
): { ok: true } | { ok: false; reason: string } {
	if (hold.idle !== true) {
		return { ok: false, reason: hold.idle === false ? "前序回合内" : "前序状态未知" };
	}
	if (hold.clean !== true && !dirtyOk) {
		return { ok: false, reason: hold.clean === false ? "前序空闲但脏" : "工作树状态未知" };
	}
	return { ok: true };
}

/* ------------------------------------------------------------------ */
/* 呈现辅助（纯，看板队列行消费）                                       */
/* ------------------------------------------------------------------ */

/** 久等阈值（§2.4：>30m 看板标记）。 */
export const QUEUE_LONG_WAIT_MS = 30 * 60_000;

/** 队列行渲染（§2.4 形态）：`⏳ P1 → 等 T34·ledger-rebuild（空闲但脏 3 文件）· 派单方 T1·已等 12m` */
export function formatQueueEntry(e: QueueEntry, holderLabel: string, nowMs: number): string {
	const waitedMin = Math.max(0, Math.round((nowMs - Date.parse(e.enqueuedAt)) / 60_000));
	const reason = e.blockReason ? `（${e.blockReason}）` : "";
	return `⏳ ${e.id} → 等 ${holderLabel}${reason} · 派单方 ${e.dispatcherSessionId ?? "?"}·已等 ${waitedMin}m`;
}

/** 删队列文件（测试收尾用）。 */
export function removeQueueFile(root = resolveStateRoot()): void {
	try {
		unlinkSync(queuePath(root));
	} catch {
		/* already gone */
	}
}

export const QUEUE_FILE_EXISTS = existsSync;
