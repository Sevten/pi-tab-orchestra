/**
 * Status snapshots (DESIGN-final §3.3.4, P2).
 *
 * Every pi session (user-level extension → all local sessions) publishes its
 * own status file — a status board needs no dispatch identity. Observability
 * is decoupled from management: `tab_status` shows everyone; steer/abort/
 * reporting still require a dispatch identity.
 *
 * Writers throttle: state mutates in-memory on events, files flush on turn
 * boundaries (and coalesced timers), tool traces capped at 3 entries.
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";

export const SNAPSHOT_VERSION = 1;

/** State root: same dir family as the registry and the mailbox. */
/** 状态根 env 覆盖（测试隔离用）：避免测试把快照/ctl 残留写进真实 STATE_ROOT。 */
export const STATE_ROOT_ENV_VAR = "PI_PROJECT_SWITCHER_STATE_ROOT";

export const STATE_ROOT = (() => {
	const override = process.env[STATE_ROOT_ENV_VAR];
	return override && override.trim() ? override : join(homedir(), ".pi", "agent", "pi-project-switcher");
})();

export type Phase = "idle" | "streaming" | "settling";

export interface ToolTrace {
	tool: string;
	summary: string;
	at: string;
	ok: boolean;
}

/** 当前正在运行的工具调用（watchdog ③"单命令超长"信号源；旧快照无此字段）。 */
export interface CurrentTool {
	tool: string;
	summary: string;
	startedAt: string;
}

export interface StatusSnapshot {
	v: number;
	sessionId: string;
	label: string;
	project: string;
	dispatched: boolean;
	/** P6: 策略自然语言摘要（active）或缺省——状态板可见 */
	policy?: string;
	phase: Phase;
	turnCount: number;
	startedAt: string;
	lastEventAt: string;
	lastAgentEndAt: string | null;
	lastTools: ToolTrace[];
	/** 当前在跑命令（P-watchdog；旧快照缺此字段，读取方需兼容缺失）。 */
	currentTool?: CurrentTool;
	/** 模型名（补录二：看板卡呈现「哪单在哪个模型手」；ctx.model 自报）。 */
	model?: string;
	/** 连续工具失败次数（tool_execution_end isError 连击）。 */
	failStreak: number;
	/** 连续模型调用失败次数（assistant stopReason=error 连击；分 kind，补录四）。 */
	apiFailStreak: number;
	/** 最后一次模型调用错误（截断原文 + 起始时间）；正常收尾清空（补录四①）。 */
	lastError?: { message: string; at: string };
	/** 补录四③：本 episode 已向 origin 投过错误邮件（watchdog 后备信号据此跳过）。 */
	errorMailedAt?: string;
	usage: {
		turns: number;
		inputTokens: number;
		outputTokens: number;
		cacheReadTokens: number;
		costUsd: number;
		contextLevel: number | null;
	};
}

export function ctlDir(root = STATE_ROOT): string {
	return join(root, "ctl");
}

/**
 * 由会话文件路径派生 sessionId（首验 2026-11-05 修正）：
 * pi 真实文件名 = <时间戳>_<uuid>.jsonl，而 tab 进程 getSessionId() 只返回 uuid——
 * 快照/socket 文件名都是 uuid，故必须剥掉时间戳前缀，否则路径对不上
 * （快照查空、socket 路径超 108 字符上限 connect EINVAL）。
 */
export function sessionIdFromSessionFile(sessionFile: string): string {
	const base = basename(sessionFile).replace(/\.jsonl$/, "");
	const underscore = base.indexOf("_");
	const looksTimestamped = /^\d{4}-\d{2}-\d{2}T[\d-]+Z_/.test(base);
	return looksTimestamped && underscore > 0 ? base.slice(underscore + 1) : base;
}

export function ctlSocketPath(sessionId: string, root = STATE_ROOT): string {
	return join(ctlDir(root), `${sanitizeName(sessionId)}.sock`);
}

export function snapshotPath(sessionId: string, root = STATE_ROOT): string {
	return join(ctlDir(root), `${sanitizeName(sessionId)}.status.json`);
}

function sanitizeName(name: string): string {
	return name.replace(/[^A-Za-z0-9._-]+/g, "_");
}

/* ------------------------------------------------------------------ */
/* State machine (pure; injected clock for tests)                      */
/* ------------------------------------------------------------------ */

const MAX_TRACES = 3;
/** 快照内错误原文截断上限（补录四：状态牌可见，原文但不无限大）。 */
export const LAST_ERROR_MAX = 200;

