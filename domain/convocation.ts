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
 *   = sameHome 之外一律拦（2026-11-28 改写，无主项目首触即拦，knownProjects
 *   仅作文案增强快路径）。ops/services/
 *   research 等机器运维域不在 registry 清单里，M1 天然不拦（M2 spawn 侧运维域
 *   目标同样拒——spawn 进运维域建管家不在 PM 派工语义内）。清单来源统一
 *   knownProjects()，测试可注入。
 * - 逃生口（沿用仓内 PI_PPS_* 惯例）：PI_PPS_CONVOCTION_GUARD=off 关 M1/M2
 *   护栏（拼写修正别名一并接受）。护栏定位=教学性反馈，非安全边界，逃生口
 *   是拍板设计的一部分。
 * - 红线：M3 只做信息层提示（sendUserMessage 一次 + notify），**绝不触碰
 *   watchdog 五信号**（2026-11-11 收缩口径）。
 */

import {type TabRecord} from "./registry.ts";
import {resolveRole} from "./role.ts";
import {guardWindowActive} from "./guard-off.ts";
import {emitEvent} from "../core/events.ts";
import {allows, gate, pathTarget} from "./gates.ts";
import {isStewardHomeProject, relation} from "./relation.ts";
import { projectOf } from "./project-manifest.ts";
import {sameRepo} from "./repo-identity.ts";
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

/**
 * registry 已知项目清单（去重 + 尾斜杠归一）。拦截面口径：只认 registry 在册
 * 项目（活窗 reconcile 后仍保留的记录也含，本读点不做存活过滤——历史在册项目
 * 同属「已知项目」）；ops/services/research 机器运维域不在册，天然不拦。
 */
