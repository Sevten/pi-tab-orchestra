/**
 * reconcile-core — 台账对账 GC 的纯逻辑（补录十六）。
 *
 * 触发 = ①看板渲染时 ②session_start（无周期 tick）。取 tmux list-windows 的
 * windowId 集合，扫台账相位=running 行；windowId 不在存活集合且无存活进程
 * → 相位改「已消亡(推断)」并记时间与理由。行保留（审计/tab_ledger 复盘需要），
 * 只是不再计入「在跑」。对账不得改写已回执/已自退/已关闭相位；不做硬删除
 * （删除记录等实践观察后再议）。
 *
 * Liveness single source: isSessionAlive serves this module (B marks rows dead) and
 * watchdog（C 告警前核对）使用——两个消费方共享同一函数，口径不漂移。
 * identity-key-closure (ruled 2026-12-08): the judgment key is the unique sessionId;
 * label/tab strings are display attributes only and never enter a judgment face.
 */

import { type TabRecord, type TabStatus } from "./board/board-render.ts";
import { livenessViewFromListWindowsOutput as adapterViewFromOutput, livenessViewFromSystem as adapterViewFromSystem } from "../infra/tmux-adapter.ts";
import { buildLivenessView, type LivenessView } from "./liveness.ts";
import { STATE_ROOT, STATE_ROOT_ENV_VAR } from "./snapshot.ts";
import { resolveStateRoot } from "./dispositions.ts";
import { openRegistry, registryPath, type RegistryRowPhysicalKey, type TabRecord as RegRecord } from "./registry.ts";
import { isSessionAlive as pidIsSessionAlive, procRootOf, readProcStat } from "./proc-liveness.ts";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/* ---------------------------------------------------------------- */
/* 存活反投影（ownership-facts-reprojection 单，2026-11-29 拍板①）     */
/* ---------------------------------------------------------------- */

/**
 * Liveness re-projection assembly point (IO lives here; the judgment core is the pure function in liveness.ts):
 * tmux list-windows enumeration + pane_pid probe + ctl socket scan. tmux unavailable
 * (list-windows failure / non-tmux env) -> undefined (consumers skip judgment conservatively,
 * 不据空清单反投影清账）。
 */
export function livenessViewFromSystem(root = resolveStateRoot()): LivenessView | undefined {
	return adapterViewFromSystem(root);
}

/** 从 list-windows 原始输出装配（测试注入形态：与 parseListWindows 同一解析）。 */
export function livenessViewFromListWindowsOutput(output: string, root = resolveStateRoot()): LivenessView | undefined {
	return adapterViewFromOutput(output, root);
}

/** registry 行读入（存活反投影最小投影；registry 读写唯一入口 openRegistry 的只读面）。 */
function readRegistryRowsForLiveness(): Array<{ /** Layer-1 door type (gate 2 scan 2) */ windowId: RegistryRowPhysicalKey; label: string; sessionFile?: string; sessionId?: string; releasedAt?: string }> {
	try {
		return openRegistry(registryPath()).load() as RegRecord[];
	} catch {
		return [];
	}
}

export const DEAD_REASON_DEFAULT =
	"存活核验不通过（四步核验：pid 不在进程表 / 申报缺失 / 身份轮换）";

/** sessionId -> tmux windowId (registry row x ctl self-report; display reconciliation only, never a liveness criterion). */
export type WindowIdBySessionId = Map<string, string>;

/**
 * Retired (U1, DESIGN-DELIVERY-LOOP section 4): snapshot freshness is no longer a liveness criterion.
 * The FreshContext shape stays only to converge the import graph; zero judgment-face consumption.
 */
export interface FreshContext {
	freshSessions: Set<string>;
}

/**
 * Liveness (U1 rewrite: liveness belongs to pid; tmux leaves judgment): the four-step check (proc-liveness.ts).
 * The old triple (window maps / alive window set / freshness) is retired - the arguments are ignored;
 * the verdict reads only the pid declaration + the kernel process table + the proc declaration.
 * stateRoot comes from opts (default: the current state root).
 * Unverifiable (no snapshot / no declaration / no process entry) = not alive, fail-closed as fact.
 */
