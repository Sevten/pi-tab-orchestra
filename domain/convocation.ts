/**
 * convocation — 召集制机械面（补录六十二拍板，2026-11-20）：M1 角色文件边界护栏、
 * M2 tab_spawn 越界拒绝、M3 传声筒计数、M4 /route 命令的**共享机械判定**层。
 *
 * 设计要点（全部纯函数/进程内状态，零 LLM、零告警）：
 * - 角色判定口径（角色单字段化 2026-11-25）：registry 单字段 role 现势——
 *   调用者会话命中本项目活窗记录且 role=pm → 本项目管家；否则按 enter 面包屑回溯的派遣方
 *   目录（isStewardLens 同款「无 enter + 无派遣标记 = origin」口径）判大管家。
 *   不裸信 env/启发式单一信号，与 ROLE-SINGLE-PM 优先级链一致。
 * - 拦截面（M1/M2）：M1 = registry 已知项目清单 ∩ 非本会话自身项目；M2（PM/worker）
 *   Rule = declarative single rule (declarative-guard leg A): either side
 *   undeclared answers UNDECLARED (pass); ops/services/research etc. carry no
 *   hub declaration and naturally pass.
 * - 逃生口（沿用仓内 PI_PPS_* 惯例）：PI_PPS_CONVOCTION_GUARD=off 关 M1/M2
 *   护栏（拼写修正别名一并接受）。护栏定位=教学性反馈，非安全边界，逃生口
 *   是拍板设计的一部分。
 * - 红线：M3 只做信息层提示（sendUserMessage 一次 + notify），**绝不触碰
 *   watchdog 五信号**（2026-11-11 收缩口径）。
 */

import {type TabRecord} from "./registry.ts";
import type { Caller } from "./relation.ts";
import {resolveRole} from "./role.ts";
import {guardWindowActive} from "./guard-off.ts";
import {emitEvent} from "../core/events.ts";
import {allows, gate, pathTarget} from "./gates.ts";
import {isStewardHomeProject, relation} from "./relation.ts";
import { projectOf } from "./project-manifest.ts";
import {STATE_ROOT, STATE_ROOT_ENV_VAR} from "./snapshot.ts";
void resolveRole;

const strip = (p: string): string => p.replace(/[\\/]+$/, "") || "/";

/** 护栏开关三层判定（2026-11-30 `/guard-off` 单）：env off（永久）> 运行时临时
 *  放开窗（guard-off.json 未过期）> 缺省开。签名兼容（M1/M2 消费点零改动）。 */
export function guardEnabled(env: Record<string, string | undefined> = process.env): boolean {
	const v = (env.PI_PPS_CONVOCTION_GUARD ?? "").trim().toLowerCase();
	if (v === "off") return false; // env 永久关：优先级最高，不算「跳过」
	if (guardWindowActive()) {
		traceGuardOffSkip(); // 放开窗生效而本应拦截 → 可审计留痕（节流，不刷屏）
		return false;
	}
	return true;
}

/**
 * skip 留痕（/guard-off 单③）：放开窗内拦截面放行时落 system(guard-off-skip)
 * 事件（wake-gate 同款节流纪律：同进程 1min 一条，防 tool_call 热路径刷事件流）。
 * 放在 guardEnabled 开关层 = M1/M2 两消费点零改动（红线）。留痕失败静默降级，
 * 绝不反过来打断拦截判定。
 */
let guardOffSkipLastTraceMs = 0;
function traceGuardOffSkip(): void {
	try {
		const now = Date.now();
		if (now - guardOffSkipLastTraceMs < 60_000) return;
		guardOffSkipLastTraceMs = now;
		emitEvent(
			{ type: "system", subtype: "guard-off-skip", by: "guard", note: "拦截面经临时放开窗放行（/guard-off 窗未过期）" },
			{ stateRoot: process.env[STATE_ROOT_ENV_VAR] ?? STATE_ROOT },
		);
	} catch {
		/* 观察面自身静默降级 */
	}
}

/** 本进程自身项目目录（steward口径；归一化）。 */
export function selfProject(cwd: string): string {
	return strip(cwd);
}

