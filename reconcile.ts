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
import { registryPath, openRegistry } from "./ownership.ts";
import { execTmux, parseListWindows, LIST_FORMAT } from "./tabs.ts";
import { STATE_ROOT, STATE_ROOT_ENV_VAR, ctlDir } from "./snapshot.ts";
import {
	applyDeadRows,
	deadRowsInLedger,
	staleSnapshotFiles,
	type WindowIdByLabel,
} from "./reconcile-core.ts";

/** 快照缓存 TTL（毫秒）：env 可覆盖，默认 24h。快照是缓存不是记录。 */
export const SNAPSHOT_TTL_ENV_VAR = "PI_PPS_SNAPSHOT_TTL_MS";
export const DEFAULT_SNAPSHOT_TTL_MS = 24 * 3600 * 1000;

/** 台账目录覆盖（与 board.ts BOARD_DIR_ENV_VAR 同值；避免环 import 在此复述）。 */
const BOARD_DIR_OVERRIDE = "PI_PROJECT_SWITCHER_BOARD_DIR";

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
}

/**
 * 一轮对账。任何一步失败都不抛（GC 是辅助面，失败不影响看板/watchdog）。
 */
export async function reconcileLedgers(opts?: {
	boardDir?: string;
	registryFile?: string;
	/** 测试注入：跳过 tmux，直接给定存活 windowId 集合。 */
	aliveWindowIds?: Set<string>;
	log?: (msg: string) => void;
}): Promise<ReconcileResult> {
	const log = opts?.log ?? (() => {});
	// ① 存活集合：tmux list-windows -a。失败 → 整轮跳过（不误杀）。
	const aliveWindowIds = opts?.aliveWindowIds ?? await (async () => {
		const r = await execTmux(["list-windows", "-a", "-F", LIST_FORMAT]);
		if (r.code !== 0) return null;
		return new Set(parseListWindows(r.stdout).filter((w) => !w.dead).map((w) => w.windowId));
	})();
	if (!aliveWindowIds) {
		return { marked: [], prunedSnapshots: [], skipped: "tmux list-windows failed" };
	}
	// ② label→windowId 映射：registry（含已消亡行——映射以 windowId 为准）
	const reg = openRegistry(opts?.registryFile ?? registryPath()).load();
	const windowIdByLabel: WindowIdByLabel = new Map(reg.map((t) => [t.label, t.windowId]));

	const marked: string[] = [];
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
				const dead = deadRowsInLedger(tabs as never, windowIdByLabel, aliveWindowIds);
				if (dead.length === 0) continue;
				const next = applyDeadRows(tabs as never, dead, now);
				writeFileSync(path, JSON.stringify({ ...parsed, tabs: next }, null, "\t"));
				for (const label of dead) if (!marked.includes(label)) marked.push(label);
				log(`reconcile: marked dead-inferred ${dead.join(", ")} in ${name}`);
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
	return { marked, prunedSnapshots };
}

/** fire-and-forget 包装：渲染/session_start 触发点用，失败只打日志。 */
export function reconcileLedgersFireAndForget(log?: (msg: string) => void): void {
	reconcileLedgers({ log })
		.then((res) => {
			if (res.skipped) log?.(`reconcile skipped: ${res.skipped}`);
			else if (res.marked.length > 0 || res.prunedSnapshots.length > 0)
				log?.(`reconcile: ${res.marked.length} row(s) dead-inferred, ${res.prunedSnapshots.length} snapshot cache file(s) pruned`);
		})
		.catch((err) => log?.(`reconcile failed: ${err instanceof Error ? err.message : String(err)}`));
}
