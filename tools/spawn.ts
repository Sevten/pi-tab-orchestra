/**
 * tools/spawn — tab_spawn 注册与派遣共用助手（自 index.ts 巨石拆出，
 * 2026-11-14 重构单）。
 *
 * - runDispatch：工具与手动命令共用的经验证派遣管线（护栏 20 + kickoff
 *   watcher + spawn 事件双写 + P3b goal 承诺清单）；
 * - list_sessions：列项目持久化会话（adopt 模式的 sessionId 来源）；
 * - tab_spawn + switch_project：正名 + 废弃别名（同 handler 同 schema，
 *   仿 /board 先例，DESIGN-final 补录十四）。
 */

import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { notifyQuiet, textResult } from "../core/ui-util.ts";
import {
	TAB_SPAWN_DESCRIPTION,
	SWITCH_PROJECT_DESCRIPTION,
	LIST_SESSIONS_DESCRIPTION,
	type SwitchMode,
} from "../dispatch/templates.ts";
import { checkTargetPath } from "../core/guards.ts";
import { listSessions, resolveAdoptTarget } from "../infra/discovery.ts";
import { insideTmux } from "../infra/tabs.ts";
import { physicalKeyOf, rowByPhysicalKey, type RegistryRowPhysicalKey } from "../domain/registry.ts";
import { windowIsDead, windowKeyOf } from "../core/tab-env.ts";
import { effectiveModel, execListModel, MODEL_ENV_VAR, validateModelSpec } from "../core/model.ts";
import {
	dispatchToTab,
	extractGoal,
	resolveMode,
	type DispatchPlan,
} from "../dispatch/dispatch.ts";
import { readProjection, releasedLabels, inheritGoal } from "../domain/projection.ts";
import { anchorWakeBaseline } from "../board/board.ts";
import { readFileSync } from "node:fs";
import {type TabRecord} from "../domain/registry.ts";
import {callerIsProjectPm, pmRolesToDemote, resolveRole, roleSetPatch, workerSpawnBlockers, tabRef} from "../domain/role.ts";
import {declaredRepoRejection} from "../domain/repo-identity.ts";
import { boundaryGuide, callerRole, guardEnabled, isForeignProject } from "../domain/convocation.ts";
import { isStewardHomeProject } from "../domain/relation.ts";
import { resolveStewardRef, type EntryLike } from "../core/breadcrumbs.ts";
import { emitEvent } from "../core/events.ts";
import { downlinkPending, discardDownlink } from "../delivery/downlink.ts";
import { watchKickoff } from "../dispatch/kickoff.ts";
import { piSend, requireDirInfo, tmuxUnavailableMessage, type ExtensionState, type RegistryApi, type TmuxApi } from "../context.ts";
import { makeSpawnVersionDeps, startSpawnVersionCheck } from "../core/spawn-version-check.ts";
import { resolveStateRoot } from "../domain/dispositions.ts";
import { execGit } from "../domain/evidence.ts";
import { enqueueDelivery, drainDeliveries, deliveryState, advanceDelivery, type QueuedDelivery } from "../domain/delivery/delivery-pipeline.ts";
import { evaluateDispatchGates, gateBlockedReceipt, gateRealpath } from "../domain/delivery/dispatch-gate.ts";
import { buildWorktree, mergeWorktreeBranch } from "../domain/worktree-build.ts";
import { watchSpawn, type SpawnObservation } from "../watchdog/spawn-vanished.ts";
import { resolveRecipientOnDisk } from "../watchdog/watchdog.ts";
import { writeWatchdogMail } from "../delivery/mailbox.ts";
import { MAILBOX_DIR } from "../core/tab-env.ts";

// tab 上限（2026-11-30 用户拍板两连升 8→16→32）：大型项目完全可能一次性派出大量工人
// 并行工作，不过分限制工人数量。PI_PPS_TAB_LIMIT 可调（需 reload 生效），缺省 32。
// 上限含义 = 本扩展纳管的 tab 总数（活窗 + 登记行），不是 tmux 上限。
// 注：上限提高不改变并发纪律——同仓并发仍须 worktree 隔离（B 单目录锁排队落地后机械化）。
const MAX_TABS = Number(process.env.PI_PPS_TAB_LIMIT ?? "32") || 32;

/**
 * M2 召集制越界拒绝（补录六十二拍板，2026-11-20）：项目管家（含大管家）
 * 向**非自身项目目录** spawn 被拒，报错附引导文案。纯函数（可单测）：
 * - route 自动供给建管家路径不受影响（route 走 runRoute 的 supply 通路，不经过
 *   本判定；且供给是路由层行为不是角色 spawn）；
 * - 非角色普通会话（callerRole 判 none）spawn 行为不变；
 * - 本项目内派 worker 不拦（角色的职责）；worker在本会话项目内同样不拦。
 */