/**
 * steward 大管家管家归属项目（2026-11-20 用户拍板「steward豁免」的机械
 * 判据锚点）：本会话归属项目 = /opt/workspace/steward → M1 / M5 / history-lineage
 * 三道门禁直接放行（正权监督面）。豁免只给 steward 项目归属的行，不给普通窗。
 */
/**
 * 大管家席位项目目录（运维域）。
 * env 覆盖（PI_PPS_STEWARD_HOME，测试缝/非本机部署缝）：**逐调用读**——本模块
 * 被 tools/spawn 等测试文件顶层 import，模块级常量会在测试装配 env 之前冻结。
 * 与 resolveStateRoot（domain/dispositions.ts）同族口径。
 */
export const STEWARD_HOME_PROJECT_DEFAULT = "/opt/workspace/steward";
export function stewardHomeProject(env: Record<string, string | undefined> = process.env): string {
	return env["PI_PPS_STEWARD_HOME"] || STEWARD_HOME_PROJECT_DEFAULT;
}
/** 兼容面：既有消费点仍按常量形态引用（值 = 缺省正本路径）。 */
export const STEWARD_HOME_PROJECT = STEWARD_HOME_PROJECT_DEFAULT;

/** 调用者所在会话的 registry 活窗行（sessionId / sessionFile uuid 段匹配，
 *  callerIsProjectPm 同款匹配）——调用者身份推导的单一出处（guard-unify §3.1）。 */
export function sessionHomeRow(
	tabs: TabRecord[],
	callerSessionId: string | undefined,
): TabRecord | undefined {
	if (!callerSessionId) return undefined;
	return tabs.find(
		(t) =>
			!t.releasedAt &&
			(t.sessionId === callerSessionId ||
				(t.sessionFile?.includes(callerSessionId) ?? false)),
	);
}

/**
 * 调用者角色的归属项目（角色判定口径的落点）：调用会话命中本项目活窗记录
 * （sessionId 或 sessionFile uuid 段匹配，callerIsProjectPm 同款匹配）即视为
 * 该项目角色——无论角色（pm 角色与普通 worker都守自己的项目边界；
 * 大管家另由 no-enter 口径判定，见 isStewardRoleSession）。
 */
export function sessionHomeProject(
	tabs: TabRecord[],
	callerSessionId: string | undefined,
): string | undefined {
	const hit = sessionHomeRow(tabs, callerSessionId);
	return hit ? strip(hit.project) : undefined;
}

/** 角色判定读点（M1/M2 共用）：返回调用者的角色。 */
export interface CallerRole {
	kind: "pm" | "worker" | "steward" | "none";
	/** 角色归属项目目录（归一化）。 */
	project?: string;
}

/**
 * 角色判定（选型说明见文件头）：
 * ① 调用会话命中活窗记录 → 该项目会话（pm 由单字段 role 判；worker同样在
 *    本会话项目内不受 M1/M2 拦截——工人派遣是合法形态，
 *    边界由任务书管辖）；
 * ② 无行记录 + 无 enter 面包屑 + 无派遣标记 → 大管家（steward，
 *    isStewardLens 同款口径）；
 * ③ 其余（enter 回溯有指针 = 被派遣 tab 自身）→ none（不参与 M1/M2 判定，
 *    worker 护栏由 toolPolicy 管）。
 */
