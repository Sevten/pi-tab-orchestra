/**
 * context — 扩展运行时共享态（自 index.ts 巨石拆出，2026-11-14 重构单）。
 *
 * index.ts 的 default export 原本是一个大闭包：tmux/registry/会话身份/看板/
 * 快照/看门狗等共享可变态 + 一批跨模块助手的宿主。拆分后这些态收拢为
 * ExtensionState 对象（createState 工厂构造，index.ts 持有并传给各注册模块），
 * 跨模块助手（piSend / requireDirInfo / refreshQuestionStatus /
 * resolveManagedSocket 等）随迁至此。env 冻结红线不变：mailboxDir 等场地
 * 参数仍在 createState 首载时读取。
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { readdirSync, statSync } from "node:fs";
import { makeTmux, type Tmux } from "./infra/tmux-adapter.ts";
import { openRegistry, physicalKeyOf, rowByPhysicalKey } from "./domain/registry.ts";

import { MAILBOX_DIR, MAILBOX_DIR_ENV_VAR, MAILBOX_INTERVAL_ENV_VAR, type PollingHandle } from "./delivery/mailbox.ts";
import { DOWNLINK_ENV_VAR, parseDownlinkEnv } from "./delivery/downlink.ts";
import { QuestionBoard, STATUS_KEY } from "./questions/questions.ts";
import type { SnapshotState } from "./domain/snapshot.ts";
import type { ErrorWatcher } from "./watchdog/error-watcher.ts";
import type { OriginBudget } from "./domain/origin-budget.ts";
import { DEFAULT_BASH_BUDGET, DEFAULT_TIME_BUDGET, type BashBudgetState, type BashBudgetConfig, type TimeBudgetState, type TimeBudgetConfig } from "./domain/bash-budget.ts";
import type { WatchdogHandle } from "./watchdog/watchdog.ts";
import type { IdleWatchdog } from "./infra/idle-exit.ts";
import { sessionIdFromSessionFile } from "./domain/snapshot.ts";
import { livenessViewFromSystem, liveSessionIdOfWindow } from "./infra/tmux-adapter.ts";
import { checkWindowIdIdentity, identityReceiptLine } from "./domain/liveness.ts";
import { resolveStateRoot } from "./domain/dispositions.ts";
import { isTabIdRef, resolveTabIdRow, tabTerminatedError } from "./domain/tab-id.ts";

/** tmux facade shape (the makeTmux product built on the adapter). */
export type TmuxApi = Tmux;
/** 所有权注册表（openRegistry 产物）的形状。 */
export type RegistryApi = ReturnType<typeof openRegistry>;

/**
 * 扩展运行时共享态。可变标量字段一律经属性访问（`s.mySessionId`）读写，
 * 不得解构拷贝——session_start/input 等处理器会原地重赋值。
 */
