/**
 * gc-snapshots — 无主快照 GC 的磁盘与 tmux 接线（补录二十）。
 *
 * 目标：被归属判定判为 none（无窗口持有且快照不新鲜）的 ctl 快照文件
 * （<sessionId>.status.json，缓存非记录）做清理。安全边界：
 * - 只动当前判定为 none 的快照；有主（窗口在/快照活跃）、无从判定
 *   （tmux 不可用 → 整轮跳过）与台账有同名行的 label 一律不碰（台账行归
 *   补录十六/十八 GC 管，两不越界；本模块从不写台账文件）；
 * - 删除前移入 trash（board/.trash/<时间戳>/ 保留原文件 + manifest.jsonl
 *   记录去向与时间），不直接 unlink——误删可恢复；
 * - 默认 dry-run 只规划不写盘；confirm=true 才搬文件。幂等：搬走的文件
 *   二次扫描不在，二次跑零变化。
 *
 * 入口：/tab-board --gc-snapshots [--confirm]（与 --prune-legacy 同风格）；
 * 自动档（默认开，PI_PPS_SNAPSHOT_GC_AUTO=0 关）：board ticker 每拍跑即对账
 * （1h 节流）。机械对账拍板 D（2026-11-24）：判据纯机械——无窗即候选，
 * maxAgeMs 超龄判据退役（PI_PPS_SNAPSHOT_GC_MAX_AGE_MIN 不再读取）。
 */