export interface SnapshotOpts {
	sessionId: string;
	label: string;
	project: string;
	dispatched: boolean;
	/** P6: policy 摘要（来自 PolicyEnforcer.summary） */
	policy?: string;
	now: () => string;
}

export class SnapshotState {
	private phase: Phase = "idle";
	private turnCount = 0;
	/** P3（▲已决④）：历史轮次基座——resume/重启前的文件轮次，turnCount 渲染为全会话累计 */
	private baseTurns = 0;
	private lastTools: ToolTrace[] = [];
	private currentTool: CurrentTool | null = null;
	private failStreak = 0;
	private apiFailStreak = 0;
	private lastError: { message: string; at: string } | null = null;
	private errorMailedAt: string | null = null;
	private lastAgentEndAt: string | null = null;
	private model: string | undefined = undefined;
	private dirty = true;
	private readonly startedAt: string;

	readonly opts: SnapshotOpts;

	constructor(opts: SnapshotOpts) {
		this.opts = opts;
		this.startedAt = opts.now();
	}

	setBaseTurns(n: number): void {
		this.baseTurns = n;
		this.dirty = true;
	}

	/** 模型名自报（session_start 时从 ctx.model 取 id；旧快照无此字段）。 */
	setModel(m: string | undefined): void {
		if (this.model === m) return;
		this.model = m;
		this.dirty = true;
	}

	onTurnStart(): void {
		this.turnCount += 1;
		this.dirty = true;
	}

	onAgentStart(): void {
		this.phase = "streaming";
		this.dirty = true;
	}

	/** agent_end: the loop ended but pi may still continue (retries, queues). */
	onAgentEnd(): void {
		this.phase = "settling";
		this.lastAgentEndAt = this.opts.now();
		this.dirty = true;
	}

	/** agent_settled: pi will not continue automatically. */
	onSettled(): void {
		this.phase = "idle";
		this.dirty = true;
	}

	/** tool_execution_start：记录当前在跑的命令（结束即清）。 */
	onToolStart(toolName: string, summary: string): void {
		this.currentTool = { tool: toolName, summary, startedAt: this.opts.now() };
		this.dirty = true;
	}

	onToolEnd(toolName: string, summary: string, isError: boolean): void {
		this.currentTool = null;
		this.lastTools = [
			...this.lastTools.slice(-(MAX_TRACES - 1)),
			{ tool: toolName, summary, at: this.opts.now(), ok: !isError },
		];
		this.failStreak = isError ? this.failStreak + 1 : 0;
		this.dirty = true;
	}

	/**
	 * 本 episode 已投错误邮件（ErrorWatcher 投信成功回调）：写快照 errorMailedAt，
	 * watchdog provider-error 后备信号同 episode 跳过；风暴自愈时清空。
	 */
	markErrorMailed(now: string): void {
		this.errorMailedAt = now;
		this.dirty = true;
	}

	/**
	 * assistant 消息收尾（message_end）：stopReason=error 计 apiFailStreak 并记
	 * 错误原文（截断）+ 起始时间；正常收尾清零 failStreak 之外的模型连击并清空
	 * lastError（补录四①：快照自报 lastError，tab_status/活卡多渲染一栏）。
	 */
	onModelResult(stopReason: string | undefined, errorMessage: string | undefined, now: string): boolean {
		if (stopReason === "error") {
			this.apiFailStreak += 1;
			const msg = (errorMessage ?? "").trim() || "(provider error, no message)";
			const truncated = msg.length > LAST_ERROR_MAX ? `${msg.slice(0, LAST_ERROR_MAX)}…` : msg;
			// episode 起点：连击的第一次错误时间保持不动（同一错误风暴只报一个起始）
			this.lastError = { message: truncated, at: this.lastError?.at ?? now };
			this.dirty = true;
			return true;
		}
		if (this.apiFailStreak !== 0 || this.lastError) {
			this.apiFailStreak = 0;
			this.lastError = null;
			this.errorMailedAt = null;
			this.dirty = true;
		}
		return false;
	}

	/** message_end of an assistant message: accumulate usage; contextLevel
	 *  comes from ctx.getContextUsage().percent (0–100) or null. */
	onUsage(
		u: { input?: number; output?: number; cacheRead?: number; cost?: number },
		contextPercent: number | null,
	): void {
		this.usageTurns += 1;
		this.usageTokens.input += u.input ?? 0;
		this.usageTokens.output += u.output ?? 0;
		this.usageTokens.cacheRead += u.cacheRead ?? 0;
		this.usageTokens.cost += u.cost ?? 0;
		if (contextPercent !== null) this.contextPercent = contextPercent; // keep last known
		this.dirty = true;
	}