export function convocationSpawnError(
	tabs: TabRecord[],
	opts: { targetCwd: string; callerSessionId?: string; stewardRef: unknown; env?: Record<string, string | undefined> },
): string | undefined {
	if (!guardEnabled(opts.env)) return undefined;
	// 大管家显式化（角色单字段化④）：steward = 本进程项目归属 steward 项目
	// （steward 家判定唯一出处 relation.isStewardHomeProject）。
	const cwd = process.cwd();
	const stewardHome = isStewardHomeProject(cwd) ? cwd : undefined;
	const role = callerRole(tabs, {
		callerSessionId: opts.callerSessionId,
		stewardRef: opts.stewardRef,
		...(stewardHome ? { stewardHome, cwd } : {}),
		env: opts.env,
	});
	// guard-unify leg B (gate-table spawn-target row) + declarative-guard leg A
	// (single rule + §2.2 role dimension): steward / pm walk isForeignProject
	// (FOREIGN blocks, UNDECLARED passes); worker is not gated by this door
	// (§2.2: worker boundary = dir-lock + cwd); no steward spawn exemption.
	// The old stewardBlockedTarget standalone judgment stays deleted.
	if (role.kind === "steward" || role.kind === "pm") {
		return isForeignProject(tabs, role, opts.targetCwd, opts.env)
			? `Error: ${boundaryGuide(opts.targetCwd)}`
			: undefined;
	}
	return undefined; // none：非角色普通会话，行为不变
}

/* ------------------------------------------------------------------ */
/* 显式建管家单（2026-11-18）：tab_spawn role:"pm" 建管家通路               */
/* ------------------------------------------------------------------ */

/**
 * role 参数校验（纯函数）：只有 "pm"（大小写不敏感）；只能走无任务书 clean
 * 供给（带任务书 = 工人，与建管家契约冲突）；无 role 返回 undefined（普通派遣）。
 */
export function roleSpawnError(
	role: string | undefined,
	concreteMode: "adopt" | "clean" | "carry",
	briefing?: string,
): string | undefined {
	const normalized = (role ?? "").toLowerCase();
	if (!role) return undefined;
	if (normalized !== "pm") {
		return `Error: role only accepts "pm" (got "${role}"). A worker role is created by dispatching with a briefing/kickoff instead.`;
	}
	if (concreteMode !== "clean" || Boolean(briefing?.trim())) {
		return 'Error: role:"pm" creates the project\'s PM role via a clean spawn WITHOUT a task book — a task book makes the session a worker. Drop briefing (and use mode clean), or drop role.';
	}
	return undefined;
}

/**
 * tab 身份呈现形态（role-rename 单，三件套①）：T 号 + label（所见即所寻址）；
 * 行无 T 号 → 只显 label（窗 id 不示人）。
 */
function tabDisplay(t: { label: string; tabId?: string }): string {
	return typeof t.tabId === "string" && /^T\d+$/.test(t.tabId) ? `${t.tabId}·${t.label}` : t.label;
}

export interface WorkerSpawnGuardInput {
	target: string;
	blockers: { label: string; role: "pm" | "worker"; tabId?: string }[];
	/** 调用者自身 registry 行（有身份才给分态文案；无行 = 未登记）。 */
	callerLabel?: string;
	callerRole?: "pm" | "worker";
	callerTabId?: string;
}

/**
 * 工人派遣拒绝的三态文案（role-rename 单三件套①，2026-12-01 用户拍板，纯函数）：
 * - 调用者是该项目管家 → 本函数不会被调用（callerIsProjectPm 豁免先行）；
 * - 已登记非管家 → 报自身角色 + 指路 route 交给项目管家；
 * - 未登记 → 指路先在窗内 /role 认领。
 * - 目标项目无管家有工人 → 指路 tab_message 追加任务或 route 建管家。
 * 指代一律 T 号 + label，禁窗 id。
 */
export function workerSpawnGuardError(i: WorkerSpawnGuardInput): string {
	const blockerList = i.blockers.map((b) => tabDisplay(b)).join(", ");
	const pm = i.blockers.find((b) => b.role === "pm");
	if (i.callerRole) {
		const self = tabDisplay({ label: i.callerLabel ?? "?", ...(i.callerTabId ? { tabId: i.callerTabId } : {}) });
		return (
			`Error: 无权派遣：你当前角色是工人（${self}），只有管家能往 ${i.target} 派工人；` +
			(pm
				? `该项目管家是 ${tabDisplay(pm)}，用 route 交给他。`
				: `现有工人 ${blockerList}——用 tab_message 追加任务，或 route 建管家。`) +
			" 补录五十四：一项目一管家。"
		);
	}
	return (
		`Error: 无权派遣：本窗未登记角色（目标项目 ${i.target} 已有活窗 ${blockerList}）。` +
		"先在窗内执行 /role 认领（管家或工人）后再派遣。"
	);
}

