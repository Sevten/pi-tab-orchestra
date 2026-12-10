/**
 * tool-loop-core — A6/A7 退化信号纯判定（watchdog 退化模式矩阵单，2026-12-02
 * 用户批准立项；设计正本 docs/WATCHDOG-DEGRADATION-MATRIX.md §四）。
 *
 * **A6 · 命令重复死循环（tool-loop）**：三条件复合判据，**同时成立**才告警：
 *   ① 同回合内归一化命令串重复 ≥ toolLoopRepeatMin（默认 5）；
 *   ② 这 N 次的输出哈希相等**且非空**；
 *   ③ 期间零状态变化（调用方传入：无新 commit ∧ 工作树无 diff 变化）。
 * 为什么三条同时：②排除「轮询等文件出现」（输出在变）；③排除「重试失败命令/
 * 批量验证」（通常伴随文件改动）。仅①单独用必然伪阳（合法轮询/重试/批量验证）。
 *
 * **A7 · 重复字符退化（output-repetition）**：同一 assistant 输出长度 >200
 * 字符且后缀 50-gram 在全文出现 ≥ outputRepetitionMin（默认 10）→ 告警 +
 * 建议 tab_remodel（典型供应商/token 级退化，换模型常可解）。
 *
 * 边界（矩阵 §一/§五硬约束）：
 *  - A 类进告警（L2 提示性邮件），**不自动中断**（L4 禁用——watchdog 是观测者
 *    不是操作者，中断权留给 PM：tab_abort / tab_steer）；
 *  - 不自动中断 ⇒ 快照/判定零副作用，本模块零 IO；
 *  - 不穷举：只实现矩阵内的 A6/A7，不发明新信号。
 *
 * 归一化（A6 判据①）：剥离 `echo X\d+` 自增计数器、毫秒/秒级 timestamp、
 * ISO 时刻片段、连续空白——role-rename 实测案例（`echo X78/X79/X80`）归一后同串。
 */

/* ------------------------------------------------------------------ */
/* B 类 · 半可机械判定（看板信息层，永不告警）                           */
/* ------------------------------------------------------------------ */

/**
 * B 类标记判定（矩阵 §二 B1/B2/B3）：全部只进看板信息层（L1 提示，无邮件），
 * **不写入 watchdog 告警通道**（2026-11-11 定稿：状态提醒类永不告警）。
 * 判据所需全部事实由调用方从快照/台账/事件流机械取数后传入，本模块零 IO。
 */

/** 单文件修改计数（回合窗口内；同文件反复改 = 同一路径出现多次）。 */
export interface FileTouchObservation {
	path: string;
}

export interface DegradationMarkersInput {
	/** B1：窗口（分钟）内各文件被写/edit 的次数（路径 → 次数）。 */
	fileTouchCounts: Record<string, number>;
	/** B1：窗口内测试结果是否变化（true = 有变化，不标）。不可得 = undefined（保守不标）。 */
	testResultChanged?: boolean;
	/** B1/B3：窗口内是否有新 commit。 */
	hasNewCommit: boolean;
	/** B1：观察窗（分钟）。 */
	windowMin: number;
	/** B2：最近回执/陈述声称完成。 */
	claimedDone: boolean;
	/** B2：窗口内有验证证据（测试日志/tsc 输出类工具调用在场）。 */
	hasVerificationEvidence: boolean;
	/** B2：窗口内有 commit（同 hasNewCommit，单独传以便独立调用）。 */
	hasCommit: boolean;
	/** B3：回合内运行时长（分钟）。 */
	turnAgeMin: number;
	/** B3：窗口内零文件改动。 */
	noFileChanges: boolean;
	/** 阈值（env 可配沿 PI_PPS_WD_*；调用方解析后传入）。 */
	thresholds?: {
		b1FileRetouchMin?: number;
		b1WindowMin?: number;
		b3ZeroOutputMin?: number;
	};
}

export interface DegradationMarkers {
	/** B1 原地打转（同文件反复改 ≥3 ∧ 测试结果不变 ∧ 无新 commit，窗 ≥20min）。 */
	spinningInPlace: boolean;
	/** B2 过早收口（声称完成 ∧ 无 commit ∧ 无验证证据）。 */
	prematureClosure: boolean;
	/** B3 长时间零产出（≥30min 零 commit 零文件改动）。 */
	zeroOutput: boolean;
}

