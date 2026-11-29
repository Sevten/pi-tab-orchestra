/**
 * reconcile-core — 台账对账 GC 的纯逻辑（补录十六）。
 *
 * 触发 = ①看板渲染时 ②session_start（无周期 tick）。取 tmux list-windows 的
 * windowId 集合，扫台账相位=running 行；windowId 不在存活集合且无存活进程
 * → 相位改「已消亡(推断)」并记时间与理由。行保留（审计/tab_ledger 复盘需要），
 * 只是不再计入「在跑」。对账不得改写已回执/已自退/已关闭相位；不做硬删除
 * （删除记录等实践观察后再议）。
 *
 * 存活判定单一来源：isTabAliveByLabel 同时供本模块（B 标记消亡）与
 * watchdog（C 告警前核对）使用——两个消费方共享同一函数，口径不漂移。
 */

import { type TabRecord, type TabStatus } from "./board/board-render.ts";
import { parseListWindows, LIST_FORMAT } from "../infra/tabs.ts";
import { buildLivenessView, resolveLiveTargetByLabel, type LivenessView, type LiveTargetResolution } from "./liveness.ts";
import { existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { STATE_ROOT, STATE_ROOT_ENV_VAR, ctlDir, sessionIdFromSessionFile } from "./snapshot.ts";
import { resolveStateRoot } from "./dispositions.ts";
import { openRegistry, registryPath, type TabRecord as RegRecord } from "./registry.ts";

/* ---------------------------------------------------------------- */
/* 存活反投影（ownership-facts-reprojection 单，2026-11-29 拍板①）     */
/* ---------------------------------------------------------------- */

/**
 * 存活反投影装配点（IO 集中在此；判定核在 liveness.ts 纯函数）：tmux
 * list-windows 枚举 + pane_pid 存活探针 + ctl socket 在册扫描。tmux 不可用
 * （list-windows 失败/非 tmux 环境）→ 返回 undefined（消费方保守跳过判定，
 * 不据空清单反投影清账）。
 */
export function livenessViewFromSystem(root = resolveStateRoot()): LivenessView | undefined {
	try {
		const r = execFileSync("tmux", ["list-windows", "-a", "-F", LIST_FORMAT], { encoding: "utf8" });
		return livenessViewFromListWindowsOutput(r, root);
	} catch {
		return undefined;
	}
}

/** 从 list-windows 原始输出装配（测试注入形态：与 parseListWindows 同一解析）。 */
export function livenessViewFromListWindowsOutput(output: string, root = resolveStateRoot()): LivenessView | undefined {
	try {
		const windows = parseListWindows(output);
		const reg = readRegistryRowsForLiveness();
		return buildLivenessView({
			windows,
			registryRows: reg,
			panePidOf: panePidProbe,
			ctlSocketAlive: ctlAliveProbe(root),
		});
	} catch {
		return undefined;
	}
}

/** registry 行读入（存活反投影最小投影；registry 读写唯一入口 openRegistry 的只读面）。 */
function readRegistryRowsForLiveness(): Array<{ windowId: string; label: string; sessionFile?: string; sessionId?: string; releasedAt?: string }> {
	try {
		return openRegistry(registryPath()).load() as RegRecord[];
	} catch {
		return [];
	}
}

/** pane_pid 探针：tmux display-message 一次一枚（窗数小，成本可忽略）。 */
function panePidProbe(paneId: string): number | undefined {
	try {
		const out = execFileSync("tmux", ["display-message", "-p", "-t", paneId, "#{pane_pid}"], { encoding: "utf8" });
		const n = Number(out.trim());
		return Number.isFinite(n) && n > 0 ? n : undefined;
	} catch {
		return undefined;
	}
}

/** ctl socket 在册探针（闭包持根）：socket 文件存在即算在册——持有进程死亡
 *  时 socket 残留由 pane_pid 探针兜底（两证据合一：任一即存活，pid 死且无
 *  socket 才无效）。 */
function ctlAliveProbe(root: string) {
	return (sessionId: string | undefined, sessionFile: string | undefined): boolean => {
		const sid = sessionId ?? (sessionFile ? sessionIdFromSessionFile(sessionFile) : undefined);
		if (!sid) return false;
		return existsSync(join(ctlDir(root), `${sid}.sock`));
	};
}

/**
 * ③ downlink 寻的事实化接线（寻的核在 liveness.resolveLiveTargetByLabel，
 * 纯函数）：读系统事实 → 按解析存活目标。tmux 不可用 → undefined（调用方
 * 回退既有路径，保守不据空事实拒绝）。
 */
export function resolveLiveTargetFromSystem(
	label: string,
	root = resolveStateRoot(),
): LiveTargetResolution | undefined {
	const view = livenessViewFromSystem(root);
	if (!view) return undefined;
	return resolveLiveTargetByLabel(label, readRegistryRowsForLiveness(), view);
}

export const DEAD_REASON_DEFAULT =
	"窗口不在 tmux list-windows 且无存活进程（GC 对账推断）";

/** 无 windowId 历史行的消亡依据（补录十八第二条存活判定路径）。 */
export const LEGACY_DEAD_REASON =
	"无 windowId：label 不在 tmux 窗口名且会话近期无活动（no-window-no-match）";

/** label → windowId（registry/tabs.json 供；台账行本身不持 windowId）。 */
export type WindowIdByLabel = Map<string, string>;

/** label → tmux window_index（拍板单③：看板行首序号列取数；不在册/tmux 不可用 → 缺省）。 */
export type WindowIndexByLabel = Map<string, number>;

/**
 * 历史行第二条存活判定路径的上下文（补录十八）：仅对无 windowId 的行生效。
 * windowNames = tmux list-windows 全部 window_name（label 即窗口名）；
 * freshLabels = 会话近期有活动的 label（快照 mtime/lastEventAt 在阈值内，
 * 等价「进程存在」的机械代理——活跃 tab 每个事件都会刷新快照）。
 */
export interface LegacyAliveContext {
	windowNames: Set<string>;
	freshLabels: Set<string>;
}

/**
 * 存活判定（B/C 共享）：
 * ① 已知 label→windowId 映射且 windowId 在 tmux 存活集合内 → 存活；
 * ② 映射缺失时走 legacy 上下文：label 匹配到窗口名 → 存活；会话近期有
 *    活动 → 存活；两者皆不满足 → 消亡（no-window-no-match）；
 * ③ 映射缺失且无 legacy 上下文（tmux 不可用/调用方未供）→ 保守存活
 *    （宁可漏杀不误杀，整轮跳过语义由接线层保证）。
 */
export type OwnershipVerdict = "window" | "fresh" | "none" | "unknown";

/**
 * 归属判定（细粒度，存活判定单一来源的实现本体）：
 * - "window"：windowId 在 tmux 存活集合，或 label 匹配 tmux 窗口名 → 有窗口持有；
 * - "fresh"：无窗口映射但会话近期有活动（快照 mtime/lastEventAt 在阈值内）；
 * - "none"：映射在但窗口消亡，或无窗口且无近期活动 → 无主；
 * - "unknown"：无从判定（tmux 不可用/调用方未供 legacy）→ 保守存活。
 * isTabAliveByLabel = verdict !== "none"。
 */
export function ownershipVerdict(
	label: string,
	windowIdByLabel: WindowIdByLabel,
	aliveWindowIds: Set<string>,
	legacy?: LegacyAliveContext,
): OwnershipVerdict {
	const wid = windowIdByLabel.get(label);
	if (wid) return aliveWindowIds.has(wid) ? "window" : "none";
	if (!legacy) return "unknown"; // 无从判定：保守存活
	if (legacy.windowNames.has(label)) return "window";
	if (legacy.freshLabels.has(label)) return "fresh";
	return "none";
}

export function isTabAliveByLabel(
	label: string,
	windowIdByLabel: WindowIdByLabel,
	aliveWindowIds: Set<string>,
	legacy?: LegacyAliveContext,
): boolean {
	return ownershipVerdict(label, windowIdByLabel, aliveWindowIds, legacy) !== "none";
}

/* ------------------------------------------------------------------ */
/* 快照行归属标注（补录十九）：渲染时判定持有者                          */
/* ------------------------------------------------------------------ */

/** 归属判定上下文：tmux 存活集合 + registry 映射 + legacy 新鲜度。 */
export interface OwnershipContext {
	windowIdByLabel: WindowIdByLabel;
	/** label → T 序号（tab-id 单 2026-11-30）：序号列/标签列新取数源；行无号如实缺。 */
	tabIdByLabel?: Map<string, string>;
	aliveWindowIds: Set<string>;
	legacy?: LegacyAliveContext;
	/** tmux 是否可用；false → 保守跳过整个判定（不产生无主行）。 */
	available: boolean;
	/** 拍板单③：label → tmux 序号（list-windows window_index）；缺省 = 不渲染序号列。 */
	windowIndexByLabel?: WindowIndexByLabel;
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
	/** verdict=unknown（无从判定）的 running 行 label：渲染层保守计活窗区。 */
	unknownLabels: string[];
	/** 台账/投影来源 running 行被判无主（内存视图标 dead-inferred，不写盘）——
	 *  2026-11-11 拍板：e2e 造数/僵尸行不得计入活窗与页脚计数。 */
	deadInferred: number;
}

export const ORPHAN_REASON_DEFAULT =
	"无 tmux 窗口持有且会话近期无活动（快照残留，进程已消亡）";

export function emptyOwnershipSummary(available: boolean): OwnershipSummary {
	return { available, window: 0, fresh: 0, unknown: 0, orphaned: 0, deadInferred: 0, orphanLabels: [], windowLabels: [], unknownLabels: [] };
}

/**
 * 归属标注（纯函数，补录十九；2026-11-11 拍板扩域）：对所有 running 行逐行判定
 * 持有者——活窗计「活窗」的前提是窗口持有或快照活跃（2026-11-11 拍板：无主
 * 快照/僵尸/造数行不得计入活窗与页脚计数）。
 * - 快照来源行（snapshotOrigin 集合内）：verdict=none → 视为死亡（标 dead-inferred；
 *   快照文件本身由 GC 移 trash）——orphan-snapshot 留板状态已退役（机械对账拍板 C）；
 * - 台账/投影来源 running 行：verdict=none → 内存视图标 dead-inferred（不写盘，
 *   事件写侧零改动；持久消亡判定仍归 reconcile GC）——e2e 造数残留在此折出
 *   活窗计数（13d228a 时期实测页脚 活窗 213 病灶）；
 * - tmux 不可用/verdict=unknown → 保守维持 running；幂等：非 running 行不动，
 *   orphan 行窗口回来了恢复 running。
 */
export function annotateSnapshotRunning(
	records: TabRecord[],
	snapshotOriginLabels: Set<string>,
	ctx: OwnershipContext | undefined,
): { records: TabRecord[]; summary: OwnershipSummary } {
	const summary = emptyOwnershipSummary(ctx?.available ?? false);
	if (!ctx?.available) return { records, summary }; // 保守：无从判定不动任何行
	const out = records.map((r) => {
		if (r.status !== "running") return r;
		const snapshotOrigin = snapshotOriginLabels.has(r.label);
		const v = ownershipVerdict(r.label, ctx.windowIdByLabel, ctx.aliveWindowIds, ctx.legacy);
		if (v === "window") {
			summary.window++;
			summary.windowLabels.push(r.label);
			return r;
		}
		if (v === "fresh") {
			summary.fresh++;
			return r;
		}
		if (v === "unknown") {
			summary.unknown++;
			summary.unknownLabels.push(r.label);
			return r;
		}
		// verdict = none：无主 → 死亡（机械对账拍板 C：快照来源行与台账/投影行同归
		// dead-inferred——快照无窗即死，orphan-snapshot 留板状态退役；快照文件本身
		// 由 GC 移 trash。台账/投影行仍是内存视图口径，不写盘）。
		summary.deadInferred++;
		if (snapshotOrigin) {
			summary.orphaned++;
			summary.orphanLabels.push(r.label);
		}
		return { ...r, status: "dead-inferred" as TabStatus, orphanAt: new Date().toISOString(), orphanReason: snapshotOrigin ? ORPHAN_REASON_DEFAULT : "无窗口持有且快照无近期活动（渲染时归属判定，内存视图）" };
	});
	// 历史残留 orphan-snapshot 行（状态已退役）：有窗自愈回 running；无窗转 dead-inferred
	const healed = out.map((r) => {
		if (r.status !== "orphan-snapshot" || !ctx.available) return r;
		const v = ownershipVerdict(r.label, ctx.windowIdByLabel, ctx.aliveWindowIds, ctx.legacy);
		if (v !== "none") {
			const { orphanAt: _o, orphanReason: _r, ...rest } = r;
			return { ...rest, status: "running" as TabStatus };
		}
		return { ...r, status: "dead-inferred" as TabStatus };
	});
	return { records: healed, summary };
}

/** 一条待标记消亡的台账行：label + 该行的判定依据（进 deadReason）。 */
export interface DeadRow {
	label: string;
	reason: string;
}

/** 可被 GC 标记消亡的台账行：相位=running 且两条存活路径均不满足。 */
export function deadRowsInLedger(
	tabs: Record<string, TabRecord>,
	windowIdByLabel: WindowIdByLabel,
	aliveWindowIds: Set<string>,
	legacy?: LegacyAliveContext,
): DeadRow[] {
	const out: DeadRow[] = [];
	for (const [label, rec] of Object.entries(tabs)) {
		if (rec.status !== "running") continue; // 已回执/已自退/已关闭/已消亡：一律不动
		if (!isTabAliveByLabel(label, windowIdByLabel, aliveWindowIds, legacy)) {
			out.push({ label, reason: windowIdByLabel.has(label) ? DEAD_REASON_DEFAULT : LEGACY_DEAD_REASON });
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
export const SNAPSHOT_GC_REASON_WINDOW = "有主（tmux 窗口持有）";
export const SNAPSHOT_GC_REASON_FRESH = "有主（会话近期有活动）";
export const SNAPSHOT_GC_REASON_UNKNOWN = "无从判定（tmux 不可用/上下文缺失，保守不清理）";

/**
 * 无主快照 GC 规划（纯函数，补录二十）：对 ctl 快照文件逐个判定——
 * 与渲染时归属判定（annotateSnapshotRunning）同一 ownershipVerdict 口径：
 * - 台账有同名行 → 跳过（台账行归补录十六/十八 GC 管，两不越界；已回执/
 *   已自退/已关闭行天然不碰——本函数从不写台账文件）；
 * - verdict=window/fresh → 跳过（有主）；unknown → 跳过（保守）；
 * - verdict=none → 候选（可入 trash）。
 * 机械对账拍板 D（2026-11-24）：判据纯机械——无窗即候选；maxAgeMs 超龄
 * 判据退役（opts 形参兼容保留，不再消费）。ctx.available=false → 空规划。
 */
export function planSnapshotGc(
	files: SnapshotGcFile[],
	ledgerLabels: Set<string>,
	ctx: OwnershipContext,
	opts?: { maxAgeMs?: number; nowMs?: number },
): SnapshotGcPlan {
	void opts;
	const plan: SnapshotGcPlan = { candidates: [], skipped: [] };
	if (!ctx?.available) return plan; // 保守：无从判定不清理任何文件
	for (const f of files) {
		if (!f.label) {
			plan.skipped.push({ file: f.name, label: "?", reason: "快照缺 label 字段，跳过" });
			continue;
		}
		if (ledgerLabels.has(f.label)) {
			plan.skipped.push({ file: f.name, label: f.label, reason: SNAPSHOT_GC_REASON_LEDGER });
			continue;
		}
		const v = ownershipVerdict(f.label, ctx.windowIdByLabel, ctx.aliveWindowIds, ctx.legacy);
		if (v === "window") {
			plan.skipped.push({ file: f.name, label: f.label, reason: SNAPSHOT_GC_REASON_WINDOW });
			continue;
		}
		if (v === "fresh") {
			plan.skipped.push({ file: f.name, label: f.label, reason: SNAPSHOT_GC_REASON_FRESH });
			continue;
		}
		if (v === "unknown") {
			plan.skipped.push({ file: f.name, label: f.label, reason: SNAPSHOT_GC_REASON_UNKNOWN });
			continue;
		}
		// verdict=none：无主 → 候选（机械判据：无窗即候选，不再看超龄）
		plan.candidates.push({ file: f.name, label: f.label, reason: ORPHAN_REASON_DEFAULT });
	}
	return plan;
}

/**
 * 历史行会话新鲜度（纯判定）：快照条目（label + mtime + lastEventAt）中
 * 任一时间在 freshMs 阈值内 → 该 label 视为「会话近期有活动」。
 */
export function freshLabelsFromSnapshots(
	entries: { label?: string; mtimeMs?: number; lastEventAt?: string }[],
	freshMs: number,
	nowMs: number,
): Set<string> {
	const out = new Set<string>();
	for (const e of entries) {
		if (!e.label) continue;
		const mtime = Number(e.mtimeMs);
		if (Number.isFinite(mtime) && nowMs - mtime <= freshMs) {
			out.add(e.label);
			continue;
		}
		const at = Date.parse(e.lastEventAt ?? "");
		if (Number.isFinite(at) && nowMs - at <= freshMs) out.add(e.label);
	}
	return out;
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

/** 过期快照条目（缓存，不是记录）：mtime 早于 cutoff 的可删。纯判定。 */
export function staleSnapshotFiles(
	entries: { name: string; mtimeMs: number }[],
	cutoffMs: number,
	now: number,
): string[] {
	return entries
		.filter((e) => e.name.endsWith(".status.json") && Number.isFinite(e.mtimeMs) && now - e.mtimeMs > cutoffMs)
		.map((e) => e.name);
}