export function callerRole(
	tabs: TabRecord[],
	opts: {
		callerSessionId?: string;
		/** enter 面包屑回溯（resolveStewardRef 结果；null = 无指针）——只判
		 *  「被派遣 tab」的 none 兜底，不再触发 steward 推断。 */
		stewardRef: unknown;
		/** 大管家显式化（阶段一④）：调用方判定的本进程归属项目（cwd 归一）。
		 *  命中 STEWARD_HOME_PROJECT → steward；否则无行 = none。 */
		stewardHome?: string;
		cwd?: string;
		env?: Record<string, string | undefined>;
	},
): CallerRole {
	const rec = sessionHomeRow(tabs, opts.callerSessionId);
	if (rec) return { kind: rec.role === "pm" ? "pm" : "worker", project: strip(rec.project) };
	// 大管家显式化（阶段一④）：steward 身份由项目归属机械推出——调用方按
	// STEWARD_HOME_PROJECT 归属判定后走 steward 通道；无行记录 + 无 enter
	// 面包屑不再推断全局 steward（旧启发式已删）。steward 家判定唯一出处 =
	// relation.isStewardHomeProject（guard-unify 腿 B：五处内联比较收口）。
	if (opts.stewardHome && isStewardHomeProject(opts.cwd)) return { kind: "steward", project: opts.stewardHome };
	return { kind: "none" };
}

/**
 * Gate query for path targets (guard-unify leg B table switch: the
 * spawn-target row; after guard leg C the file-write gate shares this
 * helper - the bash-text row is deleted).
 * relation() (declarative single rule) -> the matching allow row in
 * domain/gates.ts. This answers "does the relation pass" only; consumers no
 * longer narrow the domain - the single rule itself makes undeclared pass.
 *
 * isSteward:false —— the M2/file-write consumers mask the steward branch (kept
 * from the 2026-11-20 baseline: steward exemption narrowed to read-quota only;
 * write/edit and spawn judge steward like any other session - design §7: no
 * privilege creep via the table switch).
 */
function pathTargetDenied(
	callerProject: string,
	targetPath: string,
	gateName: "spawn-target" | "file-write",
	env: Record<string, string | undefined>,
	/** Caller role (declarative-guard leg A §2.2: worker bypasses these doors). */
	callerRole?: "pm" | "worker",
): boolean {
	const g = gate(gateName);
	if (!g) throw new Error(`gate table missing ${gateName}`); // 结构闸门保证可达
	const caller: Caller = { project: callerProject, isSteward: false, ...(callerRole ? { role: callerRole } : {}) };
	// Role dimension from the gate table (§2.2): workers are not gated here.
	if (g.when && !g.when(caller)) return false;
	return !allows(g, relation(caller, pathTarget(strip(targetPath)), {}, env));
}

/**
 * Out-of-bounds target (M2 PM/steward judgment; gate-table spawn-target row;
 * declarative single rule): blocked = target hub != caller hub via relation()
 * FOREIGN. Either side undeclared -> UNDECLARED pass (/tmp, $HOME, outside
 * roots, undeclared hubs need no special case). No role identity (none) ->
 * false; steward and pm walk the same judgment (no steward spawn exemption).
 */
export function isForeignProject(
	tabs: TabRecord[],
	role: CallerRole,
	targetPath: string,
	env: Record<string, string | undefined> = process.env,
): boolean {
	if (!role.project) return false; // 无角色身份不拦
	return pathTargetDenied(role.project, strip(targetPath), "spawn-target", env, role.kind === "worker" ? "worker" : "pm");
}

/** M1/M2 统一引导文案（拍板原文 + 教学性定位）。 */
export function boundaryGuide(target: string): string {
	return (
		`目标属其他声明项目（声明枢纽不同且双方均声明；目标无声明不拦）：` +
		`先 route 召集该项目管家（带三段信封）；` +
		`无管家项目/不可分割跨项目整体 → 上交大管家，由其在自己目录派 worker；` +
		`需在该项目建管家（无主项目首触）→ 只走 route role:"pm"（用户名义建管家通道）。` +
		`（召集制护栏·教学性反馈，非安全边界。目标：${target}）`
	);
}

/* ------------------------------------------------------------------ */
/* M1 角色文件边界护栏（教学性）                                         */
/* ------------------------------------------------------------------ */

/** M1 interception surface: file-path tools (write/edit walk the file-write
 *  gate; read goes through the guard-warn face; bash is never intercepted). */
const M1_FILE_TOOLS = new Set(["read", "write", "edit"]);
const M1_WRITE_TOOLS = new Set(["write", "edit"]);

