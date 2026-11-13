/**
 * commands-project — 项目级命令接线（纯搬移自 index.ts，2026-11-13 重构单 B）。
 *
 * 四个与「项目目录/会话文件迁移」配对的命令：
 * - /switch-project：新开后台 tab（bare / 交互 picker，manualOpen 注入）；
 * - /migrate-sessions：会话史文件迁移（runMigrate 注入，复用 index 的
 *   mySessionFile 闭包态）；
 * - /switch-here：当前会话原地迁移 + switchSession（doSwitchHere）；
 * - /sessions：列目录下持久化会话。
 *
 * 工厂形态（registerProjectCommands）：index 内闭包态（mySessionFile）与
 * 共享助手（runDispatch / requireDirInfo / runMigrate / manualOpen）经 deps
 * 注入，不提升为模块级单例（env 冻结红线）；注册顺序与搬移前一致。
 */

import { realpathSync } from "node:fs";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { listSessions } from "../core/discovery.ts";
import { checkTargetPath } from "../dispatch/guards.ts";
import type { DispatchPlan } from "../dispatch/dispatch.ts";
import { migrateSessionFile, validateSwitchInput } from "../tabs/inplace.ts";
import { formatReport, locateSessionFile, migrateSessions, sessionsRootFor, type MigrateOptions } from "../core/migrate.ts";
import { notifyQuiet } from "../core/ui-util.ts";

type CommandCtx = Parameters<
	Parameters<ExtensionAPI["registerCommand"]>[1]["handler"]
>[1];

export interface ProjectCommandsDeps {
	/** 本进程会话文件路径（index 闭包态 mySessionFile 的读通道）。 */
	getMySessionFile(): string;
	/** 目录存在性探测（index 共享助手）。 */
	requireDirInfo(path: string): { existsAsDir: boolean; dirEntries: string[] };
	/** Validated dispatch common to the tool and the manual command（index 共享助手）。 */
	runDispatch(
		plan: DispatchPlan,
		origin: { cwd: string; sessionId: string; file?: string },
		opts?: { manual?: boolean },
	): Promise<{ ok: boolean; message: string; windowId?: string }>;
	/** 会话史迁移（index 共享助手，内部绑定 mySessionFile）。 */
	runMigrate(opts: Omit<MigrateOptions, "sessionsRoot">): string;
	/** bare 开新 tab（index 共享助手，/tabs 也复用）。 */
	manualOpen(ctx: CommandCtx, target: string, adoptFile?: string, name?: string): Promise<void>;
}

