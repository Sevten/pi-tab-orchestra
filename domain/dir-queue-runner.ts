/**
 * dir-queue-runner — B 单 §2.3：队列出队的机械执行面。
 *
 * runQueueDrain：由看板 tick 每拍调用（fire-and-forget）——对每个 lockKey 找队首，
 * 按类型分支判定放行：message/steer（协调对话）→ 持有者空闲即投（不查树）；
 * task book（payload.task === true 的 message）与 spawn（开工指令）→ 空闲 ∧ 树干净
 * （或 dirtyOk）。协调通道不继承开工门禁（P9/P10 活锁修复，2026-12-07）。
 * - spawn → runDispatch（复用既有派遣管线，含护栏/登记/事件全链）；
 * - message → writeDownlink（同 tab_message 投递面）；
 * - steer → callCtl steer（注入到空闲回合）。
 *
 * 执行成功 → 出队（物理移除）；执行失败 → 保持队内（下拍重试，blockReason 记原因）。
 * dirtyOk 放行 / orphan 标记 / 久等标记 → 事件留痕（type:"system", subtype:"dir-queue"）。
 *
 * 纪律：零 LLM、零推送（呈现全走看板队列行）；B4——队列行不参与判变键。
 * 放行判据（leg D 活锁修复）：message/steer = 协调对话，空闲即投不查树；
 * task book（message 且 payload.task）/ spawn = 开工指令，空闲 + 干净树（防混 commit）。
 */
import { existsSync } from "node:fs";
import { callCtl } from "../infra/ctl-socket.ts";
import { ctlSocketPath, sessionIdFromSessionFile, readSnapshotFile } from "./snapshot.ts";
import { resolveStateRoot } from "./dispositions.ts";
import { emitEvent } from "../core/events.ts";
import {
	readQueue,
	writeQueue,
	dequeue,
	releaseDecision,
	QUEUE_LONG_WAIT_MS,
	type QueueEntry,
} from "./dir-queue.ts";
import type { GitRunner } from "./evidence.ts";
import { execGit } from "./evidence.ts";
import { isWorktreeClean, parseCleanStatus, resolveLockKey } from "./dir-lock.ts";

/** 出队执行依赖（测试注入面）。 */
export interface QueueDrainDeps {
	/** 判定某锁键当前持有者：返回 null = 无活持有者（出队立即放行——前序已退场）。 */
	holderOf: (lockKey: string) => Promise<{ sessionId: string; /** physical tmux key (internal) */ tmuxWindowId: string; label: string; project?: string; cwd: string } | null>;
	/** 持有者是否空闲（true=空闲；false=回合内；null=不可判定）。 */
	isIdle: (holder: { sessionId: string; /** physical tmux key (internal) */ tmuxWindowId: string }) => boolean | null | Promise<boolean | null>;
	/** spawn 执行（runDispatch 适配器）。 */
	dispatch: (entry: QueueEntry) => Promise<{ ok: boolean; message: string }>;
	/** message 执行（writeDownlink 适配器）。 */
	sendMessage: (entry: QueueEntry) => Promise<{ ok: boolean; message: string }>;
	/** steer 执行（callCtl steer 适配器）。 */
	steer: (entry: QueueEntry) => Promise<{ ok: boolean; message: string }>;
	git?: GitRunner;
	realpath?: (p: string) => string;
	/** 会话文件存在性（orphan 判定）：注入 sessionId → 会话文件路径与存在探测；缺省不判 orphan。 */
	sessionFileOf?: (sessionId: string) => string | undefined;
	fileExists?: (p: string) => boolean;
	/** guard leg C: target-tab liveness for message/steer entries (ref =
	 *  tabRef as enqueued). False = entry dropped at drain with an event line;
	 *  absent = no drop (safe default). */
	targetAlive?: (tabRef: string) => boolean;
	now?: () => number;
}

/** 判定持有者空闲：ctl getState 优先（isIdle 自报），快照兜底。 */
export async function probeHolderIdle(sessionId: string): Promise<boolean | null> {
	try {
		const resp = await callCtl(ctlSocketPath(sessionId), { type: "getState" }, 750);
		if (resp.success && typeof (resp.data as { isIdle?: unknown } | undefined)?.isIdle === "boolean") {
			return (resp.data as { isIdle: boolean }).isIdle;
		}
	} catch {
		/* ctl 不可达：快照兜底 */
	}
	const snap = readSnapshotFile(resolveStateRoot(), sessionId);
	if (snap?.lastEventAt) {
		const age = Date.now() - Date.parse(snap.lastEventAt);
		// 快照新鲜（15s 内）：phase==="idle" 且 currentTool 不在场 → 空闲
		if (Number.isFinite(age) && age < 15_000) {
			return snap.phase === "idle" && !snap.currentTool;
		}
	}
	return null;
}

