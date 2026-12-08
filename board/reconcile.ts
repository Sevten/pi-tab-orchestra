/**
 * reconcile — 台账对账 GC 的磁盘与 tmux 接线（补录十六）。
 *
 * 触发 = ①看板渲染 ②session_start（fire-and-forget，无周期 tick）：
 * - 读 tmux list-windows 的存活 windowId 集合（tmux 调用失败/不可用 → 本轮
 *   跳过：绝不把「看不见」当成「消亡」）；
 * - registry（tabs.json）供 label→windowId 映射；
 * - 扫台账目录全部 <sessionId>.json，相位=running 且窗口消亡的行 →
 *   「已消亡(推断)」+ 时间 + 理由（行保留，只就地改写该行所属文件）；
 * - 顺带清理派生缓存：过期快照文件（ctl/*.status.json，缓存非记录）可删；
 *   真实记录（台账、registry、events）一律不删。
 */

import { existsSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { registryPath, openRegistry } from "../domain/registry.ts";
import { parseListWindows, LIST_FORMAT } from "../infra/tabs.ts";
import { listWindowsViaAdapter, renameViaAdapter } from "../infra/tmux-adapter.ts";
import { physicalKeyOf, rowByPhysicalKey, type RegistryRowPhysicalKey } from "../domain/registry.ts";
import { windowKeyOf } from "../core/tab-env.ts";
import { buildOwnershipModel, rowSessionIdOf } from "../domain/window-ownership.ts";
import { STATE_ROOT, STATE_ROOT_ENV_VAR, ctlDir } from "../domain/snapshot.ts";
import { emitEvent } from "../core/events.ts"; // BOARD-EVENTS-UNIFY P1：事件日志双写
import {
	applyDeadRows,
	deadRowsInLedger,
	freshSessionsFromSnapshots,
	resolveLegacyFreshMs,
	staleSnapshotFiles,
	isSessionAlive,
	DEAD_REASON_DEFAULT,
	LEGACY_DEAD_REASON,
	type DeadRow,
	type FreshContext,
	type WindowIdBySessionId,
} from "../domain/reconcile-core.ts";
import {
	applyWindowNameRefresh,
	computeWindowNameRefreshPlan,
	type WindowRenameDeps,
} from "../domain/window-name-refresher.ts";

/** 快照缓存 TTL（毫秒）：env 可覆盖，默认 24h。快照是缓存不是记录。 */
export const SNAPSHOT_TTL_ENV_VAR = "PI_PPS_SNAPSHOT_TTL_MS";
export const DEFAULT_SNAPSHOT_TTL_MS = 24 * 3600 * 1000;

/** 台账目录覆盖（与 board.ts BOARD_DIR_ENV_VAR 同值；避免环 import 在此复述）。 */
const BOARD_DIR_OVERRIDE = "PI_TAB_ORCHESTRA_BOARD_DIR";

function boardDir(): string {
	return process.env[BOARD_DIR_OVERRIDE] || join(STATE_ROOT, "board");
}

function snapshotTtlMs(): number {
	const n = Number(process.env[SNAPSHOT_TTL_ENV_VAR]);
	return Number.isFinite(n) && n > 0 ? n : DEFAULT_SNAPSHOT_TTL_MS;
}

export interface ReconcileResult {
	/** 本轮标记为「已消亡(推断)」的 label（跨全部台账文件去重）。 */
	marked: string[];
	/** 删除的过期快照缓存文件名。 */
	prunedSnapshots: string[];
	/** tmux 不可用等原因导致的跳过（未做任何写）。 */
	skipped?: string;
	/** 裸窗名补刷（2026-11-24 序号化三件套①）：实际 rename 成功数；失败明细。 */
	renamedWindows?: number;
	renameFailedWindows?: { windowId: RegistryRowPhysicalKey; name: string }[];
}

/**
 * 一轮对账。任何一步失败都不抛（GC 是辅助面，失败不影响看板/watchdog）。
 */
export async function reconcileLedgers(opts?: {
	boardDir?: string;
	registryFile?: string;
	/** 测试注入：跳过 tmux，直接给定存活 windowId 集合。 */
	aliveWindowIds?: Set<string>;
	/** 测试注入：无映射行第二判定路径上下文（快照新鲜 sessionId 集）。 */
	fresh?: FreshContext;
	/** 测试注入：tmux 全窗清单（裸窗名补刷用；含 name/index）。缺省 = tmux 现扫。 */
	windows?: import("../core/tab-env.ts").WindowInfo[];
	/** Test-injected rename executor (bare-name refresh). expected = the
	 *  plan-time current name (read-compare-write). Default = adapter R-C-W. */
	/** tmux rename-window executor (physical key; the ONE write path is the adapter). */
	renameWindow?: (tmuxWindowId: string, name: string, expected?: string) => Promise<boolean> | boolean;
	log?: (msg: string) => void;
}): Promise<ReconcileResult> {
	const log = opts?.log ?? (() => {});
	// ① 存活集合：tmux list-windows -a。失败 → 整轮跳过（不误杀）。
	// 同一次输出顺带取窗口名集合（补录十八：无 windowId 历史行第二判定路径），
	// 会话新鲜度来自 ctl 快照扫描；测试注入 aliveWindowIds 时 legacy 由测试自供。
	let aliveWindowIds = opts?.aliveWindowIds;
	let fresh: FreshContext | undefined = opts?.fresh;
	// 裸窗名补刷取材：正常路径复用本轮 list-windows 输出（同一次调用）；测试注入
	// aliveWindowIds 时仅当 opts.windows 显式注入才补刷（避免测试碰真实 tmux）。
	let winsForRefresh: import("../core/tab-env.ts").WindowInfo[] | undefined = opts?.windows;
	if (!aliveWindowIds) {
		const r = await listWindowsViaAdapter();
		if (r.code !== 0) {
			return { marked: [], prunedSnapshots: [], skipped: "tmux list-windows failed" };
		}
		winsForRefresh = parseListWindows(r.stdout);
		// 归属模型单一装配器（2026-11-24 重构单）：存活三件套一次装配，不再手拼。
		const m = buildOwnershipModel({ windows: winsForRefresh, registryRows: [], freshSessions: snapshotFreshSessions() });
		aliveWindowIds = m.aliveWindowIds;
		if (!fresh) fresh = m.fresh;
	}
	// ② label→windowId 映射：registry（含已消亡行——映射以 windowId 为准）
	const reg = openRegistry(opts?.registryFile ?? registryPath()).load();
	// tab-id 单·存量收编回归修复（2026-12-01 实证）：老行（reload 前在册）无 tabId =
	// 「惰性待发」，但惰性发号只在 registry 写路径触发——纯渲染 tick 永不触碰 →
	// formatWindowName 回退无前缀形态 → 补刷判据「现名 === 重算值」恒差一个寻址段，
	// 每轮产出目标仍非 T 形态（老窗名已与之相等）→ 零任务，老窗窗名/序号列永不
	// 收编 T 形态。修法：补刷规划前对「tmux 在场 ∧ 无 tabId」的行做一次同源惰性
	// 发号（registry.patch 同一锁内路径，幂等；已带号行零动作），此后重算目标即
	// T 形态，首轮 rename 收编，次轮幂等。
	try {
		for (const t of reg) {
			if (t.releasedAt) continue;
			if (typeof t.tabId === "string" && /^T\d+$/.test(t.tabId)) continue;
			// Row-in-facts check and patch routing via Layer-1 controlled exits
			// (gate 2 scan 3).
			if (!winsForRefresh?.some((w) => windowKeyOf(w) === physicalKeyOf(t))) continue;
			openRegistry(opts?.registryFile ?? registryPath()).patch(physicalKeyOf(t) ?? "", {});
		}
		// patch 可能产生了新号 → 重读（本轮补刷目标名/序号列映射取新值）
		reg.length = 0;
		reg.push(...openRegistry(opts?.registryFile ?? registryPath()).load());
	} catch (err) {
		log(`reconcile: tabId lazy issuance failed (显示层不阻断): ${err instanceof Error ? err.message : String(err)}`);
	}
	// sessionId → physical key（判定键 = sessionId；identity-key-closure 单）。
	const windowIdBySessionId: WindowIdBySessionId = new Map(
		reg.flatMap((t): [string, string][] => {
			const sid = rowSessionIdOf(t);
			const key = physicalKeyOf(t) ?? "";
			return sid && key ? [[sid, key]] : [];
		}),
	);

	const marked: string[] = [];
	// 裸窗名补刷（2026-11-24 序号化三件套①）：registry 有行窗的窗名缺 `N·` 序号
	// 前缀（手动重开后退化/序号漂移）→ recalcWindowName 同源重算并 rename（幂等；
	// 上限 = registry 行数 ×2；失败不抛——窗名是显示层）。取材复用本轮 list-windows
	// 输出（winsForRefresh）；测试注入 aliveWindowIds 时仅当 opts.windows 显式注入
	// 才补刷（避免测试碰真实 tmux）。
	let renamedWindows: number | undefined;
	let renameFailedWindows: { windowId: RegistryRowPhysicalKey; name: string }[] | undefined;
	try {
		const wins = winsForRefresh;
		if (wins && wins.length > 0 && reg.length > 0) {
			const plan = computeWindowNameRefreshPlan(reg, wins);
			const deps: WindowRenameDeps = {
				rename: async (tmuxWindowId, name, expected) => {
					if (opts?.renameWindow) return opts.renameWindow(tmuxWindowId, name, expected);
					const rr = await renameViaAdapter(tmuxWindowId, name, expected);
					return rr.ok;
				},
			};
			const rep = await applyWindowNameRefresh(deps, plan);
			renamedWindows = rep.renamed;
			renameFailedWindows = rep.failed.map((f) => ({ windowId: f.tmuxWindowId, name: f.name }));
			if (rep.renamed > 0 || rep.failed.length > 0) {
				log(`reconcile: window-name refresh renamed=${rep.renamed} failed=${rep.failed.length}`);
			}
		}
	} catch (err) {
		log(`reconcile: window-name refresh failed: ${err instanceof Error ? err.message : String(err)}`);
	}
	const dir = opts?.boardDir ?? boardDir();
	if (existsSync(dir)) {
		const now = new Date().toISOString();
		for (const name of readdirSync(dir)) {
			if (!name.endsWith(".json")) continue;
			const path = join(dir, name);
			try {
				const parsed = JSON.parse(readFileSync(path, "utf8")) as { v?: number; updatedAt?: string; tabs?: Record<string, never> };
				const tabs = parsed?.tabs && typeof parsed.tabs === "object" ? parsed.tabs : null;
				if (!tabs) continue;
				const dead = deadRowsInLedger(tabs as never, windowIdBySessionId, aliveWindowIds, fresh);
				if (dead.length === 0) continue;
				const next = applyDeadRows(tabs as never, dead, now);
				writeFileSync(path, JSON.stringify({ ...parsed, tabs: next }, null, "\t"));
				for (const label of dead.map((d) => d.label)) if (!marked.includes(label)) marked.push(label);
				log(`reconcile: marked dead-inferred ${dead.map((d) => d.label).join(", ")} in ${name}`);
				// 事件日志双写（BOARD-EVENTS-UNIFY P1）：reconcile 推断（窗口不存在等，含证据）
				for (const d of dead) {
					emitEvent({
						type: "reconcile",
						tab: d.label,
						inferredPhase: "dead",
						reason: d.reason,
						by: "reconcile",
					});
				}
			} catch (err) {
				log(`reconcile: skip ${name}: ${err instanceof Error ? err.message : String(err)}`);
			}
		}
	}
	// ③ 派生缓存清理：过期快照文件可删（真实记录一律保留）
	const prunedSnapshots: string[] = [];
	// 快照缓存目录：env 每次调用时解析（测试动态设 env 时 STATE_ROOT 常量已冻结）
	const ctl = ctlDir(process.env[STATE_ROOT_ENV_VAR]?.trim() || STATE_ROOT);
	try {
		if (existsSync(ctl)) {
			const cutoff = snapshotTtlMs();
			const nowMs = Date.now();
			const entries = readdirSync(ctl).map((name) => {
				let mtimeMs = NaN;
				try {
					mtimeMs = statSync(join(ctl, name)).mtimeMs;
				} catch {
					/* 竞态删除：跳过 */
				}
				return { name, mtimeMs };
			});
			for (const name of staleSnapshotFiles(entries, cutoff, nowMs)) {
				try {
					unlinkSync(join(ctl, name));
					prunedSnapshots.push(name);
				} catch {
					/* 竞态：忽略 */
				}
			}
		}
	} catch (err) {
		log(`reconcile: snapshot prune failed: ${err instanceof Error ? err.message : String(err)}`);
	}
	return { marked, prunedSnapshots, renamedWindows, ...(renameFailedWindows ? { renameFailedWindows } : {}) };
}

/**
 * 会话新鲜度扫描（补录十八沿革；identity-key-closure 单键化）：扫 ctl 快照文件
 * （缓存非记录），mtime 或 lastEventAt 在阈值内 → sessionId 视为「会话近期有
 * 活动」（快照文件名即 sessionId，机械事实）。tmux/文件异常返回空集（判定保守
 * 存活，不误杀）。
 */
export function snapshotFreshSessions(): Set<string> {
	const ctl = ctlDir(process.env[STATE_ROOT_ENV_VAR]?.trim() || STATE_ROOT);
	try {
		if (!existsSync(ctl)) return new Set();
		const freshMs = resolveLegacyFreshMs();
		const nowMs = Date.now();
		const entries: { sessionId?: string; mtimeMs?: number; lastEventAt?: string }[] = [];
		for (const name of readdirSync(ctl)) {
			if (!name.endsWith(".status.json")) continue;
			try {
				const st = statSync(join(ctl, name));
				// 快照文件名 = <sessionId>.status.json（identity-key-closure 单：机械事实）
				const sid = name.slice(0, -".status.json".length);
				let lastEventAt: string | undefined;
				try {
					const parsed = JSON.parse(readFileSync(join(ctl, name), "utf8")) as { lastEventAt?: unknown };
					if (typeof parsed?.lastEventAt === "string") lastEventAt = parsed.lastEventAt;
				} catch {
					/* 坏快照：只用 mtime */
				}
				entries.push({ sessionId: sid, mtimeMs: st.mtimeMs, lastEventAt });
			} catch {
				/* 竞态删除：跳过 */
			}
		}
		return freshSessionsFromSnapshots(entries, freshMs, nowMs);
	} catch {
		return new Set();
	}
}

/* ------------------------------------------------------------------ */
/* 一次性收敛命令（补录十八）：/tab-board --prune-legacy                */
/* ------------------------------------------------------------------ */

export interface PruneLegacyPlanRow {
	label: string;
	/** 台账文件名（origin 会话 id.json）。 */
	file: string;
	reason: string;
}

export interface PruneLegacyResult {
	/** 将被（或已被）标记 dead-inferred 的行。 */
	planned: PruneLegacyPlanRow[];
	/** 跳过的 running 行（判定为存活）及理由。 */
	skipped: PruneLegacyPlanRow[];
	/** 本轮是否实际写盘。 */
	written: boolean;
	/** tmux 不可用等原因整轮跳过（未做任何读写）。 */
	skippedRound?: string;
}

/**
 * 一次性收敛存量遗留行：与周期 GC 同一判定（两条存活路径共享），把无
 * windowId、label 不在 tmux 窗口名、会话也无近期活动的 running 行标
 * dead-inferred。默认 dry-run（只算不写）；confirm=true 才写盘。幂等：
 * 已是 dead-inferred/已回执/已自退/已关闭 的行不在 planned 中，二次跑零变化。
 */
export async function pruneLegacyLedgers(opts?: {
	boardDir?: string;
	registryFile?: string;
	confirm?: boolean;
	/** 测试注入：跳过 tmux，直接给定存活 windowId 集合与新鲜 sessionId 集。 */
	aliveWindowIds?: Set<string>;
	fresh?: FreshContext;
	log?: (msg: string) => void;
}): Promise<PruneLegacyResult> {
	const log = opts?.log ?? (() => {});
	// ① 存活集合：tmux 失败 → 整轮跳过，绝不批量误杀（与周期 GC 同口径）；
	// 同一次输出顺带取窗口名集合（补录十八第二判定路径）。
	let aliveWindowIds = opts?.aliveWindowIds;
	let fresh: FreshContext | undefined = opts?.fresh;
	if (!aliveWindowIds) {
		const r = await listWindowsViaAdapter();
		if (r.code !== 0) {
			return { planned: [], skipped: [], written: false, skippedRound: "tmux list-windows failed" };
		}
		// 归属模型单一装配器（2026-11-24 重构单）：存活三件套一次装配，不再手拼。
		const m = buildOwnershipModel({ windows: parseListWindows(r.stdout), registryRows: [], freshSessions: snapshotFreshSessions() });
		aliveWindowIds = m.aliveWindowIds;
		if (!fresh) fresh = m.fresh;
	}
	// ② sessionId→windowId 映射：registry（判定键 = sessionId；identity-key-closure 单）
	const reg = openRegistry(opts?.registryFile ?? registryPath()).load();
	const windowIdBySessionId: WindowIdBySessionId = new Map(
		reg.flatMap((t): [string, string][] => {
			const sid = rowSessionIdOf(t);
			const key = physicalKeyOf(t) ?? "";
			return sid && key ? [[sid, key]] : [];
		}),
	);

	const result: PruneLegacyResult = { planned: [], skipped: [], written: false };
	const dir = opts?.boardDir ?? boardDir();
	if (!existsSync(dir)) return result;
	const now = new Date().toISOString();
	for (const name of readdirSync(dir)) {
		if (!name.endsWith(".json")) continue;
		const path = join(dir, name);
		try {
			const parsed = JSON.parse(readFileSync(path, "utf8")) as { tabs?: Record<string, never> };
			const tabs = parsed?.tabs && typeof parsed.tabs === "object" ? parsed.tabs : null;
			if (!tabs) continue;
			const dead: DeadRow[] = [];
			for (const [label, rec] of Object.entries(tabs as never)) {
				const r = rec as { status?: string };
				if (r.status !== "running") continue; // 非在跑：不在收敛范围（不改写已回执/已自退/已关闭）
				const sid = rowSessionIdOf(rec as { sessionId?: string; sessionFile?: string });
				if (isSessionAlive(sid, windowIdBySessionId, aliveWindowIds, fresh)) {
					result.skipped.push({ label, file: name, reason: "判定存活（窗口持有或会话近期有活动）" });
				} else {
					dead.push({ label, reason: sid && windowIdBySessionId.has(sid) ? DEAD_REASON_DEFAULT : LEGACY_DEAD_REASON });
				}
			}
			if (dead.length === 0) continue;
			for (const d of dead) result.planned.push({ label: d.label, file: name, reason: d.reason });
			if (opts?.confirm) {
				const next = applyDeadRows(tabs, dead, now);
				writeFileSync(path, JSON.stringify({ ...parsed, tabs: next }, null, "\t"));
				result.written = true;
				log(`prune-legacy: marked dead-inferred ${dead.map((d) => d.label).join(", ")} in ${name}`);
			}
		} catch (err) {
			log(`prune-legacy: skip ${name}: ${err instanceof Error ? err.message : String(err)}`);
		}
	}
	return result;
}

/** fire-and-forget 包装：渲染/session_start 触发点用，失败只打日志。 */
export function reconcileLedgersFireAndForget(log?: (msg: string) => void, boardDir?: string): void {
	// boardDir 在调用点同步捕获：fire-and-forget 跨 await，env 可能已被并发
	// 改写（实测踩坑：看板命令触发 GC，await tmux 期间 env 改写 BOARD_DIR，
	// GC 落盘到别的台账目录）。
	reconcileLedgers({ log, ...(boardDir ? { boardDir } : {}) })
		.then((res) => {
			if (res.skipped) log?.(`reconcile skipped: ${res.skipped}`);
			else if (res.marked.length > 0 || res.prunedSnapshots.length > 0)
				log?.(`reconcile: ${res.marked.length} row(s) dead-inferred, ${res.prunedSnapshots.length} snapshot cache file(s) pruned`);
		})
		.catch((err) => log?.(`reconcile failed: ${err instanceof Error ? err.message : String(err)}`));
}
