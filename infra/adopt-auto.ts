/**
 * adopt-auto — 「默认全纳管」自动认领（补录四十七，2026-11-18 用户拍板）。
 *
 * 拍板原话：「任何开启的 tmux 窗口默认你都应该可以管理，默认都应该进看板。
 * 只有用户显式指定不让你碰的，才不进看板，不让你管理。」
 *
 * 模型翻转（P10 原模型：只有 tab_spawn 派遣 / 显式 /attach 才进 registry）：
 *   - **默认纳管**：任何跑着 pi 的 tmux 窗口由扩展**自动认领**进 registry
 *     （`type: "auto-adopted"`，来源标「自动」），获得全套工具面（message/steer/
 *     abort/history/close/board）。
 *   - **显式排除**：`/detach <windowId>`（临时，落 detach 事件，后续 tick 不再认领）
 *     + env 清单 `PI_PPS_UNMANAGED_WINDOWS="@1,@5"`（持久，settings 可配）。
 *   - **非 pi 窗口不纳管**（tmux currentCommand 过滤保留——拍板语境是 pi 会话窗）。
 *
 * 关键约束（都在本模块里机械保证，调用方不必重复判断）：
 *   1. 本会话永不自认领（`excludeWindowId` = $TMUX_PANE 解析出的窗口；自己管自己没有意义且会递归）。
 *   2. 幂等：已在 registry 的窗口不重认领；并发认领由 registry 的 O_EXCL 锁串行化 +
 *      upsert 前在**锁内**重读去重（见 ownership.adoptIfAbsent / adoptAutoIfAbsent）。
 *   3. 限速：认领周期默认 15s（`ADOPT_TICK_MS`），单次 tick 最多认领
 *      `ADOPT_MAX_PER_TICK` 个窗口——首次升级后的「一次性爆发」分几拍落账，
 *      每笔都写 `system(subtype=auto-adopt)` 事件，看板历史可回溯。
 *
 * 纯函数 + 一个写入口（`adoptAuto`），tmux/registry 由调用方注入，便于单测。
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { WindowInfo } from "./tabs.ts";
import { unmanagedPiWindows } from "./tabs.ts";
import { sanitizeLabel } from "../core/ui-util.ts";
import type { TabRecord } from "../domain/registry.ts";
import { stripWindowNamePrefixes } from "../domain/role-identity-backfill.ts";
import { projectOf } from "../domain/project-manifest.ts";
import { resolveStateRoot } from "../domain/dispositions.ts";
import { UNMANAGED_FILE_NAME } from "./manage-scope.ts";

/* ------------------------------------------------------------------ */
/* 常量与配置                                                          */
/* ------------------------------------------------------------------ */

/** 排除清单 env（逗号/空格分隔的 windowId；`@` 前缀可省）。 */
export const UNMANAGED_ENV_VAR = "PI_PPS_UNMANAGED_WINDOWS";
/** 自动认领总开关（"0" = 关闭，回到 P10 手动 /attach 模型）。 */
export const AUTO_ADOPT_ENV_VAR = "PI_PPS_AUTO_ADOPT";
/** 认领周期（ms）。理由：认领要写 registry（跨进程锁 + 事件落盘），不是读操作；
 *  用户开窗多在人机交互节奏（秒级~分钟级），15s 足够及时，又不至于让每个 pi 进程
 *  每拍都做一次锁内读改写。 */
export const ADOPT_TICK_MS = 15_000;
/** 单次周期最多认领的窗口数（首次升级爆发时分拍落账，避免一拍写十几次锁）。 */
export const ADOPT_MAX_PER_TICK = 3;
/** 排除清单文件名（stateRoot 下；/detach 与 env 并列的持久源）。 */
export const UNMANAGED_FILE = UNMANAGED_FILE_NAME;

/* ------------------------------------------------------------------ */
/* 排除清单（纯解析 + 文件读写）                                        */
/* ------------------------------------------------------------------ */

