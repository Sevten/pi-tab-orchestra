/**
 * watchdog — 扩展常驻的 tab 异常看门狗调度器（DESIGN-final §7 Phase 9，
 * ▲已决 2026-11-08：形态定为扩展常驻 setInterval，外部脚本/cron 形态退役）。
 *
 * 与邮箱轮询同级的 setInterval，随 pps 扩展生命周期启停；只在**非派遣**
 * 会话（origin 侧）启动——被派遣 tab 的进程不参与轮询（它是被观察对象，
 * 也省一份 IO；多 origin 并存时共享磁盘冷却状态天然去重）。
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
import { writeMail } from "./mailbox.ts";
import { sessionIdFromSessionFile } from "./snapshot.ts";
import type { DownlinkEnvelope } from "./downlink.ts";
import { execTmux, parseListWindows, LIST_FORMAT } from "./tabs.ts";
import {
	annotateEvent,
	appendEvents,
	evaluateDebtSignals,
	evaluateDeliveryWakeSignals,
	evaluateOutStuckSignals,
	evaluateSignals,
	findOriginInEntries,
	formatAlert,
	formatWakeLine,
	pruneAndFilter,
	type DebtLedgerView,
	type LedgerTabView,
	type OutStuckView,
	type SnapshotView,
	type Verdict,
	type WatchdogEvent,
	type WatchdogState,
	type WatchdogThresholds,
	type WakeDeliveryView,
} from "./watchdog-core.ts";
import { readProjection } from "./projection.ts"; // P3a：事件投影叠加
import { DELIVERY_LEDGER_VERSION, type DeliveryLedger } from "./dispositions.ts";
import {
	isTabAliveByLabel,
	freshLabelsFromSnapshots,
	resolveLegacyFreshMs,
	type LegacyAliveContext,
	type WindowIdByLabel,
} from "./reconcile-core.ts";
import { ctlDir } from "./snapshot.ts";
import type { WatchSignal } from "./watchdog-core.ts";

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
		join(homedir(), ".pi", "agent", "pi-project-switcher")
	);
}

/** watchdog.json：{"enabled": false} 一键关；其余键同阈值 env（驼峰）。 */
export interface WatchdogFileConfig {
	enabled?: boolean;
	questionMin?: number;
	turnHungMin?: number;
	ageOverMin?: number;
	turnsMax?: number;
	ctxNearCompactPercent?: number;
	cmdMin?: number;
	overdueMin?: number;
	idleMin?: number;
	errBurst?: number;
	cooldownMin?: number;
	globalCooldownMin?: number;
	debtQuestionMin?: number;
	receiptUnhandledMin?: number;
	deliveryWakeIdleMin?: number;
	outStuckMin?: number;
	toolVoidBurstMax?: number;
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
			questionMin: pick(envNum(env.PI_PPS_WD_QUESTION_MIN), fileNum(file.questionMin), 30),
			turnHungMin: pick(envNum(env.PI_PPS_WD_TURN_HUNG_MIN), fileNum(file.turnHungMin), 20),
			ageOverMin: pick(envNum(env.PI_PPS_WD_AGE_OVER_MIN), fileNum(file.ageOverMin), 120),
			turnsMax: pick(envNum(env.PI_PPS_WD_TURNS_MAX), fileNum(file.turnsMax), 80),
			ctxNearCompactPercent: pick(envNum(env.PI_PPS_WD_CTX_NEAR_COMPACT), fileNum(file.ctxNearCompactPercent), 85),
			cmdMin: pick(envNum(env.PI_PPS_WD_CMD_MIN), fileNum(file.cmdMin), 10),
			overdueMin: pick(envNum(env.PI_PPS_WD_OVERDUE_MIN), fileNum(file.overdueMin), 60),
			errBurst: pick(envNum(env.PI_PPS_WD_ERR_BURST), fileNum(file.errBurst), 3),
			cooldownMin: pick(envNum(env.PI_PPS_WD_COOLDOWN_MIN), fileNum(file.cooldownMin), 60),
			globalCooldownMin: pick(envNum(env.PI_PPS_WD_GLOBAL_COOLDOWN_MIN), fileNum(file.globalCooldownMin), 5),
			debtQuestionMin: pick(envNum(env.PI_PPS_WD_DEBT_QUESTION_MIN), fileNum(file.debtQuestionMin), 30),
			receiptUnhandledMin: pick(envNum(env.PI_PPS_WD_RECEIPT_STALE_MIN), fileNum(file.receiptUnhandledMin), 24 * 60),
			deliveryWakeIdleMin: pick(envNum(env.PI_PPS_DELIVERY_WAKE_IDLE_MIN), fileNum(file.deliveryWakeIdleMin), 10),
			outStuckMin: pick(envNum(env.PI_PPS_WD_OUT_STUCK_MIN), fileNum(file.outStuckMin), 30),
			toolVoidBurstMax: pick(envNum(env.PI_PPS_WD_TOOL_VOID_MAX), fileNum(file.toolVoidBurstMax), 3),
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
 * 会话新鲜 label 集（补录十八）：扫 ctl 快照文件（缓存非记录），mtime 或
 * lastEventAt 在 legacy 新鲜阈值内 → 该 label 视为「会话近期有活动」。
 * 异常返回空集（判定退化为保守存活，不误报）。
 */
export function snapshotFreshLabels(stateRoot: string): Set<string> {
	try {
		const ctl = ctlDir(stateRoot);
		if (!existsSync(ctl)) return new Set();
		const freshMs = resolveLegacyFreshMs();
		const nowMs = Date.now();
		const entries: { label?: string; mtimeMs?: number; lastEventAt?: string }[] = [];
		for (const name of readdirSync(ctl)) {
			if (!name.endsWith(".status.json")) continue;
			try {
				const st = statSync(join(ctl, name));
				let label: string | undefined;
				let lastEventAt: string | undefined;
				try {
					const parsed = JSON.parse(readFileSync(join(ctl, name), "utf8")) as { label?: unknown; lastEventAt?: unknown };
					if (typeof parsed?.label === "string") label = parsed.label;
					if (typeof parsed?.lastEventAt === "string") lastEventAt = parsed.lastEventAt;
				} catch {
					/* 坏快照：只用 mtime */
				}
				entries.push({ label, mtimeMs: st.mtimeMs, lastEventAt });
			} catch {
				/* 竞态删除：跳过 */
			}
		}
		return freshLabelsFromSnapshots(entries, freshMs, nowMs);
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
	/** 派遣身份（origin 地址）；手动开窗无。 */
	originSessionId?: string;
	/** 已回执/自退 → 不再计“在写/在跑”。 */
	releasedAt?: string;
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

/** 派遣中（存活 ∧ 未交付）的 tab：sessionId → 完整记录。 */
export function liveDispatchedTabs(registry: RegistryTabView[]): Map<string, RegistryTabView & { sessionId: string; originSessionId: string }> {
	const out = new Map<string, RegistryTabView & { sessionId: string; originSessionId: string }>();
	for (const t of registry) {
		if (!t.sessionFile || !t.originSessionId || t.releasedAt) continue; // 手动/已交付：不在监控集
		const sessionId = sessionIdFromSessionFile(t.sessionFile);
		out.set(sessionId, { ...t, sessionId, originSessionId: t.originSessionId });
	}
	return out;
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
	const origins = new Map<string, string>();
	for (const [sessionId, t] of live) origins.set(sessionId, t.originSessionId);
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
 * origin 会话最后活动时间：origin 会话文件 mtime（ISO）。选型说明：会话文件
 * 在 origin 每回合（含 watchdog 邮件注入的 followUp 回合）都会落盘，mtime
 * 是零估算、机械可靠的活跃信号；台账 updatedAt 反映的是 tab 侧事件而非 origin
 * 活动，不可用。找不到会话文件（不在本机）→ null（保守不唤）。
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
 * 未消费投递扫描（唤起候选集）：事件投影 unacked 为权威态（ack 蕴含 consume、
 * void 已在 fold 剔除），旧账本待处置回放补 P1 前历史；registry 补 origin 地址
 * （tab sessionId → originSessionId，含已释放条目）。无 origin 地址的投递
 * 唤起无从投递，跳过（不虚报）。
 */
/**
 * 出向超时候选集（§15.4 #9）：mailbox 队列里全部未决 downlink（消费即删，
 * 队列里即未领取）。origin 地址：信封 sender.sessionId 优先，registry 补映射；
 * 两者皆无的下行无从告警，跳过（不虚报）。
 */
export function scanStuckDownlinks(dir: string, root: string): OutStuckView[] {
	if (!existsSync(dir)) return [];
	const reg = new Map<string, { origin?: string; label?: string }>();
	for (const t of scanRegistryTabs(root)) {
		if (!t.sessionFile) continue;
		const sid = sessionIdFromSessionFile(t.sessionFile);
		reg.set(sid, { origin: t.originSessionId, label: t.label });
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
			out.push({
				id: dl.id,
				toSessionId: dl.targetSessionId,
				...(r?.label ? { toLabel: r.label } : {}),
				queuedAt: dl.at,
				originSessionId: origin,
			});
		} catch {
			/* unreadable: skip（polling 侧 own path 兜底） */
		}
	}
	return out;
}

export function scanUnconsumedDeliveries(root: string): WakeDeliveryView[] {
	const registryOrigin = new Map<string, string>();
	for (const t of scanRegistryTabs(root)) {
		if (!t.sessionFile || !t.originSessionId) continue;
		registryOrigin.set(sessionIdFromSessionFile(t.sessionFile), t.originSessionId);
	}
	const out = new Map<string, WakeDeliveryView>();
	const proj = readProjection(root);
	// 接收方终态表（2026-11-11 拍板：终态接收方的投递不参与敲门）
	const terminalPhases = new Set(["reported", "exited", "closed", "dead-inferred"]);
	const phaseByTab = new Map<string, string>();
	if (!proj.degraded) {
		for (const t of proj.tabs.values()) {
			phaseByTab.set(t.tab, t.phase);
			const origin = t.sessionId ? registryOrigin.get(t.sessionId) : undefined;
			if (!origin) continue;
			for (const u of t.unacked.values()) {
				out.set(u.id, { id: u.id, tab: t.tab, kind: u.kind, settledAt: u.settledAt, originSessionId: origin, receiverTerminal: terminalPhases.has(t.phase) });
			}
		}
	}
	// 旧账本回放（P1 前历史）：待处置且事件投影里没有的补入（voided/已 ack 的
	// 已被 scanDeliveryRecords 剔除或改写处置档）。
	for (const rec of scanDeliveryRecords(root)) {
		if (rec.disposition !== "待处置" || out.has(rec.id)) continue;
		const phase = phaseByTab.get(rec.tab);
		out.set(rec.id, { id: rec.id, tab: rec.tab, kind: rec.kind, settledAt: rec.settledAt, originSessionId: rec.originSessionId, receiverTerminal: phase ? terminalPhases.has(phase) : false });
	}
	return [...out.values()];
}

/**
 * 交付唤起（§15 定稿投递通道；2026-11-11 拍板语义：新账敲一次，旧账沉默，
 * 终态接收方不敲）：评候选 → 每投递一行 → 按 origin 合并为一封 watchdog
 * 系统通知邮件。去重状态直接落盘（异常信号面可能提前 return，唤起状态必须
 * 在这里持久化）。不进 events.json 反馈闭环（唤起是提醒不是异常告警，保一
 * 行文案纯净）。
 */
function runDeliveryWake(
	deps: WatchdogTickDeps,
	config: WatchdogRunConfig,
	now: number,
	state: WatchdogState,
	log: (msg: string) => void,
): WatchdogState {
	const unconsumed = scanUnconsumedDeliveries(deps.stateRoot);
	if (unconsumed.length === 0) return state;
	const originLastActive = new Map<string, string>();
	for (const d of unconsumed) {
		if (originLastActive.has(d.originSessionId)) continue;
		const at = originSessionLastActive(d.originSessionId, deps.sessionsRoot);
		if (at) originLastActive.set(d.originSessionId, at);
	}
	const { signals, wakeState } = evaluateDeliveryWakeSignals(
		unconsumed,
		originLastActive,
		config.thresholds,
		now,
		state.deliveryWakeAt ?? {},
	);
	if (signals.length === 0) return state;
	const byOrigin = new Map<string, WatchSignal[]>();
	for (const s of signals) {
		const list = byOrigin.get(s.originSessionId) ?? [];
		list.push(s);
		byOrigin.set(s.originSessionId, list);
	}
	for (const [originSessionId, list] of byOrigin) {
		writeMail(deps.mailboxDir, {
			kind: "delivery",
			originSessionId,
			from: { label: "watchdog", project: "pps-watchdog" },
			delivery: {
				kind: "系统通知",
				text: list.map((s) => s.detail).join("\n"),
				system: { type: "watchdog" },
				tabSessionId: "",
			},
			at: new Date(now).toISOString(),
		});
		log(`wake (watchdog channel) ${list.length} delivery(ies) -> ${originSessionId}`);
	}
	const next: WatchdogState = { ...state, deliveryWakeAt: wakeState };
	mkdirSync(wdDir(deps.stateRoot), { recursive: true });
	writeFileSync(statePath(deps.stateRoot), JSON.stringify(next, null, "\t"));
	return next;
}

/* ------------------------------------------------------------------ */
/* 状态与反馈记录（落盘）                                              */
/* ------------------------------------------------------------------ */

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
	const next = annotateEvent(events, id, verdict);
	if (next === events) return false;
	saveEvents(root, next);
	return true;
}

/* ------------------------------------------------------------------ */
/* tick（单次扫描；导出供测试）                                        */
/* ------------------------------------------------------------------ */

export interface WatchdogTickDeps {
	stateRoot: string;
	mailboxDir: string;
	sessionsRoot?: string;
	config?: WatchdogRunConfig;
	now?: () => number;
	log?: (msg: string) => void;
	/** 存活核对（补录十七，与 GC 共享判定）：label→windowId 映射。缺省 = 不做窗口核对。 */
	windowIdByLabel?: WindowIdByLabel;
	/** tmux 存活 windowId 集合。与上者同时给出才启用 overdue/silent-idle 告警前核对。 */
	aliveWindowIds?: Set<string>;
	/** 补录十八：tmux 窗口名集合 + 会话新鲜 label 集（无 windowId 行的第二判定路径）。 */
	legacy?: LegacyAliveContext;
}

/**
 * 存活核对（补录十七，修「tab 已关闭仍反复告警」）：overdue/silent-idle 在
 * emit 前先核对窗口与进程是否存活（与台账 GC 共享 isTabAliveByLabel 单一
 * 判定）；已消亡相位行在 evaluateSignals 入口即被过滤。
 */
export function filterDeadSignals(
	signals: WatchSignal[],
	windowIdByLabel: WindowIdByLabel | undefined,
	aliveWindowIds: Set<string> | undefined,
	legacy?: LegacyAliveContext,
): WatchSignal[] {
	if (!windowIdByLabel || !aliveWindowIds) return signals;
	return signals.filter(
		(s) =>
			!(s.kind === "overdue" || s.kind === "turn-hung" || s.kind === "age-overlong") ||
			isTabAliveByLabel(s.tabLabel, windowIdByLabel, aliveWindowIds, legacy),
	);
}

/** 单次扫描：评信号 → 冷却过滤 → 分 origin 投 [watchdog] 邮件 + 记 events。 */
export function runWatchdogTick(deps: WatchdogTickDeps): void {
	const now = (deps.now ?? Date.now)();
	const log = deps.log ?? (() => {});
	let fileRaw: string | undefined;
	try {
		fileRaw = readFileSync(configPath(deps.stateRoot), "utf8");
	} catch {
		/* 无 watchdog.json：默认启用，正常 */
	}
	const config = deps.config ?? resolveWatchdogConfig(process.env, fileRaw);
	if (!config.enabled) return; // 一键关：零打扰
	// ⑨ 交付唤起先跑（独立于异常信号面；去重状态落盘，早退不丢）
	const stateAfterWake = runDeliveryWake(deps, config, now, loadState(deps.stateRoot), log);

	const signals = (() => {
		// 身份/相位过滤（目标态）：无派遣身份的会话根本不进扫描集。
		const { ledgers, snapshots, origins } = filterToDispatched(
			scanRegistryTabs(deps.stateRoot),
			scanLedgers(deps.stateRoot),
			scanSnapshots(deps.stateRoot),
		);
		// DebtView 两条新规则（BOARD-EVENTS-UNIFY §8 P2）：处置台账全量扫描，
		// origin 地址 = 账本文件名（origin sessionId）。与存活无关，不过 filterDeadSignals。
		const debtSignals = evaluateDebtSignals(scanDeliveryRecords(deps.stateRoot), config.thresholds, now);
		const out = filterDeadSignals(
			evaluateSignals(ledgers, snapshots, config.thresholds, now),
			deps.windowIdByLabel,
			deps.aliveWindowIds,
			deps.legacy,
		).concat(debtSignals)
		// ⑩ 出向超时（§15.4 #9）：mailbox 队列未决下行超阈（同 debt-question 风格，冷却去重）
		.concat(evaluateOutStuckSignals(scanStuckDownlinks(deps.mailboxDir, deps.stateRoot), config.thresholds, now));
		// origin 地址由 registry 直接供（不再逐会话解析面包屑）
		for (const s of out) {
			if (!s.originSessionId) {
				const origin = origins.get(s.tabSessionId);
				if (origin) s.originSessionId = origin;
			}
		}
		return out.filter((s) => s.originSessionId); // 无收件人不告警（理论上已不会发生）
	})();
	if (signals.length === 0) return;
	const resolved = signals;
	if (resolved.length === 0) return;

	const { alerts, state } = pruneAndFilter(
		stateAfterWake,
		resolved,
		config.thresholds.cooldownMin * 60000,
		now,
		config.thresholds.globalCooldownMin * 60000,
	);
	if (alerts.length === 0) return;

	// 阈值反馈记录：先记 events（拿到 id），邮件行内引用
	const stamp = new Date(now).toISOString().replace(/[^0-9]/g, "");
	const { events, created } = appendEvents(loadEvents(deps.stateRoot), alerts, (i) => `wd-${stamp}-${i}`);
	const idOf = new Map(created.map((e, i) => [i, e.id]));
	const withIds = alerts.map((s, i) => ({ ...s, eventId: idOf.get(i) }));

	// 按 origin 分组：一个 origin 一封邮件（一轮最多打扰一次）
	const byOrigin = new Map<string, typeof withIds>();
	for (const a of withIds) {
		const list = byOrigin.get(a.originSessionId) ?? [];
		list.push(a);
		byOrigin.set(a.originSessionId, list);
	}
	for (const [originSessionId, list] of byOrigin) {
		// 补录十七（§8-4）：迁入统一队列——delivery 信封（sender=system，kind=系统
		// 通知，system.type=watchdog）；正文保留 [watchdog] 抬头与 event id
		// （watchdog_events 注释流依赖）。旧式 watchdog 邮件解析保留一版兼容回放。
		writeMail(deps.mailboxDir, {
			kind: "delivery",
			originSessionId,
			from: { label: "watchdog", project: "pps-watchdog" },
			delivery: {
				kind: "系统通知",
				text: formatAlert("(见各 tab 行)", list),
				system: { type: "watchdog" },
				tabSessionId: "",
			},
			at: new Date(now).toISOString(),
		});
		log(`mailed ${list.length} signal(s) -> ${originSessionId}`);
	}

	mkdirSync(wdDir(deps.stateRoot), { recursive: true });
	writeFileSync(statePath(deps.stateRoot), JSON.stringify(state, null, "\t"));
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
}): WatchdogHandle {
	const stateRoot = opts.stateRoot || process.env[WD_STATE_ROOT_ENV_VAR] || join(homedir(), ".pi", "agent", "pi-project-switcher");
	const raw = Number(process.env[WD_INTERVAL_ENV_VAR] ?? "");
	const intervalMs =
		opts.intervalMs ?? (Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_WD_INTERVAL_MS);
	// 启动即首扫（补 pi 不在窗口内攒下的异常；磁盘冷却状态防重复）。
	// 存活核对（补录十七）：每个 tick 先取 tmux 存活窗口集合（失败则本轮
	// 不做窗口核对，退回旧行为），再跑同步扫描。
	const fetchAlive = async (): Promise<{
		windowIdByLabel?: WindowIdByLabel;
		aliveWindowIds?: Set<string>;
		legacy?: LegacyAliveContext;
	}> => {
		try {
			const r = await execTmux(["list-windows", "-a", "-F", LIST_FORMAT]);
			if (r.code !== 0) return {};
			const wins = parseListWindows(r.stdout).filter((w) => !w.dead);
			const alive = new Set(wins.map((w) => w.windowId));
			const byLabel: WindowIdByLabel = new Map(scanRegistryTabs(stateRoot).map((t) => [t.label, t.windowId]));
			// 补录十八：无 windowId 行的第二判定路径——窗口名 + 会话新鲜度（快照
			// mtime/lastEventAt 在阈值内 = 会话近期有活动）；扫描异常则新鲜集为空（保守）。
			const legacy: LegacyAliveContext = {
				windowNames: new Set(wins.map((w) => w.name)),
				freshLabels: snapshotFreshLabels(stateRoot),
			};
			return { windowIdByLabel: byLabel, aliveWindowIds: alive, legacy };
		} catch {
			return {};
		}
	};
	const tickOnce = async (): Promise<void> => {
		try {
			const alive = await fetchAlive();
			runWatchdogTick({
				stateRoot,
				mailboxDir: opts.mailboxDir,
				...(opts.log ? { log: opts.log } : {}),
				...alive,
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
