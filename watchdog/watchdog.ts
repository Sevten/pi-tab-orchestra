/**
 * watchdog — 扩展常驻的 tab 异常看门狗调度器（DESIGN-final §7 Phase 9，
 * ▲已决 2026-11-08：形态定为扩展常驻 setInterval，外部脚本/cron 形态退役）。
 *
 * 与邮箱轮询同级的 setInterval，随 pps 扩展生命周期启停；启用口径按**角色**
 * （handlers 的 supervisionRoleGate，2026-11-17 家族收口单）：origin与钉定角色
 * pm 角色启动（PM名下 ⚑/欠账须有人催办），纯工人不启动（被观察对象，也省
 * 一份 IO；tab 侧自身异常走 errorWatcher 原路），无钉定角色老记录回退不启动。
 * 注意 tick 内的 `dispatched` 维度是「派遣 vs origin」的收件人语义，与启动
 * 门禁的角色维度是两回事。多 origin 并存时共享磁盘冷却状态天然去重。
 *
 * 取舍（用户知情接受）：pi 未运行时 watchdog 不工作。异常恰好发生在全部
 * pi 进程都不在的窗口，只能等下一个会话启动后的首扫补报（冷却状态在
 * 磁盘，不会重复报）。
 *
 * 零 LLM、确定性；只读快照/台账/会话文件，写路径仅两条：向 origin 的
 * mailbox 投递 [watchdog] 唤醒邮件（kind="watchdog"，经既有邮箱管道注入
 * 为 followUp）+ watchdog-events.json 反馈记录。
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { writeWatchdogMail, listMailFor } from "../delivery/mailbox.ts";
import { sessionIdFromSessionFile } from "../domain/snapshot.ts";
import type { DownlinkEnvelope } from "../delivery/downlink.ts";
import { parseListWindows, LIST_FORMAT } from "../infra/tabs.ts";
import { adapter } from "../infra/tmux-adapter.ts";
import {
	annotateEventsByIds,
	annotatePendingByKind,
	type BatchAnnotateResult,
	type SignalKind,
	appendEvents,
	signalKey,
	evaluateOutStuckSignals,
	evaluateSignals,
	findOriginInEntries,
	formatAlert,
	kvLine,
	pruneAndFilter,
	resolveAlertRecipient,
	recipientLine,
	type WatchRecipient,
	RECIPIENT_UNRESOLVED,
	type DebtLedgerView,
	type LedgerTabView,
	type OutStuckView,
	type SnapshotView,
	type Verdict,
	type WatchdogEvent,
	type WatchdogState,
	type WatchdogThresholds,
} from "../domain/watchdog-core.ts";
import { resolveIdlePushMin, resolveUrgeMin, presentedAnomaly } from "../domain/board/board-render.ts"; // 空闲阈/催办阈/已呈现异常指纹（同进程单源）
import { readProjection, projectionRowFor, TERMINAL_PHASES } from "../domain/projection.ts"; // P3a：事件投影叠加
import type { SameRepoDeps } from "../domain/repo-identity.ts";
import { pmSessionIdForProject, reportTargetOf } from "../domain/report-target.ts";
import { DELIVERY_LEDGER_VERSION, type DeliveryLedger } from "../domain/dispositions.ts";
import {
	isSessionAlive,
	freshSessionsFromSnapshots,
	resolveLegacyFreshMs,
	type FreshContext,
	type WindowIdBySessionId,
} from "../domain/reconcile-core.ts";
import { ctlDir } from "../domain/snapshot.ts";
import { buildOwnershipModel } from "../domain/window-ownership.ts";
import type { WatchSignal } from "../domain/watchdog-core.ts";
import { computeCodeVersion, LOADED_CODE_VERSION, versionsDiffer, WATCHDOG_SIGNAL_KINDS } from "../core/version.ts";

/** 轮询周期（毫秒）：tick 只读磁盘，默认 60s。 */
export const WD_INTERVAL_ENV_VAR = "PI_PPS_WD_INTERVAL_MS";
/** 状态根覆盖（测试/场地隔离）。 */
export const WD_STATE_ROOT_ENV_VAR = "PI_PPS_WD_STATE_ROOT";
/** 一键关（watchdog.json 的 env 对偶）："0"/"off"/"false" 关。 */
export const WD_ENABLED_ENV_VAR = "PI_PPS_WD_ENABLED";

export const DEFAULT_WD_INTERVAL_MS = 60_000;

/** 状态根解析（env 覆盖；工具与调度器同源）。 */
export function resolveWatchdogStateRoot(): string {
	return (
		process.env[WD_STATE_ROOT_ENV_VAR]?.trim() ||
		join(homedir(), ".pi", "agent", "pi-tab-orchestra")
	);
}

/** watchdog.json：{"enabled": false} 一键关；其余键同阈值 env（驼峰）。 */
export interface WatchdogFileConfig {
	enabled?: boolean;
	turnHungMin?: number;
	idleMin?: number;
	errBurst?: number;
	cooldownMin?: number;
	globalCooldownMin?: number;
	outStuckMin?: number;
	toolVoidBurstMax?: number;
	silenceGraceMin?: number;
	silenceMaxMin?: number;
	toolLoopExactMin?: number;
	toolLoopRepeatMin?: number;
	outputRepetitionMin?: number;
}

export interface WatchdogRunConfig {
	enabled: boolean;
	thresholds: WatchdogThresholds;
}

/** 配置解析（纯函数）：env 覆盖文件，文件覆盖默认；坏值回退默认。 */
export function resolveWatchdogConfig(
	env: Record<string, string | undefined>,
	fileRaw?: string,
): WatchdogRunConfig {
	let file: WatchdogFileConfig = {};
	if (fileRaw?.trim()) {
		try {
			const parsed = JSON.parse(fileRaw) as WatchdogFileConfig;
			if (parsed && typeof parsed === "object") file = parsed;
		} catch {
			/* 坏文件按无文件处理 */
		}
	}
	// 优先级：env > watchdog.json > 内置默认（与既有 env 覆盖口径一致）
	const envNum = (v: string | undefined): number | undefined => {
		const n = Number(v);
		return Number.isFinite(n) && n > 0 ? n : undefined;
	};
	const fileNum = (v: unknown): number | undefined =>
		typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined;
	const pick = (envVal: number | undefined, fileVal: number | undefined, def: number): number =>
		envVal ?? fileVal ?? def;
	const envEnabled = env[WD_ENABLED_ENV_VAR]?.trim().toLowerCase();
	const enabled =
		envEnabled !== undefined && envEnabled !== ""
			? !["0", "off", "false"].includes(envEnabled)
			: file.enabled !== false;
	return {
		enabled,
		thresholds: {
			turnHungMin: pick(envNum(env.PI_PPS_WD_TURN_HUNG_MIN), fileNum(file.turnHungMin), 20),
			errBurst: pick(envNum(env.PI_PPS_WD_ERR_BURST), fileNum(file.errBurst), 3),
			cooldownMin: pick(envNum(env.PI_PPS_WD_COOLDOWN_MIN), fileNum(file.cooldownMin), 60),
			globalCooldownMin: pick(envNum(env.PI_PPS_WD_GLOBAL_COOLDOWN_MIN), fileNum(file.globalCooldownMin), 5),
			outStuckMin: pick(envNum(env.PI_PPS_WD_OUT_STUCK_MIN), fileNum(file.outStuckMin), 30),
			toolVoidBurstMax: pick(envNum(env.PI_PPS_WD_TOOL_VOID_MAX), fileNum(file.toolVoidBurstMax), 3),
			silenceGraceMin: pick(envNum(env.PI_PPS_WD_SILENCE_GRACE_MIN), fileNum(file.silenceGraceMin), 10),
			silenceMaxMin: pick(envNum(env.PI_PPS_WD_SILENCE_MAX_MIN), fileNum(file.silenceMaxMin), 120),
			toolLoopRepeatMin: pick(envNum(env.PI_PPS_WD_TOOL_LOOP_MIN), fileNum(file.toolLoopRepeatMin), 5),
			toolLoopExactMin: pick(envNum(env.PI_PPS_WD_TOOL_LOOP_EXACT_MIN), fileNum(file.toolLoopExactMin), 8),
			outputRepetitionMin: pick(envNum(env.PI_PPS_WD_OUTPUT_REP_MIN), fileNum(file.outputRepetitionMin), 10),
		},
	};
}

