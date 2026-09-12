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
} from "./guards.ts";
import { recentSwitches, recordSwitchRecord } from "./history.ts";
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

	async function checkCooldown(
		fromCwd: string,
		plan: SwitchPlan,
		ui: { confirm?: (title: string, message: string) => Promise<boolean> | boolean } | undefined,
	): Promise<boolean> {
		if (!isCoolingDown(fromCwd, plan.targetCwd, recentSwitches(COOLDOWN_MS), Date.now(), COOLDOWN_MS)) {
			return true;
		}
		if (ui?.confirm) {
			return Boolean(
				await ui.confirm(
					"Cooling down",
					`A switch between these projects happened within the last ${
						COOLDOWN_MS / 60000
					} minutes. Switch again?`,
				),
			);
		}
		// Non-interactive rapid bounce: refuse unless the caller stated a reason.
		return plan.reason !== undefined;
	}

	function recordSwitch(from: string, to: string): void {
		recordSwitchRecord({ pairKey: pairKey(from, to), at: Date.now() }, COOLDOWN_MS);
	}

	/**
	 * A failed or vetoed switch must reach the model: the tool result already
	 * said "Switch queued", so without this note the model would assume the
	 * switch happened. Queued as a plain user message; it starts a new turn.
	 */
	function notifySwitchFailure(ctx: CommandCtx, message: string): void {
		try {
			ctx.ui.notify?.(message, "error");
		} catch {
			// stale ctx: user notification unavailable, the message below still reaches the model
		}
		pi.sendUserMessage(
			`[pi-project-switcher] The queued switch FAILED: ${message}\nDo not assume the switch happened — stay in this session and decide how to proceed.`,
			{ deliverAs: "followUp" },
		);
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
				// Capture everything needed from ctx BEFORE the switch: after a
				// successful ctx.switchSession the command ctx goes stale and any
				// accessor (even ctx.cwd) throws. On failure/cancellation no
				// replacement happened, so ctx stays valid for notifications.
				const originCwd = ctx.cwd;
				try {
					let outcome;
					if (extended.isReturn && extended.returnPayload) {
						outcome = await executeReturn(
							pctx,
							extended.returnPayload.report,
							extended.returnPayload.to,
						);
					} else {
						const maySwitch = await checkCooldown(originCwd, plan, ctx.ui);
						if (!maySwitch) {
							notifySwitchFailure(ctx, "blocked by cooldown (rapid A<->B bounce); user declined or non-interactive mode");
							return;
						}
						// Record the attempt before switching: after a successful
						// switch this ctx is stale and must not be touched again.
						recordSwitch(originCwd, plan.targetCwd);
						outcome = await executeSwitch(pctx, plan);
					}
					if (!outcome.ok) {
						notifySwitchFailure(ctx, outcome.message);
					}
				} catch (err) {
					notifySwitchFailure(
						ctx,
						err instanceof Error ? err.message : String(err),
					);
				}
				return;
			}

			// Manual path. No argument: interactive picker (adopt an existing
			// session of the current project, or start clean in another project).
			const parts = args.trim().split(/\s+/).filter(Boolean);
			const target = parts[0];

			if (!target) {
				if (!ctx.hasUI) {
					ctx.ui.notify?.(
						"Usage: /switch-project <absolute-path> [session-name] (a picker is available in interactive mode)",
						"warn",
					);
					return;
				}
				const sessions = await listSessions(ctx.cwd);
				const adoptable = sessions.slice(0, 8);
				const options = [
					...adoptable.map(
						(s) =>
							`adopt — ${s.name ?? "(unnamed)"}: ${(s.firstMessage ?? "").slice(0, 60)}`,
					),
					"clean — new session in another project",
				];
				const picked = await ctx.ui.select("Switch to…", options);
				if (!picked) return;
				if (picked.startsWith("adopt")) {
					const pickedFile = adoptable[options.indexOf(picked)]?.file;
					if (!pickedFile) return;
					const kickoff = await ctx.ui.input(
						"Kickoff message for the adopted session",
					);
					if (kickoff === undefined) return;
					if (kickoff.trim() === "") {
						ctx.ui.notify?.("Kickoff message is required for adopt", "warn");
						return;
					}
					await runManualSwitch(ctx, {
						mode: "adopt",
						targetCwd: ctx.cwd,
						adoptFile: pickedFile,
						kickoff,
						onComplete: "stay",
					});
				} else {
					const path = await ctx.ui.input(
						"Absolute path of the target project",
					);
					if (path === undefined || path.trim() === "") return;
					await manualCleanSwitch(ctx, path.trim(), parts[1]);
				}
				return;
			}

			if (!ctx.hasUI) {
				ctx.ui.notify?.(
					"Usage: /switch-project <absolute-path> [session-name]",
					"warn",
				);
				return;
			}
			await manualCleanSwitch(ctx, target, parts[1]);
		},
	});

	/** Validate + prompt + execute a clean switch from the manual path. */
	async function manualCleanSwitch(ctx: CommandCtx, target: string, name?: string) {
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
		if (briefing === undefined) return; // user cancelled
		if (briefing.trim() === "") {
			ctx.ui.notify?.("Briefing is required for clean mode", "warn");
			return;
		}
		await runManualSwitch(ctx, {
			mode: "clean",
			targetCwd: target,
			briefing,
			onComplete: "stay",
			...(name ? { name } : {}),
		});
	}

	/** Cooldown check + record + execute, shared by all manual entry points. */
	async function runManualSwitch(ctx: CommandCtx, plan: SwitchPlan) {
		const maySwitch = await checkCooldown(ctx.cwd, plan, ctx.ui);
		if (!maySwitch) {
			ctx.ui.notify?.("Switch blocked by cooldown (rapid A<->B bounce)", "warn");
			return;
		}
		// Record the attempt before switching: ctx goes stale on success.
		recordSwitch(ctx.cwd, plan.targetCwd);
		const outcome = await executeSwitch(toPipelineCtx(ctx), plan);
		if (!outcome.ok) {
			ctx.ui.notify?.(`Switch failed: ${outcome.message}`, "error");
		}
	}

	pi.registerCommand("return-project", {
		description:
			"Return to the dispatching session with a report (--prune to also delete relay-only intermediate sessions on root returns)",
		handler: async (args, ctx) => {
			const pctx = toPipelineCtx(ctx);
			const prune = args.trim().split(/\s+/).includes("--prune");
			const typed = await ctx.ui.input("Return report");
			if (typed === undefined) return; // user cancelled
			const report =
				typed.trim() === ""
					? "[RETURN REPORT | complete]\nOutcome: manual return requested by the user.\nChanges: see session transcript.\nOpen items: none stated."
					: typed;
			const outcome = await executeReturn(pctx, report, prune ? "root" : "immediate", { prune });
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