export function knownProjects(tabs: TabRecord[]): string[] {
	return [...new Set(tabs.map((t) => strip(t.project)))];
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
 * 路径型目标的门控查询（guard-unify 腿 B 切表：spawn-target / bash-text 两行共用）。
 * 关系经 relation()（OWN_PROJECT 由 sameRepo 嵌套归一：枢纽根⇄code/⇄worktree）→
 * 查 domain/gates.ts 对应行的 allow。本函数只答「关系是否放行」；判定域
 * （域外/无主不拦的 2026-11-30 收窄拍板）由各消费点把关，不揉进关系判定。
 *
 * isSteward:false —— M1/M2 消费点屏蔽 steward 支：steward 豁免已于 2026-11-20
 * 收窄为**仅 read 配额**（handlers → steward-read-quota.ts），write/edit/bash 与
 * spawn 对 steward 与普通会话同拦（设计正本 §7：不得借收一之机扩 steward 权）。
 */
function pathTargetDenied(
	callerProject: string,
	targetPath: string,
	gateName: "spawn-target" | "bash-text",
	env: Record<string, string | undefined>,
): boolean {
	const g = gate(gateName);
	if (!g) throw new Error(`gate table missing ${gateName}`); // 结构闸门保证可达
	return !allows(g, relation({ project: callerProject, isSteward: false }, pathTarget(strip(targetPath)), {}, env));
}

/**
 * 判定域（spawn/bash 面，2026-11-30 拍板收窄，非关系判定）：目标须落在 projects
 * 域内且该项目在册（存在管家）才是护栏对象——/tmp、$HOME、ops/services/research
 * 等域外目录与无主项目首触一律不拦（PM 查证自家 /tmp worktree 属合法回路）。
 */
function pathInJudgmentDomain(tabs: TabRecord[], targetPath: string): boolean {
	if (!inProjectsDomain(targetPath)) return false;
	return knownProjects(tabs).includes(projectsDomainKey(targetPath)!);
}

/** Judgment domain for M1 file tools and declared spawn targets (manifest leg
 *  2): the target must be DECLARED as a member of a known project (projectOf
 *  hits a known project root). Undeclared paths anywhere (including /tmp hubs)
 *  are outside the guard's domain - no path-prefix inference. */
function fileTargetInJudgmentDomain(tabs: TabRecord[], targetPath: string): boolean {
	const identity = projectOf(targetPath);
	if (identity === undefined) return false;
	return knownProjects(tabs).some((k) => {
		const kid = projectOf(k);
		return kid !== undefined && kid === identity;
	});
}

/**
 * 目标是否越界（M2 PM/worker 判定；guard-unify 腿 B 切表 = 门表 spawn-target 行）：
 * 拦截 = 目标与调用者项目关系不在行 allow 内（OWN_PROJECT 之外一律 foreign，
 * sameRepo 归一含枢纽根⇄code/⇄worktree）且落在判定域（域内在册）。无角色项目
 * 身份（none）→ false；steward 与 pm/worker 同走本判定（steward 无 spawn 豁免）。
 */
export function isForeignProject(
	tabs: TabRecord[],
	role: CallerRole,
	targetPath: string,
	env: Record<string, string | undefined> = process.env,
): boolean {
	if (!role.project) return false; // 无角色身份不拦
	const t = strip(targetPath);
	// Judgment domain (manifest leg 2): the target must resolve via declaration
	// to a known project root. pathInJudgmentDomain (projects-domain prefix +
	// registry listing) stays as the outer domain gate for spawn targets.
	if (!pathInJudgmentDomain(tabs, t) && !fileTargetInJudgmentDomain(tabs, t)) return false;
	return pathTargetDenied(role.project, t, "spawn-target", env);
}

/**
 * projects 域根（2026-11-30 拍板「召集制护栏误伤面收窄」）：护栏只拦真正的
 * 项目文件接触——目标落在 projects 域且该项目在册（存在管家）才拦；
 * /tmp、$HOME 及 projects 域外一切目录不拦（PM 查证自家 worktree 落在
 * /tmp 被子串误拦 4 连拒的收口）。
 */
export const PROJECTS_ROOT = "/opt/workspace/projects";

/** 目标路径是否落在 projects 域之下（含根本身）。 */
export function inProjectsDomain(p: string): boolean {
	const t = strip(p);
	return t === PROJECTS_ROOT || t.startsWith(PROJECTS_ROOT + "/");
}

/** projects 域内路径的归属目录（根下第一段；域外返回 undefined）。只作在册
 *  查找的路由键，不参与身份判定（身份判定唯一出处 = relation.ts）。 */
export function projectsDomainKey(p: string): string | undefined {
	if (!inProjectsDomain(p)) return undefined;
	const rel = strip(p).slice(PROJECTS_ROOT.length + 1);
	return PROJECTS_ROOT + "/" + (rel.split("/")[0] ?? "");
}

/**
 * 从命令中提取实际目标路径（不必穷尽，覆盖实测误拦形态）：
 * ① GIT_DIR=X / GIT_WORK_TREE=X 环境赋值前缀；② git -C X；③ cd X；
 * ④ 其余绝对路径/~/$HOME 开头的 token（cat /x、ls /x 等直接路径参数）。
 * 返回去重后的候选路径（~/$HOME 展开为 HOME；无法展开保持原样）。
 */
export function extractTargetPaths(cmd: string): string[] {
	const out: string[] = [];
	const home = process.env.HOME ?? "";
	const push = (raw: string) => {
		const v = raw.replace(/^["']+|["']+$/g, "").replace(/^\\ /g, " ");
		if (!v) return;
		const expanded = home && v.startsWith("~/") ? home + v.slice(1) : v;
		out.push(expanded);
	};
	for (const m of cmd.matchAll(/(?:GIT_DIR|GIT_WORK_TREE)=(?:"([^"]+)"|'([^']+)'|(\S+))/g))
		push(m[1] ?? m[2] ?? m[3]);
	for (const m of cmd.matchAll(/\bcd\s+(?:"([^"]+)"|'([^']+)'|(\S+))/g))
		push(m[1] ?? m[2] ?? m[3]);
	for (const m of cmd.matchAll(/\bgit\s+(?:[^\s;|&]+\s+)*-C\s+(?:"([^"]+)"|'([^']+)'|(\S+))/g))
		push(m[1] ?? m[2] ?? m[3]);
	// 直接路径参数：绝对路径 / ~ / $HOME 开头的裸 token（引号内也命中）
	for (const m of cmd.matchAll(/(?:^|[\s=;|&(:<"'])((?:~|\$HOME|\/)(?:[^\s"'`;|&<>]|\\ )+)/g))
		push(m[1].replace(/^\$HOME/, home || "$HOME"));
	return [...new Set(out)];
}

/**
 * bash 命令目标归属判定（guard-unify 腿 B 切表 = 门表 bash-text 行；文本型目标
 * 逐个投影为路径目标查表）：提取实际目标路径 → 判定域外放行 → 域内按关系：
 * 本仓（sameRepo 归一，含子目录/worktree）放行；在册他项目拦。
 * 无目标路径可提取（纯管道/读 stdin 等）→ 维持现行为（子串保守拦）。
 */
export function commandTargetBlocked(
	tabs: TabRecord[],
	roleProject: string,
	cmd: string,
	env: Record<string, string | undefined> = process.env,
): string | undefined {
	const targets = extractTargetPaths(cmd);
	if (targets.length === 0) {
		// Conservative substring sweep: only declared, registered foreign projects.
		// gate-1 whitelist: undeclared-hub sameRepo fallback (repo identity keeps
		// today's behavior for hubs without a declaration).
		const hit = knownProjects(tabs).find((k) => !sameRepo(k, roleProject) && cmd.includes(k));
		return hit ? `Error: ${boundaryGuide(cmd)}（命令含项目路径子串）` : undefined;
	}
	for (const t of targets) {
		// Judgment domain (manifest leg 2): declared member of a known project
		// (projectOf equality); /tmp, $HOME and undeclared paths never block.
		if (!pathInJudgmentDomain(tabs, t) && !fileTargetInJudgmentDomain(tabs, t)) continue;
		if (!pathTargetDenied(roleProject, t, "bash-text", env)) continue; // own declared domain lets it pass
		return `Error: ${boundaryGuide(t)}`;
	}
	return undefined;
}

/** M1/M2 统一引导文案（拍板原文 + 教学性定位）。 */
export function boundaryGuide(target: string): string {
	return (
		`目标属其他项目（判定域：projects 域内在册项目；/tmp、$HOME 及 projects 域外目录不拦）：` +
		`先 route 召集该项目管家（带三段信封）；` +
		`无管家项目/不可分割跨项目整体 → 上交大管家，由其在自己目录派 worker；` +
		`需在该项目建管家（无主项目首触）→ 只走 route role:"pm"（用户名义建管家通道）。` +
		`（召集制护栏·教学性反馈，非安全边界。目标：${target}）`
	);
}

/* ------------------------------------------------------------------ */
/* M1 角色文件边界护栏（教学性）                                         */
/* ------------------------------------------------------------------ */

/** M1 拦截面：文件路径工具 + 命令工具（bash 子串形态）。 */
const M1_FILE_TOOLS = new Set(["read", "write", "edit"]);
const M1_COMMAND_TOOLS = new Set(["bash", "powershell"]);

/** 从工具入参提取文件路径（read/write/edit 的 file_path/path 字段）。 */
function filePathOf(input: unknown): string {
	if (typeof input !== "object" || input === null) return "";
	const i = input as { file_path?: unknown; path?: unknown };
	return typeof i.file_path === "string" ? i.file_path : typeof i.path === "string" ? i.path : "";
}

/** 从工具入参提取命令串（bash/powershell 的 command 字段）。 */
function commandOfInput(input: unknown): string {
	if (typeof input !== "object" || input === null) return "";
	const c = (input as { command?: unknown }).command;
	return typeof c === "string" ? c : "";
}

/**
 * M1 工具调用判定（纯函数，可单测；guard-unify 腿 B 切表 = 门表 spawn-target /
 * bash-text 两行，路径型目标统一经 relation() 查 allow）：
 * - read/write/edit：目标文件与调用者项目关系不在 spawn-target 行 allow 内，且落在
 *   某已知项目目录之下 → 拒+引导（改道召集对应管家）；
 * - bash/powershell：commandTargetBlocked（bash-text 行）。
 * 拦截面 = registry 已知项目清单；ops/services/research 不在册不拦。
 * 返回 undefined = 放行。
 */
export function convocationToolError(
	tabs: TabRecord[],
	opts: {
		toolName: string;
		input: unknown;
		/** 本会话归属项目（归一化）；无角色 → 不拦。steward传本进程 cwd。 */
		roleProject?: string;
		env?: Record<string, string | undefined>;
	},
): string | undefined {
	if (!guardEnabled(opts.env)) return undefined;
	if (!opts.roleProject) return undefined; // 无角色（被派遣 tab 等）→ 不拦
	const env = opts.env ?? process.env;
	const targetP = strip(opts.roleProject);
	// steward read 收窄豁免（2026-11-20 用户拍板；设计正本 §7：STEWARD_SCOPE 落表
	// 不得扩 steward 权）：本会话归属项目 = steward 家 → 只对 **read** 豁免本纯函数
	// 拦截（read 改走 domain/steward-read-quota.ts 的跨项目配额放行，由 handlers
	// 接线，本函数不计数）；write/edit/bash 恢复与其他会话一致拦截。steward 家
	// 判定唯一出处 = relation.isStewardHomeProject（路径常量当身份的比较收口）。
	if (opts.toolName === "read" && isStewardHomeProject(targetP, env)) return undefined;
	if (M1_FILE_TOOLS.has(opts.toolName)) {
		const p = filePathOf(opts.input);
		if (!p) return undefined;
		if (!pathTargetDenied(targetP, p, "spawn-target", env)) return undefined; // 本仓放行
		// manifest leg 2 judgment domain: target resolves via declaration to a
		// registered project (projectOf equality); undeclared paths (incl. /tmp
		// temp hubs) are outside the guard domain - zero path-prefix inference.
		const hit = fileTargetInJudgmentDomain(tabs, p);
		return hit ? `Error: ${boundaryGuide(p)}` : undefined;
	}
	if (M1_COMMAND_TOOLS.has(opts.toolName)) {
		const cmd = commandOfInput(opts.input);
		if (!cmd) return undefined;
		return commandTargetBlocked(tabs, targetP, cmd, env);
	}
	return undefined;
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