/** Demotion result row. */
export interface DemotedRole {
	label: string;
	/** Layer-1 door type (gate 2 scan 2). */
	windowId: RegistryRowPhysicalKey;
	/** Prior role verdict, "pm(explicit)" style. */
	from: string;
}

/**
 * 同动作降为工人：目标项目已有活管家（单字段 role=pm）→ 逐行写
 * role:"worker" + system(role-set) 事件留痕。任一会话消失（列表与补丁
 * 之间窗口关了）→ 如实报错，调用方中止建管家（不留两会话）。
 */
export async function demoteExistingPmRoles(
	// fresh-role 单（2026-11-19）放宽为结构化窄依赖：route role:"pm" 同动作降为工人
	// 复用本函数（route 侧 deps 只有 tmux.listWindows + registry.reconcile/patch）。
	s: {
		tmux: Pick<TmuxApi, "listWindows">;
		registry: Pick<RegistryApi, "reconcile" | "patch">;
	},
	targetCwd: string,
): Promise<{ demoted: DemotedRole[]; error?: undefined } | { demoted: []; error: string }> {
	const alive = await s.tmux.listWindows();
	// Alive filter by physical key via the Layer-1 controlled exits (gate 2 scan 3).
	const aliveIds = new Set(alive.filter((w) => !windowIsDead(w)).map((w) => windowKeyOf(w)));
	const tabs = s.registry.reconcile(alive).filter((t) => aliveIds.has(physicalKeyOf(t) ?? ""));
	const targets = pmRolesToDemote(tabs, targetCwd, undefined);
	const demoted: DemotedRole[] = [];
	for (const t of targets) {
		const before = resolveRole(t);
		const next = s.registry.patch(physicalKeyOf(t) ?? "", roleSetPatch("worker"));
		if (!next) {
			return { demoted: [], error: `Error: could not demote existing PM role ${tabRef(t)} — it vanished between listing and patching; retry.` };
		}
		emitEvent({
			type: "system",
			subtype: "role-set",
			tab: t.label,
			project: t.project,
			...(t.sessionId ? { sessionId: t.sessionId } : {}),
			windowId: physicalKeyOf(t),
			action: "worker",
			from: { role: before },
			to: { role: resolveRole(next) },
			by: "agent:tab_spawn role=pm",
		});
		demoted.push({ label: t.label, windowId: physicalKeyOf(t) ?? "", from: before });
	}
	return { demoted };
}