/** B 类标记纯判定（多条件同时成立才有区分度；不可得的事实保守不标）。 */
export function detectDegradationMarkers(input: DegradationMarkersInput): DegradationMarkers {
	const th = input.thresholds ?? {};
	const b1Window = th.b1WindowMin ?? 20;
	const b1Retouch = th.b1FileRetouchMin ?? 3;
	const b3Min = th.b3ZeroOutputMin ?? 30;
	const maxTouches = Math.max(0, ...Object.values(input.fileTouchCounts ?? {}));
	return {
		// B1：测试结果不可得（undefined）→ 保守不标（区分度不足）
		spinningInPlace:
			input.windowMin >= b1Window &&
			!input.hasNewCommit &&
			maxTouches >= b1Retouch &&
			input.testResultChanged === false,
		prematureClosure:
			input.claimedDone && !input.hasCommit && !input.hasVerificationEvidence,
		zeroOutput:
			input.turnAgeMin >= b3Min && !input.hasNewCommit && input.noFileChanges,
	};
}

/* ------------------------------------------------------------------ */
/* A6 · tool-loop                                                      */
/* ------------------------------------------------------------------ */

/** 最近一次工具调用的最小观测视图（快照 lastTools / 回合内采集环的公共子集）。 */
export interface ToolCallObservation {
	/** 工具名（bash / read / …）。 */
	tool: string;
	/** 归一化前的调用摘要（命令串首行；采集面兜底可用 summarizeToolArgs 形态）。 */
	summary: string;
	/** 输出文本（或其哈希）；空串/缺失 = 输出不可比。 */
	output?: string;
	/** 输出哈希（采集面已哈希时传这个，跳过重复哈希计算）。 */
	outputHash?: string;
	/** 采集时刻的机器状态签名（`<commit>|<dirty数>`；空串 = 未采集/不可得）。
	 *  A6 判据③「期间零状态变化」由本字段机械判定：组内全部非空签名相等且至少一个非空。 */
	stateSig?: string;
}

export interface ToolLoopOptions {
	/** 归一化命令串重复阈值（≥ 告警）。默认 5（矩阵 A6 判据①）。 */
	repeatMin?: number;
}

export interface ToolLoopResult {
	loop: boolean;
	/** 命中的归一化命令串（loop=false 时为空串）。 */
	command: string;
	/** 该串的重复次数（loop=false 时 0）。 */
	repeatCount: number;
	/** 输出哈希（指纹；冷却去重用）。 */
	fingerprint: string;
}

/**
 * E3 variant (unit U3): N = 8 consecutive tool calls with the EXACT same tool
 * name and normalized arguments, no file write between them. Stricter than
 * the A6 composite: no output-hash/state-sig requirements (the read-only
 * grep loop had a constant output too, but requiring hashes made legit
 * polling-triggered detections miss). Consecutive run = contiguous ring tail.
 */
export interface ToolLoopExactOptions {
	/** Consecutive identical-call threshold. Default 8 (taskbook E3). */
	repeatMin?: number;
	/** File writes observed during the ring window (B1 marker). Any write breaks the loop. */
	fileTouchCount?: number;
}

export function detectToolLoopExact(
	recentCalls: readonly { tool: string; normalized: string }[],
	options: ToolLoopExactOptions = {},
): ToolLoopResult {
	const empty: ToolLoopResult = { loop: false, command: "", repeatCount: 0, fingerprint: "" };
	if (!recentCalls?.length) return empty;
	const repeatMin = options.repeatMin ?? 8;
	if ((options.fileTouchCount ?? 0) > 0) return empty; // a file write between calls: not a no-progress loop
	// Longest contiguous tail run of identical (tool, normalized).
	const last = recentCalls[recentCalls.length - 1]!;
	let count = 1;
	for (let i = recentCalls.length - 2; i >= 0; i--) {
		const c = recentCalls[i]!;
		if (c.tool === last.tool && c.normalized === last.normalized) count++;
		else break;
	}
	if (count < repeatMin) return empty;
	return { loop: true, command: `${last.tool}: ${last.normalized}`, repeatCount: count, fingerprint: `exact:${last.tool}|${last.normalized}` };
}

/** 输出指纹：已有哈希直用；否则 FNV-1a 32bit（纯函数，无 node 依赖）。 */
export function outputFingerprint(o: ToolCallObservation): string {
	if (o.outputHash) return o.outputHash;
	const text = o.output ?? "";
	if (text === "") return "";
	let h = 0x811c9dc5;
	for (let i = 0; i < text.length; i++) {
		h ^= text.charCodeAt(i);
		h = Math.imul(h, 0x01000193);
	}
	return (h >>> 0).toString(16);
}

/**
 * 归一化命令串（A6 判据①）：剥离易变量片段后留稳定核心。
 * - `echo X<数字>`（自增计数器，role-rename 实测形态）→ `echo X*`；
 * - Unix/ms 级时间戳（≥10 位数字串）→ `*`；
 * - ISO 时刻片段（`2026-12-02T…Z`）→ `*`；
 */