/* ------------------------------------------------------------------ */
/* 磁盘扫描（从退役的 scripts/watchdog-run.ts 收编）                    */
/* ------------------------------------------------------------------ */

export function scanLedgers(
	root: string,
): { originSessionId: string; updatedAt: string; tabs: Record<string, LedgerTabView> }[] {
	const dir = join(root, "board");
	if (!existsSync(dir)) return [];
	const out: { originSessionId: string; updatedAt: string; tabs: Record<string, LedgerTabView> }[] = [];
	for (const name of readdirSync(dir)) {
		if (!name.endsWith(".json")) continue;
		try {
			const parsed = JSON.parse(readFileSync(join(dir, name), "utf8")) as {
				updatedAt?: string;
				tabs?: Record<string, LedgerTabView>;
			};
			if (!parsed?.tabs || typeof parsed.tabs !== "object") continue;
			out.push({
				originSessionId: name.replace(/\.json$/, ""),
				updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : "",
				tabs: parsed.tabs,
			});
		} catch {
			/* 坏台账跳过 */
		}
	}
	return out;
}

function isCurrentTool(v: unknown): v is { tool: string; summary: string; startedAt: string } {
	const t = v as { tool?: unknown; summary?: unknown; startedAt?: unknown } | null;
	return Boolean(t) && typeof (t as { tool?: unknown })?.tool === "string" && typeof (t as { startedAt?: unknown })?.startedAt === "string";
}

function isLastError(v: unknown): v is { message: string; at: string } {
	const t = v as { message?: unknown; at?: unknown } | null;
	return Boolean(t) && typeof (t as { message?: unknown })?.message === "string" && typeof (t as { at?: unknown })?.at === "string";
}

/** 预期沉默期预报（第 3 单）；旧快照缺失 = 无预报，走基线阈值。 */
function isExpectedSilence(v: unknown): v is { minutes: number; declaredAt: string } {
	const t = v as { minutes?: unknown; declaredAt?: unknown } | null;
	return (
		Boolean(t) &&
		typeof (t as { minutes?: unknown })?.minutes === "number" &&
		(t as { minutes: number }).minutes > 0 &&
		typeof (t as { declaredAt?: unknown })?.declaredAt === "string"
	);
}

export function scanSnapshots(root: string): SnapshotView[] {
	const dir = join(root, "ctl");
	if (!existsSync(dir)) return [];
	const out: SnapshotView[] = [];
	for (const name of readdirSync(dir)) {
		if (!name.endsWith(".status.json")) continue;
		try {
			const s = JSON.parse(readFileSync(join(dir, name), "utf8")) as Record<string, unknown>;
		if (typeof s.sessionId !== "string" || typeof s.label !== "string") continue;
		out.push({
				sessionId: s.sessionId,
				label: s.label,
				project: typeof s.project === "string" ? s.project : "?",
				dispatched: s.dispatched === true,
				phase: typeof s.phase === "string" ? s.phase : "?",
				lastEventAt: typeof s.lastEventAt === "string" ? s.lastEventAt : undefined,
				currentTool: isCurrentTool(s.currentTool) ? s.currentTool : undefined,
				failStreak: typeof s.failStreak === "number" && Number.isFinite(s.failStreak) ? s.failStreak : 0,
				apiFailStreak: typeof s.apiFailStreak === "number" && Number.isFinite(s.apiFailStreak) ? s.apiFailStreak : 0,
				...(typeof s.turnCount === "number" && Number.isFinite(s.turnCount) ? { turns: s.turnCount } : {}),
				...(typeof s.startedAt === "string" ? { startedAt: s.startedAt } : {}),
				...((s.usage as { contextLevel?: unknown } | undefined)?.contextLevel !== undefined && (s.usage as { contextLevel?: unknown }).contextLevel !== null && typeof (s.usage as { contextLevel?: unknown }).contextLevel === "number"
					? { ctxPercent: (s.usage as { contextLevel: number }).contextLevel }
					: {}),
				...(isLastError(s.lastError) ? { lastError: s.lastError } : {}),
				...(typeof s.errorMailedAt === "string" ? { errorMailedAt: s.errorMailedAt } : {}),
				...(isExpectedSilence(s.expectedSilence) ? { expectedSilence: s.expectedSilence } : {}),
			...(Array.isArray(s.loopRing) && s.loopRing.length ? { loopRing: s.loopRing } : {}),
			...(typeof s.outputTail === "string" && s.outputTail ? { outputTail: s.outputTail } : {}),
			...(typeof s.lastStopReason === "string" && s.lastStopReason ? { lastStopReason: s.lastStopReason } : {}),
			});
		} catch {
			/* 坏快照跳过 */
		}
	}
	return out;
}

/* ------------------------------------------------------------------ */
/* 身份过滤（2026-11-08 首轮校准：13 事件 0 真问题的根因修复）          */
/* ------------------------------------------------------------------ */

/**
 * 会话新鲜 sessionId 集（补录十八沿革；identity-key-closure 单键化）：扫 ctl
 * 快照文件（缓存非记录），mtime 或 lastEventAt 在新鲜阈值内 → 该 sessionId
 * 视为「会话近期有活动」（快照文件名即 sessionId，机械事实）。
 * 异常返回空集（判定退化为保守存活，不误报）。
 */
export function snapshotFreshSessions(stateRoot: string): Set<string> {
	try {
		const ctl = ctlDir(stateRoot);
		if (!existsSync(ctl)) return new Set();
		const freshMs = resolveLegacyFreshMs();
		const nowMs = Date.now();
		const entries: { sessionId?: string; mtimeMs?: number; lastEventAt?: string }[] = [];
		for (const name of readdirSync(ctl)) {
			if (!name.endsWith(".status.json")) continue;
			try {
				const st = statSync(join(ctl, name));
				// Snapshot file name = <sessionId>.status.json (mechanical fact)
				const sessionId = name.slice(0, -".status.json".length);
				let lastEventAt: string | undefined;
				try {
					const parsed = JSON.parse(readFileSync(join(ctl, name), "utf8")) as { lastEventAt?: unknown };
					if (typeof parsed?.lastEventAt === "string") lastEventAt = parsed.lastEventAt;
				} catch {
					/* corrupt snapshot: mtime only */
				}
				entries.push({ sessionId, mtimeMs: st.mtimeMs, lastEventAt });
			} catch {
				/* race delete: skip */
			}
		}
		return freshSessionsFromSnapshots(entries, freshMs, nowMs);
	} catch {
		return new Set();
	}
}

/** registry（tabs.json）记录的 watchdog 视图。 */
export interface RegistryTabView {
	windowId: string;
	label: string;
	project?: string;
	sessionFile?: string;
	/** 派遣形态哨兵（origin-retire 单 2026-12-02）：手动开窗无。 */
	dispatched?: boolean;
	/** 角色标记（收件人解析用：role=pm 行即归属项目现任管家）。 */
	role?: "pm" | "worker";
	/** 已回执/自退 → 不再计“在写/在跑”。 */
	releasedAt?: string;
	/** Dispatch-time report recipient (pull-mode leg B). */
	reportTarget?: string;
}

export function scanRegistryTabs(root: string): RegistryTabView[] {
	try {
		const parsed = JSON.parse(readFileSync(join(root, "tabs.json"), "utf8")) as { tabs?: RegistryTabView[] };
		return Array.isArray(parsed.tabs)
			? parsed.tabs.filter((t) => t && typeof t.windowId === "string" && typeof t.label === "string")
			: [];
	} catch {
		return [];
	}
}

/**
 * 处置台账扫描（BOARD-EVENTS-UNIFY §8 P2）：delivery-ledger/<originSessionId>.json
 * 全量读出为 DebtLedgerView（origin 地址 = 文件名）。坏文件跳过；目录不可读 = 空集
 * （保守：不虚报 DebtView 告警）。
 */
export function scanDeliveryRecords(root: string): DebtLedgerView[] {
	return scanDeliveryRecordsInner(root);
}

