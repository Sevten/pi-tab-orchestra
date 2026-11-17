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
import { effectiveModel, execListModel, MODEL_ENV_VAR, validateModelSpec } from "../core/model.ts";
import { validatePolicy, type ToolPolicy } from "../core/policy.ts";
import {
	dispatchToTab,
	extractGoal,
	resolveMode,
	type DispatchPlan,
} from "../dispatch/dispatch.ts";
import { readProjection, releasedLabels, inheritGoal } from "../domain/projection.ts";
import { emitEvent } from "../core/events.ts";
import { downlinkPending, discardDownlink } from "../delivery/downlink.ts";
import { watchKickoff } from "../dispatch/kickoff.ts";
import { piSend, requireDirInfo, tmuxUnavailableMessage, type ExtensionState } from "../context.ts";
import { makeSpawnVersionDeps, startSpawnVersionCheck } from "../core/spawn-version-check.ts";
import { resolveStateRoot } from "../domain/dispositions.ts";

const MAX_TABS = 8;

/** Validated dispatch common to the tool and the manual command. */
export async function runDispatch(
	s: ExtensionState,
	plan: DispatchPlan,
	origin: { cwd: string; sessionId: string; file?: string },
	opts?: { manual?: boolean },
): Promise<{ ok: boolean; message: string; windowId?: string }> {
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
				void watchKickoff({
					...info,
					pending: () => downlinkPending(info.mailboxDir, info.nonce),
					discard: () => discardDownlink(info.mailboxDir, info.nonce),
					windowAlive: () => tmux.windowAlive(info.windowId),
					probeScreen: () => tmux.probeScreenState(info.windowId),
					paste: (text) => tmux.sendText(info.windowId, text),
					notify: (text) => piSend(() => pi.sendUserMessage(text, { deliverAs: "followUp" })),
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
			model: Type.Optional(
				Type.String({
					description:
					'Model for the tab process, passed as `pi --model <spec>` (id, "provider/id", glob, optional ":thinking"). Overrides PI_PROJECT_SWITCHER_MODEL; invalid names reject the dispatch.',
				}),
			),
			toolPolicy: Type.Optional(
				Type.Object({
					readonly: Type.Optional(Type.Boolean({ description: "Read-only dispatch: only read/grep/find/ls plus reporting tools; no bash." })),
					allow: Type.Optional(Type.Array(Type.String(), { description: "Explicit tool whitelist." })),
					denyRules: Type.Optional(
						Type.Array(
							Type.Object({
								tool: Type.String({ description: '"bash" or "powershell"' }),
								pattern: Type.String({ description: "Substring that blocks the command (case-sensitive)." }),
							}),
						),
					),
				}, { description: "Machine-enforced task boundary for the tab. Combination: denyRules veto unconditionally; if allow is present only whitelisted tools run; else readonly applies." }),
			),
			expectedSilenceMin: Type.Optional(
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

			if (concreteMode === "adopt" && !params.sessionId) {
				return textResult("Error: adopt mode requires sessionId (from list_sessions).");
			}
			if (concreteMode === "clean" && !params.briefing) {
				return textResult("Error: clean mode requires a self-contained briefing.");
			}
			if (concreteMode === "adopt" && !params.kickoff) {
				return textResult("Error: adopt mode requires a kickoff message.");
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

			let toolPolicy: ToolPolicy | undefined;
			if (params.toolPolicy) {
				const invalid = validatePolicy(params.toolPolicy as ToolPolicy);
				if (invalid) return textResult(`Error: invalid toolPolicy — ${invalid}`);
				toolPolicy = params.toolPolicy as ToolPolicy;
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
				...(toolPolicy ? { toolPolicy } : {}),
			};

			const outcome = await runDispatch(s, plan, {
				cwd: ctx.cwd,
				sessionId: ctx.sessionManager.getSessionId(),
				file: ctx.sessionManager.getSessionFile(),
			});

			const contractNote = outcome.ok
				? `\nThe dispatch contract was appended to the injected message. You may continue your work here; use /tabs to switch focus.`
				: "";
			return textResult(outcome.message + contractNote);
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