/** 从工具入参提取文件路径（read/write/edit 的 file_path/path 字段）。 */
function filePathOf(input: unknown): string {
	if (typeof input !== "object" || input === null) return "";
	const i = input as { file_path?: unknown; path?: unknown };
	return typeof i.file_path === "string" ? i.file_path : typeof i.path === "string" ? i.path : "";
}

/**
 * Tool-call judgment (pure, unit-testable; guard leg C 2026-12-07: the
 * interception surface is structured writes only - the bash-text gate is
 * deleted whole (no warn kept; three incidents proved text inference
 * unreliable) and bash/powershell commands no longer reach this function):
 * - write/edit: file-write gate (relation FOREIGN blocks + route guidance;
 *   undeclared passes);
 * - read: never blocks here (handlers emit the guard-warn event);
 * - other tools (bash etc.): ungated (discipline covers command text).
 * Returns undefined = pass.
 */
export function convocationToolError(
	tabs: TabRecord[],
	opts: {
		toolName: string;
		input: unknown;
		/** 本会话归属项目（归一化）；无角色 → 不拦。steward传本进程 cwd。 */
		roleProject?: string;
		/** Caller role (declarative-guard leg A §2.2: worker is never gated). */
		role?: "pm" | "worker";
		env?: Record<string, string | undefined>;
	},
): string | undefined {
	if (!guardEnabled(opts.env)) return undefined;
	if (!opts.roleProject) return undefined; // 无角色（被派遣 tab 等）→ 不拦
	const env = opts.env ?? process.env;
	const targetP = strip(opts.roleProject);
	if (!M1_WRITE_TOOLS.has(opts.toolName)) return undefined;
	const p = filePathOf(opts.input);
	if (!p) return undefined;
	// Declarative single rule: undeclared target (incl. /tmp temp hubs) is
	// UNDECLARED = pass; declared other-hub target blocks (file-write row).
	// §2.2: role from the gate table (worker bypass via when).
	return pathTargetDenied(targetP, p, "file-write", env, opts.role) ? `Error: ${boundaryGuide(p)}` : undefined;
}

/**
 * guard leg C (2026-12-07): read warn — pure predicate answering whether a
 * read target resolves inside another DECLARED hub (relation FOREIGN).
 * Never blocks: the caller (handlers) emits a guard-warn event when true.
 * Workers do not warn (worker boundary stays dir-lock + cwd, leg A §2.2).
 */
export function readWarnForeign(
	roleProject: string,
	targetPath: string,
	env: Record<string, string | undefined> = process.env,
	callerRole?: "pm" | "worker",
): boolean {
	if (callerRole === "worker") return false;
	return pathTargetDenied(roleProject, strip(targetPath), "file-write", env, callerRole);
}

/* ------------------------------------------------------------------ */
/* M3 传声筒计数（信息层，永不告警）                                     */
/* ------------------------------------------------------------------ */

export const MEGAPHONE_ROUND_THRESHOLD = 3;

/**
 * M3 自指豁免判定口径（2026-11-20 排查单 D；guard-unify §9 对齐项复核）：对面临时
 * 协作线归属项目 == 本会话归属项目（本进程 cwd 的归一化项目名）时不计数。设计正本
 * §9 曾疑其与关系层重复——复核结论：**不是**。M3 计数器比较的是「协作线两端的项目
 * 名」（信息层节流启发式，两侧都是 registry 派生 name，无Caller/Target 身份模型），
 * 不是治理门对「调用者↔目标」的关系判定；且计数器有意**不做** sameRepo 嵌套归一
 * （M3 只认 cwd 项目名精确等值，嵌套子目录协作线仍计——保守不豁免）。保持独立，
 * 不并入 relation.ts（2026-12-06 腿 B 落地时复核）。
 */
export function isSelfProject(target: string | undefined, ownProject: string | undefined): boolean {
	if (!target || !ownProject) return false;
	return strip(target) === strip(ownProject);
}

export class MegaphoneCounter {
	private rounds = 0;
	private project?: string;
	private label?: string;
	/** 窗口内是否出现过用户消息（拍板：穿插才提示；纯自主协作不触发）。 */
	private sawUser = false;
	private hinted = false;
	/** 本会话归属项目（自指豁免用；缺省 = 不豁免，旧行为不变）。 */
	private readonly ownProject?: string;