/** 内部实现（P3a 叠加版）：旧文件只读回放 + 事件投影叠加（voided 剔除 / 处置以事件为准）。 */
function scanDeliveryRecordsInner(root: string): DebtLedgerView[] {
	const dir = join(root, "delivery-ledger");
	let names: string[];
	try {
		names = readdirSync(dir).filter((n) => n.endsWith(".json"));
	} catch {
		return [];
	}
	const out: DebtLedgerView[] = [];
	for (const name of names) {
		try {
			const parsed = JSON.parse(readFileSync(join(dir, name), "utf8")) as DeliveryLedger;
			if (parsed?.v !== DELIVERY_LEDGER_VERSION || !parsed.deliveries) continue;
			for (const rec of Object.values(parsed.deliveries)) {
					out.push({
						id: rec.id,
						tab: rec.tab,
						kind: rec.kind,
						disposition: rec.disposition,
						settledAt: rec.settledAt,
						originSessionId: name.replace(/\.json$/, ""),
					});
				}
		} catch {
			/* 单文件坏：跳过 */
		}
	}
	// P3a：事件投影叠加——voided 投递剔除（死信默认视图隐藏），有 ack 的以
	// 事件处置为准；投影不可用 → 旧文件口径兜底（保守不虚报）。
	try {
		const proj = readProjection(root);
		if (!proj.degraded) {
			const voided = new Set<string>();
			const disp = new Map<string, string>();
			for (const t of proj.tabs.values()) {
				for (const id of t.voidedIds) voided.add(id);
				for (const [id, d] of t.lastDisposition) disp.set(id, d);
			}
			return out.filter((v) => !voided.has(v.id)).map((v) => (disp.has(v.id) ? { ...v, disposition: disp.get(v.id)! } : v));
		}
	} catch {
		/* 投影不可用：旧账本回放口径 */
	}
	return out;
}

/**
 * 派遣中（存活 ∧ 未交付）的 tab：sessionId → 完整记录（origin-retire 单
 * 2026-12-02）：派遣判据 = dispatched 哨兵；告警收件地址不再来自行值出身——
 * 由 filterToDispatched / resolveRecipientOnDisk 按归属项目现查现行 PM。
 */
export function liveDispatchedTabs(registry: RegistryTabView[]): Map<string, RegistryTabView & { sessionId: string }> {
	const out = new Map<string, RegistryTabView & { sessionId: string }>();
	for (const t of registry) {
		if (!t.sessionFile || !t.dispatched || t.releasedAt) continue; // 手动/已交付：不在监控集
		const sessionId = sessionIdFromSessionFile(t.sessionFile);
		out.set(sessionId, { ...t, sessionId });
	}
	return out;
}

/**
 * 归属项目 -> 该项目现行 PM 会话 id（未释放 role=pm 行；一项目一 PM 硬规则）。
 * Attribution via sameRepo (watchdog-recipient-fix, 2026-12-06; same root
 * cause as delivery-routing-fix, second consumer point): worker rows carry
 * basename/worktree project paths while PM rows carry the full hub path, so
 * bare string comparison never matched -> PM got no alerts at all. Same-repo
 * semantics: git signature intersection (true same-repo, worktree<->main) or
 * directory-level nested prefix (hub<->code/). Multiple same-repo PM rows:
 * first hit in registry order (mirrors report-target). deps =
 * sameRepo injection surface (tests skip real git; default runs + caches).
 * manifest leg 2: primary judgment = declared identity equality (projectOf);
 * undeclared rows fall back to sameRepo - this is the gate-1 whitelist
 * fallback (taskbook item 5), old hubs keep today's alert routing.
 * Fail-closed kept: no PM / no attribution still null; recipients only from
 * the live set, never inferred from historical ledgers.
 */
export function currentPmSessionId(tabs: RegistryTabView[], project: string | undefined, deps?: SameRepoDeps): string | null {
	const rows = tabs.map((t) => ({
		project: t.project,
		sessionId: t.sessionFile ? sessionIdFromSessionFile(t.sessionFile) : undefined,
		role: t.role,
		releasedAt: t.releasedAt,
	}));
	return pmSessionIdForProject(rows, project, deps);
}

/**
 * 身份/相位过滤（目标态：无派遣身份的会话根本不进扫描集，而非打了再过滤）：
 * - 快照信号只保留「registry 内派遣中」会话（存活 ∧ 未回执/自退），并把
 *   origin 地址从 registry 直接带入——不再逐会话解析面包屑，也不再有
 *   “no dispatch breadcrumb” 噪声日志；
 * - 台账信号只保留 registry 内派遣中 tab（已交付/已自退/窗口已死的记录
 *   不再欠回报，overdue 不再误触）。
 */
export function filterToDispatched(
	registry: RegistryTabView[],
	ledgers: { originSessionId: string; updatedAt: string; tabs: Record<string, LedgerTabView> }[],
	snapshots: SnapshotView[],
): {
	ledgers: { originSessionId: string; updatedAt: string; tabs: Record<string, LedgerTabView> }[];
	snapshots: SnapshotView[];
	/** sessionId → origin 地址（来自 registry，不再解析面包屑）。 */
	origins: Map<string, string>;
} {
	const live = liveDispatchedTabs(registry);
	const liveLabels = new Set([...live.values()].map((t) => t.label));
	// origin-retire 单：origin 地址 = 归属项目现行 PM（每次扫描现查，PM 换人零迁移）。
	const origins = new Map<string, string>();
	for (const t of live.values()) {
		const target = t.reportTarget ?? currentPmSessionId(registry, t.project);
		if (target) origins.set(t.sessionId, target);
	}
	return {
		ledgers: ledgers.map((l) => ({
			...l,
			tabs: Object.fromEntries(Object.entries(l.tabs).filter(([label]) => liveLabels.has(label))),
		})),
		snapshots: snapshots.filter((s) => {
			if (!live.has(s.sessionId)) return false; // 自发/已退/窗口已死：不进扫描集
			if (!s.dispatched) return false;
			return true;
		}),
		origins,
	};
}

/*
 * 【已退役 2026-11-08】origin 地址解析（逐会话文件找 enter 面包屑）不再在
 * tick 路径使用：registry 自带 origin 地址，且旧路径会对每个无面包屑会话
 * 打 "no dispatch breadcrumb" 日志（实测噪声源）。保留函数供旧测试考古。
/**
 * origin 地址解析：在 sessions 根下找 `<...>_<sessionId>.jsonl`，读尾部
 * （面包屑在 session_start 落盘，尾部足够）找 enter 面包屑。非派遣 tab
 * 返回 null——正常 tab 零打扰。
 */
export function resolveOrigin(tabSessionId: string, sessionsRoot = join(homedir(), ".pi", "agent", "sessions")): {
	originSessionId: string;
} | null {
	if (!existsSync(sessionsRoot)) return null;
	for (const dir of readdirSync(sessionsRoot)) {
		const sub = join(sessionsRoot, dir);
		let names: string[];
		try {
			if (!statSync(sub).isDirectory()) continue;
			names = readdirSync(sub);
		} catch {
			continue;
		}
		const hit = names.find((n) => n.endsWith(`_${tabSessionId}.jsonl`));
		if (!hit) continue;
		try {
			const full = join(sub, hit);
			const size = statSync(full).size;
			const start = Math.max(0, size - 512 * 1024); // 尾部 512KB 足够覆盖面包屑
			const buf = readFileSync(full);
			const text = buf.subarray(start).toString("utf8");
			const lines = text.split("\n").slice(text.startsWith("{") ? 0 : 1); // 掐头防半行
			const entries = lines
				.filter((l) => l.trim().startsWith("{"))
				.map((l) => JSON.parse(l) as unknown);
			return findOriginInEntries(entries);
		} catch {
			return null;
		}
	}
	return null;
}

/* ------------------------------------------------------------------ */
/* ⑨ 交付唤起（拉模式短延迟，2026-11-10 拍板）                          */
/* ------------------------------------------------------------------ */

/**
 * 出向超时候选集（§15.4 #9）：mailbox 队列里全部未决 downlink（消费即删，
 * 队列里即未领取）。origin 地址：信封 sender.sessionId 优先，registry 补映射；
 * 两者皆无的下行无从告警，跳过（不虚报）。
 */