export interface ExtensionState {
	/** 本扩展的 pi API（注册函数与渲染器共用）。 */
	pi: ExtensionAPI;
	tmux: TmuxApi;
	registry: RegistryApi;
	/** 本进程的邮箱目录与轮询间隔（createState 首载冻结；§2.1）。 */
	mailboxDir: string;
	mailboxIntervalMs?: number;
	/** This process's session identity, captured on session_start. */
	mySessionId: string;
	mySessionFile: string;
	/** 进程内上一会话 id（/new 同进程轮换，2026-11-23 三修②）：session_start 覆写前暂存，
	 *  backfill 重锚铁证「行锚旧 id ∧ 本进程记住旧 id」用；非轮换时 undefined。 */
	prevSessionId?: string;
	/** 本进程所在 tmux 窗口（P10：getState 自报，/attach 据此认窗）。 */
	myTmuxWindowId?: string;
	/** 最近一次事件上下文（mailbox 轮询定时器拿不到 handler ctx，靠它出 UI）。 */
	lastCtx?: ExtensionContext;
	/** 挂起问题看板（本会话的状；重启由会话卡片重建）。 */
	board: QuestionBoard;
	snapState: SnapshotState | null;
	snapTimer: ReturnType<typeof setTimeout> | undefined;
	/** 补录四②：tab 侧错误风暴监视器（session_start 装配）。 */
	errorWatcher: ErrorWatcher | null;
	ctlServer: { start(): void; stop(): void } | null;
	/** origin 回合预算（§7 Backlog）：反向约束 origin 自身的长动作回合。 */
	originBudget: OriginBudget | null;
	/** bash 预算闸门（2026-11-22 拍板，方案 A）：本回合状态（origin/PM才持有）；null = worker 不受限。 */
	bashBudget: BashBudgetState | null;
	/** bash 预算闸门配置（测试可注入覆盖）。 */
	bashBudgetConfig: BashBudgetConfig;
	/** bash 预算闸门·时间维状态（2026-11-23 拍板补装）：origin/PM才持有；null = worker 不受限。 */
	timeBudget: TimeBudgetState | null;
	/** 时间维配置（env 可调；测试可注入覆盖）。 */
	timeBudgetConfig: TimeBudgetConfig;
	/** P9 watchdog（扩展常驻，origin 侧）。 */
	watchdogHandle: WatchdogHandle | null;
	/** 邮箱轮询器句柄（僵尸轮询器修复单 2026-11-21：reload 后全停/重绑，见
	 *  handlers.ts session_start / session_shutdown / onDownlink 自毙）。 */
	mailboxPoll: PollingHandle | null;
	/** 默认全纳管：自动认领回路（补录四十七；session_start 装配，进程常驻）。 */
	autoAdopt: { stop(): void } | null;
	/** 空闲自退看门狗：只在被派遣的 tab 里存；装表 ≠ 启动。 */
	idleWatchdog: IdleWatchdog | null;
	idleTimer: ReturnType<typeof setInterval> | undefined;
	autoFollowTimer: ReturnType<typeof setInterval> | undefined;
	/** settle 投递去重（防连续 settle 重复投同一段话；进程内状态）。 */
	lastDeliveredText?: string;
	/** 派遣上下文回带单②（2026-11-25）：本 tab 最后认领的 downlink id（in-reply-to 取数）。 */
	lastClaimedDownlinkId?: string;
	/** U3 obligation writes (DESIGN-DELIVERY-LOOP §3.4): report-ready/report-acked
	 *  events whose file write failed stay here in memory and are retried every
	 *  tick; the count surfaces as the unwritten-event counter N on the ctl snapshot and board row. */
	pendingEventWrites: { ev: Record<string, unknown>; text?: string; failedAt: string; reason: string }[];
	/** 直接对话过的 tab：懒注入已退役，标记保留为空（P3 删除）。 */
	directTalkTabs: Set<string>;
	/** 无提问路由时的投递呈现序号（与 @n 路由编号分开计数）。 */
	deliverySeq: number;
	/** 补录十七：信封序号（本会话第 N 封投递）。 */
	envelopeSeq: number;
	/** 总线统一单：deliver 事件消费水位（最后投影过的事件 at；游标，只看增量）。 */
	lastDeliverEventAt?: string;
	/** U1 lock-before-declare: undefined = not yet judged; false = bystander
	 *  (session held by another live process) - zero file writes anywhere;
	 *  true = this process holds the lock and owns the declarations. */
	declared?: boolean;
}

/**
 * 构造共享态。邮箱目录解析顺序（COMM-ARCH-V2 §2.1）：被派遣 tab 的
 * per-dispatch 目录（DOWNLINK env）优先，再退进程级 env / 默认。
 */
export function createState(pi: ExtensionAPI): ExtensionState {
	const mailboxDir =
		parseDownlinkEnv(process.env[DOWNLINK_ENV_VAR])?.mailbox ||
		process.env[MAILBOX_DIR_ENV_VAR] ||
		MAILBOX_DIR;
	const intervalRaw = Number(process.env[MAILBOX_INTERVAL_ENV_VAR] ?? "");
	const mailboxIntervalMs = Number.isFinite(intervalRaw) && intervalRaw > 0 ? intervalRaw : undefined;
	return {
		pi,
		tmux: makeTmux(),
		registry: openRegistry(),
		mailboxDir,
		mailboxIntervalMs,
		mySessionId: "",
		mySessionFile: "",
		board: new QuestionBoard(),
		snapState: null,
		snapTimer: undefined,
		errorWatcher: null,
		ctlServer: null,
		originBudget: null,
		bashBudget: null,
		bashBudgetConfig: DEFAULT_BASH_BUDGET,
		timeBudget: null,
		timeBudgetConfig: DEFAULT_TIME_BUDGET,
		watchdogHandle: null,
		mailboxPoll: null,
		autoAdopt: null,
		idleWatchdog: null,
		idleTimer: undefined,
		autoFollowTimer: undefined,
		directTalkTabs: new Set<string>(),
		deliverySeq: 0,
		envelopeSeq: 0,
	lastDeliverEventAt: undefined,
		pendingEventWrites: [],
	};
}

