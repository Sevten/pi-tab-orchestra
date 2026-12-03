/**
 * 无人值守标志（C 单，2026-11-30 用户拍板，规格 docs/TAB-IDENTITY-AND-CONCURRENCY.md §五；
 * 本单 2026-12-03 拍板「unattended 状态持久化（甲方案）」：规格 docs/TASKBOOK-unattended-persist.md）：
 * 显式声明替代前台门禁——idle 注入准入判据从「焦点在且沉默 ≥10min 且有变化」翻转为
 * 「unattended=on 且沉默 ≥10min 且有变化」；off 永不注入（不管焦点、不管沉默多久）。
 *
 * 持久化（本单）：状态落盘 `<state-root>/unattended.json`
 * （`{"unattended": boolean, "updatedAt": ISO, "by": string}`），原子写（tmp+rename，
 * 仿 registry/guard-off）。跨进程可见：写方 setUnattended 落盘，读方 tick 低频重读
 * （mtime 变才重载内存缓存，注入判定路径零新增 IO）。env `PI_PPS_UNATTENDED=1`
 * 降级为「盘中无文件时的首次缺省值」（写盘标 by:"env-init"）；文件存在时 env 不覆盖
 * （用户显式 /unattended 优先）。版本漂移/模块重载不再把 on 静默翻回 off——
 * init 永远以盘为真值源。读盘失败 fail-safe 回 off 并留痕（宁可 off）。
 *
 * 基线冻结与「变化不丢」语义由四锚点机制独立承担（本模块只管准入布尔位，不碰判变基线）：
 * off 期间锚点不触发即基线不动；切 on 后第一个合格 tick 按四锚点口径比对带出积压变化。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { resolveStateRoot } from "./dispositions.ts";
import { emitEvent } from "../core/events.ts";

/** PI_PPS_UNATTENDED 环境变量名（盘中无文件时的首次缺省值来源；=1 → on）。 */
export const UNATTENDED_ENV_VAR = "PI_PPS_UNATTENDED";

/** 状态文件名（state root 下）。 */
export const UNATTENDED_FILE_NAME = "unattended.json";

/** 落盘状态形状。 */
export interface UnattendedState {
	unattended: boolean;
	/** 最后一次写盘时刻（ISO）。 */
	updatedAt: string;
	/** 来源署名：user:/unattended | env-init | default | disk-reload。 */
	by: string;
}

/** 默认署名（/unattended 命令切换）。 */
const BY_USER = "user:/unattended";

let unattended = false;
/** 上次加载时的文件 mtime（ms）；undefined = 上次加载时无文件/未加载。 */
let lastMtime: number | undefined;
/** 内存缓存对应的落盘署名（无参查询显示来源用）。 */
let lastBy = "default";

/** 状态文件绝对路径（root 缺省 resolveStateRoot，测试可注入）。 */
export function unattendedFilePath(root = resolveStateRoot()): string {
	return join(root, UNATTENDED_FILE_NAME);
}

/**
 * 读状态文件。缺失返回 undefined；损坏 JSON / 字段非法 → fail-safe undefined
 * （消费方按 off 处理，宁可 off）并留痕。
 */
export function readUnattendedState(root = resolveStateRoot()): UnattendedState | undefined {
	try {
		const p = unattendedFilePath(root);
		if (!existsSync(p)) return undefined;
		const raw = JSON.parse(readFileSync(p, "utf8")) as { unattended?: unknown; updatedAt?: unknown; by?: unknown };
		if (typeof raw.unattended !== "boolean") return undefined;
		return {
			unattended: raw.unattended,
			updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : "",
			by: typeof raw.by === "string" ? raw.by : "unknown",
		};
	} catch (e) {
		try {
			emitEvent({ type: "system", subtype: "unattended-set", by: "read-error", note: `fail-safe off: ${e instanceof Error ? e.message : String(e)}` }, { stateRoot: root });
		} catch { /* 留痕失败不影响判定 */ }
		return undefined;
	}
}

/** 写状态文件（原子：tmp+rename；root 目录不存在则建）。写失败抛出由调用方定夺。 */
export function writeUnattendedState(state: UnattendedState, root = resolveStateRoot()): void {
	mkdirSync(root, { recursive: true });
	const p = unattendedFilePath(root);
	const tmp = `${p}.tmp.${process.pid}`;
	writeFileSync(tmp, JSON.stringify(state) + "\n");
	renameSync(tmp, p);
}

/** 留痕（留痕失败不影响状态切换）。 */
function trace(by: string, note: string, root: string): void {
	try {
		emitEvent({ type: "system", subtype: "unattended-set", by, note }, { stateRoot: root });
	} catch { /* 留痕失败不影响切换 */ }
}