/**
 * origin 会话最后活动时间：origin 会话文件 mtime（ISO）。选型说明：会话文件
 * 在 origin 每回合都会落盘，mtime 是零估算、机械可靠的活跃信号。找不到会话
 * 文件（不在本机）→ null（保守：异常推送不注）。
 */
export function originSessionLastActive(
	originSessionId: string,
	sessionsRoot = join(homedir(), ".pi", "agent", "sessions"),
): string | null {
	if (!existsSync(sessionsRoot)) return null;
	let best = 0;
	let names: string[];
	try {
		names = readdirSync(sessionsRoot);
	} catch {
		return null;
	}
	for (const dir of names) {
		const sub = join(sessionsRoot, dir);
		try {
			if (!statSync(sub).isDirectory()) continue;
			const hit = readdirSync(sub).find((n) => n.endsWith(`_${originSessionId}.jsonl`));
			if (!hit) continue;
			best = Math.max(best, statSync(join(sub, hit)).mtimeMs);
		} catch {
			continue;
		}
	}
	return best > 0 ? new Date(best).toISOString() : null;
}

/**
 * 会话 id → 展示 label 的反查（补录四十六）：扫 registry 记下的会话文件目录，
 * 找 `<ts>_<sessionId>.jsonl`，取该行在 registry 的 label。找不到返回 undefined。
 * 只读、无副作用；registry 无此会话时是唯一能给出人读坐标的途径。
 */
function sessionFileLabel(sessionId: string, root: string): string | undefined {
	try {
		for (const t of scanRegistryTabs(root)) {
			if (!t.sessionFile) continue;
			if (sessionIdFromSessionFile(t.sessionFile) === sessionId) return t.label;
		}
	} catch {
		/* registry 不可读：无坐标 */
	}
	return undefined;
}

export function scanStuckDownlinks(dir: string, root: string): OutStuckView[] {
	if (!existsSync(dir)) return [];
	const reg = new Map<string, { origin?: string; label?: string; project?: string }>();
	// label → registry 行（补录四十六：收方会话不在 registry 时，用 label 反查项目）
	const regByLabel = new Map<string, { origin?: string; label?: string; project?: string }>();
	const scan = scanRegistryTabs(root);
	for (const t of scan) {
		if (!t.sessionFile) continue;
		const sid = sessionIdFromSessionFile(t.sessionFile);
		const row = { origin: currentPmSessionId(scan, t.project) ?? "", label: t.label, project: t.project };
		reg.set(sid, row);
		regByLabel.set(t.label, row);
	}
	const out: OutStuckView[] = [];
	for (const name of readdirSync(dir)) {
		if (!name.startsWith("dl-") || !name.endsWith(".json")) continue;
		try {
			const dl = JSON.parse(readFileSync(join(dir, name), "utf8")) as DownlinkEnvelope;
			if (dl?.kind !== "downlink" || !dl.targetSessionId) continue;
			const r = reg.get(dl.targetSessionId);
			const origin = dl.sender.sessionId ?? r?.origin;
			if (!origin) continue; // 无收件地址：唤起无从投递，不虚报
			// 收方坐标（补录四十六）：registry 有行用行；registry 无行（典型：route 到既有
			// 会话，不是派遣 tab）→ 退回 registry 里同 label 的行 / 会话文件反查，仍无则留空
			// 由 evaluateOutStuckSignals 填 `未知·<id 前 8 位>`（绝不 `?`）。
			const labelFromSessionFile = sessionFileLabel(dl.targetSessionId, root);
			const toLabel = r?.label ?? labelFromSessionFile ?? undefined;
			const byLabel = toLabel ? regByLabel.get(toLabel) : undefined;
			const toProject = r?.project ?? byLabel?.project ?? undefined;
			out.push({
				id: dl.id,
				toSessionId: dl.targetSessionId,
				...(toLabel ? { toLabel } : {}),
				...(toProject ? { toProject } : {}),
				queuedAt: dl.at,
				originSessionId: origin,
				// 发方标签（补录四十字段完整性）：信封 sender.label 是下行自带的来源事实
				...(dl.sender?.label ? { senderLabel: dl.sender.label } : {}),
			});
		} catch {
			/* unreadable: skip（polling 侧 own path 兜底） */
		}
	}
	return out;
}

/* ------------------------------------------------------------------ */
/* 状态与反馈记录（落盘）                                              */
/* ------------------------------------------------------------------ */

/**
 * 已知信箱地址表（会话 id → 地址）：扫邮箱目录里**现存邮件**的文件名前缀。
 *
 * 语义澄清（补录四十收口，实测踩过）：`writeMail` 的信封 `originSessionId` 就是**地址**，
 * 文件名也是 `<地址>-<ts>-<hex>.json`——**地址是目录内的键，不是目录名**。早期实现错把
 * `basename(mailboxDir)` 当地址回填，会把邮件投给一个叫「mailbox」的假会话
 * （实测：收件人解析成功、投递却飞到一个不存在的地址）。
 *
 * 该表的用途 = 回答「这个会话 id 在现有寻址体系里**有信箱**吗」；解析到就沿用同一个地址。
 * 扫不到（新会话尚无邮件）= 不在表里 → 调用方按未解析保守回退，绝不猜地址。
 */
/**
 * 已知信箱地址表（会话 id → 地址）：扫邮箱目录里**现存邮件**的信封 originSessionId。
 *
 * 语义澄清（补录四十收口，实测踩过）：`writeMail` 的信封 `originSessionId` 就是**地址**，
 * 短总线 id 时代（2026-11-26）文件名不再嵌会话 id，地址只认信封字段。早期实现错把
 * `basename(mailboxDir)` 当地址回填，会把邮件投给一个叫「mailbox」的假会话
 * （实测：收件人解析成功、投递却飞到一个不存在的地址）。
 *
 * 该表的用途 = 回答「这个会话 id 在现有寻址体系里**有信箱**吗」；解析到就沿用同一个地址。
 * 扫不到（新会话尚无邮件）= 不在表里 → 调用方按未解析保守回退，绝不猜地址。
 */
export function scanMailboxAddresses(mailboxDir: string): Record<string, string> {
	const out: Record<string, string> = {};
	try {
		for (const name of readdirSync(mailboxDir)) {
			if (!name.endsWith(".json")) continue;
			try {
				const parsed = JSON.parse(readFileSync(join(mailboxDir, name), "utf8")) as { originSessionId?: unknown };
				const sid = typeof parsed?.originSessionId === "string" ? parsed.originSessionId : "";
				if (sid) out[sid] = sid; // 地址 = 会话 id（writeMail 的寻址键），非目录名
			} catch {
				/* 坏信：跳过 */
			}
		}
	} catch {
		/* 目录不可读：空表 */
	}
	return out;
}

/**
 * 陈旧进程检测（补录四十，2026-11-17 用户明确否决外部 cron/timer 探针，只允许进程内路径）。
 *
 * 信号源 = 下行信封的 `sender.version`（发方发送时自报的扩展版本），比对方 = 收方进程
 * 的 `LOADED_CODE_VERSION`（模块首载冻结 = 该进程实际在跑的代码）。在**下行落地/领取**
 * 这一既有路径上顺手比一次，不需要任何定时器。
 *
 * 口径与 watchdog 自身版本对账同源（`versionsDiffer`：只比提交 SHA，`+dirty` 不参与，
 * unknown 不可比）：
 *  - 收方加载版与发方声明版不一致 → 收方进程旧（或发方旧），**如实告警**；
 *  - 收方加载版与**磁盘此刻**版不一致 → 收方进程跑的是过期代码（更直接的那一面）；
 *  - 两者都一致 / 任一侧 unknown → null（无告警，不制造噪点）。
 * 本函数零 IO、不落盘，只产出事实；调用方负责呈现。
 */
