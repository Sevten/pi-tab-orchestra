/**
 * Dispatch orchestration (DESIGN-v2.md §4).
 *
 * One pipeline: guard → ownership check → session preparation (which file
 * the tab opens) → tmux spawn → readiness wait → inject briefing+contract
 * → breadcrumbs → registry. The origin session is never replaced: dispatch
 * is immediate and the origin turn continues undisturbed.
 */

import { SessionManager } from "@earendil-works/pi-coding-agent";
import { existsSync, writeFileSync, utimesSync } from "node:fs";
import { dirname, join } from "node:path";
import {
	buildKickoff,
	contractReturn,
	repoStateLine,
	sourceCoordsLine,
	type SwitchMode,
} from "./templates.ts";
import {
	findLastEnter,
	writeEnter,
	type BreadcrumbRef,
	type EntryLike,
} from "../core/breadcrumbs.ts";
export type { EntryLike };
import { type Tmux } from "../infra/tabs.ts";
import { projectOf } from "../domain/project-manifest.ts";
import { irreversibleSection } from "./templates.ts";
import { sanitizeLabel } from "../core/ui-util.ts";
import { projectHolder, pmRoleHolder, pmWorkerCoexistAllowed } from "../core/guards.ts";

/** P6: policy 走独立 env（所有派遣都受限，契约已统一为 return） */
import type { TabRegistry, TabRecord } from "../domain/registry.ts";
import {pinRole, tabRef} from "../domain/role.ts";
import { recalcWindowName } from "../domain/role-identity-backfill.ts";
import { MAILBOX_DIR } from "../core/tab-env.ts";
import { buildDownlinkEnv, DOWNLINK_ENV_VAR, SEAT_ENV_VAR, writeDownlink } from "../core/tab-env.ts";
import { EXPECTED_SILENCE_ENV_VAR, STATE_ROOT_ENV_VAR, sessionIdFromSessionFile } from "../domain/snapshot.ts";
import {
	captureRepoState,
	execGit,
	type GitRunner,
} from "../domain/evidence.ts";
import { countActiveTurnsFile } from "../domain/session-reader.ts";
import { sessionConflictMessage } from "../domain/liveness.ts";
import { sessionHeldByLiveProcess, sessionLockHolderPid, procAlive } from "../domain/proc-liveness.ts";
import { resolveStateRoot } from "../domain/dispositions.ts";
import { allocateTabIdLocked } from "../domain/tab-id.ts";
import { recordBirth } from "../domain/delivery/ledger.ts";

import type { SpawnObservation } from "../watchdog/spawn-vanished.ts";

export interface DispatchPlan {
	mode: "adopt" | "clean" | "carry";
	targetCwd: string;
	adoptFile?: string;
	kickoff?: string;
	briefing?: string;
	name?: string;
	reason?: string;
	/** 护栏 20：同仓并发时的显式 branch/worktree 隔离声明（记录入 registry）。 */
	branch?: string;
	/** Tab 模型选择：透传为 `pi --model <spec>`（model.ts 机制说明）。 */
	model?: string;
	/** 第 3 单：预期沉默期声明（分钟）——入 tab 进程 env PI_PPS_EXPECTED_SILENCE_MIN，
	 *  tab 扩展 session_start 写入快照，watchdog turn-hung 据此抬阈（上限 silenceMaxMin 兜底）。 */
	expectedSilenceMin?: number;
	/** 紧急唤醒通道②（2026-11-12 讨论留痕）：不可逆操作红线清单（状态声明，非请求）。
	 *  随任务书注入；tab 命中红线即调 tab_urgent（reason: irreversible-half-open）落事件
	 *  进入高风险等待态——触发依据是「它做过什么」（可审计），不是「它觉得多急」。 */
	irreversibleOperations?: string[];
}

export interface DispatchOutcome {
	ok: boolean;
	message: string;
	windowId?: string;
	label?: string;
	/** 派遣目标的会话 id（P3b：spawn 事件带 sessionId/goal 继承键）。 */
	sessionId?: string;
}

/**
 * P3b 承诺清单：任务书目标一句话提取（确定性，零 LLM）。跳过信封头/样板/
 * 标题/列表行，取首个像目标句的行（≥8 字符），单行 clamp 120 字。
 * 提取失败（无任务书目标的自有会话等）返回 ""——留空，展示层回退 tab 名，不猜。
 */