export function registerProjectCommands(pi: ExtensionAPI, deps: ProjectCommandsDeps): void {
	/** Shared in-place switch: migrate session, then switchSession (command ctx only). */
	async function doSwitchHere(ctx: ExtensionCommandContext, target: string): Promise<void> {
		if (target === ctx.cwd) {
			notifyQuiet(ctx, "Already in that project", "info");
			return;
		}
		try {
			realpathSync(target);
		} catch {
			notifyQuiet(ctx, `Target directory does not exist: ${target}`, "error");
			return;
		}
		const sessionFile =
			ctx.sessionManager.getSessionFile() ?? deps.getMySessionFile() ?? undefined;
		const invalid = validateSwitchInput(target, sessionFile);
		if (invalid) {
			notifyQuiet(ctx, invalid.error, "error");
			return;
		}
		await ctx.waitForIdle();
		const migrated = migrateSessionFile(sessionFile as string, target);
		if (!migrated.ok) {
			notifyQuiet(ctx, `Migration failed: ${migrated.error}`, "error");
			return;
		}
		const result = await ctx.switchSession(migrated.newPath, {
			withSession: async (replacementCtx) => {
				replacementCtx.ui.notify?.(
					`Session moved to ${target}; switched in place`,
					"info",
				);
			},
		});
		if (result.cancelled) {
			notifyQuiet(ctx, "Switch cancelled by an extension", "warning");
		}
	}

	pi.registerCommand("switch-project", {
		description:
			"Open a project (or another session of this project) in a new background tab — bare: nothing is injected (interactive picker when no argument)",
		handler: async (args, ctx) => {
			const parts = args.trim().split(/\s+/).filter(Boolean);
			const target = parts[0];

			if (!target) {
				if (!ctx.hasUI) {
					notifyQuiet(ctx, 
						"Usage: /switch-project <absolute-path> [name] (a picker is available in interactive mode)",
						"warning",
					);
					return;
				}
				const sessions = await listSessions(ctx.cwd);
				const adoptable = sessions.slice(0, 8);
				const options = [
					...adoptable.map(
						(s) => `adopt — ${s.name ?? "(unnamed)"}: ${(s.firstMessage ?? "").slice(0, 60)}`,
					),
					"clean — new tab in another project",
					"cancel",
				];
				const picked = await ctx.ui.select("Open in a new tab…", options);
				if (!picked || picked === "cancel") return;
				if (picked.startsWith("adopt")) {
					const pickedFile = adoptable[options.indexOf(picked)]?.file;
					if (!pickedFile) return;
					await deps.manualOpen(ctx, ctx.cwd, pickedFile, parts[1]);
				} else {
					const path = await ctx.ui.input("Absolute path of the target project");
					if (path === undefined || path.trim() === "") return;
					await deps.manualOpen(ctx, path.trim());
				}
				return;
			}

			await deps.manualOpen(ctx, target, undefined, parts[1]);
		},
	});

	pi.registerCommand("migrate-sessions", {
		description:
			"Move session history files into a target project's session dir (fixes headers + fork links). Usage: /migrate-sessions <target> [source...] [--session <id>] [--dry-run]",
		handler: async (args, ctx) => {
			const tokens = args.trim().split(/\s+/).filter(Boolean);
			const flags: string[] = [];
			const rest: string[] = [];
			for (let i = 0; i < tokens.length; i++) {
				if (tokens[i] === "--dry-run") flags.push("--dry-run");
				else if (tokens[i] === "--session") flags.push(`--session ${tokens[++i] ?? ""}`);
				else rest.push(tokens[i]);
			}
			const [target, ...sources] = rest;
			if (!target) {
				notifyQuiet(ctx, 
					"Usage: /migrate-sessions <target> [source...] [--session <id>] [--dry-run]",
					"warning",
				);
				return;
			}
			let onlyFile: string | undefined;
			const sessionFlag = flags.find((f) => f.startsWith("--session"));
			if (sessionFlag) {
				const sid = sessionFlag.split(" ")[1] ?? "";
				const hit = locateSessionFile(sid, sessionsRootFor(deps.getMySessionFile()));
				if (!hit) {
					notifyQuiet(ctx, `No session file found for id ${sid}`, "error");
					return;
				}
				onlyFile = hit.split("/").pop();
			}
			const out = deps.runMigrate({
				targetProject: target,
				sources,
				activeSessionFile: deps.getMySessionFile() || undefined,
				onlyFile,
				dryRun: flags.includes("--dry-run"),
			});
			notifyQuiet(ctx, out, "info");
		},
	});

	pi.registerCommand("switch-here", {
		description:
			"Move the current session to another project and switch to it in place (same process, same tmux pane — layout-preserving)",
		handler: async (args, ctx) => {
			const target = args.trim().split(/\s+/)[0];
			if (!target) {
				notifyQuiet(ctx, "Usage: /switch-here <absolute-project-path>", "warning");
				return;
			}
			await doSwitchHere(ctx, target);
		},
	});

	pi.registerCommand("sessions", {
		description: "List persisted sessions of a project directory",
		handler: async (args, ctx) => {
			const target = args.trim() || ctx.cwd;
			const sessions = await listSessions(target);
			if (sessions.length === 0) {
				notifyQuiet(ctx, `No sessions under ${target}`, "info");
				return;
			}
			for (const s of sessions) {
				notifyQuiet(ctx, 
					`${s.name ? `${s.name} — ` : ""}${s.firstMessage} (${s.messageCount} msgs, ${s.modified})`,
					"info",
				);
			}
		},
	});
}