export interface StaleProcessVerdict {
	/** 本进程实际加载的扩展版本。 */
	loaded: string;
	/** 发方在下行信封里自报的版本（旧版发方可能没有 → 空串）。 */
	senderVersion: string;
	/** 磁盘此刻的扩展版本（传入现算值；untested/unknown 不判）。 */
	onDisk: string;
	/** 人读事实行（不一致时非空；一致时也给出收方事实，供日志使用）。 */
	detail: string;
	/** 是否检测到陈旧（收方旧 或 发方明显不同版）。 */
	stale: boolean;
}

export function inspectDownlinkVersion(
	senderVersion: string | undefined,
	loaded: string,
	onDisk: string,
): StaleProcessVerdict {
	const sender = senderVersion ?? "";
	const driftDisk = onDisk && onDisk !== "unknown" && versionsDiffer(loaded, onDisk);
	const driftSender = sender !== "" && versionsDiffer(loaded, sender);
	if (!driftDisk && !driftSender) {
		return {
			loaded,
			senderVersion: sender,
			onDisk,
			detail: `本进程扩展版本 ${loaded}${sender ? `（发方声明 ${sender}）` : "（发方未声明版本）"}`,
			stale: false,
		};
	}
	const parts: string[] = [];
	if (driftDisk) parts.push(`本进程加载 ${loaded} ≠ 磁盘 ${onDisk}（本进程跑的是过期代码）`);
	if (driftSender) parts.push(`发方声明 ${sender} ≠ 本进程加载 ${loaded}（两侧扩展版本不一致）`);
	return {
		loaded,
		senderVersion: sender,
		onDisk,
		stale: true,
		detail: `[扩展版本不一致] ${parts.join("；")}；新下行的行为可能已与本仓文档/看板口径不符，建议重载 pi`,
	};
}

/**
 * PM 收件人解析（补录四十，2026-11-17 用户拍板「watchdog 告警逐层归心」）：现取磁盘事实
 * 组装候选表交给纯函数 resolveAlertRecipient。三个候选表全部来自**已有磁盘路径**，不另立机制：
 *  ① registry：tab 会话 id → originSessionId（ownership 真源）+ 展示标签；
 *  ② mailbox 地址表：会话 id → 地址（= 该会话信箱在前缀寻址体系里的目录名）。
 *     **不能用会话 id 当邮箱名**（与 originSessionId 分属两套寻址，混用会投给不存在的会话）；
 *  ③ PM展示名表：会话 id → 「它派出的 tab 的 origin 标签」（看板无角色列时的展示名来源）。
 * 读盘失败一律当「表空」——解析不到就如实标注，回退现行为，不虚报也不猜地址。
 */
/**
 * PM 收件人解析（补录四十；origin-retire 单 2026-12-02 重写判据）：告警收件人 =
 * **该 tab 归属项目的现任 PM**（registry role=pm 未释放行 → 其会话 id）——
 * 不再消费行值出身（originSessionId 已退役）。候选顺序：归属 PM 现查 →
 * 信号自带 origin 兜底（out-stuck 信封 sender = 派遣方坐标，事件面事实）。
 * 解析不到如实标注 resolved:false，不猜地址（fail-closed）。
 */
export function resolveRecipientOnDisk(
	tabSessionId: string | undefined,
	signalOriginSessionId: string,
	root: string,
	mailboxDir: string,
): WatchRecipient {
	const tabs: Record<string, { originSessionId?: string; label?: string }> = {};
	const roleLabels: Record<string, string> = {};
	let owningPm: string | null = null;
	try {
		const scan = scanRegistryTabs(root);
		// tab 会话 id → 行（label/项目）；归属 PM 现查
		const bySid = new Map<string, RegistryTabView>();
		for (const t of scan) {
			const sid = t.sessionFile ? sessionIdFromSessionFile(t.sessionFile) : "";
			if (!sid) continue;
			bySid.set(sid, t);
			tabs[sid] = { label: t.label };
			roleLabels[sid] = t.label;
		}
		const own = tabSessionId ? bySid.get(tabSessionId) : undefined;
		if (own) {
			const rows = scan.map((t) => ({ ...t, sessionId: t.sessionFile ? sessionIdFromSessionFile(t.sessionFile) : undefined }));
			owningPm = reportTargetOf({ ...own, sessionId: tabSessionId }, rows);
		}
	} catch {
		/* 注册表不可读：空表（解析不到 → 如实标注） */
	}
	// 候选顺序：归属项目现行 PM（ownership 真源）优先，信号自带 origin 兜底。
	const candidates = [owningPm, signalOriginSessionId].filter(
		(v): v is string => typeof v === "string" && v.length > 0,
	);
	for (const sid of candidates) {
		const box = scanMailboxAddresses(mailboxDir)[sid];
		if (!box) continue;
		return { label: roleLabels[sid] ?? `会话 ${sid.slice(0, 8)}`, mailbox: box, originSessionId: sid, resolved: true };
	}
	const fallbackBox = candidates.length > 0 ? candidates[0] : signalOriginSessionId;
	return {
		label: RECIPIENT_UNRESOLVED,
		mailbox: fallbackBox,
		originSessionId: signalOriginSessionId,
		resolved: false,
	};
}

const wdDir = (root: string) => join(root, "watchdog");
const statePath = (root: string) => join(wdDir(root), "state.json");
const eventsPath = (root: string) => join(wdDir(root), "events.json");
const configPath = (root: string) => join(root, "watchdog.json");

function loadState(root: string): WatchdogState {
	try {
		const parsed = JSON.parse(readFileSync(statePath(root), "utf8")) as WatchdogState;
		if (parsed && typeof parsed.lastAlertAt === "object") return parsed;
	} catch {
		/* 无状态/坏文件：从空开始 */
	}
	return { lastAlertAt: {} };
}

export function loadEvents(root: string): WatchdogEvent[] {
	try {
		const parsed = JSON.parse(readFileSync(eventsPath(root), "utf8")) as unknown;
		if (Array.isArray(parsed)) return parsed.filter((e) => e && typeof (e as WatchdogEvent).id === "string");
	} catch {
		/* 无记录：空 */
	}
	return [];
}

function saveEvents(root: string, events: WatchdogEvent[]): void {
	mkdirSync(wdDir(root), { recursive: true });
	writeFileSync(eventsPath(root), JSON.stringify(events, null, "\t"));
}

/** origin 侧标注接口（watchdog_events 工具用）：返回是否改动了文件。 */
export function annotateEventOnDisk(root: string, id: string, verdict: Verdict): boolean {
	const events = loadEvents(root);
	const { events: next, results } = annotateEventsByIds(events, [id], verdict);
	if (next !== events) saveEvents(root, next);
	return results[0]?.status === "annotated";
}

/** 批量落盘（显式 id 列表）：只 load/save 一次，逐条幂等。 */
export function annotateByIdsOnDisk(
	root: string,
	ids: string[],
	verdict: Verdict,
): BatchAnnotateResult[] {
	const events = loadEvents(root);
	const { events: next, results } = annotateEventsByIds(events, ids, verdict);
	if (next !== events) saveEvents(root, next);
	return results;
}

/** 批量落盘（按 kind 的 pending 事件）：只动未标注的，防误伤已有判定。 */
export function annotatePendingByKindOnDisk(
	root: string,
	kind: SignalKind,
	verdict: Verdict,
): string[] {
	const events = loadEvents(root);
	const { events: next, annotated } = annotatePendingByKind(events, kind, verdict);
	if (next !== events) saveEvents(root, next);
	return annotated;
}

/* ------------------------------------------------------------------ */
/* tick（单次扫描；导出供测试）                                        */
/* ------------------------------------------------------------------ */

export interface WatchdogTickDeps {
	stateRoot: string;
	/** Synthetic /proc root (tests only; undefined = the real kernel table). */
	procRoot?: string;
	mailboxDir: string;
	sessionsRoot?: string;
	config?: WatchdogRunConfig;
	now?: () => number;
	log?: (msg: string) => void;
	/** 存活核对（补录十七沿革，与 GC 共享判定）：sessionId→windowId 映射（判定键 = sessionId）。缺省 = 不做窗口核对。 */
	windowIdBySessionId?: WindowIdBySessionId;
	/** tmux 存活 windowId 集合。与上者同时给出才启用 turn-hung 告警前存活核对。 */
	aliveWindowIds?: Set<string>;
	/** 补录十八沿革：会话新鲜 sessionId 集（无映射行的第二判定路径）。 */
	fresh?: FreshContext;
	/** 进程实际加载的代码版本（默认 = 模块首载冻结的 LOADED_CODE_VERSION；测试可注入）。 */
	version?: string;
	/** 现算磁盘版本（默认 computeCodeVersion；测试可注入模拟升级）。 */
	versionNow?: () => string;
	/** 版本不一致时的回调（通知用户重载；每进程一次由调用方保证）。 */
	onVersionDrift?: (loaded: string, onDisk: string) => void;
}