/**
 * stale-ctx 防护（回归：会话替换/重载后旧运行时已失效，捕获的 pi/ctx 的
 * 任何访问都抛 "This extension ctx is stale..."）：pi 写路径
 * （sendMessage/sendUserMessage/appendEntry）统一兜底，失效即静默放弃
 * （新运行时自行接管）。
 */
export const piSend = (fn: () => void): void => {
	try {
		fn();
	} catch {
		/* ctx stale after session replacement/reload：静默放弃 */
	}
};

/** 目录存在性探测（spawn 工具 / manualOpen / commands-project deps 共用）。 */
export function requireDirInfo(path: string): {
	existsAsDir: boolean;
	dirEntries: string[];
} {
	try {
		const st = statSync(path);
		if (!st.isDirectory()) return { existsAsDir: false, dirEntries: [] };
		return { existsAsDir: true, dirEntries: readdirSync(path) };
	} catch {
		return { existsAsDir: false, dirEntries: [] };
	}
}

export function tmuxUnavailableMessage(): string {
	return "pi must run inside tmux for tab features; start pi from a tmux session (e.g. `tmux new-session pi`)";
}

/** ⚑ 状态行走一遍（board 变化后调用；无 UI 模式静默放弃）。 */
export const refreshQuestionStatus = (s: ExtensionState): void => {
	try {
		s.lastCtx?.ui?.setStatus?.(STATUS_KEY, s.board.statusText());
	} catch {
		/* 无 UI 模式（json/print）：状态栏不存在，不影响路由 */
	}
};

/** 管理闸门（工具层）：受管 tab + 会话可寻（sessionFile 派生，或 P10
 *  attached 记录直接记 sessionId）才放行 steer/abort —— “看免费，管凭身份” */
/** 拒绝文案真身份（窗 id退役单）：T 号 + label；无号只 label。 */
function tabRefOf(label: string | undefined, row: { tabId?: string } | undefined): string {
	return row?.tabId && /^T\d+$/.test(row.tabId) ? `${label ?? "?"} (${row.tabId})` : (label ?? "unknown tab");
}

export const resolveManagedSocket = (
	tabs: { windowId: string; label?: string; sessionFile?: string; sessionId?: string }[],
	/** physical tmux key (adapter/tab-address resolved upstream; internal) */
	tmuxWindowId: string,
) => {
	const tab = tabs.find((t) => t.windowId === tmuxWindowId);
	if (!tab)
		return {
			// 补录四十七（默认全纳管）：旧话术「需用户先 /attach 授权」已废——新 pi 窗由扩展
			// 自动认领。真正的纳管范围判定（excluded / pending-adopt / not-pi / self）在
			// tools 侧 manage-scope（`resolveManageScope` + `scopeRefusal`），这里只管
			// 「regisry 有没有这一行」与「会话身份是否可寻」（ctl socket 寻址）。
			// 寻址层已把 T 号/label 翻译成内部窗 id；窗 id不进文案（真身份回执由
			// tab-address 层给出，这里只报「无行」事实）。
			error:
				`Error: target is not a managed tab (unknown, closed, or excluded from management). ` +
					`A newly opened pi window is auto-adopted within ~15 s; check tab_board for current identities.`,
		};
const sessionId = tab.sessionFile ? sessionIdFromSessionFile(tab.sessionFile) : tab.sessionId;
	if (!sessionId)
		return {
			error:
				`Error: tab ${tab.label ?? "unknown tab"} has no session identity recorded (auto-adopted window whose live ` +
					`session could not be identified — honest degradation, never guessed). tab_history by sessionId works ` +
					`if the session is known; close/notes still work.`,
		};
	return { sessionId, label: tab.label ?? sessionId } as const;
};