export type OwnershipVerdict = "alive" | "dead" | "unknown";

export function ownershipVerdict(
	sessionId: string | undefined,
	_windowIdBySessionId?: WindowIdBySessionId,
	_aliveWindowIds?: Set<string>,
	_fresh?: FreshContext,
	opts?: { stateRoot?: string; procRoot?: string },
): OwnershipVerdict {
	const r = pidIsSessionAlive(sessionId, opts?.stateRoot ?? resolveStateRoot(), { procRoot: opts?.procRoot ?? procRootOf() });
	if (r.alive) return "alive";
	if (!r.reason.startsWith("no session id")) return "dead";
	return "unknown";
}

/** Alive = all four steps true. unknown (archaeological rows without sessionId) stays conservative.
 *  isSessionAlive = verdict !== "dead". */
export function isSessionAlive(
	sessionId: string | undefined,
	_windowIdBySessionId?: WindowIdBySessionId,
	_aliveWindowIds?: Set<string>,
	_fresh?: FreshContext,
	opts?: { stateRoot?: string; procRoot?: string },
): boolean {
	return ownershipVerdict(sessionId, _windowIdBySessionId, _aliveWindowIds, _fresh, opts) !== "dead";
}

/* ------------------------------------------------------------------ */
/* Snapshot-row ownership annotation (bu-lu 19): the holder is judged at render time   */
/* ------------------------------------------------------------------ */

/** Ownership judgment context: tmux alive set + registry sessionId map + snapshot freshness (all retired as judgment input). */
export interface OwnershipContext {
	/** Retired payload (U1: judgment belongs to the pid primitive; shape kept to converge the import graph). */
	windowIdBySessionId?: WindowIdBySessionId;
	/** sessionId → T 序号（tab-id 单 2026-11-30）：序号列/标签列取数源；行无号如实缺。 */
	tabIdBySessionId?: Map<string, string>;
	aliveWindowIds?: Set<string>;
	fresh?: FreshContext;
	/** Context availability; false -> skip the whole judgment conservatively (no ownerless rows). */
	available: boolean;
	/** Judgment root (where snapshots and proc declarations live); default = current root. */
	stateRoot?: string;
	/** /proc root (tests inject a synthetic table; default = the real kernel table). */
	procRoot?: string;
}

/** 归属标注结果：构成计数（页脚自证用）+ 被标无主的 label。 */
export interface OwnershipSummary {
	available: boolean;
	window: number;
	fresh: number;
	unknown: number;
	/** 快照来源行被判无主数（机械对账拍板 C 后 = 死亡；字段保留兼容，恒与快照无窗口径一致）。 */
	orphaned: number;
	/** 无主快照来源行 label（C 后即已标 dead-inferred 的行）。 */
	orphanLabels: string[];
	/** 窗口持有的 running 行 label（补录二十八三区呈现：活窗区成员；逐行分区取数）。 */
	windowLabels: string[];
	/** Labels of running rows with verdict=unknown (unjudgeable): the renderer counts them conservatively in the live zone. */
	unknownLabels: string[];
	/** 台账/投影来源 running 行被判无主（内存视图标 dead-inferred，不写盘）——
	 *  2026-11-11 拍板：e2e 造数/僵尸行不得计入活窗与页脚计数。 */
	deadInferred: number;
}

export const ORPHAN_REASON_DEFAULT =
	"存活核验不通过（四步核验：pid 不在进程表 / 申报缺失 / 身份轮换）";

/**
 * Sweep reason with the EXACT failing step and fact (U1 follow-up, 2026-12-10):
 * the blanket reason could not tell which step killed a snapshot - the first
 * live reload swept three live old-code windows with no per-step record.
 * step=1 no-pid-declared, step=2 pid-not-in-table / zombie, step=3
 * start-ticks-mismatch have=A want=B, step=4 currentSession-mismatch have=X.
 * No behavior change: the same verdict produces the same candidates.
 */
