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

import { assertNotProductionStateRoot } from "../core/test-guard.ts";
import { outputFingerprint, normalizeCommand, type ToolCallObservation } from "./tool-loop-core.ts";
import { existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";

export const SNAPSHOT_VERSION = 1;

/** State root: same dir family as the registry and the mailbox. */
/** 状态根 env 覆盖（测试隔离用）：避免测试把快照/ctl 残留写进真实 STATE_ROOT。 */
export const STATE_ROOT_ENV_VAR = "PI_TAB_ORCHESTRA_STATE_ROOT";

/** 第 3 单：origin 派遣时的预期沉默期声明（分钟）——dispatch 写入 tab 进程 env，tab 侧 session_start 读入快照。 */
export const EXPECTED_SILENCE_ENV_VAR = "PI_PPS_EXPECTED_SILENCE_MIN";

export const STATE_ROOT = (() => {
	const override = process.env[STATE_ROOT_ENV_VAR];
	return override && override.trim() ? override : join(homedir(), ".pi", "agent", "pi-tab-orchestra");
})();

export type Phase = "idle" | "streaming" | "settling";

/** 回合内工具调用观测环条目（tool-loop 单，2026-12-02）：tab 侧采集、快照自报，
 *  watchdog 侧消费。cap = TOOL_LOOP_RING_CAP（环上限）。 */
export interface ToolLoopObservation {
	tool: string;
	/** 归一化后的命令串（写入时归一，环内幂等）。 */
	normalized: string;
	/** 输出指纹（FNV-1a 或调用方传入哈希；空输出 = ""）。 */
	outputHash: string;
	/** 采集时刻的机器状态签名（可选；空缺失 = 未取证）。 */
	stateSig?: string;
}

/** tool-loop 采集环上限：覆盖 ≥5 重复窗口留足余量；每回合清空。 */
export const TOOL_LOOP_RING_CAP = 20;

/** A7 后缀锚长度（与 tool-loop-core 默认同源，采集面只留尾部）。 */
export const OUTPUT_TAIL_CHARS = 400;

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
	/** U1 liveness declaration: the writing process's pid (four-step check step 1). */
	pid?: number;
	/** Raw /proc stat field-22 start ticks of that pid (pid-reuse-proof). */
	startedTicks?: string;
	/** Self-reported tmux window id (display fact only; never a liveness criterion). */
	tmuxWindowId?: string;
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
	/** 同工具连续空壳调用次数（§15.4 #8；watchdog tool-void-burst 数据源）。 */
	voidStreak: number;
	/** 空壳调用的工具名（voidStreak 坐标）。 */
	lastVoidTool?: string;
	/** 最后一次模型调用错误（截断原文 + 起始时间）；正常收尾清空（补录四①）。 */
	lastError?: { message: string; at: string };
	/** 补录四③：本 episode 已向 origin 投过错误邮件（watchdog 后备信号据此跳过）。 */
	errorMailedAt?: string;
	/** watchdog-abn-turn-end 单：末条 assistant 的 provider stopReason（正常 "stop" 不写；
	 *  每次模型结果覆盖写——回合进行中新值即现势，判据只看末条）。 */
	lastStopReason?: string;
	/** 第 3 单：预期沉默期预报（origin 派遣声明 env / tab 中途 ctl 自报，两路同归此处）。 */
	expectedSilence?: { minutes: number; declaredAt: string };
	/** bash 预算闸门本回合状态（2026-11-22 拍板④：看板「豁免 N / 拒 N」标记数据源）。 */
	bashBudget?: { allowed: number; exempt: number; rejects: number };
	/** tool-loop 采集环（退化模式矩阵单 2026-12-02）：回合内最近工具调用观测；旧快照缺失 = 无数据（信号跳过）。 */
	loopRing?: ToolLoopObservation[];
	/** A7 采集：最近一条 assistant 输出尾部（≤ OUTPUT_TAIL_CHARS）。 */
	outputTail?: string;
	/** B 类标记采集（退化模式矩阵单）：回合内文件写入计数/验证证据/完成声明。 */
	bMarkers?: { fileTouchCounts: Record<string, number>; sawVerification: boolean; doneClaimed: boolean };
	/** 任务段口径（2026-12-01 拍板）：段起点 = 最近一次 idle→running 相位跃迁
	 *  （含首次启动）；进程重启 = 新段。startedAt 保留会话启动语义
	 *  （dropStaleLabelReport 消费者不动），段统计走独立字段。 */
	segmentStartAt?: string;
	/** 段末冻结点：onSettled 时写；idle/reported 冻结显示取（segmentEndAt - segmentStartAt）。 */
	segmentEndAt?: string;
	/** 段内轮数 = 会话总轮数 - segmentTurnBase（跃迁前一刻的会话总轮数）。 */
	segmentTurns?: number;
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
	/** 畸形工具连发遥测（§15.4 #8）：模型宣布 tool call 但从未进入执行的空壳连击。 */
	private voidStreak = 0;
	private lastVoidTool: string | null = null;
	/** 上一条 assistant 消息宣布、尚未见到执行的 tool 名（下条 assistant 消息时结算）。 */
	private pendingTools: string[] = [];
	/** tool-loop 采集环（退化模式矩阵单）：回合内最近 N 次工具调用观测，onTurnStart 清空。 */
	private loopRing: ToolLoopObservation[] = [];
	/** B1 采集：窗口内各文件被写入/edit 次数（路径 → 次数；onTurnStart 清空）。 */
	private fileTouches: Record<string, number> = {};
	/** B1 采集：窗口内是否出现过验证证据（test/tsc/checksum 类命令在场）。 */
	private sawVerification = false;
	/** B2 采集：最近一次 setDoneClaim(true) 时刻（回合内覆盖写）。 */
	private doneClaimed = false;
	private executedTools = new Set<string>();
	private lastError: { message: string; at: string } | null = null;
	/** watchdog-abn-turn-end 单：末条 assistant stopReason（非正常 stop 才记录；覆盖写）。 */
	private lastStopReason: string | undefined = undefined;
	private errorMailedAt: string | null = null;
	/** 第 3 单：预期沉默期预报（origin env 声明 / ctl 自报续报）。 */
	private bashBudget: { allowed: number; exempt: number; rejects: number } | null = null;
	private expectedSilence: { minutes: number; declaredAt: string } | null = null;
	private lastAgentEndAt: string | null = null;
	private model: string | undefined = undefined;
	private dirty = true;
	/** 纪律闸拒绝登记（anomaly-signal-hygiene）：对应 tool_execution_end 不计 failStreak。 */
	private pendingGateRejects = 0;
	private readonly startedAt: string;
	/** 任务段口径（2026-12-01 拍板）：段起点/段基线，idle→running 跃迁时重置。
	 *  无压缩特判（压缩不改相位、不动本字段）；steer 不经过 idle，段不变。 */
	private segmentStartAt: string;
	private segmentTurnBase = 0;
	private segmentEndAt: string | null = null;
	/** 段活动标志：开段幂等键（pi 事件序 turn_start 先于 agent_start，两处都可开段，
	 *  先到者定基线——turn_start 在递增前捕获基线，本轮即段内第 1 轮）。 */
	private segmentActive = false;

	readonly opts: SnapshotOpts;
	/** Process declaration (U1): set once at construction from /proc. */
	private readonly procPid?: number;
	private readonly procTicks?: string;
	/** Self-reported window id (display; refreshed by publishWindowId). */
	private windowIdField?: string;

	constructor(opts: SnapshotOpts) {
		this.opts = opts;
		this.startedAt = opts.now();
		// U1: capture the process declaration at construction (step 1 data).
		try {
			const { selfStartTicks } = lazyProcLiveness();
			const ticks = selfStartTicks();
			if (ticks) {
				this.procPid = process.pid;
				this.procTicks = ticks;
			}
		} catch {
			/* no /proc (non-linux): liveness declaration absent - consumers refuse (fail-closed) */
		}
		// 首段起点 = 进程启动（首次 idle→running 跃迁前的临时段）；
		// segmentTurnBase 在 setBaseTurns（resume 基座）与每次跃迁时刷新。
		this.segmentStartAt = this.startedAt;
	}

	/** Self-report the owning tmux window id (display only). */
	publishWindowId(tmuxWindowId: string | undefined): void {
		if (this.windowIdField === tmuxWindowId) return;
		this.windowIdField = tmuxWindowId;
		this.dirty = true;
	}

	setBaseTurns(n: number): void {
		this.baseTurns = n;
		// resume 基座：首段的轮数基线 = 跃迁前（进程启动时）的会话总轮数。
		if (this.turnCount === 0) this.segmentTurnBase = n;
		this.dirty = true;
	}

	/** 模型名自报（session_start 时从 ctx.model 取 id；旧快照无此字段）。 */
	setModel(m: string | undefined): void {
		if (this.model === m) return;
		this.model = m;
		this.dirty = true;
	}

	/** 任务段口径：idle→running 相位跃迁检测（turn_start 递增前 / agent_start 各查一次，
	 *  segmentActive 幂等——同一轮两事件只开一次段）。记录段起点 + 跃迁前一刻的
	 *  会话总轮数（基线）。压缩/steer 不经过 idle → 天然不重置（无特判分支）。 */
	private beginSegmentIfIdle(): void {
		if (this.segmentActive || this.phase !== "idle") return;
		this.segmentActive = true;
		this.segmentStartAt = this.opts.now();
		this.segmentTurnBase = this.baseTurns + this.turnCount;
		this.segmentEndAt = null;
		this.dirty = true;
	}

	onTurnStart(): void {
		this.beginSegmentIfIdle();
		this.turnCount += 1;
		// tool-loop 采集环按回合清空（判据①「同回合内」的机械口径）。
		this.loopRing = [];
		// B1/B2 采集同步按回合清空（看板信息层标记的窗口 = 回合内）。
		this.fileTouches = {};
		this.sawVerification = false;
		this.doneClaimed = false;
		// 异常防护：闸拒绝登记与 tool_execution_end 同回合配对消费；跨回合残留
		// 一律清零，防登记泄漏吞掉后续回合的真实失败计数。
		if (this.pendingGateRejects !== 0) this.pendingGateRejects = 0;
		this.dirty = true;
	}

	onAgentStart(): void {
		this.beginSegmentIfIdle();
		this.phase = "streaming";
		this.dirty = true;
	}

	/** agent_end: the loop ended but pi may still continue (retries, queues). */
	onAgentEnd(): void {
		this.phase = "settling";
		this.lastAgentEndAt = this.opts.now();
		this.dirty = true;
	}

	/** tool-loop：把最近一次工具调用的输出指纹回填到环末条（end 侧与 start 配对）。 */
	fillLoopObservationOutput(output: string): void {
		const last = this.loopRing[this.loopRing.length - 1];
		if (!last) return;
		last.outputHash = outputFingerprint({ tool: last.tool, summary: last.normalized, output });
		this.dirty = true;
	}

	/** agent_settled: pi will not continue automatically. */
	onSettled(): void {
		this.phase = "idle";
		// 段末冻结点（idle 冻结显示取数）：只在段内写，idle 期间反复 settle 不动它。
		if (this.segmentEndAt === null) this.segmentEndAt = this.opts.now();
		// 段结束：下次 idle→running 跃迁重新成段。
		this.segmentActive = false;
		this.dirty = true;
	}

	/** A7 采集：同一 assistant 输出尾部（onAssistantText 覆盖写入）。 */
	private outputTail = "";

	/**
	 * tool-loop 采集环推进（退化模式矩阵单）：tool_execution_start 摘要 +
	 * tool_execution_end 输出指纹入环；写环即 dirty。零副作用（只记录不告警——
	 * L4 禁用，判定在 watchdog 侧）。
	 */
	pushLoopObservation(tool: string, summary: string, output: string, stateSig?: string): void {
		this.loopRing = [
			...this.loopRing.slice(-(TOOL_LOOP_RING_CAP - 1)),
			{ tool, normalized: normalizeCommand(summary), outputHash: outputFingerprint({ tool, summary, output }), ...(stateSig ? { stateSig } : {}) },
		];
		this.dirty = true;
	}

	/** A7 采集：同一 assistant 输出尾部（onAssistantText 覆盖写入）。 */
	onAssistantText(text: string): void {
		if (typeof text !== "string") return;
		this.outputTail = text.length > OUTPUT_TAIL_CHARS ? text.slice(-OUTPUT_TAIL_CHARS) : text;
		this.dirty = true;
	}

	/** B1 采集：文件写入/edit 落账（toolName = write/edit 且摘要含路径时由 handlers 调）。 */
	noteFileTouch(path: string): void {
		if (!path) return;
		this.fileTouches[path] = (this.fileTouches[path] ?? 0) + 1;
		this.dirty = true;
	}

	/** B2 采集：验证证据落账（test/tsc/check 类命令在场即记）。 */
	noteVerification(): void {
		this.sawVerification = true;
		this.dirty = true;
	}

	/** B2 采集：完成声明（assistant 文本含机械完成标记时由 handlers 调）。 */
	setDoneClaim(): void {
		this.doneClaimed = true;
		this.dirty = true;
	}

	/** tool_execution_start：记录当前在跑的命令（结束即清）。 */
	onToolStart(toolName: string, summary: string): void {
		this.currentTool = { tool: toolName, summary, startedAt: this.opts.now() };
		this.executedTools.add(toolName);
		if (this.voidStreak !== 0 || this.lastVoidTool) {
			this.voidStreak = 0; // 正常执行：畸形连击清零（与 failStreak 独立）
			this.lastVoidTool = null;
		}
		this.dirty = true;
	}

	/**
	 * 纪律闸拒绝登记（anomaly-signal-hygiene 2026-11-29）：预算闸（bash 次数/时间维）
	 * 在 tool_call 拦截面 block 时调用。pi 内核对被拦调用回 tool_execution_end
	 * isError:true（agent-loop.js prepareToolCall block 分支 → immediate 结果），
	 * 若不剔除会误入 failStreak → err-burst 假告警。登记后在 onToolEnd 对应
	 * isError bash 调用处跳过累加（不清零、不加一：闸拒绝对真实失败连击透明）。
	 */
	markGateReject(): void {
		this.pendingGateRejects += 1;
		this.dirty = true;
	}

	onToolEnd(toolName: string, summary: string, isError: boolean): void {
		this.currentTool = null;
		this.lastTools = [
			...this.lastTools.slice(-(MAX_TRACES - 1)),
			{ tool: toolName, summary, at: this.opts.now(), ok: !isError },
		];
		// 纪律闸拒绝（预算闸 block）不计失败：只跳过累加，不动既有连击
		//（闸拒绝对真实失败序列透明；成功调用仍照常清零）。
		if (isError && toolName === "bash" && this.pendingGateRejects > 0) {
			this.pendingGateRejects -= 1;
		} else {
			this.failStreak = isError ? this.failStreak + 1 : 0;
		}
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

	/** bash 预算闸门本回合状态（调用方在闸门状态变化时自报；render 原样带出）。 */
	setBashBudget(st: { allowed: number; exempt: number; rejects: number } | null): void {
		this.bashBudget = st ?? null;
		this.dirty = true;
	}

	/**
	 * 第 3 单：预期沉默期自报/改报（重复调用即续报，declaredAt 重置）。生效性
	 * （时长戴帽、到期恢复基线）由 watchdog-core resolveTurnHungThreshold 判定，
	 * 这里只如实记录 minutes 与 declaredAt。
	 */
	declareExpectedSilence(minutes: number, now: string): void {
		if (!(minutes > 0)) return;
		this.expectedSilence = { minutes: Math.round(minutes), declaredAt: now };
		this.dirty = true;
	}

	/**
	 * assistant 消息收尾（message_end）：结算上一批宣布未执行的 tool call——
	 * 未进入 tool_execution_start 的即空壳/畸形调用（§15.4 #8：同工具连续 ≥ N 告警；
	 * 判据区分：畸形=未执行即返回，err-burst=执行了报错）。随后登记本批新宣布的
	 * tool 名，等下一条 assistant 消息或 tool_execution_start 结算。
	 */
	onAssistantToolCalls(toolNames: string[]): void {
		for (const t of this.pendingTools) {
			if (this.executedTools.has(t)) continue;
			this.voidStreak = this.lastVoidTool === t ? this.voidStreak + 1 : 1;
			this.lastVoidTool = t;
			this.dirty = true;
		}
		this.pendingTools = [...toolNames];
		this.executedTools.clear();
	}

	/**
	 */
	onModelResult(stopReason: string | undefined, errorMessage: string | undefined, now: string): boolean {
		// watchdog-abn-turn-end 单：末条 stopReason 机械落账（覆盖写；正常 "stop" 清空——
		// 旧值不得跨回合残留，否则正常回合会被上一回合的截断误标）。
		const recorded = stopReason && stopReason !== "stop" ? stopReason : undefined;
		if ((this.lastStopReason ?? undefined) !== recorded) {
			this.lastStopReason = recorded;
			this.dirty = true;
		}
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
		this.setContextPercent(contextPercent);
		this.dirty = true;
	}

	/**
	 * ctx% 现势化（ctx-usage-on-compaction 单，2026-11-29 拍板）：压缩发生在回合中/
	 * 空闲期时没有新的 message_end，旧「keep last known」语义让快照永远停在压缩前
	 * 水位（实证：/compact 后真实上下文 <20%，看板仍 95%）。tick 侧每拍经
	 * refreshContextPercent 重读现势；本 setter 值变化才置 dirty——无变化 tick 不写盘。
	 */
	setContextPercent(contextPercent: number | null): void {
		if (contextPercent === null) return; // keep last known（读取失败不覆盖）
		if (this.contextPercent === contextPercent) return;
		this.contextPercent = contextPercent;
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
			...(this.procPid ? { pid: this.procPid } : {}),
			...(this.procTicks ? { startedTicks: this.procTicks } : {}),
			...(this.windowIdField ? { tmuxWindowId: this.windowIdField } : {}),
			...(this.model ? { model: this.model } : {}),
			phase: this.phase,
			turnCount: this.baseTurns + this.turnCount,
			startedAt: this.startedAt,
			segmentStartAt: this.segmentStartAt,
			...(this.segmentEndAt ? { segmentEndAt: this.segmentEndAt } : {}),
			segmentTurns: Math.max(0, this.baseTurns + this.turnCount - this.segmentTurnBase),
			lastEventAt: this.opts.now(),
			lastAgentEndAt: this.lastAgentEndAt,
			lastTools: [...this.lastTools],
			...(this.currentTool ? { currentTool: { ...this.currentTool } } : {}),
			failStreak: this.failStreak,
			voidStreak: this.voidStreak,
			...(this.lastVoidTool ? { lastVoidTool: this.lastVoidTool } : {}),
			apiFailStreak: this.apiFailStreak,
			...(this.lastError ? { lastError: { ...this.lastError } } : {}),
			...(this.errorMailedAt ? { errorMailedAt: this.errorMailedAt } : {}),
			...(this.lastStopReason ? { lastStopReason: this.lastStopReason } : {}),
			...(this.expectedSilence ? { expectedSilence: { ...this.expectedSilence } } : {}),
			...(this.bashBudget ? { bashBudget: { ...this.bashBudget } } : {}),
			...(this.loopRing.length ? { loopRing: [...this.loopRing] } : {}),
			...(this.outputTail ? { outputTail: this.outputTail } : {}),
			bMarkers: {
				fileTouchCounts: { ...this.fileTouches },
				sawVerification: this.sawVerification,
				doneClaimed: this.doneClaimed,
			},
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

/**
 * tool 结果文本抽取（退化模式矩阵单）：AgentToolResult 形态（content 数组 text 块）
 * 或裸字符串；其余形态如实空（输出不可比 = 信号②不成立，保守不告警）。
 */
export function extractResultText(result: unknown): string {
	if (typeof result === "string") return result;
	if (result && typeof result === "object" && Array.isArray((result as { content?: unknown }).content)) {
		return ((result as { content: unknown[] }).content as { type?: unknown; text?: unknown }[])
			.map((b) => (b?.type === "text" ? String(b.text ?? "") : ""))
			.join("");
	}
	return "";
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
	assertNotProductionStateRoot(root);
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
/* U1 lazy proc-liveness seam (avoids an import cycle)                 */
/* ------------------------------------------------------------------ */

let procLivenessModule: typeof import("./proc-liveness.ts") | undefined;
let procLivenessLoading = false;

/** Lazy accessor: proc-liveness imports nothing from this module, so this is
 *  a one-way leaf load; on first call it triggers the dynamic import and
 *  returns the (then-cached) module on subsequent synchronous calls. */
export function lazyProcLiveness(): typeof import("./proc-liveness.ts") {
	if (!procLivenessModule && !procLivenessLoading) {
		procLivenessLoading = true;
		void import("./proc-liveness.ts").then((m) => {
			procLivenessModule = m;
			procLivenessLoading = false;
		});
	}
	if (!procLivenessModule) throw new Error("proc-liveness module not yet loaded (call again after module init)");
	return procLivenessModule;
}
