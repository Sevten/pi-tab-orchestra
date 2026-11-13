/**
 * tools/project — 当前会话/会话史的项目级迁移工具注册（自 index.ts 巨石拆出，
 * 2026-11-14 重构单）。
 *
 * - switch_here：当前会话原地迁项目（排队 /switch-here followUp，回合末执行；
 *   会话进程搬运用 commands-project.ts 的 doSwitchHere 管线）；
 * - migrate_sessions：批量迁移非活会话史文件（runMigrate 绑定本进程
 *   sessionsRoot；活会话文件永不搬移）。
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { realpathSync } from "node:fs";
import { Type } from "typebox";
import { textResult } from "../core/ui-util.ts";
import {
	formatReport,
	locateSessionFile,
	migrateSessions,
	sessionsRootFor,
	type MigrateOptions,
} from "../infra/migrate.ts";
import { piSend, type ExtensionState } from "../core/context.ts";

/** 会话史迁移（工具与 /migrate-sessions 命令共用；绑定本进程 mySessionFile）。 */
export function runMigrate(s: ExtensionState, opts: Omit<MigrateOptions, "sessionsRoot">): string {
	try {
		const report = migrateSessions({ ...opts, sessionsRoot: sessionsRootFor(s.mySessionFile) });
		return formatReport(report);
	} catch (err) {
		return `Error: ${err instanceof Error ? err.message : String(err)}`;
	}
}

export function registerProjectTools(pi: ExtensionAPI, s: ExtensionState): void {
	pi.registerTool({
		name: "switch_here",
		label: "Switch this session to another project (in place)",
		description:
			"Move the CURRENT session to another project and switch to it in place: same pi process, same tmux pane, no new tab. The switch executes right after the current turn ends (queued as a follow-up command). Only for moving the current conversation; to spawn a separate task in another project, use tab_spawn instead.",
		promptSnippet:
			"switch_here: move the current session+conversation to another project directory and continue there in place (no new tab).",
		parameters: Type.Object({
			path: Type.String({
				description:
					"Absolute path of the target project directory. Must already exist and look like a project (e.g. contains .git, AGENTS.md/CLAUDE.md, package.json, or .pi).",
			}),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const target = params.path;
			if (!target || !target.startsWith("/")) {
				return textResult("Error: path must be absolute.");
			}
			try {
				realpathSync(target);
			} catch {
				return textResult(`Error: target directory does not exist: ${target}`);
			}
			if (target === ctx.cwd) {
				return textResult("Already in that project; nothing to do.");
			}
			piSend(() =>
				pi.sendUserMessage(`/switch-here ${target}`, {
					expandPromptTemplates: true,
					deliverAs: "followUp",
				}),
			);
			return textResult(
				`Switch queued: after this turn ends, the session will move to ${target} and continue there in place (same process, same tmux pane). Do not start new work in the old project afterwards.`,
			);
		},
	});

	pi.registerTool({
		name: "migrate_sessions",
		label: "Migrate session history to another project",
		description:
			"Move session history files from one or more legacy session directories into the target project's session directory, rewriting header cwd and parentSession links. Accepts a project path or an encoded dir name (--…--); sources may be a list for projects with renamed/legacy dirs. With sessionId, migrates just that one session (no source needed). The live session file is never moved: if it is in a source dir it is left for /switch-here; if it already lives in the target dir its header is fixed in place. Idempotent — files already in the target dir are only header-fixed. Use dryRun for a preflight report. This only re-homes history files; to move THIS conversation's process to another project, use switch_here.",
		promptSnippet:
			"migrate_sessions: move session history files (all or one) into another project's session dir, fixing headers and fork links.",
		parameters: Type.Object({
			target: Type.String({
				description: "Absolute path of the target project directory. Must already exist.",
			}),
			source: Type.Optional(
				Type.Union([Type.String(), Type.Array(Type.String())], {
					description: "Source project path(s) or encoded session dir name(s) (--…--). Omit when migrating a single session by id.",
				}),
			),
			sessionId: Type.Optional(
				Type.String({
					description: "Single-session mode: migrate only this session id (from list_sessions).",
				}),
			),
			dryRun: Type.Optional(
				Type.Boolean({
					description: "Preflight only: report what would move, fork-link warnings, and the live-file plan without touching anything.",
				}),
			),
		}),
		async execute(_id, params, _signal, _onUpdate, _ctx) {
			if (!params.target || !params.target.startsWith("/")) {
				return textResult("Error: target must be an absolute project path.");
			}
			try {
				realpathSync(params.target);
			} catch {
				return textResult(`Error: target directory does not exist: ${params.target}`);
			}
			if (!params.sessionId && (!params.source || (Array.isArray(params.source) && params.source.length === 0))) {
				return textResult("Error: give source project path(s)/dir name(s), or a sessionId for single-session mode.");
			}
			let onlyFile: string | undefined;
			if (params.sessionId) {
				const hit = locateSessionFile(params.sessionId, sessionsRootFor(s.mySessionFile));
				if (!hit) return textResult(`Error: no session file found for id ${params.sessionId}.`);
				onlyFile = hit.split("/").pop();
			}
			const sources = params.source
				? Array.isArray(params.source)
					? params.source
					: [params.source]
				: [];
			return textResult(
				runMigrate(s, {
					targetProject: params.target,
					sources,
					activeSessionFile: s.mySessionFile || undefined,
					onlyFile,
					dryRun: params.dryRun,
				}),
			);
		},
	});
}