/**
 * [窗 id 退役单 2026-12-01 已退役] 原 tab-id 单 T 号/别名寻的前置解析——工具面已
 * 全部迁移 domain/tab-address.ts（统一寻址层：T 号/label/项目路径）。本函数保留
 * 导出仅因测试引用；无生产消费方。规则 5（T 号已终止不回退同号窗）语义由
 * tab-address 承接；窗 id 兼容别名已随别名路径整体删除。
 */
export const resolveTargetRef = (
	ref: string,
	tabs: { windowId: string; label?: string; sessionFile?: string; sessionId?: string; tabId?: string; releasedAt?: string }[],
): { kind: "terminated"; error: string } | { kind: "alias"; windowId: string; aliasHint: string } | { kind: "identity" } => {
	const r = ref.trim();
	if (!isTabIdRef(r)) return { kind: "identity" };
	const res = resolveTabIdRow(tabs as never[], r);
	if (!res) return { kind: "terminated", error: tabTerminatedError(r) };
	// The hit row's physical key must still be present in the tmux live-window
	// enumeration (current-session truth; absent = stale row, report terminated,
	// never guess). Physical key read goes through the Layer-1 controlled exit.
	const hit = rowByPhysicalKey(tabs as never[], physicalKeyOf(res.row as never));
	if (!hit) {
		return { kind: "terminated", error: tabTerminatedError(r) };
	}
	return { kind: "identity" };
};

/**
 * 发件寻址真身校验（2026-11-20 最小修复单，用户拍板口径）：tab_message 解析出的
 * targetSessionId 必须锚定 registry 真身——活行（未 release）且 sessionId/sessionFile
 * 与之匹配，或（防窗口行时序）目标行存在且行内 sessionId 即该 id。解析产物无真身
 * 锚定（陈旧线路测试态 id 等幽灵地址）→ 拒发，不落邮箱——本案形态：邮件永不可取、
 * 无死信、无可见信号，宁可发件时报错。
 */
export const assertDownlinkTargetAnchored = (
	tabs: { windowId: string; label?: string; sessionFile?: string; sessionId?: string; releasedAt?: string }[],
	windowId: string,
	targetSessionId: string,
) => {
	const tab = tabs.find((t) => t.windowId === windowId);
	if (!tab)
		return (
			// 寻址层已把 T 号/label 翻译成内部窗 id；窗 id 不进文案（窗 id退役单 /
			// guard-unify 腿 B 补漏：拒绝文案真身份 = T 号 + label，tab-address 层给）。
			`Error: target is not a managed tab (unknown, closed, or excluded from management). ` +
			`A newly opened pi window is auto-adopted within ~15 s; check tab_board for current identities.`
		);
	const liveMatch =
		!tab.releasedAt &&
		(tab.sessionId === targetSessionId ||
			(tab.sessionFile?.includes(targetSessionId) ?? false));
	const rowMatch = tab.sessionId === targetSessionId;
	if (!liveMatch && !rowMatch) {
		const known = tab.sessionId ?? (tab.sessionFile ? sessionIdFromSessionFile(tab.sessionFile) : null);
		return (
			`Error: refusing to queue downlink — resolved targetSessionId '${targetSessionId}' does not anchor to ` +
			`the registry identity of tab ${tab.label ?? "unknown tab"}` +
			(known ? ` (its live session id is '${known}')` : " (its live session id is not recorded)") +
			(!tab.releasedAt ? "." : " and the row is released.") +
			" This looks like a stale/ghost address; retry with the tab's windowId (from tab_board) so the target " +
			"resolves to its real session. Nothing was written to the mailbox."
		);
	}
	return null;
};

/**
 * downlink/控制面寻的事实化（ownership-facts-reprojection 单③，2026-11-29 拍板）：
 * 窗口已由 tmux 活窗枚举定位（resolved 命中即窗存活），但行 sessionId 可能与实际
 * 进程会话失真（事故：4 条 downlink 投进无进程会话堆积 19:26 才被消费）。存活
 * 反投影在手时逐案交叉验证目标 sessionId 的事实存活身份：既不在事实行的
 * sessionId/sessionFile 内也不在存活窗名映射覆盖内 → 明确拒绝（不猜不换址，
 * 消灭 D 类静默堆积）。
 */