export function extractGoal(text: string | undefined): string {
	if (!text?.trim()) return "";
	for (const raw of text.split("\n")) {
		const line = raw.trim();
		if (!line) continue;
		if (/^(----+|===+|<!--|\[|^#|^>)/.test(line)) continue; // 分隔线/信封头/标题/引用
		if (/^[-*•]\s/.test(line)) continue; // 列表行
		if (line.length < 8) continue; // 过短不像目标句
		return line.replace(/\*\*/g, "").replace(/\s+/g, " ").trim().slice(0, 120);
	}
	return "";
}

export function buildContract(_plan: DispatchPlan, originProject: string): string {
	// B3 收编（2026-11-08）：stay 分支删除，所有派遣一律 return 契约。
	return contractReturn(originProject);
}

/**
 * First message injected into the tab (body + contract). Manual tabs have
 * no body — nothing is injected, the user types after switching. The tool
 * path always has a body: the tab has no context of this conversation and
 * needs a trigger message.
 */
export function buildDispatchMessage(
	plan: DispatchPlan,
	originProject: string,
	repoState: { head: string; dirty: string[] } | null = null,
): string {
	const body =
		plan.mode === "adopt"
			? (plan.kickoff ?? "")
			: plan.mode === "clean"
				? (plan.briefing ?? "")
				: `Switched to ${plan.targetCwd}. The conversation above is the research-phase context; continue with the implementation.`;
	if (!body.trim()) return "";
	return buildKickoff(
		body + irreversibleSection(plan.irreversibleOperations),
		buildContract(plan, originProject),
		repoStateLine(repoState),
	);
}

export function projectName(cwd: string): string {
	const norm = cwd.replace(/\/+$/, "");
	return (norm.split("/").pop() || norm) || "/";
}

/**
 * Walk ancestors of `path` for the nearest directory containing AGENTS.md
 * (hub-root resolution by plain path walk, no declaration parsing). The
 * path itself counts as a hub root when it holds an AGENTS.md. Nothing
 * found -> the path itself. Never returns a basename/slug.
 */
export function hubRootOf(path: string): string {
	let p = path.replace(/[\\/]+$/, "");
	if (p === "") return path;
	for (;;) {
		if (existsSync(join(p, "AGENTS.md"))) return p;
		const parent = dirname(p);
		if (parent === p) return path;
		p = parent;
	}
}

/**
 * 派遣角色判定（ROLE-SINGLE-PM 拍板③，2026-11-16，纯函数）：任务书非空 =
 * worker（任务工人）；无任务书（route 自动供给的 clean 无 briefing / adopt 无
 * kickoff）= pm（项目管家角色）。carry 恒有正文 → worker。与 tab 侧 roleOf
 * （pm-charter，运行时 env+邮箱判）同口径的派遣时静态版本。
 */
export function roleOfPlan(plan: DispatchPlan): "pm" | "worker" {
	const body =
		plan.mode === "adopt"
			? (plan.kickoff ?? "")
			: plan.mode === "clean"
				? (plan.briefing ?? "")
				: "carry";
	return body.trim() ? "worker" : "pm";
}

/* ------------------------------------------------------------------ */
/* Session preparation                                                 */
/* ------------------------------------------------------------------ */

export interface PreparedSession {
	file: string;
	/** Display label for the tab window. */
	label: string;
	/** Session id (derived from the file name; also the downlink address). */
	sessionId: string;
}

/**
 * Prepare the session file the tab will open. `pi --session <file>` makes
 * this deterministic — no most-recent-session guesswork.
 */
export function prepareSession(plan: DispatchPlan, originCwd: string, originFile?: string): PreparedSession {
	switch (plan.mode) {
		case "adopt": {
			if (!plan.adoptFile) throw new Error("adopt mode requires a resolved session file");
			// Adopting a dormant session: its file must be the newest only for
			// /resume pickers; --session targets it explicitly, so no mtime
			// games are needed. Touch it anyway so /resume ordering stays sane.
			touch(plan.adoptFile);
			return {
				file: plan.adoptFile,
				label: plan.name ?? tabLabel(plan),
				sessionId: sessionIdFromSessionFile(plan.adoptFile),
			};
		}
		case "carry": {
			if (!originFile) throw new Error("carry requires the current session file");
			const forked = SessionManager.forkFrom(originFile, plan.targetCwd);
			if (plan.name) forked.appendSessionInfo(plan.name);
			const file = requireFile(forked);
			return { file, label: plan.name ?? tabLabel(plan), sessionId: sessionIdFromSessionFile(file) };
		}
		case "clean":
		default: {
			const bare = !plan.briefing?.trim();
			const created = SessionManager.create(plan.targetCwd);
			created.appendSessionInfo(
				plan.name ??
					(bare ? projectName(plan.targetCwd) : `${projectName(originCwd)} dispatch`),
			);
			// Force flush: pi's lazy persistence would leave the file missing
			// until an assistant message exists, and `pi --session` needs the
			// header on disk (v1 §9.1 lesson — still true for tab spawn).
			const file = flushSessionFile(created);
			return { file, label: plan.name ?? tabLabel(plan), sessionId: sessionIdFromSessionFile(file) };
		}
	}
}

/** 任务名截短口径（拍板单①）：按显示宽 2 折算（CJK=2），截到 20 显示列，尾部加 …。 */
function clipTaskName(name: string, max = 20): string {
	let w = 0;
	let out = "";
	for (const ch of name) {
		const cw = ch.charCodeAt(0) > 0xff ? 2 : 1;
		if (w + cw > max) return out + "…";
		w += cw;
		out += ch;
	}
	return out;
}

/**
 * 分层回落标签（拍板单①，纯函数）：label 未显式指定时的生成规范——
 *   PM（无任务书供给）`<proj>-pm`；工人（带任务书）`<proj>-任务名`；
 *   自动认领 `<proj>-adhoc`（见 buildAutoAdoptRecord）。
 * 会话尾号哈希不再示人（registry 主键/寻址不受影响，只改显示名）。
 * 任务名取自任务书首个像目标句的行（extractGoal，零 LLM），截短防超宽；
 * 提取不到（空/全样板）回落 `<proj>-adhoc`。
 */
export function layeredLabel(plan: DispatchPlan): string {
	const proj = sanitizeLabel(projectName(plan.targetCwd));
	if (roleOfPlan(plan) === "pm") return `${proj}-pm`;
	const task = clipTaskName(sanitizeLabel(extractGoal(plan.mode === "adopt" ? plan.kickoff : plan.briefing)));
	// sanitizeLabel 全非 ASCII 折叠后回落 "tab"（core/ui-util 兜底）——同样视作无任务名。
	return task && task !== "…" && task !== "tab" ? `${proj}-${task}` : `${proj}-adhoc`;
}

function tabLabel(plan: DispatchPlan): string {
	return layeredLabel(plan);
}

function touch(file: string): void {
	try {
		utimesSync(file, new Date(), new Date());
	} catch {
		// unreadable target is caught by the caller's existence checks
	}
}

function requireFile(sm: SessionManager): string {
	const file = sm.getSessionFile();
	if (!file) throw new Error("session has no file path");
	return file;
}

/**
 * Force-persist a freshly created SessionManager to disk in the documented
 * session format (header line + entry lines), so `pi --session <file>`
 * reads a well-formed file with the target cwd header.
 */
export function flushSessionFile(sm: SessionManager): string {
	const file = requireFile(sm);
	const header = sm.getHeader();
	const lines: string[] = [];
	if (header) lines.push(JSON.stringify(header));
	for (const e of sm.getEntries()) lines.push(JSON.stringify(e));
	writeFileSync(file, lines.join("\n") + "\n", { flag: "wx" });
	return file;
}

/* ------------------------------------------------------------------ */
/* Dispatch (spawn tab)                                                */
/* ------------------------------------------------------------------ */

export interface DispatchDeps {
	tmux: Tmux;
	registry: TabRegistry;
	/** Live registry snapshot, reconciled by the caller. */
	tabs: TabRecord[];
	mailboxDir?: string;
	/** Origin info for the breadcrumb and env marker. */
	origin: { cwd: string; sessionId: string; file?: string };
	/** Hard cap on managed tabs (DESIGN-v2 §7). */
	maxTabs: number;
	/** Git runner for the P1 evidence baseline; defaults to real git. */
	git?: GitRunner;
	/** B1: called right after a kickoff mail is deposited — the caller starts
	 *  the background watcher. Not awaited; never blocks dispatch. */
	onKickoff?: (info: {
		nonce: string;
		message: string;
		windowId: string;
		label: string;
		mailboxDir: string;
	}) => void;
	/** True for user-opened tabs: no env marker, no report routing. */
	manual?: boolean;
	/** spawn-vanished-signal 单（2026-11-28 拍板）：派遣成功（非 manual）后起
	 *  「出生即失踪」单点观察。onKickoff 的姊妹钩子：拿到 downlink id 与完整
	 *  观察坐标；不 await、绝不影响派遣成败。 */
	onSpawnVanishedWatch?: (obs: SpawnObservation) => void;
	/** 护栏 20 同仓并发防护钩子（注入便于单测；缺省直接用 guards.projectHolder）。 */
	holderOf?: typeof projectHolder;
	/** 角色唯一防护钩子（ROLE-SINGLE-PM，注入便于单测；缺省 guards.pmRoleHolder）。 */
	pmRoleOf?: typeof pmRoleHolder;
	/** spawn 侧扩展版本校验（补录五十）：**在返回结果之后**异步起跑，不参与本次派遣的成败。
	 *  缺省不装（纯单测无需真实 ctl 面）；生产由 tools/spawn 与 tools/lifecycle 注入。 */
	/** info.tmuxWindowId = physical tmux key (adapter-resolved; internal). */
	spawnVersionHook?: (info: { tmuxWindowId: string; label: string }) => void;
}

export async function dispatchToTab(
	deps: DispatchDeps,
	plan: DispatchPlan,
): Promise<DispatchOutcome> {
	if (deps.tabs.length >= deps.maxTabs) {
		return {
			ok: false,
			message: `tab limit reached (${deps.maxTabs}); close an existing tab with /tabs before dispatching another`,
		};
	}

	const prepared = prepareSession(plan, deps.origin.cwd, deps.origin.file);

	// Single-writer rule: a session file may be held by one live tab only.
	// U1: the held check is now the pid primitive - a registry row whose session
	// lock holder is dead does not block (takeover is claim logic, not GC).
	const heldSessionId = prepared.sessionId ?? sessionIdFromSessionFile(prepared.file);
	const holder = deps.tabs.find((t) => t.sessionFile === prepared.file);
	if (holder && sessionHeldByLiveProcess(heldSessionId, resolveStateRoot())) {
		// winid-residue 单：回执身份段 = T 号（无号回退 label），窗 id 不示人。
		const holderRef = tabRef(holder as { label?: string; tabId?: string });
		return {
			ok: false,
			message: `session ${prepared.file} is already open in tab "${holderRef}"; focus it with /tabs instead of opening a second writer`,
		};
	}

	// Session mutex (U1 follow-up, 2026-12-10): the dispatcher does NOT pre-claim the
	// target session's lock. A pre-claim written with the dispatcher's own (pid, ticks)
	// made every dispatched tab a bystander at birth: lock-before-declare in session_start
	// saw a LIVE holder (the spawner) and went zero-write - no snapshot, no declaration,
	// no kickoff consumption. Ownership shape (a) of DESIGN-SESSION-IDENTITY rule 2: the
	// spawned process is the ONLY claimant (its own session_start claims the lock and
	// declares); the dispatcher's refusal surface is the registry holder check above plus
	// an existing foreign live holder (same primitive, judged without writing). Dispatch
	// still refuses an existing lock whose holder is live (never silent parallel); a dead
	// holder is left in place - the spawned process's claim takes it over atomically.
	try {
		const holderPid = sessionLockHolderPid(heldSessionId, resolveStateRoot());
		if (holderPid !== undefined && procAlive(holderPid)) {
			return { ok: false, message: sessionConflictMessage(heldSessionId, { pid: holderPid }) };
		}
	} catch { /* 锁面不可用：不阻断（加固面降级，主判据不变） */ }

	// 角色唯一（ROLE-SINGLE-PM 拍板①，2026-11-16）：同项目已有活管家（role=pm
	// ∧ 未 released）时硬拒派遣路径 spawn 新管家角色。与护栏 20 正交——branch
	// 隔离写权，不隔离「谁是管家」，此拒不允许 branch 覆盖；手动开窗不拦。
	if (!deps.manual && roleOfPlan(plan) === "pm") {
		const pmHolder = (deps.pmRoleOf ?? pmRoleHolder)(deps.tabs, plan.targetCwd);
		// winid-residue 单：回执身份段 = T 号（无号回退 label），窗 id 不示人。
		const pmHolderRef = pmHolder ? tabRef(pmHolder as { label?: string; tabId?: string }) : "?";
		if (pmHolder) {
			return {
				ok: false,
				message:
					`project ${plan.targetCwd} already has a live project-manager role: tab "${pmHolderRef}". ` +
					"One project holds one PM role; route to it (or focus it with /tabs) instead of spawning a second steward. " +
					"Worker dispatches (with a task book) are not blocked by this guard.",
			};
		}
	}

	// 护栏 20（同仓并发防护）：目标仓已被另一存活 tab 持有 → 拒绝，除非带显式
	// branch/worktree 隔离声明（记入 registry，机械判定零 LLM）。手动开窗是用户
	// 本人在场的选择，不拦。
	if (!deps.manual) {
		const repoHolder = (deps.holderOf ?? projectHolder)(deps.tabs, plan.targetCwd);
		// winid-residue 单：回执身份段 = T 号（无号回退 label），窗 id 不示人。
		const repoHolderRef = repoHolder ? tabRef(repoHolder as { label?: string; tabId?: string }) : "?";
		// 护栏 20 收窄（2026-11-17 拍板，软层先行）：供给目标为 PM 角色时，同仓活
		// 工人窗放行——PM 不写码，无写写冲突；同仓不变式变为「至多 1 个 PM + N 个
		// 工人」。持有者无 role 标记按现行为拒；工人×工人维持互斥（branch 声明路径
		// 不变）；角色唯一检查（上方）保证已有活 PM 时不再供给第二个 PM。
		if (
			repoHolder &&
			!plan.branch?.trim() &&
			!pmWorkerCoexistAllowed(repoHolder, roleOfPlan(plan))
		) {
			return {
				ok: false,
				message:
					`repo ${plan.targetCwd} is already held by live tab "${repoHolderRef}"; ` +
					"two tabs writing the same repo is a real corruption risk. Dispatch a branch/worktree path instead, " +
					'or re-dispatch with branch: "<branch-or-worktree declaration>" to state the isolation explicitly (it is recorded in the registry).',
			};
		}
	}

	// Handoff repo state, human-style: stated in the briefing itself (the
	// manager saying "repo is at X, two uncommitted files — don't touch them"),
	// not kept in a hidden ledger. Non-git projects simply get no line.
	const repoState = await captureRepoState(deps.git ?? execGit, plan.targetCwd);

	// P1 1.1 origin 侧首录：spawn 前（消除 tab 进程先读文件的首录竞态）持久写入
	// enter 面包屑；tab 侧 session_start 的同名写入降级为去重更新（见函数注释）。
	if (!deps.manual && deps.origin.sessionId) {
		writeOriginEnterBreadcrumb(prepared.file, {
			cwd: deps.origin.cwd,
			sessionId: deps.origin.sessionId,
			...(deps.origin.file ? { file: deps.origin.file } : {}),
		});
	}

	// 身份单账本（BACKLOG 3b45982）：派遣身份只写 registry 行（mailbox/originCwd/
	// originFile 随行），env 派遣标记已退役——tab 侧经 self-tab resolver 读行。
	// 面包屑机制保留：spawn 前写会话文件的 origin 指针，独立于 env。
	// origin-retire 单（2026-12-02）：registry 行不再写 originSessionId（出身退役，
	// 审计追溯降级到事件流）。派遣身份标记保留为非空哨兵（manual 窗不进派遣形态）。
	// Pull-mode leg B: the report target is the dispatcher session id, recorded
	// at dispatch time and inherited through the dispatch chain.
	const dispatchIdentity = !deps.manual && deps.origin.sessionId
		? { dispatched: true, reportTarget: deps.origin.sessionId }
		: undefined;

	// B1 unified path: the task book is a downlink message, not a paste — spawn
	// returns in milliseconds and the origin's turn is never blocked on readiness.
	// §2.1 职责收窄：建窗（本函数前半）与投递（writeDownlink）是两个原语；
	// tab_spawn/tab_message 都只调用这同一个投递面。
	const message = buildDispatchMessage(plan, projectName(deps.origin.cwd), repoState);
	// 源会话坐标（2026-11-17 拍板「无条件附加」）：任务书尾部机械追加定位坐标，
	// 不靠 PM 手写。tab_spawn/adopt/carry 都走本组装面，天然覆盖；turn = origin
	// 会话文件已落盘的用户轮次（实时统计；file 缺省时诚实省略，不猜）。
	const messageWithCoords = message
		? `${message}\n\n${sourceCoordsLine(
				deps.origin,
				deps.origin.file ? countActiveTurnsFile(deps.origin.file) : null,
			)}`
		: message;
	// 测试越界防线（2026-11-23 假提问事故）：deps.mailboxDir 未传时，退到进程级
	// env PI_TAB_ORCHESTRA_MAILBOX（测试隔离口径），最后才落生产 MAILBOX_DIR。
	// 单测忘记传 mailboxDir 时若 env 已隔离则落临时目录，不再污染真实邮箱。
	const mailboxDir =
		deps.mailboxDir ??
		process.env["PI_TAB_ORCHESTRA_MAILBOX"] ??
		MAILBOX_DIR;
	const downlinkEnv = message ? buildDownlinkEnv(mailboxDir) : null;

	const silenceEnv = plan.expectedSilenceMin && plan.expectedSilenceMin > 0 ? String(Math.round(plan.expectedSilenceMin)) : undefined;
	// Forensics F3 (U1): every spawned tab carries the dispatcher's isolated state
	// root - an e2e window without it extends the production registry (T8459/T8460
	// were exactly that leak). Production processes inherit their own root; e2e
	// scripts override PI_TAB_ORCHESTRA_STATE_ROOT and the child follows.
	const stateRootEnv = process.env[STATE_ROOT_ENV_VAR]?.trim();
	// F3 completeness (U1 follow-up, 2026-12-10): the registry override travels
	// with the state root. Without it the spawned extension upserts its row into
	// the PRODUCTION tabs.json even though its snapshots/events land in the
	// isolated root (e2e registry leak, observed live: every run added a row).
	const registryEnv = process.env["PI_TAB_ORCHESTRA_REGISTRY"]?.trim();
	// U4 (DESIGN-SESSION-IDENTITY rule 2): allocate the row's tabId BEFORE the
	// spawn so the seat token can travel in the child's env.
	const { tabId: seatTabId } = allocateTabIdLocked(deps.registry.load(), resolveStateRoot());
	const spawn = await deps.tmux.spawnTab({
		cwd: plan.targetCwd,
		label: prepared.label,
		piArgs: [
			"--session",
			prepared.file,
			// 拍板单②：会话语义名与窗口 label 同源同传（pi --name/-n 官方参数）。
			...(prepared.label ? ["--name", prepared.label] : []),
			...(plan.model ? ["--model", plan.model] : []),
		],
		...(dispatchIdentity || downlinkEnv || silenceEnv || stateRootEnv || registryEnv
			? {
					envJson: {
						...(stateRootEnv ? { [STATE_ROOT_ENV_VAR]: stateRootEnv } : {}),
						...(registryEnv ? { "PI_TAB_ORCHESTRA_REGISTRY": registryEnv } : {}),
						...(downlinkEnv ? { [DOWNLINK_ENV_VAR]: JSON.stringify(downlinkEnv.env) } : {}),
						...(deps.manual ? {} : { [SEAT_ENV_VAR]: seatTabId }),
						...(silenceEnv ? { [EXPECTED_SILENCE_ENV_VAR]: silenceEnv } : {}),
					},
				}
			: {}),
	});
	if (!spawn.ok || !spawn.windowId) {
		return { ok: false, message: spawn.message };
	}

	// Registration happens immediately: even if the rest fails, the window
	// exists and must not leak outside the registry.
	// U4 (DESIGN-SESSION-IDENTITY rule 2): the row is registered with a tabId
	// and NO sessionId - an empty seat the spawned process's PI_TAB_ORCHESTRA_SEAT
	// token fills once at its session_start. Adopt/carry rows carry a sessionId
	// and take rule 1 directly.
	deps.registry.upsert({
		windowId: spawn.windowId,
		label: prepared.label,
		tabId: seatTabId,
		// registry-project-truth single (2026-12-08): project = the hub-root
		// path. Declared hubs resolve via projectOf; undeclared hubs resolve to
		// the nearest AGENTS.md ancestor of the target cwd (hubRootOf) - NEVER
		// a fabricated basename identity. The fake "code" fallback poisoned
		// relation / board-visible / PM-view projection (three symptoms, one
		// root). projectName stays for display labels only.
		project: projectOf(plan.targetCwd) ?? hubRootOf(plan.targetCwd),
		cwd: plan.targetCwd,
		sessionFile: prepared.file,
		...(deps.manual
			? { manual: true, createdBy: { kind: "user" as const, ...(deps.origin.sessionId ? { sessionId: deps.origin.sessionId } : {}) } }
			: { createdBy: { kind: "origin" as const, ...(deps.origin.sessionId ? { sessionId: deps.origin.sessionId } : {}) } }),
		...(!deps.manual && dispatchIdentity
			? {
					...dispatchIdentity,
					// tab 身份单账本：mailbox 落行（tab 侧 self-tab resolver 读）。
					// origin-retire 单：originCwd/originFile/originSessionId 不再落行。
					// registry-project-truth steering (2026-12-08): the field stays
					// retired — dispatch lineage lives on the spawn EVENT (see
					// relation-facts.ts), not on the registry row.
					mailbox: mailboxDir,
				}
			: {}),
		...(plan.branch?.trim() ? { branch: plan.branch.trim() } : {}),
		// 角色标记（ROLE-SINGLE-PM 拍板③）：只记派遣路径；手动窗无 role（普通会话）。
		...(!deps.manual ? { role: roleOfPlan(plan) } : {}),
		createdAt: new Date().toISOString(),
	});

	// 窗名四段同源（窗名角色段不随改角色刷新·根因①，2026-11-25）：spawn 初始名只是
	// 裸 label（T 号在发号前不可知，四段式的寻址段拼不出来）——落地行
	// 后立即按 recalcWindowName 同源重算 rename 一次，从源头不产「裸 label 名」
	// 这个错名窗口期（首个 reconcile 拍前看板/寻址所见即规范名）。失败不抛
	// （显示层；reconcile 补刷兜底）。
	try {
		const row = deps.registry.load().find((t) => t.windowId === spawn.windowId);
		const target = row ? recalcWindowName(row, spawn.windowId) : undefined;
		// Expected current name = the row's label (spawn created the window named
		// after it); a concurrent rename refuses the write (design §7).
		if (target && row?.label) await deps.tmux.renameWindow?.(spawn.windowId, target, row.label);
	} catch {
		/* window names are display layer: leave it to the reconcile refresh */
	}
	// winid-residue 单（2026-12-04）：回执身份段取 T 号（行落账即发号；取不到只写
	// label，绝不写窗 id——窗 id 退役单输出面收敛）。
	const spawnRow = (() => { try { return deps.registry.load().find((t) => t.windowId === spawn.windowId); } catch { return undefined; } })();
	const spawnRef = spawnRow
		? (typeof spawnRow.tabId === "string" && /^T\d+$/.test(spawnRow.tabId)
			? `${spawnRow.label} (${spawnRow.tabId})`
			: spawnRow.label)
		: prepared.label;

	// Deposit the task book as a downlink message (the tab claims it at
	// session_start, or its poll loop picks it up) and hand the watching job to
	// the caller — then return immediately.
	if (downlinkEnv) {
		// sessionId is derived from the prepared file name, so even clean/carry
		// tabs have an address before their process starts.
		const dl = writeDownlink(downlinkEnv.env.mailbox, {
			targetSessionId: prepared.sessionId,
			sender: {
				label: projectName(deps.origin.cwd),
				project: deps.origin.cwd,
				...(deps.origin.sessionId ? { sessionId: deps.origin.sessionId } : {}),
			},
			text: messageWithCoords,
			task: true,
			at: new Date().toISOString(),
		});
		// Birth (generalized rule, U2 2026-12-09): the direct spawn path writes the
		// file in the same act, so the birth event reaches WRITTEN (previously the
		// direct path skipped the birth event entirely and the worker's claim became
		// the first event, corrupting the whole chain - production dl-mxfjz5if-00de40).
		// Single birth writer, same discipline as every path.
		recordBirth(dl.id, "spawn", deps.origin.sessionId ? `agent:dispatch(${deps.origin.sessionId})` : "agent:dispatch", { stateRoot: resolveStateRoot(), reached: "WRITTEN" });
		deps.onKickoff?.({
			nonce: dl.id,
			message: messageWithCoords,
			windowId: spawn.windowId,
			label: prepared.label,
			mailboxDir: downlinkEnv.env.mailbox,
		});
		// spawn-vanished-signal 单：观察坐标 = spawn 事件（派遣成功 + downlink 落账）
		// 落账时刻起的完整事实集（⑥ spec①）。downlink id 是 consume 配对键；
		// 无任务书面板（manual 不走此路径）观察退化为只按快照判定。
		deps.onSpawnVanishedWatch?.({
			tabSessionId: prepared.sessionId,
			tabLabel: prepared.label,
			tabProject: plan.targetCwd,
			// 出身退役不改队列/观察坐标语义：这里记的是「谁派的」（派遣方坐标，
			// 孤儿判定用），非 tab 出身——保留 deps.origin.sessionId。
			originSessionId: deps.origin.sessionId,
			downlinkId: dl.id,
			spawnedAt: new Date().toISOString(),
		});
	} else if (deps.onSpawnVanishedWatch) {
		// 无任务书面板（adopt 无 kickoff 等）：照常观察，退化判据（只看快照）。
		deps.onSpawnVanishedWatch({
			tabSessionId: prepared.sessionId,
			tabLabel: prepared.label,
			tabProject: plan.targetCwd,
			originSessionId: deps.origin.sessionId,
			spawnedAt: new Date().toISOString(),
		});
	}

	// 补录五十：spawn 主路径到此已成败已定——版本校验只做「事后问一句」，异步起跑。
	// 放在 return 之前是为了让「窗口存在」的事件顺序不变（注册/下行都已就位），
	// 但它本身从不被 await（`startSpawnVersionCheck` 内部 setImmediate）。
	try {
		deps.spawnVersionHook?.({ tmuxWindowId: spawn.windowId, label: prepared.label });
	} catch {
		/* 诊断钩子绝不参与派遣成败 */
	}

	return {
		ok: true,
		sessionId: prepared.sessionId,
		message:
			(message
				? `tab "${spawnRef}" dispatched in ${plan.targetCwd}; the task book was mailed as a downlink and will be self-picked once the tab's pi is ready (a watcher reports if it is not picked up or the window dies)`
				: `tab "${spawnRef}" opened in ${plan.targetCwd}`) +
			(plan.branch?.trim() ? `; concurrent-repo declaration recorded: ${plan.branch.trim()}` : "") +
			(plan.model ? `; model pinned: ${plan.model}` : ""),
		windowId: spawn.windowId,
		label: prepared.label,
	};
}

/**
 * P1 1.1（DESIGN-STEWARDS §12/§13）：origin 侧首录 enter 面包屑——派遣方在 spawn
 * 时刻把「这单存在、从哪派来」先持久写进 tab 会话文件，权威顺序倒转：tab 侧
 * writeTabEnterBreadcrumb 靠 findLastEnter 去重降级为「已存在即不写」的更新语义。
 * tab 扩展未加载时（监督盲区 BACKLOG 在案），origin→tab 的派遣链路仍可追溯。
 * 已有 enter（重派 dormant 会话）返回 false，不覆盖既有指针；文件不可读返回 false。
 */
export function writeOriginEnterBreadcrumb(file: string, from: BreadcrumbRef): boolean {
	let sm: SessionManager;
	try {
		sm = SessionManager.open(file);
	} catch {
		return false;
	}
	if (findLastEnter(sm.getEntries() as EntryLike[])) return false;
	writeEnter({ appendCustomEntry: (type, data) => sm.appendCustomEntry(type, data) }, from);
	return true;
}

/**
 * 面包屑来源形状（tab 身份单账本迁移后由 registry 行构造；env 标记已退役）。
 * 仅 writeTabEnterBreadcrumb 的入参投影。
 */
export interface TabMarker {
	v: number;
	origin: { cwd: string; sessionId: string; file?: string };
	label: string;
	mailbox: string;
}

/* ------------------------------------------------------------------ */
/* Tab-side startup (enter breadcrumb)                                 */
/* ------------------------------------------------------------------ */

/**
 * Called from the extension's session_start handler when the env marker is
 * present: writes the enter breadcrumb exactly once per marker.
 */
export function writeTabEnterBreadcrumb(
	deps: { appendEntry(type: string, data?: unknown): void },
	marker: TabMarker,
	getEntries: () => EntryLike[],
): boolean {
	const existing = findLastEnter(getEntries());
	if (existing) return false; // already entered (e.g. /reload): keep one marker
	writeEnter(
		{ appendCustomEntry: deps.appendEntry },
		{
			cwd: marker.origin.cwd,
			sessionId: marker.origin.sessionId,
			...(marker.origin.file ? { file: marker.origin.file } : {}),
		},
	);
	return true;
}

/** Resolve a concrete mode from tool params ("auto" included). */
export function resolveMode(
	mode: SwitchMode | undefined,
	hasSessionId: boolean,
): "adopt" | "clean" | "carry" {
	if (mode === "adopt" || mode === "clean" || mode === "carry") return mode;
	return hasSessionId ? "adopt" : "clean";
}

export { contractReturn };