export function deadReasonOf(
	sessionId: string,
	stateRoot: string,
	procRoot?: string,
): string {
	const r = pidIsSessionAlive(sessionId, stateRoot, { procRoot: procRoot ?? procRootOf() });
	if (r.alive) return SNAPSHOT_GC_REASON_WINDOW;
	const reason = r.reason;
	if (reason === "no status snapshot (no declaration)" || reason === "status snapshot unreadable" || reason === "snapshot lacks pid/startedTicks declaration") {
		return `step=1 no-pid-declared (${reason})`;
	}
	if (reason.includes("gone from the process table")) return `step=2 pid-not-in-table (${reason})`;
	if (reason.includes("is a zombie")) return `step=2 zombie (${reason})`;
	if (reason.includes("start ticks mismatch")) {
		// Extract have/want: "pid P start ticks mismatch (pid reused)" - read the
		// snapshot's declared ticks and the live stat ticks for the fact line.
		let have = "?";
		let want = "?";
		try {
			const snap = JSON.parse(readFileSync(join(stateRoot, "ctl", `${sessionId}.status.json`), "utf8")) as { pid?: number; startedTicks?: string };
			const pid = typeof snap.pid === "number" ? snap.pid : undefined;
			want = typeof snap.startedTicks === "string" ? snap.startedTicks : "?";
			const st = pid !== undefined ? readProcStat(pid, procRoot ?? procRootOf()) : undefined;
			have = st?.startTicks ?? "gone";
		} catch { /* fact extraction is best effort */ }
		return `step=3 start-ticks-mismatch have=${have} want=${want}`;
	}
	if (reason.includes("now runs session")) {
		const m = reason.match(/now runs session (\S+)/);
		return `step=4 currentSession-mismatch have=${m?.[1] ?? "?"}`;
	}
	if (reason.includes("no proc declaration")) return `step=1 no-pid-declared (${reason})`;
	return reason; // unrecognized shape: pass the primitive's own reason through
}

export function emptyOwnershipSummary(available: boolean): OwnershipSummary {
	return { available, window: 0, fresh: 0, unknown: 0, orphaned: 0, deadInferred: 0, orphanLabels: [], windowLabels: [], unknownLabels: [] };
}

/**
 * Ownership annotation (pure, U1 rewrite): run the four-step check per running row.
 * - verdict=alive -> live zone (pid in the process table, declarations match). tmux windows and
 *   snapshot freshness never enter the judgment - a live pid with a stale snapshot = alive, stale;
 *   a dead pid's snapshot is dead no matter how fresh.
 * - verdict=unknown (archaeological rows without sessionId) -> conservative live-zone count.
 * - verdict=dead -> mark dead-inferred (in-memory view, never written to disk).
 */
export function annotateSnapshotRunning(
	records: TabRecord[],
	snapshotOriginLabels: Set<string>,
	ctx: OwnershipContext | undefined,
): { records: TabRecord[]; summary: OwnershipSummary } {
	const summary = emptyOwnershipSummary(ctx?.available ?? false);
	if (!ctx?.available) return { records, summary }; // conservative: no context, touch no rows
	const judge = (sid: string | undefined): OwnershipVerdict =>
		ownershipVerdict(sid, ctx.windowIdBySessionId, ctx.aliveWindowIds, ctx.fresh, { stateRoot: ctx.stateRoot, procRoot: ctx.procRoot });
	const out = records.map((r) => {
		if (r.status !== "running") return r;
		const snapshotOrigin = snapshotOriginLabels.has(r.label);
		const v = judge(r.sessionId);
		if (v === "alive") {
			summary.window++;
			summary.windowLabels.push(r.sessionId ?? r.label);
			return r;
		}
		if (v === "unknown") {
			summary.unknown++;
			summary.unknownLabels.push(r.label);
			return r;
		}
		// verdict = dead: the four-step check failed -> dead (mark dead-inferred, in-memory only).
		summary.deadInferred++;
		if (snapshotOrigin) {
			summary.orphaned++;
			summary.orphanLabels.push(r.label);
		}
		return { ...r, status: "dead-inferred" as TabStatus, orphanAt: new Date().toISOString(), orphanReason: ORPHAN_REASON_DEFAULT };
	});
	// Legacy orphan-snapshot residue (state retired): verified rows heal back to running; failures go dead-inferred
	const healed = out.map((r) => {
		if (r.status !== "orphan-snapshot" || !ctx.available) return r;
		if (judge(r.sessionId) !== "dead") {
			const { orphanAt: _o, orphanReason: _r, ...rest } = r;
			return { ...rest, status: "running" as TabStatus };
		}
		return { ...r, status: "dead-inferred" as TabStatus };
	});
	return { records: healed, summary };
}