/** 解析 windowId 清单（逗号/空白/分号分隔；`@` 前缀与裸数字等价）。 */
export function parseWindowIdList(raw: string | undefined): string[] {
	if (!raw) return [];
	const out: string[] = [];
	for (const part of raw.split(/[\s,;]+/)) {
		const t = part.trim();
		if (!t) continue;
		const id = t.startsWith("@") ? t : /^\d+$/.test(t) ? `@${t}` : undefined;
		if (id && !out.includes(id)) out.push(id);
	}
	return out;
}

export interface UnmanagedConfig {
	/** 生效中的排除 windowId（去重，stable 顺序：env 在前）。 */
	excluded: Set<string>;
	/** 来源明细（诊断/渲染用）。 */
	sources: { env: string[]; file: string[] };
	warnings: string[];
}

interface UnmanagedFileShape {
	v?: number;
	windows?: string[];
}

function filePath(stateRoot?: string): string {
	return join(stateRoot ?? resolveStateRoot(), UNMANAGED_FILE);
}

/** 读排除清单：env ∪ 文件（dedupe）。文件损坏只告警、不阻断（fail-open 认领照常）。 */
export function loadUnmanagedConfig(
	env: Record<string, string | undefined> = process.env,
	stateRoot?: string,
): UnmanagedConfig {
	const fromEnv = parseWindowIdList(env[UNMANAGED_ENV_VAR]);
	const warnings: string[] = [];
	let fromFile: string[] = [];
	const p = filePath(stateRoot);
	try {
		const parsed = JSON.parse(readFileSync(p, "utf8")) as UnmanagedFileShape;
		fromFile = parseWindowIdList(Array.isArray(parsed?.windows) ? parsed.windows.join(",") : undefined);
	} catch (err) {
		const code = (err as { code?: string }).code;
		if (code !== "ENOENT") warnings.push(`排除清单不可读（${p}）：${err instanceof Error ? err.message : String(err)}`);
	}
	return {
		excluded: new Set([...fromEnv, ...fromFile]),
		sources: { env: fromEnv, file: fromFile },
		warnings,
	};
}

/* ------------------------------------------------------------------ */
/* 认领判定（纯）                                                      */
/* ------------------------------------------------------------------ */

export interface AdoptDecisionInput {
	alive: WindowInfo[];
	/** registry 现有窗口 id（已在册 = 不重认领）。 */
	managedWindowIds: Iterable<string>;
	/** 本会话窗口（$TMUX_PANE 解析；永不认领自己）。 */
	selfWindowId?: string;
	/** 用户显式排除清单（/detach ∪ env；缺省 = 无排除）。 */
	excluded?: Iterable<string>;
	/** 总开关（默认开；PI_PPS_AUTO_ADOPT=0 关）。 */
	enabled?: boolean;
}

/** 待认领窗口（纯，幂等）：非死、pi/node、不在册、非本会话、不在排除清单。 */
export function candidatesForAdopt(input: AdoptDecisionInput): WindowInfo[] {
	if (input.enabled === false) return [];
	const excluded = new Set(input.excluded ?? []);
	return unmanagedPiWindows(input.alive, input.managedWindowIds, input.selfWindowId).filter(
		(w) => !excluded.has(w.windowId),
	);
}

/** 总开关解析（默认开）。 */
export function autoAdoptEnabled(env: Record<string, string | undefined> = process.env): boolean {
	return env[AUTO_ADOPT_ENV_VAR] !== "0";
}

/** 认领记录构造（纯）。sessionId/sessionFile 在认领后由 ctl 探测补齐（尽力，缺失不伪造）。
 *  拍板单①：自动认领 label 分层规范 `<proj>-adhoc`——从 tmux 窗口现名收编到规范名；
 *  项目名取窗 currentPath 尾段（与 projectName 同口径），取不到退窗名（不猜）。 */
export function buildAutoAdoptRecord(window: WindowInfo, now: string): TabRecord {
	const proj = window.currentPath ? window.currentPath.replace(/\/+$/, "").split("/").filter(Boolean).pop() : undefined;
	const label = proj ? `${sanitizeLabel(proj)}-adhoc` : sanitizeLabel(stripWindowNamePrefixes(window.name || window.windowId));
	// manifest leg 2 (§4.3): project = declared identity (projectOf), falling
	// back to basename for undeclared hubs (old hubs not migrated); cwd = the
	// window's actual directory, display-only.
	const cwd = window.currentPath || "";
	return {
		windowId: window.windowId,
		label,
		project: projectOf(cwd) ?? (cwd.replace(/\/+$/, "").split("/").filter(Boolean).pop() || cwd),
		...(cwd ? { cwd } : {}),
		type: "auto-adopted",
		// ticker adoption has no first-hand evidence of who created the window
		// (it may be a user-opened pi) — creator fact stays unknown (protected).
		createdBy: { kind: "unknown" as const },
		createdAt: now,
	};
}