	private usageTurns = 0;
	private usageTokens = { input: 0, output: 0, cacheRead: 0, cost: 0 };
	private contextPercent: number | null = null;

	/** Whether state changed since the last render. */
	isDirty(): boolean {
		return this.dirty;
	}

	render(): StatusSnapshot {
		this.dirty = false;
		return {
			v: SNAPSHOT_VERSION,
			sessionId: this.opts.sessionId,
			label: this.opts.label,
			project: this.opts.project,
			dispatched: this.opts.dispatched,
			...(this.opts.policy ? { policy: this.opts.policy } : {}),
			...(this.model ? { model: this.model } : {}),
			phase: this.phase,
			turnCount: this.baseTurns + this.turnCount,
			startedAt: this.startedAt,
			lastEventAt: this.opts.now(),
			lastAgentEndAt: this.lastAgentEndAt,
			lastTools: [...this.lastTools],
			...(this.currentTool ? { currentTool: { ...this.currentTool } } : {}),
			failStreak: this.failStreak,
			apiFailStreak: this.apiFailStreak,
			...(this.lastError ? { lastError: { ...this.lastError } } : {}),
			...(this.errorMailedAt ? { errorMailedAt: this.errorMailedAt } : {}),
			usage: {
				turns: this.usageTurns,
				inputTokens: this.usageTokens.input,
				outputTokens: this.usageTokens.output,
				cacheReadTokens: this.usageTokens.cacheRead,
				costUsd: Math.round(this.usageTokens.cost * 1e6) / 1e6,
				contextLevel: this.contextPercent === null ? null : Math.round(this.contextPercent) / 100,
			},
		};
	}
}

/** Short human digest of a tool call for the lastTools trace. */
export function summarizeToolArgs(toolName: string, args: unknown): string {
	let core = "";
	if (typeof args === "string") core = args;
	else if (args && typeof args === "object") {
		const a = args as Record<string, unknown>;
		core = String(a.command ?? a.path ?? a.file_path ?? a.url ?? a.query ?? a.pattern ?? "");
		if (!core) {
			const first = Object.values(a).find((v) => typeof v === "string");
			core = first ? String(first) : "";
		}
	}
	core = core.replace(/\s+/g, " ").trim();
	return core ? `${toolName}: ${core}` : toolName;
}

/* ------------------------------------------------------------------ */
/* File IO                                                             */
/* ------------------------------------------------------------------ */

export function writeSnapshotFile(root: string, snap: StatusSnapshot): void {
	const dir = ctlDir(root);
	if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
	writeFileSync(snapshotPath(snap.sessionId, root), JSON.stringify(snap, null, "\t"));
}

/** Missing/legacy/corrupt file → null (treat as absent, never crash). */
export function readSnapshotFile(root: string, sessionId: string): StatusSnapshot | null {
	try {
		const p = snapshotPath(sessionId, root);
		if (!existsSync(p)) return null;
		const snap = JSON.parse(readFileSync(p, "utf8")) as StatusSnapshot;
		if (snap?.v !== SNAPSHOT_VERSION || !snap.sessionId) return null;
		return snap;
	} catch {
		return null;
	}
}

export function listSnapshotSessionIds(root: string): string[] {
	const dir = ctlDir(root);
	if (!existsSync(dir)) return [];
	return readdirSync(dir)
		.filter((f) => f.endsWith(".status.json"))
		.map((f) => f.replace(/\.status\.json$/, ""));
}

/** Remove snapshot files of sessions that are gone (registry reconcile time). */
export function removeSnapshotFile(root: string, sessionId: string): void {
	try {
		unlinkSync(snapshotPath(sessionId, root));
	} catch {
		// absent — idempotent
	}
}

/* ------------------------------------------------------------------ */
/* Self-published listing hygiene（2026-11-08：tab_status 去重修复）  */
/* ------------------------------------------------------------------ */

/** 自发快照 GC 年龄 env（毫秒）：不可达且超龄的快照文件直接清除。 */
export const SNAPSHOT_GC_AGE_ENV_VAR = "PI_PPS_SNAPSHOT_GC_MS";
export const DEFAULT_SNAPSHOT_GC_MS = 24 * 3600 * 1000;

export interface SelfPublishedItem {
	sessionId: string;
	snapshot: StatusSnapshot | null;
	/** 控制面可达（进程活着）：唯一的展示判据。 */
	alive: boolean;
}

