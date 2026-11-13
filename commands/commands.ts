/**
 * commands — 用户手动命令注册（自 index.ts 巨石拆出，2026-11-14 重构单）。
 *
 * - /tabs：tab 焦点/换位/关闭/新开（manualOpen 派遣共用管线）；
 * - /attach：用户显式授权接管 unmanaged 窗口（P10，agent 无权 attach）；
 * - /handoff：前台切换与交接（/handoff back 机械回执），复用 lifecycle 的
 *   makeHandoffHelpers 闭包逻辑；
 * - /return-project：退役（补录十三④），只留 --close 显式退出通道；
 * - 项目级命令群（/switch-project /migrate-sessions /switch-here /sessions）
 *   经 registerProjectCommands 接线（2026-11-13 重构单 B 先例），闭包态经
 *   deps 注入。
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readdirSync } from "node:fs";
import { notifyQuiet } from "../core/ui-util.ts";
import { registerProjectCommands } from "./commands-project.ts";
import { checkTargetPath } from "../core/guards.ts";
import { insideTmux, unmanagedPiWindows } from "../board/tabs.ts";
import { buildAttachedRecord, matchWindowProbe, resolveAttachTarget, type SocketProbe } from "../infra/attach.ts";
import { callCtl } from "../infra/ctl-socket.ts";
import { ctlDir, ctlSocketPath } from "../domain/snapshot.ts";
import { resolveStateRoot } from "../domain/dispositions.ts";
import { locateSessionFile, sessionsRootFor } from "../infra/migrate.ts";
import {
	candidateLines,
	resolveHandoffTarget,
	type HandoffCandidate,
} from "../infra/handoff.ts";
import { projectName, type DispatchPlan } from "../dispatch/dispatch.ts";
import { buildHandoffBrief } from "../dispatch/templates.ts";
import { makeHandoffHelpers } from "../tools/lifecycle.ts";
import { runDispatch } from "../tools/spawn.ts";
import { runMigrate } from "../tools/project.ts";
import { requireDirInfo, tmuxUnavailableMessage, type ExtensionState } from "../core/context.ts";

type CommandCtx = Parameters<
	Parameters<ExtensionAPI["registerCommand"]>[1]["handler"]
>[1];

export function registerCommands(pi: ExtensionAPI, s: ExtensionState): void {
	const { tmux, registry } = s;
	const { handoffFactsFor, performHandoff, handoffReceipt } = makeHandoffHelpers(s);

	/**
	 * Manual open: validate + spawn a bare tab (clean or adopt). No briefing,
	 * no contract, no breadcrumbs — the user is present and types the task
	 * after switching focus.
	 */
	async function manualOpen(
		ctx: CommandCtx,
		target: string,
		adoptFile?: string,
		name?: string,
	) {
		const dirInfo = requireDirInfo(target);
		const check = checkTargetPath({
			path: target,
			existsAsDir: dirInfo.existsAsDir,
			dirEntries: dirInfo.dirEntries,
			currentCwd: ctx.cwd,
		});
		if (!check.ok) {
			notifyQuiet(ctx, check.error, "error");
			return;
		}

		const plan: DispatchPlan = {
			mode: adoptFile ? "adopt" : "clean",
			targetCwd: target,
			...(adoptFile ? { adoptFile } : {}),
			...(name ? { name } : {}),
		};

		const outcome = await runDispatch(
			s,
			plan,
			{
				cwd: ctx.cwd,
				sessionId: ctx.sessionManager.getSessionId(),
				file: ctx.sessionManager.getSessionFile(),
			},
			{ manual: true },
		);
		if (outcome.ok) {
			notifyQuiet(ctx, `${outcome.message} — use /tabs to switch to it`, "info");
		} else {
			notifyQuiet(ctx, `open failed: ${outcome.message}`, "error");
		}
	}

	pi.registerCommand("tabs", {
		description: "Manage background pi tabs: switch focus, swap, close, or open a new one",
		handler: async (_args, ctx) => {
			if (!insideTmux()) {
				notifyQuiet(ctx, tmuxUnavailableMessage(), "error");
				return;
			}
			const alive = await tmux.listWindows();
			const tabs = registry.reconcile(alive);
			if (!ctx.hasUI) {
				const selfId = await tmux.currentWindowId();
				const unmanaged = unmanagedPiWindows(alive, tabs.map((t) => t.windowId), selfId);
				const self = selfId ? alive.find((w) => w.windowId === selfId) : undefined;
				const lines = [
					...(self ? [`${self.windowId}  ${self.name}  ${self.currentPath}  (this window)`] : []),
					...tabs.map((t) => `${t.windowId}  ${t.label}  ${t.project}`),
					...unmanaged.map((w) => `${w.windowId}  ${w.name}  ${w.currentPath}  (unmanaged)`),
				];
				notifyQuiet(ctx, lines.length ? lines.join("\n") : "No live tabs.", "info");
				return;
			}

			const age = (iso: string) => {
				const mins = Math.round((Date.now() - Date.parse(iso)) / 60000);
				return mins < 60 ? `${mins}m` : `${Math.round(mins / 60)}h`;
			};
			// The origin window (this pi) is resolved via $TMUX_PANE, never guessed
			// from process names — nested-tmux / wrapper-launch layouts stay covered.
			const selfId = await tmux.currentWindowId();
			const self = selfId ? alive.find((w) => w.windowId === selfId && !w.dead) : undefined;
			const unmanaged = unmanagedPiWindows(alive, tabs.map((t) => t.windowId), selfId);
			type Entry = { windowId: string; label: string; isTab: boolean };
			const entries: Entry[] = [];
			if (self) {
				entries.push({
					windowId: self.windowId,
					label: `${self.name || "this window"} — ${self.currentPath} · this window`,
					isTab: false,
				});
			}
			for (const t of tabs) {
				entries.push({
					windowId: t.windowId,
					label: `${t.label} — ${projectName(t.project)} · ${age(t.createdAt)} ago${
						t.windowId === selfId ? " · this window" : ""
					}${t.manual ? " · manual" : ""}${t.type === "attached" ? " · attached" : ""}`,
					isTab: true,
				});
			}
			for (const w of unmanaged) {
				entries.push({
					windowId: w.windowId,
					label: `${w.name} — ${w.currentPath} · unmanaged (started outside the dispatcher)`,
					isTab: false,
				});
			}
			const options = [
				...entries.map((e) => e.label),
				"new — open another project in a new tab",
				"cancel",
			];
			const picked = await ctx.ui.select("Tabs", options);
			if (!picked || picked === "cancel") return;

			if (picked.startsWith("new")) {
				const path = await ctx.ui.input("Absolute path of the target project");
				if (path === undefined || path.trim() === "") return;
				await manualOpen(ctx, path.trim());
				return;
			}

			const entry = entries[options.indexOf(picked)];
			if (!entry) return;

			// The origin window and unmanaged windows are read-only: focus only.
			if (!entry.isTab) {
				const ok = await tmux.focusTab(entry.windowId);
				notifyQuiet(ctx, ok ? `switched` : "tmux select-window failed", ok ? "info" : "error");
				return;
			}
			const tab = tabs.find((t) => t.windowId === entry.windowId)!;

			// P10：attached 窗口只授权干预（steer/abort 走 tab_steer/tab_abort），
			// 不授权搬动/处置（swap/close 仍是用户领地，走 /tabs 之外的手动操作）。
			if (tab.type === "attached") {
				const a = await ctx.ui.select(`Tab ${tab.label} (attached)`, [
					"focus — switch this window to it",
					"detach — drop the attach record (window keeps running, steer/abort revoked)",
					"back",
				]);
				if (!a || a === "back") return;
				if (a.startsWith("focus")) {
					const ok = await tmux.focusTab(tab.windowId);
					notifyQuiet(ctx, ok ? `switched to ${tab.label}` : "tmux select-window failed", ok ? "info" : "error");
				} else if (a.startsWith("detach")) {
					registry.remove(tab.windowId);
					notifyQuiet(ctx, `detached ${tab.label} — it is unmanaged again (focus still works)`, "info");
				}
				return;
			}

			const action = await ctx.ui.select(`Tab ${tab.label}`, [
				"focus — switch this window to it",
				"swap — trade places with it (current work keeps running)",
				"close — /quit the tab, then remove the window",
				"back",
			]);
			if (!action || action === "back") return;

						if (action.startsWith("focus")) {
				const ok = await tmux.focusTab(tab.windowId);
				notifyQuiet(ctx, ok ? `switched to ${tab.label}` : "tmux select-window failed", ok ? "info" : "error");
			} else if (action.startsWith("swap")) {
				const self =
					(selfId ? alive.find((w) => w.windowId === selfId) : undefined) ??
					alive.find((w) => w.active);
				if (!self) {
					notifyQuiet(ctx, "cannot find the current window for swap", "error");
					return;
				}
				const ok = await tmux.swapTabs(self.windowId, tab.windowId);
				notifyQuiet(ctx, ok ? `swapped with ${tab.label}` : "tmux swap-window failed", ok ? "info" : "error");
			} else if (action.startsWith("close")) {
				// Graceful: ask pi to quit itself; fall back to kill-window.
				// Registry cleanup happens on the next reconcile (dead window drop).
				const sent = await tmux.sendText(tab.windowId, "/quit");
				if (sent) {
					notifyQuiet(ctx, `asked ${tab.label} to quit`, "info");
				} else {
					const killed = await tmux.killTab(tab.windowId);
					if (killed) registry.remove(tab.windowId);
					notifyQuiet(ctx, killed ? `closed ${tab.label}` : "failed to close tab", killed ? "info" : "error");
				}
			}
		},
	});

	// P10 /attach：用户显式授权把 unmanaged 窗口纳入控制面（DESIGN-final §7 Phase 10）。
	// 只注册为用户命令——agent 无权 attach（默认只读原则，防 steer 他人会话越权）。
	pi.registerCommand("attach", {
		description: "Authorize steer/abort control of a manually-opened (unmanaged) pi window: /attach <windowId>; no argument lists attachable windows",
		handler: async (args, ctx) => {
			if (!insideTmux()) {
				notifyQuiet(ctx, tmuxUnavailableMessage(), "error");
				return;
			}
			const alive = await tmux.listWindows();
			const tabs = registry.reconcile(alive);
			const selfId = await tmux.currentWindowId();
			const attachable = unmanagedPiWindows(alive, tabs.map((t) => t.windowId), selfId);
			const raw = (args ?? "").trim();
			if (!raw) {
				notifyQuiet(
					ctx,
					attachable.length
						? `Attachable unmanaged pi windows: ${attachable
								.map((w) => `${w.windowId} ${w.name} (${w.currentPath})`)
								.join(";  ")} — run /attach <windowId>`
						: "No attachable unmanaged pi windows (every pi window is already managed).",
					"info",
				);
				return;
			}
			const windowId = raw.startsWith("@") ? raw : `@${raw}`;
			const target = resolveAttachTarget(alive, tabs.map((t) => t.windowId), selfId, windowId);
			if (!target.ok) {
				notifyQuiet(ctx, target.error, "error");
				return;
			}
			// 认窗：探测 ctl/ 下全部 socket 的 getState 自报 windowId（P10 协议新增字段）。
			// 旧版扩展的会话不自报 windowId → 探测不中，如实报错。
			const socketIds = (() => {
				try {
					return readdirSync(ctlDir(resolveStateRoot()))
						.filter((f) => f.endsWith(".sock"))
						.map((f) => f.replace(/\.sock$/, ""))
						.filter((id) => id !== s.mySessionId);
			} catch {
					return [];
			}
			})();
			const probes = await Promise.all(
				socketIds.map(async (id): Promise<SocketProbe> => {
					try {
						const resp = await callCtl(ctlSocketPath(id), { type: "getState" }, 400);
						const w = resp.success ? String(resp.data?.windowId ?? "") : "";
						return { sessionId: id, live: resp.success, ...(w ? { windowId: w } : {}) };
					} catch {
						return { sessionId: id, live: false };
				}
				}),
			);
			const sessionId = matchWindowProbe(probes, windowId);
			if (!sessionId) {
				notifyQuiet(
					ctx,
					`no live pi control plane claims window ${windowId}: the session there is either not running pi, running an older extension (restart it to get /attach support), or not answering. Nothing was attached.`,
					"error",
			);
				return;
			}
			// sessionFile 尽力定位（供 tab_history；定位不到也能 steer/abort）
			let sessionFile: string | undefined;
			try {
				sessionFile = locateSessionFile(sessionId, sessionsRootFor("")) ?? undefined;
			} catch {
				sessionFile = undefined;
			}
			const record = buildAttachedRecord(target.window, sessionId, sessionFile, new Date().toISOString());
			registry.upsert(record);
			notifyQuiet(
					ctx,
				`attached ${record.label} (${windowId}, session ${sessionId.slice(0, 8)}) — tab_steer/tab_abort/tab_history now work on it; swap/close stay manual (/tabs: focus or detach).`,
				"info",
			);
		},
	});

	pi.registerCommand("handoff", {
		description:
			"Foreground switch with a handoff brief: /handoff <label|project|windowId>; /handoff back — mechanical receipt after returning",
		handler: async (args, ctx) => {
			if (!insideTmux()) {
				notifyQuiet(ctx, tmuxUnavailableMessage(), "error");
				return;
			}
			if (!s.mySessionId) {
				notifyQuiet(ctx, "session not started yet; retry in a moment", "error");
				return;
			}
			const alive = await tmux.listWindows();
			const tabs = registry.reconcile(alive);
			const raw = (args ?? "").trim();

			if (raw === "" || raw === "back") {
				const receipt = handoffReceipt(tabs);
				if (receipt.ok) notifyQuiet(ctx, receipt.text, "info");
				else notifyQuiet(ctx, `no receipt: ${receipt.error}`, "warning");
				return;
			}

			const cands: HandoffCandidate[] = tabs.map((t) => ({
				windowId: t.windowId,
				label: t.label,
				project: t.project,
				...(t.manual ? { manual: true } : {}),
				...(t.type ? { type: t.type } : {}),
			}));
			const res = resolveHandoffTarget(cands, raw);
			let chosen: HandoffCandidate;
			if (res.ok) {
				chosen = res.tab;
			} else {
				if (!ctx.hasUI || res.candidates.length === 0) {
					notifyQuiet(
						ctx,
					`${res.error}. Tabs: ${candidateLines(res.candidates.length ? res.candidates : cands).join(";  ") || "none"}`,
					"error",
					);
					return;
				}
				const opts = [...candidateLines(res.candidates), "cancel"];
				const pick = await ctx.ui.select(`Handoff — ${res.error}; pick the tab:`, opts);
				if (!pick || pick === "cancel") return;
				const idx = opts.indexOf(pick);
				chosen = res.candidates[idx];
				if (!chosen) return;
			}
			const tab = tabs.find((t) => t.windowId === chosen.windowId)!;

			const facts = handoffFactsFor(tab);
			if ("error" in facts) {
				notifyQuiet(ctx, facts.error, "error");
				return;
			}
			let userNotes: string | undefined;
			if (ctx.hasUI) {
				// 最小必要：预览机械骨架，用户确认或先补一段偏好/约束再发。
				const preview = buildHandoffBrief(facts);
				notifyQuiet(ctx, `Handoff brief preview for ${tab.label}:\n\n${preview}`, "info");
				const act = await ctx.ui.select(`Hand off to ${tab.label}?`, [
					"send & swap — deliver this brief and trade window slots",
					"add user notes first — one input, then send & swap",
					"cancel",
				]);
				if (!act || act === "cancel") return;
				if (act.startsWith("add")) {
					const notes = await ctx.ui.input("User notes (recent preferences/constraints for this task)");
					if (notes === undefined) return;
					userNotes = notes.trim() || undefined;
				}
			}
			const outcome = await performHandoff(tab, userNotes);
			notifyQuiet(ctx, outcome.ok ? outcome.message : `Error: ${outcome.error}`, outcome.ok ? "info" : "error");
		},
	});

	// 项目级命令群（2026-11-13 重构单 B 拆至 commands-project.ts）：
	// switch-project / migrate-sessions / switch-here / sessions 在原位置经
	// registerProjectCommands 接线；闭包态（mySessionFile）与共享助手经 deps 注入。
	registerProjectCommands(pi, {
		getMySessionFile: () => s.mySessionFile,
		requireDirInfo,
		runDispatch: (plan, origin, opts) => runDispatch(s, plan, origin, opts),
		runMigrate: (opts) => runMigrate(s, opts),
		manualOpen,
	});

	pi.registerCommand("return-project", {
		description: "Retired (补录十三: delivery is automatic at turn end). Only --close (self-quit) still works",
		handler: async (args, ctx) => {
			const close = args.trim().split(/\s+/).includes("--close");
			// 补录十三④：手动回报退役——投递是扩展的机械职责（settle 自动投递），
			// 本命令只留 --close 的显式退出通道。输入框也不再打扰用户。
			notifyQuiet(
				ctx,
				'return-project is retired: ending your turn is the delivery (optionally with a final line "kind: 结论|提问|中间叙述"). Nothing was mailed here.',
				"info",
			);
			if (close) {
				// Graceful self-shutdown: /quit via our own pane.
				const pane = process.env.TMUX_PANE;
			if (!pane) {
					notifyQuiet(ctx, "not inside a tmux pane; close the window manually", "warning");
					return;
				}
				const sent = await tmux.sendText(pane, "/quit");
				if (!sent) notifyQuiet(ctx, "could not send /quit to this pane; close the window manually", "warning");
			}
		},
	});
}