/**
 * 存活核对（补录十七，修「tab 已关闭仍反复告警」）：turn-hung 在 emit 前先
 * 核对窗口与进程是否存活（与台账 GC 共享 isSessionAlive 单一判定，键 = sessionId）；
 * 已消亡相位行在 evaluateSignals 入口即被过滤。旧 overdue/silent-idle 信号已
 * 退役（见 watchdog-core 头部信号面）。
 */
export function filterDeadSignals(
	signals: WatchSignal[],
	windowIdBySessionId: WindowIdBySessionId | undefined,
	aliveWindowIds: Set<string> | undefined,
	fresh?: FreshContext,
	liveness?: { stateRoot?: string; procRoot?: string },
): WatchSignal[] {
	return signals.filter(
		(s) =>
			s.kind !== "turn-hung" ||
			isSessionAlive(s.tabSessionId, windowIdBySessionId, aliveWindowIds, fresh, liveness),
	);
}

/** E2 异常事件种类（2026-11-11 实质变化判据）：计数不可见、需看板注入/催办的信号面。
 *  退化模式矩阵单（2026-12-02）：tool-loop / output-repetition 收进异常面（A 类告警）。 */
export const E2_KINDS: ReadonlySet<string> = new Set([
	"provider-error", "err-burst", "tool-void-burst", "out-stuck", "turn-hung",
	"tool-loop", "output-repetition",
	// watchdog-abn-turn-end 单（2026-12-08）：进异常面（看板标异常 + 首报 + 催办）
	"abn-turn-end",
]);

/**
 * 异常信号扫描（2026-11-11 实质变化判据抽取）：评全部信号面（供 board.ts
 * E2 事件收录与催办共用；watchdog 不再首报异常——首报 = 看板注入）。
 */
export function scanAnomalySignals(
	deps: Pick<WatchdogTickDeps, "stateRoot" | "mailboxDir" | "windowIdBySessionId" | "aliveWindowIds" | "fresh" | "procRoot">,
	th: WatchdogThresholds,
	now: number,
	opts?: { abnTurnAlerted?: ReadonlySet<string> },
): WatchSignal[] {
		// 身份/相位过滤（目标态）：无派遣身份的会话根本不进扫描集。
		const { ledgers, snapshots, origins } = filterToDispatched(
			scanRegistryTabs(deps.stateRoot),
			scanLedgers(deps.stateRoot),
			scanSnapshots(deps.stateRoot),
		);
		// 2026-11-11 收缩：状态提醒类（⚑/回执挂账/轮次/龄/ctx/单命令/silent-idle）
		// 全部移入看板信息层，不再评信号——此处只留纯异常五信号。
		// ⑩ 出向超时（§15.4 #9）+ 收方相位检查（2026-11-24 假阳性修复）：快照集
		// 转收方相位视图——回合内且健康不告警（正常排队），空闲超阈/已退才告警。
		const receiverPhases = snapshots.map((sh) => ({
			sessionId: sh.sessionId,
			phase: sh.phase,
			...(sh.lastEventAt ? { lastEventAt: sh.lastEventAt } : {}),
		}));
		const out = filterDeadSignals(
			evaluateSignals(ledgers, snapshots, th, now, { abnTurnAlerted: opts?.abnTurnAlerted }),
			deps.windowIdBySessionId,
			deps.aliveWindowIds,
			deps.fresh,
			// U1: the liveness judgment reads declarations from the tick's state root
			// (and the synthetic proc table when the caller supplies one).
			{ stateRoot: deps.stateRoot, ...(deps.procRoot ? { procRoot: deps.procRoot } : {}) },
		)
		.concat(evaluateOutStuckSignals(scanStuckDownlinks(deps.mailboxDir, deps.stateRoot), th, now, receiverPhases));
		// origin 地址由 registry 直接供（不再逐会话解析面包屑）
		for (const s of out) {
			if (!s.originSessionId) {
				const origin = origins.get(s.tabSessionId);
				if (origin) s.originSessionId = origin;
			}
		}
		return out.filter((s) => s.originSessionId); // 无收件人不告警（理论上已不会发生）
}

/**
 * 催办兜底（2026-11-11 拍板语义重写）：watchdog 不再首报异常（首报 = 看板
 * 注入，E2 异常随实质变化事件呈现给 origin）。新职责 = 监测「异常事件已注入
 * origin 但超 T 分钟（PI_PPS_WD_URGE_MIN，默认 30）无处置动作」→ 主动注入
 * 催办信封（跨进程走投递队列，信封带数据：哪个 tab、原始异常、已等待时长）。
 * 处置动作判据：该 tab 出现 ack/处置登记（投影 lastDisposition 晚于注入时刻）、
 * 欠账清零或已退场，任一即解除，不再催办；同事件终身催办一次。
 */