/** A ledger row pending the dead mark: label + the judgment basis (goes into deadReason). */
export interface DeadRow {
	label: string;
	reason: string;
}

/** Ledger rows the GC may mark dead: phase=running and the four-step check failed (U1: pid decides). */
export function deadRowsInLedger(
	tabs: Record<string, TabRecord>,
	_windowIdBySessionId?: WindowIdBySessionId,
	_aliveWindowIds?: Set<string>,
	_fresh?: FreshContext,
	opts?: { stateRoot?: string; procRoot?: string },
): DeadRow[] {
	const out: DeadRow[] = [];
	for (const [label, rec] of Object.entries(tabs)) {
		if (rec.status !== "running") continue; // 已回执/已自退/已关闭/已消亡：一律不动
		if (!isSessionAlive(rec.sessionId, _windowIdBySessionId, _aliveWindowIds, _fresh, opts)) {
			out.push({ label, reason: DEAD_REASON_DEFAULT });
		}
	}
	return out;
}

/* ------------------------------------------------------------------ */
/* 无主快照 GC（补录二十）：纯规划                                       */
/* ------------------------------------------------------------------ */

/** 一条 ctl 快照文件的扫描形状（接线层供，纯函数不碰盘）。 */
export interface SnapshotGcFile {
	name: string;
	/** Session id (the identity key); snapshots without sessionId (archaeological residue) are judged ownerless. */
	sessionId?: string;
	/** Display alias (for skip reasons / manifest records; never a judgment key). */
	label?: string;
	mtimeMs?: number;
	lastEventAt?: string;
}

export interface SnapshotGcCandidate {
	file: string;
	label: string;
	reason: string;
}

export interface SnapshotGcSkip {
	file: string;
	label: string;
	reason: string;
}

export interface SnapshotGcPlan {
	candidates: SnapshotGcCandidate[];
	skipped: SnapshotGcSkip[];
}

export const SNAPSHOT_GC_REASON_LEDGER =
	"台账有同名行（归补录十六/十八台账 GC 管，不越界）";
export const SNAPSHOT_GC_REASON_WINDOW = "有主（四步核验通过：pid 活且申报相符）";
export const SNAPSHOT_GC_REASON_UNKNOWN = "无从判定（上下文缺失，保守不清理）";

/**
 * Snapshot GC planning (U1 rewrite, DESIGN section 4.7 one rule): four-step check per ctl snapshot -
 * dead (pid, startedTicks) -> candidate (the only rule; mis-killing is impossible by construction:
 * a live process's snapshot always verifies). Snapshots without a pid/startedTicks declaration
 * (pre-U1 archaeological residue) -> candidates (no declaration = aliveness unprovable, fail-closed).
 * Ledger members are skipped (the ledger GC owns them; no boundary crossing).
 */
export function planSnapshotGc(
	files: SnapshotGcFile[],
	ledgerSessions: Set<string>,
	ctx: OwnershipContext,
	opts?: { maxAgeMs?: number; nowMs?: number },
): SnapshotGcPlan {
	void opts;
	const plan: SnapshotGcPlan = { candidates: [], skipped: [] };
	if (!ctx?.available) return plan; // 保守：无从判定不清理任何文件
	for (const f of files) {
		// 展示别名 = sessionId 的可读别名；两者任一在场即可呈现。
		const display = f.label ?? f.sessionId ?? "?";
		if (!f.sessionId) {
			plan.skipped.push({ file: f.name, label: display, reason: "快照缺 sessionId 字段，跳过" });
			continue;
		}
		if (ledgerSessions.has(f.sessionId)) {
			plan.skipped.push({ file: f.name, label: display, reason: SNAPSHOT_GC_REASON_LEDGER });
			continue;
		}
		const r = pidIsSessionAlive(f.sessionId, ctx.stateRoot ?? resolveStateRoot(), { procRoot: ctx.procRoot ?? procRootOf() });
		if (r.alive) {
			plan.skipped.push({ file: f.name, label: display, reason: SNAPSHOT_GC_REASON_WINDOW });
			continue;
		}
		// Dead: the reason names the EXACT failing step and fact (not a blanket
		// "four-step check failed" - the 2026-12-10 sweep could not tell which step
		// killed live old-code windows). One test per step locks the wording.
		plan.candidates.push({ file: f.name, label: display, reason: deadReasonOf(f.sessionId, ctx.stateRoot ?? resolveStateRoot(), ctx.procRoot ?? procRootOf()) });
	}
	return plan;
}