export function normalizeCommand(summary: string): string {
	return (summary ?? "")
		.replace(/echo\s+X\d+/gi, "echo X*")
		.replace(/\b\d{10,}\b/g, "*")
		.replace(/\d{4}-\d{2}-\d{2}T[\d:.-]+Z?/g, "*")
		.replace(/\s+/g, " ")
		.trim();
}

/**
 * A6 复合判据（纯函数）：归一化命令重复 ≥ repeatMin ∧ 这 N 次输出哈希相等且
 * 非空 ∧ 期间零状态变化——③ 由观测条目自带的 stateSig 机械判定：组内全部
 * 非空签名相等 ∧ 至少一个非空（全部空 = 采集面未取证，③不可证 → 保守不告警）。
 * 多个候选串同时命中时取重复次数最多者。
 */
export function detectToolLoop(
	recentCalls: readonly ToolCallObservation[],
	options: ToolLoopOptions = {},
): ToolLoopResult {
	const empty: ToolLoopResult = { loop: false, command: "", repeatCount: 0, fingerprint: "" };
	if (!recentCalls?.length) return empty;
	const repeatMin = options.repeatMin ?? 5;
	// key = `${tool}|${normalized}` → { count, hash, sigs }（哈希必须全等才累计）
	const groups = new Map<string, { count: number; hash: string; sigs: string[] }>();
	for (const c of recentCalls) {
		const key = `${c.tool}|${normalizeCommand(c.summary)}`;
		const hash = outputFingerprint(c);
		const g = groups.get(key);
		if (!g) {
			groups.set(key, { count: 1, hash, sigs: c.stateSig ? [c.stateSig] : [] });
			continue;
		}
		// 输出变了（哈希不同）：重置计数（②排除轮询等文件出现——输出在变不告警）
		g.count = g.hash === hash ? g.count + 1 : 1;
		g.hash = hash;
		if (c.stateSig) g.sigs.push(c.stateSig);
	}
	let best: { command: string; count: number; hash: string } | null = null;
	for (const [key, g] of groups) {
		if (g.count < repeatMin || g.hash === "") continue; // 非空输出才可比（②）
		// ③ 零状态变化：组内全部非空 stateSig 相等 ∧ 至少一个非空
		const sigs = [...new Set(g.sigs)];
		if (sigs.length !== 1 || sigs[0] === "") continue;
		if (!best || g.count > best.count) {
			const [tool, normalized] = splitKey(key);
			best = { command: `${tool}: ${normalized}`, count: g.count, hash: g.hash };
		}
	}
	if (!best) return empty;
	return { loop: true, command: best.command, repeatCount: best.count, fingerprint: best.hash };
}

function splitKey(key: string): [string, string] {
	const i = key.indexOf("|");
	return i < 0 ? [key, ""] : [key.slice(0, i), key.slice(i + 1)];
}

/* ------------------------------------------------------------------ */
/* A7 · output-repetition                                              */
/* ------------------------------------------------------------------ */

export interface OutputRepetitionOptions {
	/** 后缀 n-gram 的 n。默认 50（矩阵 A7）。 */
	gramSize?: number;
	/** n-gram 出现次数阈值（≥ 告警）。默认 10。 */
	repeatMin?: number;
	/** 最小输出长度（> 才评；短文本无意义）。默认 200。 */
	minLength?: number;
}

export interface OutputRepetitionResult {
	repetitive: boolean;
	/** 输出长度（字符）。 */
	length: number;
	/** 命中 n-gram 的出现次数。 */
	repeatCount: number;
}

const EMPTY_REP: OutputRepetitionResult = { repetitive: false, length: 0, repeatCount: 0 };

/**
 * A7 判据（纯函数）：同一 assistant 输出长度 > minLength 且后缀 n-gram 在全文
 * 出现 ≥ repeatMin（n 默认 50、阈值默认 10、长度默认 >200）。
 * 实现：取全文**末尾** n 个字符为锚 n-gram，全文逐步（含重叠）计数其出现次数——
 * 退化输出通常以同一段循环收尾，重叠计数对周期性退化最敏感；正常文本的
 * 50-gram 几乎不可能出现 10 次以上，机械区分度充足。
 */
export function detectOutputRepetition(
	output: string,
	options: OutputRepetitionOptions = {},
): OutputRepetitionResult {
	const text = output ?? "";
	const gramSize = options.gramSize ?? 50;
	const repeatMin = options.repeatMin ?? 10;
	const minLength = options.minLength ?? 200;
	if (text.length <= minLength || text.length < gramSize) return { ...EMPTY_REP, length: text.length };
	const gram = text.slice(-gramSize);
	let count = 0;
	let idx = text.indexOf(gram);
	while (idx >= 0) {
		count++;
		idx = text.indexOf(gram, idx + 1); // 含重叠（周期性退化最敏感）
	}
	return {
		repetitive: count >= repeatMin,
		length: text.length,
		repeatCount: count,
	};
}