/* ------------------------------------------------------------------ */
/* 写入口（tmux/registry 注入）                                        */
/* ------------------------------------------------------------------ */

export interface AdoptDeps {
	listWindows(): Promise<WindowInfo[]>;
	currentWindowId(): Promise<string | undefined>;
	/** registry 锁内 set-if-absent（幂等；返回 true = 本次写入）。 */
	adoptIfAbsent(record: TabRecord): boolean;
	registryWindows(): string[];
	emit(record: TabRecord, at: string): void;
	now?(): string;
	env?: Record<string, string | undefined>;
	stateRoot?: string;
	/** 单拍上限（默认 ADOPT_MAX_PER_TICK）。 */
	maxPerTick?: number;
	/** 单窗会话线索（可选）：ctl 认窗时补 sessionId，供 steer/history；缺失不伪造。 */
	sessionHint?(windowId: string): Promise<{ sessionId?: string; sessionFile?: string } | undefined>;
	/** 补丁写回（sessionHint 命中时用；返回新记录或 undefined）。 */
	patch?(windowId: string, fields: Partial<TabRecord>): TabRecord | undefined;
}

export type AdoptSkipReason = "disabled" | "no-tmux" | "in-flight" | "already-managed" | "self" | "excluded" | "not-pi" | "dead";

export interface AdoptStepResult {
	/** 本次认领的窗口。 */
	adopted: TabRecord[];
	/** 本拍候选但被单拍上限推迟的窗口 id（下一拍照常认领）。 */
	deferred: string[];
	/** tmux 不可用（无 TMUX）时的显式原因。 */
	skipped?: string;
	warnings: string[];
}

/**
 * 认领一拍：原子地（同进程内）扫 tmux → 过滤 → 逐个锁内 set-if-absent → 落事件。
 * 幂等靠 registry.adoptIfAbsent 的锁内重读；并发多进程谁先写谁赢，输家拿到 false 不落事件。
 */
export async function adoptAuto(deps: AdoptDeps): Promise<AdoptStepResult> {
	const env = deps.env ?? process.env;
	const now = deps.now ?? (() => new Date().toISOString());
	if (!autoAdoptEnabled(env)) return { adopted: [], deferred: [], skipped: "disabled", warnings: [] };
	if (!env["TMUX"]) return { adopted: [], deferred: [], skipped: "no-tmux", warnings: [] };
	const cfg = loadUnmanagedConfig(env, deps.stateRoot);
	const alive = await deps.listWindows();
	const selfWindowId = await deps.currentWindowId();
	const candidates = candidatesForAdopt({
		alive,
		managedWindowIds: deps.registryWindows(),
		...(selfWindowId ? { selfWindowId } : {}),
		excluded: cfg.excluded,
		enabled: true,
	});
	const cap = Math.max(0, deps.maxPerTick ?? ADOPT_MAX_PER_TICK);
	const adopted: TabRecord[] = [];
	for (const win of candidates.slice(0, cap)) {
		const at = now();
		const record = buildAutoAdoptRecord(win, at);
		if (!deps.adoptIfAbsent(record)) continue; // 并发/重复 tick：别人已认领
		// 会话线索（尽力）：认不到就留空——认领是 origin 侧机械动作，目标窗的 pi 进程
		// env 读不到（tmux 只给 server 环境）。tab_history 对无 sessionId 的认领行如实降级。
		let final = record;
		if (deps.sessionHint) {
			try {
				const hint = await deps.sessionHint(win.windowId);
				if (hint?.sessionId) {
					final = applySessionHint(record, hint.sessionId, hint.sessionFile);
					if (deps.patch) deps.patch(win.windowId, { sessionId: final.sessionId, ...(final.sessionFile ? { sessionFile: final.sessionFile } : {}) });
				}
			} catch {
				/* 线索探测失败：保留无 sessionId 的认领行（可见、可 steer 之外管理） */
			}
		}
		deps.emit(final, at);
		adopted.push(final);
	}
	return { adopted, deferred: candidates.slice(cap).map((w) => w.windowId), warnings: cfg.warnings };
}