export const factCheckTargetSession = (
	/** physical tmux key (adapter/tab-address resolved upstream; internal) */
	tmuxWindowId: string,
	sessionId: string,
	label: string,
	callerAliveWindowIds?: ReadonlySet<string>,
): string | null => {
	let view: ReturnType<typeof livenessViewFromSystem>;
	try { view = livenessViewFromSystem(resolveStateRoot()); } catch { view = undefined; }
	if (!view) return null; // tmux 不可用：保守（行为同旧版）
	// 场地不匹配护栏（测试假 tmux/泄漏事实）：目标窗在调用方自己的 tmux 活窗枚举里
	// 却不在系统事实集 → 两份枚举不同源（假 tmux 注入/环境差异），事实不可信 →
	// 保守跳过（不据跨源事实拒绝）。真机两份枚举同源，不受影响。
	const callerSaw = callerAliveWindowIds?.has(tmuxWindowId) ?? false;
	const factsSaw = view.liveFacts.some((f) => f.windowId === tmuxWindowId);
	if (callerSaw && !factsSaw) return null;
	const row = view.rows.find((r) => r.windowId === tmuxWindowId);
	if (!row) return `Error: target is not in the liveness re-projection (registry row invalidated by facts) — refusing to deliver into a process-less session.`;
	if (!row.live) {
		// 拒绝文案真身份 = label（T 号在场则并列）；窗 id 不进文案（窗 id退役单）。
		return `Error: ${tabRefOf(label, row)} failed the liveness re-projection (${row.reason ?? "no live process"}) — refusing to deliver into a process-less session (silent-accumulation class D eliminated).`;
	}
	// 追加②(a) 目标身份 fail-closed 核验（liveness.checkWindowIdIdentity）：登记记录 sessionId vs 窗内现行 session
	// （pane_pid → ctl socket 机械探针）不一致即拒绝（错误文案含现行 session 短 id）。
	if (!probeDisabled()) {
		const check = checkWindowIdIdentity(tmuxWindowId, row, liveSessionIdOfWindowSealed(tmuxWindowId));
		if (!check.ok) return check.error;
	}
	return null;
};

/** 测试隔离阀（显式 env）：探针关闭——测试用假 registry+真 tmux 拼装场地时事实不可信，
 *  核验退化为既有 factCheck 逻辑（生产不设此 env，fail-closed 不打折）。 */
const probeDisabled = (): boolean => process.env["PI_PPS_LIVENESS_PROBE_OFF"] === "1";

/** 现行会话探针（机械真值：pane_pid → pi 进程 → ctl socket 文件名）——
 *  物理探针已收口 infra/tmux-adapter.ts（tmux-adapter 腿 1）；本处只保留
 *  测试隔离阀（probeDisabled 显式 env，生产 fail-closed 不打折）。 */
const liveSessionIdOfWindowSealed = (windowId: string): string | undefined =>
	probeDisabled() ? undefined : liveSessionIdOfWindow(windowId);

/**
 * 追加②(a) 回执真身份行：动作回执必须附带解析出的真身份
 * （label/项目/角色/session 短 id），让调用方每次动作都被迫核对。
 */
export const identityReceipt = (windowId: string, sessionId: string, label: string): string => {
	try {
		const row = openRegistry().load().find((t) => t.windowId === windowId);
		const liveSid = liveSessionIdOfWindowSealed(windowId) ?? sessionId;
		return identityReceiptLine(windowId, row, liveSid);
	} catch {
		// winid-residue 单：fallback 身份行无 registry 行可查 → 无 T 号可取，只写 label。
		return `身份 ${label}（${sessionId.slice(0, 8)}）`;
	}
};

export const unreachableHint = (label: string, what: string) =>
	`Error: ${label}'s control plane is unreachable (no ctl socket / not answering). It may be a dead process or not a pi-tab-orchestra tab. Report this honestly; ${what} requires the tab to be alive.`;