/**
 * Session freshness (pure): any of a snapshot entry's times within freshMs -> the sessionId counts
 * as "recently active". (U1: no longer a liveness criterion; kept for the import graph.)
 */
export function freshSessionsFromSnapshots(
	entries: { sessionId?: string; mtimeMs?: number; lastEventAt?: string }[],
	freshMs: number,
	nowMs: number,
): Set<string> {
	const out = new Set<string>();
	for (const e of entries) {
		if (!e.sessionId) continue;
		const mtime = Number(e.mtimeMs);
		if (Number.isFinite(mtime) && nowMs - mtime <= freshMs) {
			out.add(e.sessionId);
			continue;
		}
		const at = Date.parse(e.lastEventAt ?? "");
		if (Number.isFinite(at) && nowMs - at <= freshMs) out.add(e.sessionId);
	}
	return out;
}

/** Retired alias: kept one release as a synonym forwarder; removed with its consumers next slice. */
export function freshLabelsFromSnapshots(
	entries: { sessionId?: string; label?: string; mtimeMs?: number; lastEventAt?: string }[],
	freshMs: number,
	nowMs: number,
): Set<string> {
	return freshSessionsFromSnapshots(entries, freshMs, nowMs);
}

/** legacy 新鲜度阈值 env（分钟）。 */
export const LEGACY_FRESH_MIN_ENV_VAR = "PI_PPS_LEGACY_FRESH_MIN";
/** 默认 120 分钟：活跃 tab 的快照每个事件都刷新，2h 无活动即视为无活动。 */
export const DEFAULT_LEGACY_FRESH_MIN = 120;

export function resolveLegacyFreshMs(env: Record<string, string | undefined> = process.env): number {
	const n = Number(env[LEGACY_FRESH_MIN_ENV_VAR]);
	return Number.isFinite(n) && n > 0 ? n * 60000 : DEFAULT_LEGACY_FRESH_MIN * 60000;
}

/**
 * 标记消亡（不可变）：只改 running 行 → "dead-inferred" + deadAt + deadReason。
 * 返回新 tabs 对象；没有可标记行时返回原引用（调用方据此免写盘）。
 */
export function applyDeadRows(
	tabs: Record<string, TabRecord>,
	rows: (DeadRow | string)[],
	now: string,
	reason = DEAD_REASON_DEFAULT,
): Record<string, TabRecord> {
	const hit = new Map<string, string>();
	for (const r of rows) {
		if (typeof r === "string") hit.set(r, reason);
		else hit.set(r.label, r.reason || reason);
	}
	if (hit.size === 0) return tabs;
	const next: Record<string, TabRecord> = {};
	for (const [label, rec] of Object.entries(tabs)) {
		const why = hit.get(label);
		if (why && rec.status === "running") {
			next[label] = {
				...rec,
				status: "dead-inferred" as TabStatus,
				deadAt: now,
				deadReason: why,
			};
		} else {
			next[label] = rec;
		}
	}
	return next;
}

/** Expired snapshot entries (cache, not records): mtime older than cutoff is removable. Pure. */
export function staleSnapshotFiles(
	entries: { name: string; mtimeMs: number }[],
	cutoffMs: number,
	now: number,
): string[] {
	return entries
		.filter((e) => e.name.endsWith(".status.json") && Number.isFinite(e.mtimeMs) && now - e.mtimeMs > cutoffMs)
		.map((e) => e.name);
}
