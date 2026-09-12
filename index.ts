/**
 * pi-project-switcher — switch projects/sessions mid-conversation and keep
 * working, with dispatch contracts and breadcrumb-based returns.
 * See DESIGN.md for the full design.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { readdirSync, statSync } from "node:fs";
import {
	defaultOnComplete,
	LIST_SESSIONS_DESCRIPTION,
	RETURN_PROJECT_DESCRIPTION,
	SWITCH_PROJECT_DESCRIPTION,
	SWITCH_QUEUED_RESULT,
	type SwitchMode,
} from "./templates.ts";
import {
	checkTargetPath,
	isCoolingDown,
	pairKey,
	reportIssues,
	type SwitchRecord,
} from "./guards.ts";
import { listSessions, resolveAdoptTarget } from "./discovery.ts";
import {
	buildContract,
	executeReturn,
	executeSwitch,
	type PipelineCtx,
	type SwitchPlan,
} from "./switch.ts";

const COOLDOWN_MS = 5 * 60 * 1000;

export default function (pi: ExtensionAPI) {
	/** One pending switch at a time; queued from a tool, drained by a command. */
	let pendingPlan: SwitchPlan | null = null;
	let pendingOriginCwd = "";
	const switchHistory: SwitchRecord[] = [];

	type CommandCtx = Parameters<
		Parameters<typeof pi.registerCommand>[1]["handler"]
	>[1];

	function toPipelineCtx(ctx: CommandCtx): PipelineCtx {
		return {
			cwd: ctx.cwd,
			sessionManager: ctx.sessionManager,
			switchSession: (path, options) =>
				ctx.switchSession(path, options as never),
			ui: ctx.ui as never,
			waitForIdle: () => ctx.waitForIdle(),
		};
	}

	function requireDirInfo(path: string): {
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

	function guardCooldown(ctx: CommandCtx, plan: SwitchPlan): boolean {
		const now = Date.now();
		if (isCoolingDown(ctx.cwd, plan.targetCwd, switchHistory, now, COOLDOWN_MS)) {
			if (ctx.hasUI) {
				const ok = ctx.ui.confirm(
					"Cooling down",
					`A switch between these projects happened within the last ${
						COOLDOWN_MS / 60000
					} minutes. Switch again?`,
				);
				if (!ok) return false;
			} else if (plan.reason === undefined) {
				// Non-interactive rapid bounce with no stated reason: refuse.
				return false;
			}
		}
		switchHistory.push({ pairKey: pairKey(ctx.cwd, plan.targetCwd), at: now });
		return true;
	}

	/* -------------------------------------------------------------- */
	/* Tools                                                           */
	/* -------------------------------------------------------------- */

	pi.registerTool({
		name: "list_sessions",
		label: "List project sessions",
		description: LIST_SESSIONS_DESCRIPTION,
		parameters: Type.Object({
			path: Type.String({ description: "Absolute project directory path." }),
		}),
		async execute(_id, params) {
			const sessions = await listSessions(params.path);
			if (sessions.length === 0) {
				return {
					content: [
						{ type: "text", text: `No persisted sessions under ${params.path}.` },
					],
				};
			}
			return {
				content: [{ type: "text", text: JSON.stringify(sessions, null, 2) }],
			};
		},
	});

	pi.registerTool({
		name: "switch_project",
		label: "Switch project",
		description: SWITCH_PROJECT_DESCRIPTION,
		parameters: Type.Object({
			path: Type.Optional(
				Type.String({
					description:
						'Absolute path of the target project directory. Omit to switch within the current project. Must already exist and look like a project (e.g. contains .git, AGENTS.md/CLAUDE.md, package.json, or .pi).',
				}),
			),
			mode: Type.Optional(
				Type.String({ description: '"auto" | "adopt" | "clean" | "carry". Default "auto".' }),
			),
			sessionId: Type.Optional(
				Type.String({
					description: "Required for adopt. Pick from list_sessions output.",
				}),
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
			onComplete: Type.Optional(
				Type.String({
					description: '"return" | "stay". Dispatch policy; defaults per mode.',
				}),
			),
			name: Type.Optional(
				Type.String({ description: "Optional display name for a newly created session." }),
			),
			reason: Type.Optional(
				Type.String({ description: "Optional one-line justification, recorded in the audit trail." }),
			),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			if (pendingPlan) {
				return {
					content: [
						{
							type: "text",
							text: "Error: a switch is already queued for this turn. Wait for it to execute before requesting another.",
						},
					],
				};
			}

			const targetCwd = params.path ?? ctx.cwd;
			const mode: SwitchMode = (params.mode as SwitchMode) ?? "auto";
			const concreteMode: "adopt" | "clean" | "carry" =
				mode === "adopt" || mode === "clean" || mode === "carry"
					? mode
					: params.sessionId
						? "adopt"
						: "clean";

			// Guards (DESIGN.md §6).
			const dirInfo = requireDirInfo(targetCwd);
			const check = checkTargetPath({
				path: targetCwd,
				existsAsDir: dirInfo.existsAsDir,
				dirEntries: dirInfo.dirEntries,
				currentCwd: ctx.cwd,
			});
			if (!check.ok) {
				return { content: [{ type: "text", text: `Error: ${check.error}` }] };
			}

			// Mode-specific requirements.
			if (concreteMode === "adopt" && !params.sessionId) {
				return {
					content: [
						{ type: "text", text: "Error: adopt mode requires sessionId (from list_sessions)." },
					],
				};
			}
			if (concreteMode === "clean" && !params.briefing) {
				return {
					content: [
						{ type: "text", text: "Error: clean mode requires a self-contained briefing." },
					],
				};
			}
			if (concreteMode === "adopt" && !params.kickoff) {
				return {
					content: [
						{ type: "text", text: "Error: adopt mode requires a kickoff message." },
					],
				};
			}

			let adoptFile: string | undefined;
			if (concreteMode === "adopt" && params.sessionId) {
				const resolved = await resolveAdoptTarget(targetCwd, params.sessionId);
				if (!resolved.ok) {
					return { content: [{ type: "text", text: `Error: ${resolved.error}` }] };
				}
				adoptFile = resolved.file;
			}

			// Resolve dispatch policy.
			const onComplete =
				params.onComplete === "return" || params.onComplete === "stay"
					? params.onComplete
					: defaultOnComplete(concreteMode);

			const plan: SwitchPlan = {
				mode: concreteMode,
				targetCwd,
				...(adoptFile ? { adoptFile } : {}),
				...(params.kickoff ? { kickoff: params.kickoff } : {}),
				...(params.briefing ? { briefing: params.briefing } : {}),
				onComplete,
				...(params.name ? { name: params.name } : {}),
				...(params.reason ? { reason: params.reason } : {}),
			};

			// Target session mtime freshness check (DESIGN.md §9).
			if (adoptFile) {
				try {
					if (Date.now() - statSync(adoptFile).mtimeMs < 3000) {
						return {
							content: [
								{
									type: "text",
									text: "Error: the target session file was modified within the last seconds — it may be open in another pi instance. Refusing to switch.",
								},
							],
						};
					}
				} catch {
					return {
						content: [{ type: "text", text: "Error: target session file is not readable." }],
					};
				}
			}

			pendingPlan = plan;
			pendingOriginCwd = ctx.cwd;

			// Queue the actual switch after this turn ends (documented pattern).
			pi.sendUserMessage("/switch-project --execute-pending", {
				deliverAs: "followUp",
				expandPromptTemplates: true,
			});

			const originName = ctx.cwd.replace(/\/+$/, "").split("/").pop() || "/";
			const contract = buildContract(plan, originName);
			return {
				content: [
					{
						type: "text",
						text: `${SWITCH_QUEUED_RESULT}\n\nDispatch contract appended to the kickoff:\n${contract}`,
					},
				],
			};
		},
	});

	pi.registerTool({
		name: "return_project",
		label: "Return to dispatching session",
		description: RETURN_PROJECT_DESCRIPTION,
		parameters: Type.Object({
			report: Type.String({ description: "Report following the [RETURN REPORT | ...] skeleton." }),
			to: Type.Optional(
				Type.String({
					description: '"immediate" (default) | "root".',
				}),
			),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const issues = reportIssues(params.report);
			const warning = issues.length
				? `\n\nNote for next time: ${issues.join(" ")}`
				: "";

			if (pendingPlan) {
				return {
					content: [
						{
							type: "text",
							text: "Error: a switch is already queued; return_project cannot run in the same turn as switch_project.",
						},
					],
				};
			}

			pendingPlan = {
				mode: "clean",
				targetCwd: ctx.cwd,
				onComplete: "stay",
				reason: `return: ${params.to ?? "immediate"}`,
				briefing: undefined,
				kickoff: undefined,
				adoptFile: undefined,
			} as SwitchPlan;
			// Mark as a return, not a switch.
			(pendingPlan as SwitchPlan & { isReturn?: boolean }).isReturn = true;
			(pendingPlan as SwitchPlan & { returnPayload?: { report: string; to: "immediate" | "root" } })
				.returnPayload = {
				report: params.report,
				to: params.to === "root" ? "root" : "immediate",
			};

			pi.sendUserMessage("/switch-project --execute-pending", {
				deliverAs: "followUp",
				expandPromptTemplates: true,
			});

			return {
				content: [
					{ type: "text", text: `${SWITCH_QUEUED_RESULT}${warning}` },
				],
			};
		},
	});

	/* -------------------------------------------------------------- */
	/* Commands                                                        */
	/* -------------------------------------------------------------- */

	pi.registerCommand("switch-project", {
		description:
			"Switch session to another project directory or another session (interactive picker when no argument)",
		handler: async (args, ctx) => {
			if (args.trim() === "--execute-pending") {
				const plan = pendingPlan;
				pendingPlan = null;
				if (!plan) return;

				await ctx.waitForIdle();
				const pctx = toPipelineCtx(ctx);
				const extended = plan as SwitchPlan & {
					isReturn?: boolean;
					returnPayload?: { report: string; to: "immediate" | "root" };
				};
				try {
					let outcome;
					if (extended.isReturn && extended.returnPayload) {
						outcome = await executeReturn(
							pctx,
							extended.returnPayload.report,
							extended.returnPayload.to,
						);
					} else {
						if (!guardCooldown(ctx, plan)) {
							ctx.ui.notify?.("Switch blocked by cooldown", "warn");
							return;
						}
						outcome = await executeSwitch(pctx, plan);
					}
					if (!outcome.ok) {
						ctx.ui.notify?.(`Switch failed: ${outcome.message}`, "error");
					}
				} catch (err) {
					ctx.ui.notify?.(
						`Switch failed: ${err instanceof Error ? err.message : String(err)}`,
						"error",
					);
				}
				return;
			}

			// Manual path: /switch-project <path> [name]
			const parts = args.trim().split(/\s+/).filter(Boolean);
			const target = parts[0];
			if (!target || !ctx.hasUI) {
				ctx.ui.notify?.(
					"Usage: /switch-project <absolute-path> [session-name]",
					"warn",
				);
				return;
			}
			const dirInfo = requireDirInfo(target);
			const check = checkTargetPath({
				path: target,
				existsAsDir: dirInfo.existsAsDir,
				dirEntries: dirInfo.dirEntries,
				currentCwd: ctx.cwd,
			});
			if (!check.ok) {
				ctx.ui.notify?.(check.error, "error");
				return;
			}
			const briefing = await ctx.ui.input(
				"Task brief for the new session (briefing)",
			);
			if (!briefing) return;
			const plan: SwitchPlan = {
				mode: "clean",
				targetCwd: target,
				briefing,
				onComplete: "stay",
				...(parts[1] ? { name: parts[1] } : {}),
			};
			const pctx = toPipelineCtx(ctx);
			const outcome = await executeSwitch(pctx, plan);
			if (!outcome.ok) ctx.ui.notify?.(`Switch failed: ${outcome.message}`, "error");
		},
	});

	pi.registerCommand("return-project", {
		description: "Return to the dispatching session with a report",
		handler: async (_args, ctx) => {
			const pctx = toPipelineCtx(ctx);
			const report =
				(await ctx.ui.input("Return report")) ??
				"[RETURN REPORT | complete]\nOutcome: manual return requested by the user.\nChanges: see session transcript.\nOpen items: none stated.";
			const outcome = await executeReturn(pctx, report, "immediate");
			if (!outcome.ok) ctx.ui.notify?.(outcome.message, "error");
		},
	});

	pi.registerCommand("sessions", {
		description: "List persisted sessions of a project directory",
		handler: async (args, ctx) => {
			const target = args.trim() || ctx.cwd;
			const sessions = await listSessions(target);
			if (sessions.length === 0) {
				ctx.ui.notify?.(`No sessions under ${target}`, "info");
				return;
			}
			for (const s of sessions) {
				ctx.ui.notify?.(
					`${s.name ? `${s.name} — ` : ""}${s.firstMessage} (${s.messageCount} msgs, ${s.modified})`,
					"info",
				);
			}
		},
	});
}