/**
 * 自发布会话的展示/回收分拣。根因（实测 231 份残留快照、同名同路径重复数
 * 十行）：已退会话的 .status.json 永不清理，而 tab_status 全量罗列。修法：
 * 展示 = 控制面可达（ctl socket 应答）者；不可达且 lastEventAt 超龄（默认
 * 24h）的快照文件直接 GC（自念衡，防目录无限膨胀）。不可达但未超龄的保留
 * 文件但不展示（可能刚退，留死亡时间推断）。
 */
export function partitionSelfPublished(
	items: SelfPublishedItem[],
	now: number,
	maxAgeMs = DEFAULT_SNAPSHOT_GC_MS,
): { display: SelfPublishedItem[]; gcSessionIds: string[] } {
	const display: SelfPublishedItem[] = [];
	const gcSessionIds: string[] = [];
	for (const item of items) {
		if (item.alive) {
			display.push(item);
			continue;
		}
		const at = Date.parse(item.snapshot?.lastEventAt ?? "");
		if (Number.isFinite(at) && now - at > maxAgeMs) gcSessionIds.push(item.sessionId);
	}
	return { display, gcSessionIds };
}

/* ------------------------------------------------------------------ */
/* tab_status presentation (pure)                                      */
/* ------------------------------------------------------------------ */

export interface TabStatusTier {
	sessionId: string;
	label: string;
	project: string;
	windowId?: string;
	snapshot: StatusSnapshot | null;
	contract?: "return" | "stay" | "manual" | "attached";
}

export interface TabStatusView {
	managed: TabStatusTier[];
	selfPublished: TabStatusTier[];
	unmanagedWindows: { windowId: string; name: string; project: string }[];
	now: number;
}

function ageMinutes(iso: string, now: number): number {
	const t = Date.parse(iso);
	return Number.isNaN(t) ? Number.POSITIVE_INFINITY : Math.max(0, Math.round((now - t) / 60_000));
}

function phaseAndAge(snap: StatusSnapshot | null, now: number): string {
	if (!snap) return "no snapshot";
	const age = ageMinutes(snap.lastEventAt, now);
	const ageTxt = age >= 60 ? `${Math.floor(age / 60)}h` : `${age}m`;
	const parts = [`${snap.phase}`, `${snap.turnCount} turns`, `age ${ageTxt}`];
	if (snap.policy) parts.push(`policy: ${snap.policy}`);
	if (snap.usage.contextLevel !== null) parts.push(`ctx ${(snap.usage.contextLevel * 100).toFixed(0)}%`);
	if (snap.usage.costUsd > 0) parts.push(`$${snap.usage.costUsd.toFixed(2)}`);
	if (snap.failStreak > 0) parts.push(`⚠fail×${snap.failStreak}`);
	if (snap.apiFailStreak > 0) parts.push(`⚠err×${snap.apiFailStreak}`);
	if (snap.lastError) {
		const at = snap.lastError.at.slice(11, 16) || snap.lastError.at;
		parts.push(`⚠err: ${snap.lastError.message.replace(/\s+/g, " ").slice(0, 80)} · 起于 ${at}`);
	}
	if (snap.lastTools.length)
		parts.push(`last: ${snap.lastTools[snap.lastTools.length - 1].summary.slice(0, 60)}`);
	return parts.join(" · ");
}

export function formatTabStatus(view: TabStatusView): string {
	const lines: string[] = [];

	if (view.managed.length === 0 && view.selfPublished.length === 0 && view.unmanagedWindows.length === 0) {
		return "No live tabs or pi sessions.";
	}

	if (view.managed.length) {
		lines.push("Managed tabs:");
		for (const t of view.managed) {
			const contract = t.contract ? ` [${t.contract}]` : "";
			lines.push(`  ${t.windowId ?? "?"} ${t.label}${contract} (${t.project})`);
			lines.push(`    ${phaseAndAge(t.snapshot, view.now)}`);
		}
	}

	if (view.selfPublished.length) {
		lines.push("Other pi sessions (self-published, not dispatched):");
		for (const t of view.selfPublished) {
			lines.push(`  ${t.label} (${t.project})`);
			lines.push(`    ${phaseAndAge(t.snapshot, view.now)}`);
		}
	}

	if (view.unmanagedWindows.length) {
		lines.push(
			`Unmanaged pi windows (no snapshot): ${view.unmanagedWindows
				.map((w) => `${w.windowId} ${w.name}`)
				.join(", ")}`,
		);
	}

	return lines.join("\n");
}