	constructor(ownProject?: string) {
		this.ownProject = ownProject;
	}

	/** 回执消化/机械台账动作：不计入（no-op）。显式命名调用点自证口径。 */
	consumeMechanical(): void {
		/* 机械动作不计数：tab_ack / 看板 / 对账等只读记账面 */
	}

	/** 对会话投递（替用户送话）：计一次协作信号。自指（对面会话 = 本会话项目）不计数。 */
	noteDelivery(project: string, label: string): void {
		if (isSelfProject(project, this.ownProject)) return; // 自指豁免：交付卡片回流不是传声
		if (strip(project) === strip(this.project ?? "")) {
			this.rounds += 1;
		} else {
			// 跨项目：换线重开窗口（sawUser 保留——用户在场的事实不因换线消失；
			// onTurnEnd 只结算当前线，不跨线累计）。
			this.rounds = 1;
			this.project = strip(project);
			this.label = label;
		}
	}

	/**
	 * 回合结束（2026-11-20 排查单 D 收口）：结算维度改为**当前协作线**（本线 =
	 * 最近一次跨项目 noteDelivery 开出的线），不再以本会话 cwd 项目开线计数——
	 * 旧接线 turn_end 恒传 cwd 项目，唯一能累积的恰是自指线（PM与自己项目
	 * 工人 tab 的往返），真机首例触发即为该误报。现在：
	 * - 用户消息穿插 → 窗口重开（rounds 归零）+ 标记在场；
	 * - 无协作线 → 不计数；
	 * - 有跨项目协作线且本回合无穿插 → 计一回合（自指线被豁免，防御性双保险）。
	 */
	onTurnEnd(opts: { userMessageInTurn: boolean }): void {
		if (opts.userMessageInTurn) {
			// 用户消息穿插：窗口重开（从零计数），标记在场（此后 ≥3 即提示）。
			this.rounds = 0;
			this.sawUser = true;
			return;
		}
		if (!this.project) return; // 无协作线：无从计数
		if (isSelfProject(this.project, this.ownProject)) return; // 自指豁免（线已开不出，防御性双保险）
		this.rounds += 1;
	}

	/** 用户直接在该归属项目现场输入（off-ramp）：计数清零（inWindow 置在场）。 */
	reset(inWindow = true): void {
		this.rounds = 0;
		if (inWindow) this.sawUser = true;
	}

	/** 是否达提示条件：跨项目协作线往返 ≥3 且窗口内有用户消息穿插；一次性。 */
	shouldHint(): boolean {
		if (this.hinted) return false; // 一次性：已提示不再提示
		if (!this.project) return false; // 无协作线
		if (isSelfProject(this.project, this.ownProject)) return false; // 自指豁免
		if (!this.sawUser) return false; // 窗口内无用户消息（纯自主协作）不触发
		return this.rounds >= MEGAPHONE_ROUND_THRESHOLD;
	}

	/** 提示消费（调用方注入后置位，保证一次性）。 */
	markHinted(): void {
		this.hinted = true;
	}

	/** 重新武装（用户明确说「继续在这」后允许未来再提示）。 */
	rehint(): void {
		this.hinted = false;
	}

	snapshot(): { rounds: number; project?: string; label?: string; sawUser: boolean } {
		return { rounds: this.rounds, project: this.project, label: this.label, sawUser: this.sawUser };
	}
}

/** M3 提示文案（信息层；明示不告警）。 */
export function megaphoneHint(project: string, label: string | undefined, rounds: number): string {
	return (
		`[召集制·信息层提示，非告警] 你与项目 ${project} 的角色「${label ?? "?"}」已往返 ${rounds} 次，` +
		`且期间有用户消息穿插——你可能正替用户传声。考虑 route 召集该项目管家，把对话连同用户一起带过去；` +
		`拿不准就先问用户一句「要不要召集」（软判断档，不静默切也不静默留）。`
	);
}