/** 诊断：某窗口为何不被认领（/detach、/attach 与看板提示共用口径，纯）。 */
export function explainAdoptSkip(input: AdoptDecisionInput, windowId: string): AdoptSkipReason | undefined {
	if (input.enabled === false) return "disabled";
	const managed = new Set<string>();
	for (const id of input.managedWindowIds) managed.add(id);
	if (managed.has(windowId)) return "already-managed";
	if (windowId === input.selfWindowId) return "self";
	const win = input.alive.find((w) => w.windowId === windowId);
	if (!win) return undefined;
	if (win.dead) return "dead";
	if (win.currentCommand !== "pi" && win.currentCommand !== "node") return "not-pi";
	for (const id of input.excluded ?? []) if (id === windowId) return "excluded";
	return undefined;
}

/**
 * 会话文件定位（认领后补 sessionId/sessionFile，供 tab_history）。
 * 认领是 origin 侧机械动作，目标窗的 pi 进程 env 读不到（tmux show-environment
 * 只给 server 环境，不给 pane 进程）——因此**不伪造任何会话身份**：能通过 ctl
 * socket 自报 windowId 认到就记 sessionId，认不到就留空（tab_history 如实降级）。
 */
export function applySessionHint(record: TabRecord, sessionId: string | undefined, sessionFile: string | undefined): TabRecord {
	if (!sessionId) return record;
	return {
		...record,
		sessionId,
		...(sessionFile ? { sessionFile } : {}),
	};
}

/* ------------------------------------------------------------------ */
/* ctl 认窗（会话线索；认领后补 sessionId，供 steer/history）           */
/* ------------------------------------------------------------------ */

export interface CtlProbe {
	sessionId: string;
	live: boolean;
	windowId?: string;
}

/** 在 ctl 探测结果里找出住在该窗口的会话（纯；与 attach.matchWindowProbe 同口径）。 */
export function matchWindowProbe(probes: CtlProbe[], windowId: string): string | undefined {
	return probes.find((p) => p.live && p.windowId === windowId)?.sessionId;
}

export const SESSION_HINT_TTL_MS = 5 * 60_000;

/**
 * 会话线索解析器（有 TTL 缓存）：一次 ctl 全量探测（~百毫秒，失败 400ms 超时）
 * 覆盖全部待认领窗口，避免逐窗探测乘 N。探不到就是探不到——返回 undefined，
 * 认领行照写（可见/可 manage-able），只是没有会话身份，不伪造。
 */
export function makeSessionHintResolver(
	deps: {
		probe(): Promise<CtlProbe[]>;
		now?(): number;
		ttlMs?: number;
		/** sessionFile 定位（尽力；缺省 = 不定位，tab_history 走 sessionId 磁盘回退）。 */
		locate?(sessionId: string): string | undefined;
	},
	existing: Map<string, string> = new Map(),
): (windowId: string) => Promise<{ sessionId?: string; sessionFile?: string } | undefined> {
	let cached: CtlProbe[] | undefined;
	let fetchedAt = 0;
	const ttl = deps.ttlMs ?? SESSION_HINT_TTL_MS;
	const now = deps.now ?? Date.now;
	return async (windowId: string) => {
		if (!cached || now() - fetchedAt > ttl) {
			try {
				cached = await deps.probe();
				fetchedAt = now();
			} catch {
				cached = [];
				fetchedAt = now();
			}
		}
		const hit = cached ? matchWindowProbe(cached, windowId) : undefined;
		// 已登记为排除的会话（被 /detach 过）不因窗口重新出现而复活——用户显式意图优先。
		if (!hit || existing.has(hit)) return undefined;
		const file = (() => {
			try {
				return deps.locate?.(hit);
			} catch {
				return undefined;
			}
		})();
		return { sessionId: hit, ...(file ? { sessionFile: file } : {}) };
	};
}