export function runWatchdogTick(deps: WatchdogTickDeps): void {
	const now = (deps.now ?? Date.now)();
	const log = deps.log ?? (() => {});
	// 版本对齐（单 4）：加载版 ≠ 磁盘版 ⇒ 本进程跑的是过期代码，**拒绝发告警**
	// （宁可静默，不可发旧口径/已退役信号）。选择「拒绝发告警」而非进程内自退：
	// watchdog 是 pi 进程内的 setInterval，替不了宿主进程；自退由 startWatchdog
	// 在该判定成立时停掉 ticker（等价退出，且可通知用户重载）。
	const loadedVersion = deps.version ?? LOADED_CODE_VERSION;
	const onDiskVersion = (deps.versionNow ?? (() => computeCodeVersion()))();
	if (versionsDiffer(loadedVersion, onDiskVersion)) {
		log(`version drift: loaded ${loadedVersion} ≠ repo ${onDiskVersion} — refusing to alert (reload pi to load new code)`);
		deps.onVersionDrift?.(loadedVersion, onDiskVersion);
		return;
	}
	let fileRaw: string | undefined;
	try {
		fileRaw = readFileSync(configPath(deps.stateRoot), "utf8");
	} catch {
		/* 无 watchdog.json：默认启用，正常 */
	}
	const config = deps.config ?? resolveWatchdogConfig(process.env, fileRaw);
	if (!config.enabled) return; // 一键关：零打扰
	const state = loadState(deps.stateRoot);
	// abn-turn-end 去重集（watchdog-abn-turn-end 单）：从状态重建，本次新告的回合写回。
	const abnTurnAlerted = new Set(Object.keys(state.abnTurnAlerted ?? {}));
	const abnTurnAlertedNext: Record<string, string> = { ...(state.abnTurnAlerted ?? {}) };
	const signals = scanAnomalySignals(deps, config.thresholds, now, { abnTurnAlerted });
	// 可观测（单 4 必修 3）：每轮 tick 输出版本戳 + 信号面清单（debug 开关下）。
	log(
		`tick @ ${new Date(now).toISOString()} version=${loadedVersion} signals=[${WATCHDOG_SIGNAL_KINDS.join(",")}] hits=${signals.length}`,
	);
	const urgeMs = resolveUrgeMin(process.env) * 60000;
	const proj = readProjection(deps.stateRoot);
	const urged: { originSessionId: string; line: string; recipient?: WatchRecipient }[] = [];
	const onceNext: Record<string, string> = {};
	// S6（看板推送口径 v2）：异常由 watchdog 直接推送**异常信息本身**——类型+哪个
	// tab+证据行（detail 内含失败次数/挂死时长/命令分类）+发现时间，让 origin 一眼
	// 可处置；看板行同时标异常（双面可见）。同指纹只报一次（跨重启由 state 去重）。
	const reportedNext: Record<string, string> = {};
	// 收件人解析（补录四十，PM逐层归心）：每条信号解析成「该 tab 的 origin/PM」——
	// 命中即定向投递该会话邮箱；解析不到保守回退现行为（liveOrigins 校验后照旧投递），
	// 并在正文/事件里如实标注「收件人未解析」。解析结果挂到 signal.recipient 上，
	// appendEvents 落事件时一并留痕（事故后可从事件里读回收件人链）。
	const recipientFor = (s: WatchSignal): WatchRecipient => {
		const r = resolveRecipientOnDisk(s.tabSessionId, s.originSessionId, deps.stateRoot, deps.mailboxDir);
		s.recipient = r;
		return r;
	};
	const anomalies: { originSessionId: string; line: string; signal: WatchSignal }[] = [];
	try {
		const stampOf = new Date(now).toISOString();
		for (const s of signals) {
			if (!E2_KINDS.has(s.kind)) continue;
			const fp = `anom:${s.kind}:${s.tabLabel}`;
			if (state.reported?.[fp]) continue;
			reportedNext[fp] = stampOf;
			// abn-turn-end 去重落账（watchdog-abn-turn-end 单）：同一异常回合终身只报一次
			if (s.kind === "abn-turn-end" && s.abnTurnId) {
				abnTurnAlertedNext[`abn:${s.tabSessionId}:${s.abnTurnId}`] = stampOf;
			}
			const rcpt = recipientFor(s);
			anomalies.push({
				originSessionId: s.originSessionId,
				signal: s,
				line:
					`[watchdog·异常] ${s.tabLabel}（${s.tabProject}）${s.kind}：${s.detail}` +
					`（发现 ${stampOf.slice(11, 16)}；证据行即本条，处置后本条不再催办；${recipientLine(rcpt)}）` +
					// 补录四十六：归心字段机械可解析行（tab/project/delivery/sender/session）
					`\n${kvLine(s)}`,
			});
		}
	} catch {
		/* 首报组装失败不阻断催办 */
	}
	for (const s of signals) {
		if (!E2_KINDS.has(s.kind)) continue;
		const fp = `anom:${s.kind}:${s.tabLabel}`;
		const presentedAt = presentedAnomaly.get(fp);
		if (!presentedAt) continue; // 未注入过（看板没报过）：催办无从谈起
		if (state.urgedOnce?.[fp]) continue; // 同事件终身催办一次
		const pMs = Date.parse(presentedAt);
		if (!Number.isFinite(pMs) || now - pMs < urgeMs) continue; // 未超阈
		// 处置动作判据：该 tab 欠账清零 / 有晚于注入时刻的处置登记 / 已退场 → 解除
		if (proj.degraded) continue; // 投影不可用：保守不催
		const t = projectionRowFor(proj, { label: s.tabLabel });
		// 解除判据（2026-11-11 审计必修 4）：欠账清零 / 已退场 / 晚于注入时刻的处置登记 /
		// 晚于注入时刻的人工干预（steer/abort）。原实现把 lastDisposition 的值当对象取
		// settledAt——投影存的是档位字符串，恒 undefined → 该分支永假。
		const handled =
			!t || t.unacked.size === 0 || TERMINAL_PHASES.has(t.phase) ||
			[...t.lastDispositionAt.values()].some((at) => {
				const ts = Date.parse(at);
				return Number.isFinite(ts) && ts >= pMs;
			}) ||
			(t.lastInterventionAt ? Date.parse(t.lastInterventionAt) >= pMs : false);
		if (handled) continue;
		const waited = Math.round((now - pMs) / 60000);
		onceNext[fp] = new Date(now).toISOString();
		// 催办同样归心（补录四十收口）：催办针对同一异常信号，收件人应与首报一致——
		// 否则「首报进 PM、催办回旧 origin」会把同一条异常拆到两个角色，归心半途而废。
		const rcpt = recipientFor(s);
		urged.push({
			originSessionId: s.originSessionId,
			line:
				`[watchdog·催办] ${s.tabLabel} 的异常 ${s.kind} 已于看板注入但 ${waited} 分钟无处置动作（证据：${s.detail}；处置即解除；${recipientLine(rcpt)}）` +
				`\n${kvLine(s)}`,
			recipient: rcpt,
		});
	}
	if (urged.length === 0 && anomalies.length === 0) return;
	// 单 1 必修 5：收件人只能来自「活的派遣 tab 的 origin」——绝不从历史
	// delivery-ledger 反推收件人（那会把信寄给已经没了的会话）。
	// origin-retire 单：收件人只能来自「活的归属 PM」——现行 PM 会话 id 集 + 活 tab
	// 会话 id 集；绝不从历史 delivery-ledger 反推收件人（那会把信寄给已经没了的会话）。
	const liveOrigins = new Set<string>();
	try {
		const scan = scanRegistryTabs(deps.stateRoot);
		const projects = new Set<string>();
		for (const t of liveDispatchedTabs(scan).values()) {
			liveOrigins.add(t.sessionId);
			if (t.reportTarget) liveOrigins.add(t.reportTarget);
			if (t.project) projects.add(t.project);
		}
		for (const p of projects) {
			const pm = currentPmSessionId(scan, p);
			if (pm) liveOrigins.add(pm);
		}
	} catch {
		/* 注册表不可读：不寄（保守，不瞎投） */
	}
	// 收件人解析命中（补录四十）：PM由 registry ownership 解析得出，按**同一个活 origin
	// 集合**校验后定向投递（不绕过「绝不投给已死会话」这条硬规矩——解析到的行可能已退出）。
	// 未解析 = 走现行为（下面 liveOrigins 过滤）。收件人表 = 投递地址 → 该地址的信号行。
	const recipientOf = (s: WatchSignal | undefined) => (s?.recipient?.resolved ? s.recipient : undefined);
	const liveResolved = (s: WatchSignal | undefined): boolean => {
		const r = recipientOf(s);
		return !!r && liveOrigins.has(r.originSessionId);
	};
	if (log && signals.some((s) => s.recipient && !s.recipient.resolved)) {
		log("recipient unresolved for some signal(s): falling back to current behaviour");
	}
	const keptAnomalies = anomalies.filter((a) => liveResolved(a.signal) || liveOrigins.has(a.originSessionId));
	const keptUrged = urged.filter(
		(u) => (u.recipient?.resolved && liveOrigins.has(u.recipient.originSessionId)) || liveOrigins.has(u.originSessionId),
	);
	const droppedAnoms = anomalies.filter((a) => !keptAnomalies.includes(a));
	const droppedUrged = urged.filter((u) => !keptUrged.includes(u));
	const dropped = droppedAnoms.length + droppedUrged.length;
	// Dropped-origin trail (watchdog-recipient-fix 2026-12-06, deliverable 2):
	// lines dropped because their origin is not among live dispatched tabs / live
	// PMs were previously only debug-logged — double-blind (detection visible on
	// the board via scanAnomalySignals, notification silently lost). Each dropped
	// line now leaves a `dropped-origin` watchdog event in events.jsonl (visible
	// in the tab_board anomaly/feedback layer, annotatable real/false-alarm).
	// NOT in E2_KINDS: no board anomaly counting, no urging, calibration data
	// (five-signal sample) untouched.
	const droppedSignals: WatchSignal[] = [];
	if (dropped > 0) {
		log(`dropped ${dropped} line(s): origin not among live dispatched tabs`);
		for (const a of droppedAnoms) {
			droppedSignals.push({
				kind: "dropped-origin",
				originSessionId: a.originSessionId,
				tabSessionId: a.signal.tabSessionId,
				tabLabel: a.signal.tabLabel,
				tabProject: a.signal.tabProject,
				detail: `dropped: origin ${a.originSessionId} not among live dispatched tabs / live PMs (original kind ${a.signal.kind}; 1 of ${dropped} dropped this tick)`,
				at: new Date(now).toISOString(),
			});
		}
		for (const u of droppedUrged) {
			droppedSignals.push({
				kind: "dropped-origin",
				originSessionId: u.originSessionId,
				tabSessionId: "",
				tabLabel: "watchdog",
				tabProject: "?",
				detail: `dropped urge: origin ${u.originSessionId} not among live dispatched tabs / live PMs (1 of ${dropped} dropped this tick)`,
				at: new Date(now).toISOString(),
			});
		}
	}
	if (keptAnomalies.length === 0 && keptUrged.length === 0 && droppedSignals.length === 0) return;
	anomalies.length = 0;
	anomalies.push(...keptAnomalies);
	urged.length = 0;
	urged.push(...keptUrged);
	// 阈值反馈记录：先记 events（拿到 id），邮件行内引用（watchdog_events 注释流依赖）
	const stamp = new Date(now).toISOString().replace(/[^0-9]/g, "");
	// 催办事件独立 kind（2026-11-11 审计）：此前伪造成 err-burst 会污染阈值校准数据
	// （watchdog_events 标注「real/false-alarm」会把催办混进 err-burst 样本）。
	const reportSignals: WatchSignal[] = anomalies.map((a) => a.signal);
	const fakeSignals: WatchSignal[] = urged.map((u) => ({
		kind: "watchdog-urge",
		originSessionId: u.originSessionId,
		tabSessionId: "",
		tabLabel: "watchdog",
		tabProject: "?",
		detail: u.line,
		at: new Date(now).toISOString(),
	}));
	const { events, created } = appendEvents(loadEvents(deps.stateRoot), [...reportSignals, ...fakeSignals, ...droppedSignals], (i) => `wd-${stamp}-${i}`);
	const idOf = new Map(created.map((e, i) => [i, e.id]));
	const byOrigin = new Map<string, { lines: string[]; kinds: Set<"anomaly" | "urge"> }>();
	const push = (origin: string, line: string, kind: "anomaly" | "urge") => {
		const box = byOrigin.get(origin) ?? { lines: [], kinds: new Set<"anomaly" | "urge">() };
		box.lines.push(line);
		box.kinds.add(kind);
		byOrigin.set(origin, box);
	};
	// 投递地址（补录四十）：解析命中的 PM按该会话地址定向；未解析 = 现行为（信封 origin 本址）。
	// 地址来自 scanMailboxAddresses（文件名前缀，与 listMailFor 同一寻址口径）。
	const addr = scanMailboxAddresses(deps.mailboxDir);
	for (let i = 0; i < anomalies.length; i++) {
		const a = anomalies[i];
		const r = recipientOf(a.signal);
		const target = (r && addr[r.originSessionId]) || a.originSessionId;
		push(target, `${a.line} {event ${idOf.get(i)}}`, "anomaly");
	}
	// 催办同口径归心（补录四十收口）：解析命中的 PM按该会话地址定向，未解析 = 现行为。
	urged.forEach((u, i) => {
		const r = u.recipient?.resolved ? u.recipient : undefined;
		const target = (r && addr[r.originSessionId]) || u.originSessionId;
		push(target, `${u.line} {event ${idOf.get(i + anomalies.length)}}`, "urge");
	});
	for (const [originSessionId, box] of byOrigin) {
		const lines = box.lines;
		const mail = writeWatchdogMail({
			kind: "delivery",
			originSessionId,
			from: { label: "watchdog", project: "pps-watchdog" },
			delivery: {
				kind: "系统通知",
				text: lines.join("\n"),
				// 单 1 必修 6：结构化子类（不靠正文子串判是不是催办）；不设 wake 字段——
				// 自由布尔已删（2026-11-12 紧急唤醒通道落地），催办本就靠看板间接唤醒。
				system: {
					type: "watchdog",
					// 结构化子类（来自信号种类，不看正文）：纯催办 = urge；含首报 = anomaly
					subtype: box.kinds.size === 1 && box.kinds.has("urge") ? "urge" : "anomaly",
					// 单 4 必修 3：信封带产生它的版本——「旧进程发的旧格式」一眼可辨
					version: loadedVersion,
				},
				tabSessionId: "",
			},
			at: new Date(now).toISOString(),
		}, { dir: deps.mailboxDir });
		if (!mail) continue; // chokepoint 拦截（自产/无血统）：零邮件零事件
		log(`reported/urged ${lines.length} anomaly line(s) -> ${originSessionId}`);
	}
	mkdirSync(wdDir(deps.stateRoot), { recursive: true });
	writeFileSync(statePath(deps.stateRoot), JSON.stringify({
		...state,
		urgedOnce: { ...(state.urgedOnce ?? {}), ...onceNext },
		reported: { ...(state.reported ?? {}), ...reportedNext },
		abnTurnAlerted: abnTurnAlertedNext,
	}, null, "\t"));
	saveEvents(deps.stateRoot, events);
}
/* ------------------------------------------------------------------ */
/* 常驻调度（扩展接线）                                                */
/* ------------------------------------------------------------------ */