/**
 * 运行时切换（/unattended 命令入口）：内存缓存与落盘同步更新 + system(unattended-set) 留痕。
 * 落盘失败时内存仍按请求值生效（本进程判定不回摆），但留痕 read-error 便于事后归因。
 */
export function setUnattended(v: boolean, by = BY_USER, root = resolveStateRoot()): void {
	unattended = v;
	lastBy = by;
	const state: UnattendedState = { unattended: v, updatedAt: new Date().toISOString(), by };
	try {
		writeUnattendedState(state, root);
		const st = statSync(unattendedFilePath(root));
		lastMtime = st.mtimeMs;
	} catch (e) {
		lastMtime = undefined; // 下个 tick 重读重试
		trace("write-error", `persist failed (${e instanceof Error ? e.message : String(e)}); in-memory ${v ? "on" : "off"}`, root);
	}
	trace(by, v ? "on" : "off", root);
}

/**
 * 启动初始化（session_start 与模块装载各调一次）：盘为真值源——
 * ① 文件存在 → 读盘入缓存（版本漂移/重载不再静默回 off）；② 无文件 →
 * env=1 落盘缺省 on（by:"env-init"）否则落盘缺省 off（by:"default"）；
 * 读盘失败 fail-safe off 留痕。每次落定都 emitEvent 留痕。
 */
export function initUnattendedFromEnv(env: Record<string, string | undefined> = process.env, root = resolveStateRoot()): void {
	const st = readUnattendedState(root);
	if (st) {
		applyLoaded(st, statMtime(unattendedFilePath(root)));
		trace(st.by, `init-from-file: ${st.unattended ? "on" : "off"}`, root);
		return;
	}
	const envOn = (env[UNATTENDED_ENV_VAR] ?? "").trim() === "1";
	const by = envOn ? "env-init" : "default";
	unattended = envOn;
	lastBy = by;
	try {
		writeUnattendedState({ unattended: envOn, updatedAt: new Date().toISOString(), by }, root);
		lastMtime = statMtime(unattendedFilePath(root));
	} catch (e) {
		lastMtime = undefined;
		trace("write-error", `env-init persist failed: ${e instanceof Error ? e.message : String(e)}`, root);
	}
	trace(by, `init-missing-file: ${envOn ? "on" : "off"}`, root);
}

/** 文件 mtime（缺文件/不可读返回 undefined）。 */
function statMtime(p: string): number | undefined {
	try {
		return statSync(p).mtimeMs;
	} catch {
		return undefined;
	}
}

/** 读盘结果入缓存（跨进程可见的核心：mtime 记账 + 值变化留痕）。 */
function applyLoaded(st: UnattendedState, mtime: number | undefined): void {
	const prev = unattended;
	unattended = st.unattended;
	lastBy = st.by;
	lastMtime = mtime;
	if (prev !== st.unattended) {
		trace("disk-reload", `cross-process: ${st.unattended ? "on" : "off"} (by ${st.by})`, resolveStateRoot());
	}
}

/**
 * tick 低频重读（每 tick 调用，成本一次 stat）：文件 mtime 相对上次加载有变
 * （或文件消失）才重载内存缓存——其他进程 /unattended 写盘后本进程 ≤1 tick 可见。
 * 注入判定路径（isUnattended）零新增 IO。文件消失按 off fail-closed 留痕。
 */
export function refreshUnattendedFromDisk(root = resolveStateRoot()): void {
	const p = unattendedFilePath(root);
	const m = statMtime(p);
	if (m !== undefined && lastMtime !== undefined && m === lastMtime) return; // 未变：零开销
	const st = readUnattendedState(root);
	if (st) {
		applyLoaded(st, m);
		return;
	}
	// 文件消失（被手删/写盘窗口）：fail-closed 回 off，值不变时留痕一次
	if (unattended) {
		unattended = false;
		lastBy = "missing-file";
		lastMtime = undefined;
		trace("missing-file", "file disappeared; fail-closed off", root);
	} else {
		lastMtime = undefined;
	}
}

/** 当前无人值守态（idle 注入准入判据取数口；内存缓存，零 IO）。 */
export function isUnattended(): boolean {
	return unattended;
}

/** 当前落盘来源署名（无参查询显示用）。 */
export function unattendedSource(): string {
	return lastBy;
}

/** 测试复位：内存回默认 off + 删状态文件（root 由调用方注入隔离）。 */
export function resetUnattendedForTest(root = resolveStateRoot()): void {
	resetUnattendedMemoryForTest();
	try {
		unlinkSync(unattendedFilePath(root));
	} catch { /* 不存在即目标态 */ }
}

/** 测试复位·仅内存（模拟新进程拿同一份盘）：内存回默认 off，文件保留。 */
export function resetUnattendedMemoryForTest(): void {
	unattended = false;
	lastBy = "default";
	lastMtime = undefined;
}
