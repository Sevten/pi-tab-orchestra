/**
 * guard-off — 召集护栏临时放开窗（2026-11-30 用户拍板 `/guard-off [min]` 单）：
 * 护栏已收窄到 projects 域，但用户仍需临时越过域内拦截的**运行时开关**（替代
 * 改 env 重启）。状态存 state root 文件 `guard-off.json`（{until, by}）——重启
 * pi 后未到期仍生效（「临时」语义：到期自然恢复；文件可手删立即恢复）。
 *
 * 三层判定优先级（convocation.guardEnabled 消费）：env off（永久）> 临时放开窗
 * （未过期）> 缺省开。判据 = 时间戳比对（无定时器），每次判定现读现判。
 * 呈现面：看板头部「· 护栏放开」标记（guardWindowActive，board.ts 消费）；
 * 留痕：/guard-off 切换 emit system(guard-off) 事件；skip 留痕由拦截面消费方落
 * （本模块只出布尔窗，不碰拦截面逻辑——红线：判定函数/拦截面零改动）。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { resolveStateRoot } from "./dispositions.ts";
import { emitEvent } from "../core/events.ts";

/** 状态文件名（state root 下）。 */
export const GUARD_OFF_FILE_NAME = "guard-off.json";

/** 缺省放开时长（分钟）：无参 /guard-off。 */
export const GUARD_OFF_DEFAULT_MIN = 30;

export interface GuardOffState {
	/** 放开截止（epoch ms）。 */
	until: number;
	/** 谁放的（/guard-off 命令署名）。 */
	by: string;
}

/** 状态文件绝对路径（root 缺省 resolveStateRoot，测试可注入）。 */
export function guardOffFilePath(root = resolveStateRoot()): string {
	return join(root, GUARD_OFF_FILE_NAME);
}

/** 读状态文件；缺失/坏文件一律视为无放开窗（fail-safe：宁拦勿放）。 */
export function readGuardOffState(root = resolveStateRoot()): GuardOffState | undefined {
	try {
		const p = guardOffFilePath(root);
		if (!existsSync(p)) return undefined;
		const raw = JSON.parse(readFileSync(p, "utf8")) as { until?: unknown; by?: unknown };
		const until = typeof raw.until === "number" && Number.isFinite(raw.until) ? raw.until : NaN;
		if (!Number.isFinite(until)) return undefined;
		return { until, by: typeof raw.by === "string" ? raw.by : "unknown" };
	} catch {
		return undefined;
	}
}

/** 写状态文件（root 目录不存在则建；时间源由调用方注入，便于测试打桩）。 */
export function writeGuardOffState(state: GuardOffState, root = resolveStateRoot()): void {
	try {
		mkdirSync(root, { recursive: true });
		writeFileSync(guardOffFilePath(root), JSON.stringify(state) + "\n");
	} catch {
		/* 留痕面静默降级：写失败不打断命令（下次判定按无窗处理） */
	}
}

/** 删除状态文件（cancel / 手删同效；不存在为幂等 no-op）。 */
export function clearGuardOffState(root = resolveStateRoot()): void {
	try {
		unlinkSync(guardOffFilePath(root));
	} catch {
		/* 不存在即目标态 */
	}
}

/** 临时放开窗当前是否生效（未过期）。纯时间戳判据，无定时器。 */
export function guardWindowActive(nowMs = Date.now(), root = resolveStateRoot()): boolean {
	const st = readGuardOffState(root);
	return st !== undefined && st.until > nowMs;
}

/**
 * 运行时临时放开：设/延窗（分钟数取整 ≥1），落文件 + system(guard-off) 留痕。
 * 返回落窗状态（供命令回执格式化）。
 */
export function setGuardOffWindow(min: number, nowMs = Date.now(), by = "user:/guard-off", root = resolveStateRoot()): GuardOffState {
	const m = Math.max(1, Math.round(min));
	const state: GuardOffState = { until: nowMs + m * 60_000, by };
	writeGuardOffState(state, root);
	try {
		emitEvent(
			{ type: "system", subtype: "guard-off", by, note: `on ${m}min (until ${new Date(state.until).toISOString()})` },
			{ stateRoot: root },
		);
	} catch {
		/* 留痕失败不影响切换 */
	}
	return state;
}

/** 恢复护栏：删文件 + system(guard-off) 留痕（cancel）。幂等。 */
export function cancelGuardOffWindow(nowMs = Date.now(), by = "user:/guard-off", root = resolveStateRoot()): void {
	clearGuardOffState(root);
	try {
		emitEvent({ type: "system", subtype: "guard-off", by, note: "cancel" }, { stateRoot: root });
	} catch {
		/* 留痕失败不影响切换 */
	}
}

/** /guard-off 命令参数解析（纯函数）：undefined=查询形态（无参）；number=设窗；"cancel"=恢复；string=用法错误。 */
export function parseGuardOffArg(raw: string): { kind: "show" } | { kind: "set"; min: number } | { kind: "cancel" } | { kind: "usage" } {
	const s = (raw ?? "").trim().toLowerCase();
	if (s === "") return { kind: "show" };
	if (s === "cancel" || s === "off" || s === "on") return { kind: "cancel" };
	const n = Number(s);
	if (Number.isFinite(n) && n > 0) return { kind: "set", min: n };
	return { kind: "usage" };
}

/** 测试复位：删状态文件（测试间互不泄漏；root 由调用方注入隔离）。 */
export function resetGuardOffForTest(root = resolveStateRoot()): void {
	clearGuardOffState(root);
}