export interface WatchdogHandle {
	stop(): void;
}

/**
 * 扩展常驻调度：session_start 起扫、session_shutdown 停。tick 异常静默
 * （下个 tick 重来）；interval 可 env 覆盖。
 */
export function startWatchdog(opts: {
	stateRoot?: string;
	mailboxDir: string;
	sessionsRoot?: string;
	intervalMs?: number;
	log?: (msg: string) => void;
	/** 版本不一致（磁盘代码比本进程新）时的通知回调；ticker 随后自停。 */
	onVersionDrift?: (loaded: string, onDisk: string) => void;
}): WatchdogHandle {
	const stateRoot = opts.stateRoot || process.env[WD_STATE_ROOT_ENV_VAR] || join(homedir(), ".pi", "agent", "pi-tab-orchestra");
	const raw = Number(process.env[WD_INTERVAL_ENV_VAR] ?? "");
	const intervalMs =
		opts.intervalMs ?? (Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_WD_INTERVAL_MS);
	// 启动即首扫（补 pi 不在窗口内攒下的异常；磁盘冷却状态防重复）。
	// 存活核对（补录十七）：每个 tick 先取 tmux 存活窗口集合（失败则本轮
	// 不做窗口核对，退回旧行为），再跑同步扫描。
	const fetchAlive = async (): Promise<{
		windowIdBySessionId?: WindowIdBySessionId;
		aliveWindowIds?: Set<string>;
		fresh?: FreshContext;
	}> => {
		try {
			const r = await adapter().listWindowsRaw();
			if (r.code !== 0) return {};
			// 归属模型单一装配器（2026-11-24 重构单沿革）：存活三件套一次装配，不再手拼。
			const m = buildOwnershipModel({ windows: parseListWindows(r.stdout), registryRows: scanRegistryTabs(stateRoot), freshSessions: snapshotFreshSessions(stateRoot) });
			return { windowIdBySessionId: m.windowIdBySessionId, aliveWindowIds: m.aliveWindowIds, fresh: m.fresh };
		} catch {
			return {};
		}
	};
	// 版本对齐（单 4）：本进程加载的代码 vs 磁盘此刻的代码。不一致 = 有人在跑旧版
	// 扩展（pi 未重载），此时 watchdog 自停 ticker（等价「主动退出」）+ 通知用户，
	// 绝不再发旧口径/已退役信号。
	const loadedVersion = LOADED_CODE_VERSION;
	let stopped = false;
	let driftNotified = false;
	const stop = (reason: string): void => {
		if (stopped) return;
		stopped = true;
		clearInterval(timer);
		(opts.log ?? (() => {}))(`stopped: ${reason}`);
	};
	const tickOnce = async (): Promise<void> => {
		try {
			const alive = await fetchAlive();
			runWatchdogTick({
				stateRoot,
				mailboxDir: opts.mailboxDir,
				...(opts.log ? { log: opts.log } : {}),
				...alive,
				version: loadedVersion,
				...(opts.onVersionDrift
					? {
							onVersionDrift: (loaded, onDisk) => {
								if (!driftNotified) {
									driftNotified = true;
									opts.onVersionDrift?.(loaded, onDisk);
								}
								stop(`version drift ${loaded} → ${onDisk}`);
							},
						}
					: {}),
			});
		} catch (err) {
			(opts.log ?? (() => {}))(`tick failed: ${err instanceof Error ? err.message : String(err)}`);
		}
	};
	void tickOnce();
	const timer: ReturnType<typeof setInterval> = setInterval(() => void tickOnce(), intervalMs);
	timer.unref?.();
	return {
		stop(): void {
			clearInterval(timer);
		},
	};
}