/** Validated dispatch common to the tool and the manual command. */
export async function runDispatch(
	s: ExtensionState,
	plan: DispatchPlan,
	origin: { cwd: string; sessionId: string; file?: string },
	opts?: { manual?: boolean },
): Promise<{ ok: boolean; message: string; /** Layer-1 door type (gate 2 scan 2) */ windowId?: RegistryRowPhysicalKey; label?: string; sessionId?: string }> {
	const { pi, tmux, registry } = s;
	if (!insideTmux()) return { ok: false, message: tmuxUnavailableMessage() };
	const alive = await tmux.listWindows();
	const tabs = registry.reconcile(alive);
	// P3a：registry.releasedAt 退役——「已交付不再计持有」由事件投影判定，
	// 读时叠加进护栏 20 的 tab 集（旧记录里已有的 releasedAt 继续生效）。
	try {
		const proj = readProjection();
		if (!proj.degraded) {
			const released = releasedLabels(proj);
			for (const t of tabs) if (!t.releasedAt && released.has(t.label)) t.releasedAt = new Date().toISOString();
		}
	} catch {
		/* 投影不可用：退化为 registry 字段口径（保守） */
	}
	const res = await dispatchToTab(
		{
			tmux,
			registry,
			tabs,
			origin,
			maxTabs: MAX_TABS,
			...(opts?.manual ? { manual: true } : {}),
			// B1: the watcher runs in the extension's event loop; its only
			// turn-cost is a followUp when something needs attention.
			// 补录五十：spawn 侧扩展版本校验——只读问一句新 tab 的 ctl「你加载的是什么版本」，
			// 异步、不阻塞、不抛、每窗只报一次；测不出保守跳过（测不出 ≠ 不一致）。
			// 与 attach 认窗同源（ctl/ 枚举 + getState 自报 paneId 归属）。
			spawnVersionHook: (info) =>
				startSpawnVersionCheck(
					makeSpawnVersionDeps({
						tmux,
						root: resolveStateRoot(),
						notify: (msg) => notifyQuiet(s.lastCtx, msg, "warning"),
					}),
					info,
				),
			onKickoff: (info) => {
				// winid-residue 单：告警文案身份段补 T 号（行已落账即有号；读不到只写 label）。
				// Kick row lookup by the spawn's physical key via the Layer-1 controlled
				// join exit (gate 2 scan 3).
				const kickRow = rowByPhysicalKey(s.registry.load(), physicalKeyOf(info));
				void watchKickoff({
					...info,
					...(kickRow?.tabId ? { tabId: kickRow.tabId } : {}),
					pending: () => downlinkPending(info.mailboxDir, info.nonce),
					discard: () => discardDownlink(info.mailboxDir, info.nonce),
					windowAlive: () => tmux.windowAlive(physicalKeyOf(info) ?? ""),
					probeScreen: () => tmux.probeScreenState(physicalKeyOf(info) ?? ""),
					paste: (text) => tmux.sendText(physicalKeyOf(info) ?? "", text),
					notify: (text) => piSend(() => pi.sendUserMessage(text, { deliverAs: "followUp" })),
				});
			},
			// spawn-vanished-signal 单（2026-11-28 用户拍板）：派遣成功即起「出生即
			// 失踪」单点观察（默认 60s，env PI_PPS_WD_SPAWN_VANISHED_SEC 可覆）——
			// 快照/任务书消费任一出现则静默撤销；皆无 → watchdog 邮件直达 PM（不进
			// 看板异常面：死窗无活窗行，邮件面是唯一干净出口）。spawn 失败本身不进
			// 观察（没 spawn 成功就没有 vanished 可言）；手动开窗不观察。
			onSpawnVanishedWatch: (obs: SpawnObservation) => {
				void watchSpawn({
					obs,
					stateRoot: resolveStateRoot(),
					resolveRecipient: () =>
						resolveRecipientOnDisk(
							obs.tabSessionId,
							obs.originSessionId,
							resolveStateRoot(),
							process.env["PI_TAB_ORCHESTRA_MAILBOX"] ?? MAILBOX_DIR,
						),
					mail: (text, targetSessionId) =>
						writeWatchdogMail({
							kind: "watchdog",
							originSessionId: targetSessionId,
							from: { label: "watchdog", project: "pps-watchdog" },
							report: `[watchdog·spawn-vanished] ${text}`,
							at: new Date().toISOString(),
						}) !== null,
				});
			},
		},
		plan,
	);
	if (res.ok) {
		// P3b 承诺清单：goal 持久化——clean 从任务书目标机械提取；adopt/carry
		// 从原会话继承（读事件日志该 sessionId 最新非空 goal）；提取/继承失败
		// 留空（展示层回退 tab 名，不猜）。goal 落盘后不可原地改写（fold 取首个非空）。
		const goal = plan.mode === "clean"
			? extractGoal(plan.briefing)
			: inheritGoal(res.sessionId ?? "");
		// 事件日志双写（P1）：spawn（adopt/carry 复用既有会话也记 spawn，mode 区分）
		emitEvent(
			{
				type: "spawn",
				// P1 1.1 审计修复：与 registry/窗口 label 同源（prepared.label），否则事件日志
				// 与台账的 tab 主键不一致，label 解析退化靠前缀猜测。
				tab: res.label ?? plan.name ?? plan.targetCwd.split("/").filter(Boolean).pop() ?? "tab",
				// 单 1 必修 2：显式项目（上行事件不得靠 cwd 推断）
				project: plan.targetCwd,
				...(res.sessionId ? { sessionId: res.sessionId } : {}),
				// 契约标记（2026-11-21 看板合一拍板⑥）：派遣流（非 manual）记
				// originSessionId = 本会话会话 id——账面三态「open 派遣契约」的事件面真源，
				// 投影按此判 contractOpen（对话型投递零入账）。与 registry upsert 同判
				//（dispatch/dispatch.ts：!deps.manual && marker && origin.sessionId）。
				...(!opts?.manual && origin.sessionId ? { originSessionId: origin.sessionId } : {}),
				mode: plan.mode,
				...(goal ? { goal } : {}),
				...(plan.branch ? { branch: plan.branch } : {}),
				...(plan.model ? { model: plan.model } : {}),
				by: opts?.manual ? "user" : "agent",
			},
			{ text: plan.kickoff ?? plan.briefing },
		);
	}
	return res;
}