import { existsSync, mkdirSync, appendFileSync, readFileSync, readdirSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";
import { STATE_ROOT, STATE_ROOT_ENV_VAR, ctlDir } from "../domain/snapshot.ts";
import { registryPath, openRegistry } from "../domain/registry.ts";
import { parseListWindows, LIST_FORMAT } from "./tabs.ts";
import { adapter } from "./tmux-adapter.ts";
import { buildOwnershipModel } from "../domain/window-ownership.ts";
import {
	freshSessionsFromSnapshots,
	planSnapshotGc,
	resolveLegacyFreshMs,
	type FreshContext,
	type OwnershipContext,
	type SnapshotGcCandidate,
	type SnapshotGcFile,
	type SnapshotGcSkip,
} from "../domain/reconcile-core.ts";
import { rowSessionIdOf } from "../domain/window-ownership.ts";

/** 自动档开关 env：设 0/false 才关闭（机械对账拍板 D：默认开，ticker 每拍跑即对账）。 */
export const SNAPSHOT_GC_AUTO_ENV_VAR = "PI_PPS_SNAPSHOT_GC_AUTO";

/** 台账目录覆盖（与 board.ts BOARD_DIR_ENV_VAR 同值；避免环 import 在此复述）。 */
const BOARD_DIR_OVERRIDE = "PI_TAB_ORCHESTRA_BOARD_DIR";

function boardDir(): string {
	return process.env[BOARD_DIR_OVERRIDE] || join(STATE_ROOT, "board");
}

function ctlDirNow(): string {
	return ctlDir(process.env[STATE_ROOT_ENV_VAR]?.trim() || STATE_ROOT);
}

export interface GcSnapshotsResult {
	/** 将清理（dry-run）或已清理（confirm）的快照文件。 */
	candidates: SnapshotGcCandidate[];
	/** 跳过的文件及理由。 */
	skipped: SnapshotGcSkip[];
	/** 本轮是否实际搬盘。 */
	written: boolean;
	/** trash 落位目录（confirm 且有候选时才有）。 */
	trashDir?: string;
	/** tmux 不可用等原因整轮跳过（未做任何读写）。 */
	skippedRound?: string;
}

/**
 * 扫台账目录全部 <sessionId>.json，收集出现过的 label 集合（任何相位）。
 * 出现在任何台账的 label 一律不进 GC 候选——台账行归补录十六/十八管。
 */
function ledgerSessionsIn(dir: string): Set<string> {
	const out = new Set<string>();
	if (!existsSync(dir)) return out;
	for (const name of readdirSync(dir)) {
		if (!name.endsWith(".json") || name.startsWith(".")) continue;
		try {
			const parsed = JSON.parse(readFileSync(join(dir, name), "utf8")) as { tabs?: Record<string, unknown> };
			const tabs = parsed?.tabs && typeof parsed.tabs === "object" ? parsed.tabs : null;
			if (tabs)
				for (const rec of Object.values(tabs))
					if (rec && typeof rec === "object") {
						const sid = rowSessionIdOf(rec as { sessionId?: string; sessionFile?: string });
						if (sid) out.add(sid);
					}
		} catch {
			/* bad ledger file: skip */
		}
	}
	return out;
}

/** 扫 ctl 目录快照文件（label + mtime + lastEventAt），坏文件/竞态跳过。 */
function scanSnapshotFiles(): SnapshotGcFile[] {
	const ctl = ctlDirNow();
	const out: SnapshotGcFile[] = [];
	if (!existsSync(ctl)) return out;
	for (const name of readdirSync(ctl)) {
		if (!name.endsWith(".status.json")) continue;
		try {
			const path = join(ctl, name);
			const st = statSync(path);
			// Judgment key = sessionId (file name IS the sessionId); label is display-only.
			const sessionId = name.slice(0, -".status.json".length);
			let label: string | undefined;
			let lastEventAt: string | undefined;
			try {
				const parsed = JSON.parse(readFileSync(path, "utf8")) as { label?: unknown; lastEventAt?: unknown };
				if (typeof parsed?.label === "string") label = parsed.label;
				if (typeof parsed?.lastEventAt === "string") lastEventAt = parsed.lastEventAt;
			} catch {
				/* corrupt snapshot: mtime only */
			}
			out.push({ name, sessionId, label, lastEventAt, mtimeMs: st.mtimeMs });
		} catch {
			/* race delete: skip */
		}
	}
	return out;
}

/** trash 目录名：时间戳（目录即时间记录），如 2026-11-09T02-00-00-000Z。 */
function trashStamp(now = new Date()): string {
	return now.toISOString().replace(/:/g, "-");
}

/**
 * 一轮无主快照 GC。任何一步失败都不抛（GC 是辅助面，失败不影响看板）。
 * 机械对账拍板 D：判据纯机械（无窗即候选）；maxAgeMs 形参退役（兼容保留，忽略）。
 */
export async function gcOrphanSnapshots(opts?: {
	confirm?: boolean;
	boardDir?: string;
	registryFile?: string;
	/** 测试注入：跳过 tmux，直接给定存活 windowId 集合。 */
	aliveWindowIds?: Set<string>;
	/** 测试注入：第二判定路径上下文（快照新鲜 sessionId 集）。 */
	fresh?: FreshContext;
	/** 退役形参（兼容保留；不再消费——超龄判据已随机械对账拍板 D 退役）。 */
	maxAgeMs?: number;
	/** 测试注入：覆盖 now（trash 时间戳）。 */
	now?: Date;
	log?: (msg: string) => void;
}): Promise<GcSnapshotsResult> {
	const log = opts?.log ?? (() => {});
	const files = scanSnapshotFiles();
	const freshMs = resolveLegacyFreshMs();
	const nowMs = opts?.now?.getTime() ?? Date.now();
	// ① 存活集合：tmux 失败 → 整轮跳过（与台账 GC 同口径，绝不误杀）。
	// 归属模型单一装配器（2026-11-24 重构单）：存活三件套一次装配，不再手拼。
	let aliveWindowIds = opts?.aliveWindowIds;
	let fresh = opts?.fresh;
	if (!aliveWindowIds) {
		const r = await adapter().listWindowsRaw();
		if (r.code !== 0) {
			return { candidates: [], skipped: [], written: false, skippedRound: "tmux list-windows failed" };
		}
		const m = buildOwnershipModel({ windows: parseListWindows(r.stdout), registryRows: [], freshSessions: freshSessionsFromSnapshots(files, freshMs, nowMs) });
		aliveWindowIds = m.aliveWindowIds;
		if (!fresh) fresh = m.fresh;
	}
	if (!fresh) {
		fresh = { freshSessions: freshSessionsFromSnapshots(files, freshMs, nowMs) };
	}
	// ③ sessionId→windowId 映射：registry（判定键 = sessionId）
	const reg = openRegistry(opts?.registryFile ?? registryPath()).load();
	const windowIdBySessionId = new Map(
		reg.flatMap((t): [string, string][] => {
			const sid = rowSessionIdOf(t);
			return sid && t.windowId ? [[sid, t.windowId]] : [];
		}),
	);
	// ④ 归属判定上下文 + 台账 sessionId 集 + 纯规划
	const ctx: OwnershipContext = { windowIdBySessionId, aliveWindowIds, fresh, available: true };
	const bdir = opts?.boardDir ?? boardDir();
	const plan = planSnapshotGc(files, ledgerSessionsIn(bdir), ctx);
	const result: GcSnapshotsResult = { candidates: plan.candidates, skipped: plan.skipped, written: false };
	if (!opts?.confirm || plan.candidates.length === 0) return result;
	// ⑤ confirm：搬入 trash（board/.trash/<时间戳>/），manifest 记录去向
	const stamp = trashStamp(opts?.now);
	const trashDir = join(bdir, ".trash", stamp);
	mkdirSync(trashDir, { recursive: true });
	const ctl = ctlDirNow();
	const at = (opts?.now ?? new Date()).toISOString();
	for (const c of plan.candidates) {
		try {
			const from = join(ctl, c.file);
			const to = join(trashDir, c.file);
			renameSync(from, to);
			appendFileSync(join(trashDir, "manifest.jsonl"), `${JSON.stringify({ file: c.file, label: c.label, from, to, reason: c.reason, at })}\n`);
			result.written = true;
			log(`gc-snapshots: moved orphan snapshot ${c.file} (label=${c.label}) -> ${to}`);
		} catch (err) {
			log(`gc-snapshots: move failed ${c.file}: ${err instanceof Error ? err.message : String(err)}`);
		}
	}
	if (result.written) result.trashDir = trashDir;
	return result;
}

/* ------------------------------------------------------------------ */
/* 自动档（默认关）：ticker 周期触发，模块级 1h 节流                      */
/* ------------------------------------------------------------------ */

let lastAutoGcAt = 0;
const AUTO_GC_THROTTLE_MS = 60 * 60 * 1000;

/**
 * 自动档开关（机械对账拍板 D：默认开；env 设 0/false 才关）。ticker 每拍跑即对账，
 * 判据纯机械（无窗即候选）——时间维度全面退役。
 */
export function snapshotGcAutoEnabled(env: Record<string, string | undefined> = process.env): boolean {
	const flag = env[SNAPSHOT_GC_AUTO_ENV_VAR];
	return !(flag === "0" || flag === "false");
}

/**
 * 自动档入口：board ticker 每 tick 调用；env 关闭 → 零开销直接返回；
 * 开启时模块级 1h 节流，confirm fire-and-forget（机械对账拍板 D：默认开，
 * ticker 每拍跑即对账；判据纯机械无窗即候选）。
 */
export function maybeAutoGcSnapshots(log?: (msg: string) => void): void {
	if (!snapshotGcAutoEnabled()) return;
	if (Date.now() - lastAutoGcAt < AUTO_GC_THROTTLE_MS) return;
	lastAutoGcAt = Date.now();
	gcOrphanSnapshots({ confirm: true, log })
		.then((res) => {
			if (res.skippedRound) log?.(`snapshot-gc auto skipped: ${res.skippedRound}`);
			else if (res.candidates.length > 0) log?.(`snapshot-gc auto: moved ${res.candidates.length} orphan snapshot file(s) to ${res.trashDir}`);
		})
		.catch((err) => log?.(`snapshot-gc auto failed: ${err instanceof Error ? err.message : String(err)}`));
}