/** Queue drain tick (fire-and-forget from the board tick; errors surface via
 *  the dir-queue drain-error event face, the tick itself is never interrupted). */
export async function runQueueDrain(deps: QueueDrainDeps): Promise<{ dequeued: QueueEntry[]; marked: QueueEntry[]; dropped: QueueEntry[] }> {
	const now = deps.now ?? Date.now;
	const q = readQueue();
	if (q.entries.length === 0) return { dequeued: [], marked: [], dropped: [] };
	const dequeued: QueueEntry[] = [];
	const markedOrphan: QueueEntry[] = [];
	const droppedStale: QueueEntry[] = [];
	// orphan 标记（§2.3：派单方会话已死 → 标 orphan 保留不丢；注入面缺省不判）。
	if (deps.sessionFileOf) {
		const fileExists = deps.fileExists ?? existsSync;
		for (const e of q.entries) {
			if (e.state === "orphan" || !e.dispatcherSessionId) continue;
			const f = deps.sessionFileOf(e.dispatcherSessionId);
			if (f && !fileExists(f)) {
				e.state = "orphan";
				e.blockReason = "dispatcher session gone";
				e.waitingSince = e.waitingSince ?? e.enqueuedAt;
				markedOrphan.push(e);
				// evfix unit (2026-12-08 F6): the runner header promises "orphan mark ->
				// event" but the code never emitted - every physical queue mutation is
				// now observable (idempotent: only fires on the marking tick).
				emitEvent(
					{
						type: "system",
						subtype: "dir-queue",
						action: "orphan-marked",
						tab: e.kind === "spawn" ? String((e.payload as { plan?: { name?: string } }).plan?.name ?? e.id) : (e.payload as { tabRef?: string }).tabRef ?? e.id,
						...(e.dispatcherSessionId ? { sessionId: e.dispatcherSessionId } : {}),
						queueId: e.id,
						queueKind: e.kind,
						lockKey: e.lockKey,
						note: "dispatcher session file gone - entry kept, manual disposition required",
						by: "agent:dir-queue",
					},
					{},
				);
			}
		}
	}
	// guard leg C (2026-12-07): stale queue-entry cleanup — message/steer
	// entries whose TARGET tab no longer exists (window closed / session
	// retired: registry row unresolvable) are dropped at drain time with an
	// event log line, instead of waiting on the lock forever. The target
	// resolver is injected (production = rowByRef); injection absent = no
	// drop (safe default). Spawn entries have no target tab - not affected.
	if (deps.targetAlive) {
		for (const e of [...q.entries]) {
			if (e.kind === "spawn") continue;
			const ref = (e.payload as { tabRef?: string }).tabRef ?? "";
			if (!ref) continue;
			if (!deps.targetAlive(ref)) {
				const removed = dequeue(q, e.id);
				if (removed) droppedStale.push(removed);
				emitEvent(
					{
						type: "system",
						subtype: "dir-queue",
						action: "dropped-stale",
						tab: ref,
						queueId: e.id,
						queueKind: e.kind,
						...(e.dispatcherSessionId ? { sessionId: e.dispatcherSessionId } : {}),
						note: "target tab no longer exists (closed/retired) - entry dropped at drain",
						by: "agent:dir-queue",
					},
					{},
				);
			}
		}
	}
	// 久等标记（>30m：waitingSince 补记，事件一次留痕）
	for (const e of q.entries) {
		if (!e.waitingSince && Date.parse(e.enqueuedAt) + QUEUE_LONG_WAIT_MS <= now()) {
			e.waitingSince = new Date().toISOString();
			// evfix unit (2026-12-08 F6): the long-wait stamp was only applied in
			// memory with no event and no persistence until writeQueue - emit once
			// per entry (guard = waitingSince already set).
			emitEvent(
				{
					type: "system",
					subtype: "dir-queue",
					action: "long-wait",
					tab: e.kind === "spawn" ? String((e.payload as { plan?: { name?: string } }).plan?.name ?? e.id) : (e.payload as { tabRef?: string }).tabRef ?? e.id,
					...(e.dispatcherSessionId ? { sessionId: e.dispatcherSessionId } : {}),
					queueId: e.id,
					queueKind: e.kind,
					lockKey: e.lockKey,
					note: `queued >${Math.round(QUEUE_LONG_WAIT_MS / 60_000)}m without dispatch`,
					by: "agent:dir-queue",
				},
				{},
			);
		}
	}
	// 每个 lockKey 只看队首
	const lockKeys = [...new Set(q.entries.map((e) => e.lockKey))];
	let holderDirtyCount: number | undefined;
	for (const lockKey of lockKeys) {
		const head = q.entries.find((e) => e.lockKey === lockKey);
		if (!head || head.state === "orphan") continue;
		let decision: { ok: boolean; reason?: string };
		const holder = await deps.holderOf(lockKey);
		if (!holder) {
			decision = { ok: true }; // 前序已退场：立即放行
		} else {
			const idle = await deps.isIdle(holder);
			// Per-type delivery gate (leg D livelock fix): message/steer without
			// task:true are coordination messages (questions, verdicts, reviews)
			// that routinely happen on a dirty tree - deliver on idle only, tree
			// state NOT checked. Task books (payload.task === true) and spawn
			// entries are start-of-work instructions - keep idle + clean tree
			// (or dirtyOk) to avoid mixing commits.
			const coordination = head.kind === "steer" || (head.kind === "message" && (head.payload as { task?: boolean }).task !== true);
			if (coordination && idle === true) {
				decision = { ok: true };
			} else {
				const clean = await isWorktreeClean(deps.git ?? execGit, holder.cwd).catch(() => null);
				const cleanLines = clean === false
					? parseCleanStatus((await (deps.git ?? execGit)(["status", "--porcelain"], holder.cwd).catch(() => null))?.stdout)
					: null;
				holderDirtyCount = cleanLines?.length;
				const d = releaseDecision({ idle, clean: clean === null ? null : clean }, head.dirtyOk);
				decision = d.ok ? { ok: true } : { ok: false, reason: d.reason };
			}
		}
		if (!decision.ok) {
			head.state = "blocked";
			// blockReason reflects the REAL blocking cause each tick (not a
			// placeholder): holder label + in-turn / dirty N files / undecidable.
			if (holder) {
				const why = decision.reason ?? "";
				head.blockReason = why.includes("脏")
					? `holder ${holder.label ?? holder.sessionId} dirty ${holderDirtyCount ?? "?"} file(s)`
					: why.includes("回合内")
						? `holder ${holder.label ?? holder.sessionId} in-turn`
						: `holder ${holder.label ?? holder.sessionId} state undecidable`;
			} else {
				head.blockReason = decision.reason;
			}
			continue;
		}
		// 放行：执行
		const executor = head.kind === "spawn" ? deps.dispatch : head.kind === "message" ? deps.sendMessage : deps.steer;
		let outcome: { ok: boolean; message: string };
		try {
			outcome = await executor(head);
		} catch (err) {
			outcome = { ok: false, message: err instanceof Error ? err.message : String(err) };
		}
		if (outcome.ok) {
			const removed = dequeue(q, head.id);
			if (removed) dequeued.push(removed);
			// evfix unit (2026-12-08 F6): dirtyOk releases bypass the clean-tree gate
			// silently - the dequeued event now carries the flag.
			emitEvent(
				{
					type: "system",
					subtype: "dir-queue",
					action: "dequeued",
					tab: head.kind === "spawn" ? String((head.payload as { plan?: { name?: string } }).plan?.name ?? head.id) : (head.payload as { tabRef?: string }).tabRef ?? head.id,
					...(head.dispatcherSessionId ? { sessionId: head.dispatcherSessionId } : {}),
					queueId: head.id,
					queueKind: head.kind,
					lockKey,
					...(head.dirtyOk ? { dirtyOk: true } : {}),
					by: "agent:dir-queue",
				},
				{},
			);
		} else {
			// 执行失败：保持队内，blockReason 记原因（下拍重试）
			head.state = "blocked";
			head.blockReason = `执行失败: ${outcome.message.slice(0, 120)}`;
		}
	}
	writeQueue(q);
	return { dequeued, marked: markedOrphan, dropped: droppedStale };
}
