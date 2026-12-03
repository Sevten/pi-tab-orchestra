/**
 * steward-read-quota — steward跨项目 read 配额（2026-11-20 用户拍板）。
 *
 * 背景：早先给 steward 加 M1 豁免后（见 docs/DESIGN-final 对应拍板）用户复核拍板 M1 豁免过宽（steward 可直接改
 * 他项目文件 = 绕过管家实施），收窄为：M1 处 steward 的 write/edit/bash/powershell
 * 恢复拦截（与其他会话一致）；`read` 走**配额放行**——保留轻量查看他项目回答用户的
 * 能力，超配额后拒 + 引导（route 召集该项目管家或由管家代查）。
 *
 * 口径：
 * - 配额只对**跨项目** read 消耗（本会话项目 / registry 清单外路径不计数）；
 * - 计数器会话级持久化：`STATE_ROOT/steward-read-quota.json`，按 sessionId 键
 *   （violation-state 同款模式：零依赖 json、跨回合存活、坏文件不阻塞——解析
 *   失败按零计数处理）；
 * - 配额 env `PI_PPS_STEWARD_READ_QUOTA`，默认 3；**0 = 不限制**（0 通常表
 *   禁用 → 视为关掉配额即全放行；负数/非法值回退默认 3）；
 * - 达限反馈是**信息层**：首次达限 notifyQuiet 提示一次（状态记 hinted），拒
 *   绝文案走 tool_call block reason——绝不触碰 watchdog 五信号。
 *
 * 红线：新状态文件，不碰既有 tabs.json，格式向后兼容（老文件无字段按零处理）。
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { assertNotProductionStateRoot } from "../core/test-guard.ts";
import { STEWARD_HOME_PROJECT, sameProject, guardEnabled } from "./convocation.ts";

/** 默认配额（拍板：前 3 次放行）。 */
export const STEWARD_READ_QUOTA_DEFAULT = 3;

export const STEWARD_READ_QUOTA_ENV = "PI_PPS_STEWARD_READ_QUOTA";

/** 配额解析：0 = 不限制（Infinity）；非法/负数回退默认 3。 */
export function stewardReadQuota(
	env: Record<string, string | undefined> = process.env,
): number {
	const raw = (env[STEWARD_READ_QUOTA_ENV] ?? "").trim();
	if (raw === "") return STEWARD_READ_QUOTA_DEFAULT;
	const n = Number(raw);
	if (!Number.isFinite(n) || n < 0) return STEWARD_READ_QUOTA_DEFAULT;
	if (n === 0) return Number.POSITIVE_INFINITY;
	return Math.floor(n);
}

/* ----------------------------- 持久化状态 ----------------------------- */

export interface StewardReadQuotaState {
	/** 会话 id → 已放行的跨项目 read 计数与首次达限提示标记。 */
	sessions: Record<string, { count: number; hinted?: boolean }>;
}

export function emptyReadQuotaState(): StewardReadQuotaState {
	return { sessions: {} };
}

const nonNegInt = (v: unknown): number | null =>
	typeof v === "number" && Number.isSafeInteger(v) && v >= 0 ? v : null;

/** 解析状态文件（纯函数）。任何非法形态 → 零计数，绝不抛错阻塞调用。 */
export function parseReadQuotaState(raw: unknown): StewardReadQuotaState {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return emptyReadQuotaState();
	const r = raw as Record<string, unknown>;
	if (typeof r.sessions !== "object" || r.sessions === null || Array.isArray(r.sessions)) {
		return emptyReadQuotaState();
	}
	const sessions: StewardReadQuotaState["sessions"] = {};
	for (const [sid, v] of Object.entries(r.sessions as Record<string, unknown>)) {
		if (typeof v !== "object" || v === null) continue;
		const count = nonNegInt((v as { count?: unknown }).count);
		if (count === null) continue;
		sessions[sid] = {
			count,
			hinted: (v as { hinted?: unknown }).hinted === true ? true : undefined,
		};
	}
	return { sessions };
}

export function stewardReadQuotaPath(stateRoot: string): string {
	return join(stateRoot, "steward-read-quota.json");
}