export function registerSpawnTools(pi: ExtensionAPI, s: ExtensionState): void {
	pi.registerTool({
		name: "list_sessions",
		label: "List project sessions",
		description: LIST_SESSIONS_DESCRIPTION,
		parameters: Type.Object({
			path: Type.String({ description: "Absolute project directory path." }),
		}),
		async execute(_id, params) {
			const sessions = await listSessions(params.path);
			return textResult(
				sessions.length === 0
					? `No persisted sessions under ${params.path}.`
					: JSON.stringify(sessions, null, 2),
			);
		},
	});

	// 命名决策（DESIGN-final 补录十四）：v2 收窄后该工具只派生新子 tab，不再"切换"，
	// 与 tab_reopen/tab_close 命名族对齐 → `tab_spawn` 为正名；`switch_project`
	// 保留一个版本为废弃别名（同 handler、同 schema，仿 /board 先例）。
	const spawnParams = Type.Object({
			path: Type.String({
				description:
					'Absolute path of the target project directory. Must already exist and look like a project (e.g. contains .git, AGENTS.md/CLAUDE.md, package.json, or .pi).',
			}),
			role: Type.Optional(
				Type.String({
					description:
						'"pm" = explicitly create this project\'s PM role: clean spawn WITHOUT a task book, recorded role:"pm" at supply time. If the project already has a live PM role, it is demoted (role:"worker") in the same action — one project holds one PM role. Only pm is accepted; a task book (briefing/kickoff) combined with role is rejected.',
				}),
			),
			mode: Type.Optional(
				Type.String({ description: '"auto" | "adopt" | "clean" | "carry". Default "auto".' }),
			),
			sessionId: Type.Optional(
				Type.String({ description: "Required for adopt. Pick from list_sessions output." }),
			),
			briefing: Type.Optional(
				Type.String({
					description: "Required for clean. Self-contained task brief for the new session.",
				}),
			),
			kickoff: Type.Optional(
				Type.String({
					description:
						"Required for adopt. First message injected into the target session: relayed instruction plus context from this conversation.",
				}),
			),
			name: Type.Optional(
				Type.String({ description: "Optional display name for the tab and its session." }),
			),
			reason: Type.Optional(
				Type.String({ description: "Optional one-line justification, recorded in the audit trail." }),
			),
			branch: Type.Optional(
				Type.String({
					description:
					"Explicit branch/worktree isolation declaration, required only when another live tab already holds the same repo (guard 20): state the branch or worktree this tab will work in; recorded in the registry.",
				}),
			),
			worktree: Type.Optional(
				Type.String({
					description:
						'B 单 §2.6 worktree 双路径（唯一绕过队列的通道）：机械执行 git worktree add <base>/wt-<slug> -b <branch>（缺省分支 = 本参数值）并软链 node_modules；该 tab 不持主副本锁、不入队、立即 spawn。路径二：与 queueId 同传 = 出队改主意（出队+建 worktree+立即 spawn）。',
				}),
			),
			queueId: Type.Optional(
				Type.String({
					description:
						'排号回执里的队列条目 id（如 P1）：与 cancel:true 同传 = 取消排队；与 worktree 同传 = 出队改主意（建 worktree 立即 spawn，队列后续条目位置前移）。',
				}),
			),
			cancel: Type.Optional(
				Type.Boolean({
					description: "与 queueId 同传：取消该排队条目（从队列移除，位置前移给后续）。",
				}),
			),
			dirtyOk: Type.Optional(
				Type.Boolean({
					description:
						'§2.2 逃生口：显式声明可在前序脏树上放行出队（事件+看板留痕）。默认排队等干净。',
				}),
			),
			model: Type.Optional(
				Type.String({
					description:
					'Model for the tab process, passed as `pi --model <spec>` (id, "provider/id", glob, optional ":thinking"). Overrides PI_TAB_ORCHESTRA_MODEL; invalid names reject the dispatch.',
				}),
			),			expectedSilenceMin: Type.Optional(
				Type.Number({
					description:
						"Expected quiet period in minutes for this task (e.g. long unattended observation): raises the watchdog turn-hung threshold for this tab (capped). Renew mid-run via the tab's ctl expected-silence command.",
				}),
			),
			irreversibleOperations: Type.Optional(
				Type.Array(
					Type.String({
						description:
							'One irreversible operation this task may approach, stated as a concrete condition.',
					}),
					{
						description:
							'Urgent-wake red-line declaration (②状态声明, 2026-11-12): irreversible operations this task may approach (e.g. deleting a token container, DROP TABLE). Injected into the task book; if the tab stops half-way through one of these it must call tab_urgent (reason: irreversible-half-open) instead of idling with a half-open door.',
					},
				),
			),
	});

	const spawnTool: ToolDefinition<typeof spawnParams> = {
		name: "tab_spawn",
		label: "Spawn project tab",
		description: TAB_SPAWN_DESCRIPTION,
		parameters: spawnParams,
		async execute(_id, params, _signal, _onUpdate, ctx) {
			if (!ctx.sessionManager.getSessionId()) {
				return textResult("Error: current session has no id; cannot dispatch.");
			}

			// Guards (DESIGN-v2 §7).
			const dirInfo = requireDirInfo(params.path);
			const check = checkTargetPath({
				path: params.path,
				existsAsDir: dirInfo.existsAsDir,
				dirEntries: dirInfo.dirEntries,
				currentCwd: ctx.cwd,
			});
			if (!check.ok) return textResult(`Error: ${check.error}`);

			const concreteMode = resolveMode(params.mode as SwitchMode | undefined, Boolean(params.sessionId));
			const roleParam = (params.role ?? "").toLowerCase();

			// M2 out-of-bounds spawn rejection (declarative-guard leg A single
			// rule): PM spawning into a different declared hub is rejected with
			// guidance (PM creation via route role:"pm"; dispatch via route or
			// steward); undeclared targets pass (UNDECLARED); worker not gated
			// (§2.2). route auto-provision uses the runRoute supply path, not
			// this judgment; non-role sessions unchanged.
			const convoTabs = s.registry.reconcile(await s.tmux.listWindows());
			const convoErr = convocationSpawnError(convoTabs, {
				targetCwd: params.path,
				callerSessionId: ctx.sessionManager.getSessionId(),
				stewardRef: resolveStewardRef(ctx.sessionManager.getEntries() as EntryLike[]),
			});
			if (convoErr) return textResult(convoErr);

			if (concreteMode === "adopt" && !params.sessionId) {
				return textResult("Error: adopt mode requires sessionId (from list_sessions).");
			}
			// role:"pm" 豁免 clean briefing 强制（建管家矛盾修复 2026-11-19）：无任务书
			// clean 正是 role:"pm" 的规定形态；带任务书的冲突由 roleSpawnError 专责报错。
			if (concreteMode === "clean" && !params.briefing && roleParam !== "pm") {
				return textResult("Error: clean mode requires a self-contained briefing.");
			}
			if (concreteMode === "adopt" && !params.kickoff) {
				return textResult("Error: adopt mode requires a kickoff message.");
			}

			// 显式建管家单（2026-11-18）：role:"pm" 只能走「无任务书 clean 供给」通路——
			const roleErr = roleSpawnError(params.role, concreteMode, params.briefing);
			if (roleErr) return textResult(roleErr);

			// dir-lock 甲方案①（BACKLOG §96，2026-12-03 拍板）：任务书显式声明了目标仓
			// （「目标仓: X」行）→ 声明仓必须与 spawn path 解析仓根同仓（sameRepo），
			// 不一致/不可解析 fail-closed 拒绝；无声明 → 放行（「必须声明」由
			// CHARTER-PM 派单纪律②把守，机械面只拦「声明了但不对」）。
			const declErr = declaredRepoRejection(params.briefing ?? params.kickoff, params.path);
			if (declErr) return textResult(declErr);

			// 工人派遣硬拦截（补录五十四，2026-11-18 用户拍板）：带任务书（briefing/
			// kickoff）的工人派遣，目标项目存在任何活窗 → 直接拒绝，指路 route/
			// tab_message 交项目管家派单（一项目一管家）。豁免：role:"pm" 建管家本身；
			// 项目无任何活窗；调用者本人即该项目活管家（callerIsProjectPm，
			// 2026-11-19 用户拍板——管家派人乃章程第一条职责，否则自指死锁）。
			// 判据复用 domain/registry.ts 优先级链口径
			// （workerSpawnBlockers，含启发式管家，宽于 pmRolesToDemote）。
			const hasTaskBook = Boolean(params.briefing?.trim()) || Boolean(params.kickoff?.trim());
			if (roleParam !== "pm" && hasTaskBook) {
				const aliveNow = await s.tmux.listWindows();
				const liveTabs = s.registry.reconcile(aliveNow);
				if (!callerIsProjectPm(liveTabs, params.path, ctx.sessionManager.getSessionId())) {
					const blockers = workerSpawnBlockers(liveTabs, params.path, ctx.sessionManager.getSessionId());
					if (blockers.length > 0) {
						// role-rename 单（2026-12-02）三态文案：按调用者角色给分态拒绝
						//（指代一律 T 号 + label，禁窗 id）。纯函数 workerSpawnGuardError
						// 可单测；此处只是取数。
						const callerRow = liveTabs.find(
							(t) =>
								(t.sessionId === ctx.sessionManager.getSessionId() ||
									(t.sessionFile?.includes(ctx.sessionManager.getSessionId() ?? "\u0000") ?? false)),
							);
						return textResult(workerSpawnGuardError({
							target: params.path,
							blockers: blockers.map((b) => ({ label: b.label, role: resolveRole(b), tabId: b.tabId })),
							...(callerRow ? { callerLabel: callerRow.label, callerRole: resolveRole(callerRow), callerTabId: callerRow.tabId } : {}),
						}));
					}
				}
			}

			let adoptFile: string | undefined;
			if (concreteMode === "adopt" && params.sessionId) {
				const resolved = await resolveAdoptTarget(params.path, params.sessionId);
				if (!resolved.ok) {
					return textResult(`Error: ${resolved.error}`);
				}
				adoptFile = resolved.file;
			}

			const model = effectiveModel(params.model as string | undefined, process.env[MODEL_ENV_VAR]);
			if (model) {
				const v = await validateModelSpec(execListModel, model);
				if (!v.ok) return textResult(`Error: ${v.error}`);
			}

			const plan: DispatchPlan = {
				mode: concreteMode,
				targetCwd: params.path,
				...(adoptFile ? { adoptFile } : {}),
				...(params.kickoff ? { kickoff: params.kickoff } : {}),
				...(params.briefing ? { briefing: params.briefing } : {}),
				...(params.name ? { name: params.name } : {}),
				...(params.reason ? { reason: params.reason } : {}),
				...(params.branch ? { branch: params.branch } : {}),
				...(typeof params.expectedSilenceMin === "number" && params.expectedSilenceMin > 0
					? { expectedSilenceMin: params.expectedSilenceMin }
					: {}),
				...(params.irreversibleOperations && params.irreversibleOperations.length > 0
					? { irreversibleOperations: params.irreversibleOperations }
					: {}),
				...(model ? { model } : {}),
			};

			// 显式建管家降为工人（同一动作内）：同项目已有活管家（role=pm）→
			// 先降 role:"worker"（system role-set 事件留痕）再派遣，ROLE-SINGLE-PM
			// 不变量不破。降为工人失败如实报错（不留两会话）。
			let demoted: { label: string; windowId: RegistryRowPhysicalKey; from: string }[] = [];
			if (roleParam === "pm") {
				const r = await demoteExistingPmRoles(s, plan.targetCwd);
				if (r.error) return textResult(r.error);
				demoted = r.demoted;
			}

			// ---- DSM §2.6: queue operations (cancel / worktree escape) before any dispatch logic. ----
			if (params.queueId) {
				const qid = params.queueId.trim();
				const st = deliveryState(qid, resolveStateRoot());
				if (!st.row || st.state !== "QUEUED") {
					return textResult(`Error: queue entry ${qid} not found (already dispatched or cancelled; check tab_board).`);
				}
				if (params.cancel === true) {
					advanceDelivery(qid, "QUEUED", "REVOKED", "agent:tab_spawn", { stateRoot: resolveStateRoot(), reason: "cancelled-by-dispatcher" });
					return textResult(`Cancelled queue entry ${qid} (${st.row.kind}); later entries move up.`);
				}
				// Escape path: revoke the queued delivery + build worktree + spawn immediately.
				const wtBranch = mergeWorktreeBranch(params.worktree, params.branch);
				if (!wtBranch) {
					return textResult(`Error: ${qid} is queued — pass worktree (or branch) to leave the queue via a worktree, or cancel:true to drop it.`);
				}
				const topRes = await execGit(["rev-parse", "--show-toplevel"], dirInfo.existsAsDir ? params.path : process.cwd());
				const repo = (topRes?.stdout ?? "").trim();
				if (!repo) return textResult(`Error: cannot resolve repo root for worktree creation (${params.path}).`);
				const wt = await buildWorktree({ branch: wtBranch, repo });
				if (!wt.ok) return textResult(`Error: ${wt.message}`);
				advanceDelivery(qid, "QUEUED", "REVOKED", "agent:tab_spawn", { stateRoot: resolveStateRoot(), reason: "left-queue-via-worktree" });
				plan.targetCwd = wt.path!;
				plan.branch = wtBranch;
			}

			// ---- B 单 §2.6 路径一：显式 worktree → 机械建、改 cwd、隔离不入队。 ----
			if (!params.queueId && params.worktree?.trim()) {
				const wtBranch = mergeWorktreeBranch(params.worktree, params.branch);
				const topRes = await execGit(["rev-parse", "--show-toplevel"], params.path);
				const repo = (topRes?.stdout ?? "").trim();
				if (!repo) return textResult(`Error: cannot resolve repo root for worktree creation (${params.path}) — is it a git repo?`);
				const wt = await buildWorktree({ branch: wtBranch!, repo });
				if (!wt.ok) return textResult(`Error: ${wt.message}`);
				plan.targetCwd = wt.path!;
				plan.branch = wtBranch;
			}

			// ---- DSM §3.1: dispatch gates G1/G2/G3 (repo facts only, judged at
			// dispatch time). Pass -> spawn immediately (delivery lands WRITTEN);
			// fail -> the delivery stays QUEUED (nothing created, gate reason on
			// the event chain; the board tick re-evaluates repo facts). Worktree
			// paths already rewrote targetCwd; pm creation and manual dispatch do
			// not queue - they evaluate gates but spawn-direct on G1 isolation
			// declaration only (role pm = its own project, manual = user-driven).
			if (!params.queueId && !params.worktree && roleParam !== "pm") {
				const aliveTabs = s.registry.reconcile(await s.tmux.listWindows());
				const gates = await evaluateDispatchGates(
					{
						targetCwd: plan.targetCwd,
						rows: aliveTabs,
						git: execGit,
						realpath: gateRealpath,
						...(params.briefing ? { briefing: params.briefing } : {}),
					},
					{ dirtyOk: params.dirtyOk === true },
				);
				if (!gates.ok && gates.failed) {
					// Queue facts (design 6.2): the admission verdict is derived from the
					// gate facts the caller ALREADY evaluated (no re-probe). `behind` names
					// the blocker tab; a self-blocked dispatch (the PM's own tree is dirty
					// and the target is the PM's own directory key) names the caller itself.
					const failed = gates.failed;
					const sameKeyRows = aliveTabs.filter((r) => (r.cwd ?? r.project ?? "").replace(/[\\/]+$/, "") === plan.targetCwd.replace(/[\\/]+$/, ""));
					const mySid = ctx.sessionManager.getSessionId();
					const selfBlock =
						// GateRow has no sessionId field; a row whose cwd IS the caller's cwd
						// is the caller's own row (the dispatcher holds its own directory).
						(sameKeyRows.some((r) => (r.cwd ?? "").replace(/[\\/]+$/, "") === ctx.cwd.replace(/[\\/]+$/, "")) ||
							ctx.cwd.replace(/[\\/]+$/, "") === plan.targetCwd.replace(/[\\/]+$/, ""))
						? true
						: false;
					const blocker = selfBlock
						? "you (the dispatcher's own tree)"
						: (sameKeyRows[0]?.label ?? failed.reason ?? "contended directory");
					const reason = failed.gate === "G3" && failed.dirtyFiles?.length
						? `dirty/${failed.dirtyFiles.length} files`
						: failed.gate === "G1" ? "busy" : (failed.reason ?? "contended");
					const queued = enqueueDelivery(
						"spawn",
						{
							plan: plan as unknown as DispatchPlan,
							origin: { cwd: ctx.cwd, sessionId: ctx.sessionManager.getSessionId(), ...(ctx.sessionManager.getSessionFile() ? { file: ctx.sessionManager.getSessionFile()! } : {}) },
							...(params.dirtyOk === true ? { dirtyOk: true } : {}),
						},
						{
							dispatcherSessionId: mySid,
							admission: { admitted: false, behind: blocker, reason },
						},
					);
					return textResult(
						gateBlockedReceipt(queued.id, failed, plan.targetCwd) +
						`\n已排队 ${queued.id} · 等待 ${blocker}（${reason}）· 不想等：用 worktree 参数重派可立即执行；或 queueId+worktree 出队改主意`,
					);
				}
			}

			const outcome = await runDispatch(s, plan, {
				cwd: ctx.cwd,
				sessionId: ctx.sessionManager.getSessionId(),
				file: ctx.sessionManager.getSessionFile(),
			});

			// 显式建管家写点：供给成功后写 role:"pm"（单字段，last-write-wins）+ 事件留痕。
			if (outcome.ok && roleParam === "pm" && physicalKeyOf(outcome)) {
				const patched = s.registry.patch(physicalKeyOf(outcome) ?? "", roleSetPatch("pm"));
				emitEvent({
					type: "system",
					subtype: "role-set",
					tab: outcome.label ?? plan.targetCwd,
					project: plan.targetCwd,
					...(outcome.sessionId ? { sessionId: outcome.sessionId } : {}),
					windowId: physicalKeyOf(outcome),
					action: "pm",
					from: { role: "worker" },
					to: { role: patched ? resolveRole(patched) : "pm" },
					by: "agent:tab_spawn role=pm",
				});
			}

			// 锚点③（2026-11-26 唤醒触发面收紧单）：派遣成功 = 管家自操作，新行/变化
			// 即刻入基线（作者免报——自己派的活不自己唤醒自己）。失败不锚定（世界仍变，
			// 唤醒义务保留）。
			if (outcome.ok) anchorWakeBaseline();
			const contractNote = outcome.ok
				? `\nThe dispatch contract was appended to the injected message. You may continue your work here; use /tabs to switch focus.`
				: "";
			const roleNote = outcome.ok && roleParam === "pm"
				? `\nPM role created (role="pm") for ${plan.targetCwd}` +
					(demoted.length
						? `; previous PM role(s) demoted to worker in the same action: ${demoted.map((d) => tabRef(d) + (d.from ? `, was ${d.from}` : "")).join(", ")}`
						: "") +
					"."
				: "";
			return textResult(outcome.message + contractNote + roleNote);
		},
	};

	// 同一 tool 对象注册两次：正名 + 废弃别名（同 handler、同 schema）。
	pi.registerTool(spawnTool);
	pi.registerTool({
		...spawnTool,
		name: "switch_project",
		label: "Spawn project tab (deprecated alias)",
		description: SWITCH_PROJECT_DESCRIPTION,
	});
}