export function readStewardReadQuotaState(stateRoot: string): StewardReadQuotaState {
	try {
		return parseReadQuotaState(JSON.parse(readFileSync(stewardReadQuotaPath(stateRoot), "utf8")));
	} catch {
		return emptyReadQuotaState(); // 不存在/坏文件 → 零计数（violation-state 同款口径）
	}
}

/** 落盘；失败不抛（观察面），返回是否成功。 */
export function writeStewardReadQuotaState(
	stateRoot: string,
	state: StewardReadQuotaState,
): boolean {
	try {
		assertNotProductionStateRoot(stateRoot);
		if (!existsSync(stateRoot)) mkdirSync(stateRoot, { recursive: true });
		writeFileSync(stewardReadQuotaPath(stateRoot), JSON.stringify(state, null, 2));
		return true;
	} catch {
		return false;
	}
}

/* ----------------------------- 判定与计数 ----------------------------- */

/** 拒绝文案（拍板口径：配额耗尽事实 + 召集引导 + 逃生口）。 */
export function stewardReadQuotaExhaustedText(quota: number): string {
	return (
		`Error: steward 跨项目 read 配额已耗尽（本会话已放行 ${quota} 次）。` +
		"引导：route 召集该项目管家（带三段信封），或由管家代查后回传。" +
		`如需放宽，设 ${STEWARD_READ_QUOTA_ENV}（0 = 不限制）。` +
		"（召集制护栏·教学性反馈，非安全边界。）"
	);
}

/** 首次达限的信息层提示（notifyQuiet 用，非告警）。 */
export function stewardReadQuotaHintText(quota: number): string {
	return (
		`steward 跨项目 read 配额已达上限（${quota} 次）：后续跨项目 read 将被拒。` +
		"请改走 route 召集对应项目管家，或设 PI_PPS_STEWARD_READ_QUOTA 调整。"
	);
}

/**
 * 配额判定的纯核心（可单测）：给定当前计数与配额，返回本次放行结果。
 * 放行 = { allowed: true, count }（count = 消耗后的新计数，∞ 配额不增长）。
 */
export function quotaDecision(
	count: number,
	quota: number,
): { allowed: boolean; count: number } {
	if (quota === Number.POSITIVE_INFINITY) return { allowed: true, count }; // 0 = 不限制，不计数
	if (count < quota) return { allowed: true, count: count + 1 }; // 消耗一格
	return { allowed: false, count }; // 已达限
}

/**
 * M1 steward read 配额门禁的**纯接线核心**：目标是否跨项目 + 当前计数 → 放行
 * （带新计数）或拒绝文案。targetPath 非 steward 跨项目（自家目录 / 清单外）时
 * 不消耗配额（返回 count 原样）。持久化由接线侧完成（本函数零 IO）。
 */
export function stewardReadGate(
	tabs: { project: string }[],
	opts: {
		toolName: string;
		targetPath: string;
		/** steward 本进程 cwd（STEWARD_HOME 同尺）。 */
		stewardProject: string;
		count: number;
		env?: Record<string, string | undefined>;
	},
): { allowed: true; count: number; foreign: boolean } | { allowed: false; reason: string } {
	if (!guardEnabled(opts.env)) return { allowed: true, count: opts.count, foreign: false };
	// 跨项目判定与 M1 拦截面同尺：registry 已知项目清单 ∩ 非本会话目录。
	const p = opts.targetPath.replace(/[\\/]+$/, "");
	const sp = opts.stewardProject.replace(/[\\/]+$/, "");
	const known = [...new Set(tabs.map((t) => t.project.replace(/[\\/]+$/, "")))];
	const foreign = known.some((k) => k !== sp && (p === k || p.startsWith(k + "/")));
	if (!foreign) return { allowed: true, count: opts.count, foreign: false }; // 自家/清单外不计数
	const quota = stewardReadQuota(opts.env);
	const d = quotaDecision(opts.count, quota);
	if (!d.allowed) return { allowed: false, reason: stewardReadQuotaExhaustedText(quota) };
	return { allowed: true, count: d.count, foreign: true };
}

/** STEWARD_HOME 再导出（供接线处单一导入面；本模块不新增判据）。 */
export { STEWARD_HOME_PROJECT, sameProject };
