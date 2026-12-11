/**
 * commands — 用户手动命令注册（自 index.ts 巨石拆出，2026-11-14 重构单）。
 *
 * - /tabs：tab 焦点/换位/关闭/新开（manualOpen 派遣共用管线）；
 * - /attach：翻转后语义（补录四十七）——已纳管 → 提示无需 attach；被排除 → 重新纳管；
 * - /detach：把自动认领的窗移出纳管面（写排除清单，不杀进程；用户显式「不让碰」的唯一入口）；
 * - /handoff：前台切换与交接（/handoff back 机械回执），复用 lifecycle 的
 *   makeHandoffHelpers 闭包逻辑；
 * - /return-project：退役（补录十三④），只留 --close 显式退出通道；
 * - 项目级命令群（/switch-project /migrate-sessions /switch-here /sessions）
 *   经 registerProjectCommands 接线（2026-11-13 重构单 B 先例），闭包态经
 *   deps 注入。
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readdirSync } from "node:fs";
import { notifyQuiet } from "./core/ui-util.ts";
import { registerProjectCommands } from "./commands-project.ts";
import { checkTargetPath } from "./core/guards.ts";
import { insideTmux, unmanagedPiWindows } from "./infra/tabs.ts";
import { ADOPT_TICK_MS, autoAdoptEnabled, loadUnmanagedConfig } from "./infra/adopt-auto.ts";
import { attachDecision, detachPlan, mergeUnmanagedFile, sourceLabel } from "./infra/manage-scope.ts";
import { emitEvent } from "./core/events.ts";
import { join } from "node:path";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { UNMANAGED_FILE_NAME } from "./infra/manage-scope.ts";
import { buildAttachedRecord, matchWindowProbe, resolveAttachTarget, type SocketProbe } from "./infra/attach.ts";
import { callCtl } from "./infra/ctl-socket.ts";
import { ctlDir, ctlSocketPath } from "./domain/snapshot.ts";
import { resolveStateRoot } from "./domain/dispositions.ts";
import { locateSessionFile, sessionsRootFor } from "./infra/migrate.ts";
import {
	candidateLines,
	resolveHandoffTarget,
	type HandoffCandidate,
} from "./infra/handoff.ts";
import { projectName, type DispatchPlan } from "./dispatch/dispatch.ts";
import { resolveRole } from "./domain/role.ts";
import { selfTabRecordBySession } from "./core/self-tab.ts";
import { isUnattendedForProject, setUnattendedForProject, unattendedSourceForProject } from "./domain/unattended.ts";
import {
	budgetSetText,
	budgetStatusText,
	effectiveCountBudget,
	effectiveTimeBudget,
	getBudgetOverride,
	parseBudgetArgs,
	setBudgetOverride,
	initBudgetOverrideFromDisk,
	refreshBudgetOverrideFromDisk,
	type BashBudgetOverride,
} from "./domain/bash-budget.ts";
import {
	GUARD_OFF_DEFAULT_MIN,
	guardWindowActive,
	parseGuardOffArg,
	readGuardOffState,
	setGuardOffWindow,
	cancelGuardOffWindow,
} from "./domain/guard-off.ts";
import { type TabRecord, physicalKeyOf } from "./domain/registry.ts";
import { setTabRole, translateWindowIdsInMessage, isRoleAction, tabRef } from "./domain/role.ts";
import { resolveTabAddress, type AddressableRow } from "./domain/tab-address.ts";
import { buildHandoffBrief } from "./dispatch/templates.ts";
import { makeHandoffHelpers } from "./tools/lifecycle.ts";
import { runDispatch } from "./tools/spawn.ts";
import { runMigrate } from "./tools/project.ts";
import { requireDirInfo, tmuxUnavailableMessage, type ExtensionState } from "./context.ts";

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

	/** 排除清单读改写（/detach 与 /attach 重新纳管共用；stateRoot 下 JSON，env 清单另计）。 */
	function unmanagedFile(): string {
		return join(resolveStateRoot(), UNMANAGED_FILE_NAME);
	}
	function excludeWindowId(windowId: string): void {
		const p = unmanagedFile();
		let existing: unknown = undefined;
		try {
			existing = JSON.parse(readFileSync(p, "utf8"));
		} catch {
			/* 不存在/损坏 → 新建 */
		}
		const next = mergeUnmanagedFile(existing, windowId);
		mkdirSync(resolveStateRoot(), { recursive: true });
		writeFileSync(p, JSON.stringify(next, null, "\t"));
	}
	function includeWindowId(windowId: string): void {
		const p = unmanagedFile();
		let existing: { v?: number; windows?: string[] };
		try {
			existing = JSON.parse(readFileSync(p, "utf8")) as { v?: number; windows?: string[] };
		} catch {
			return; // 无文件 = 无需清除
		}
		const windows = (existing.windows ?? []).filter((w) => w !== windowId);
		writeFileSync(p, JSON.stringify({ v: 1, windows }, null, "\t"));
	}

	// 补录四十七（2026-11-18 默认全纳管）：用户显式「不让碰」的唯一入口。
	// 语义 = 移出纳管面（registry 行删除 + 排除清单落盘），**不杀进程**——
	// 窗口继续跑，回到旧只读形态（/tabs 可见可聚焦，工具面拒绝）。只对自动认领行生效。
	pi.registerCommand("detach", {
		description:
			"Exclude an auto-adopted window from management (board + tools) without killing it: /detach <windowId>; no argument lists what is currently managed",
		handler: async (args, ctx) => {
			if (!insideTmux()) {
				notifyQuiet(ctx, tmuxUnavailableMessage(), "error");
				return;
			}
			const alive = await tmux.listWindows();
			const tabs = registry.reconcile(alive);
			const raw = (args ?? "").trim();
			if (!raw) {
				const auto = tabs.filter((t) => t.type === "auto-adopted");
				const cfg = loadUnmanagedConfig();
				notifyQuiet(
					ctx,
					[
						auto.length
							? `Auto-adopted windows (默认纳管，来源=自动): ${auto.map((t) => `${tabRef(t)} (${t.project})`).join(";  ")}`
							: "No auto-adopted windows right now.",
						cfg.excluded.size
							? `Excluded (不纳管): ${[...cfg.excluded].join(", ")} — /attach <windowId> re-adopts one (window id form, input side only).`
							: "Excluded: none.",
					].join("\n"),
					"info",
				);
				return;
			}
			const windowId = raw.startsWith("@") ? raw : `@${raw}`;
			const plan = detachPlan(tabs, windowId);
			if (!plan.ok) {
				notifyQuiet(ctx, plan.error, "error");
				return;
			}
			registry.remove(windowId);
			excludeWindowId(windowId);
			emitEvent({
				type: "system",
				subtype: "detach",
				tab: plan.record.label,
				...(plan.record.project ? { project: plan.record.project } : {}),
				...(plan.record.sessionId ? { sessionId: plan.record.sessionId } : {}),
				windowId,
				previousSource: sourceLabel(plan.record),
				by: "user:/detach",
			});
			notifyQuiet(
				ctx,
				`detached ${tabRef(plan.record)} — out of the board and the tools, process untouched. ` +
					`It stays excluded across restarts (${unmanagedFile()}); /attach ${windowId} re-adopts it (input side accepts the window id).`,
				"info",
			);
		},
	});

	// 角色修复单③（2026-11-18 用户拍板）：/role 声明+修复+审计三职。优先级链
	// = 显式 /role > 钉定角色 > 启发式；显式写 registry（last-write-wins 覆盖钉定角色），
	// system(subtype=role-set) 事件留痕；clear = 摘显式角色回退启发式重判（钉定角色保留）。
	pi.registerCommand("role", {
		description:
			"Set / demote / inspect a tab's role: /role <windowId> pm|worker (clear = retired alias of worker; --force promotes pm over an existing live PM, demoting it); no argument lists all managed tabs with their single-field role (default worker)",
		handler: async (args, ctx) => {
			if (!insideTmux()) {
				notifyQuiet(ctx, tmuxUnavailableMessage(), "error");
				return;
			}
			const alive = await tmux.listWindows();
			const tabs = registry.reconcile(alive);
			const readText = (f: string) => {
				try {
					return readFileSync(f, "utf8");
				} catch {
					return "";
				}
			};
			const roleLine = (t: TabRecord) => {
				// 角色单字段化：单字段 role 现势（无来源分层）。
				return `${tabRef(t)} (${t.project}) — role=${resolveRole(t)}`;
			};
			const raw = (args ?? "").trim();
			if (!raw) {
				// 审计形态：全列角色（阶段一：单字段现势，无来源分层）
				const lines = tabs.length ? tabs.map(roleLine).join("\n") : "No managed tabs right now.";
				notifyQuiet(ctx, `Roles (单字段：pm = 项目管家，缺省 worker)：\n${lines}\n/role [tab|label|windowId] pm|worker`, "info");
				return;
			}
			const force = /(?:^|\s)--force(?:\s|$)/.test(raw);
			const parts = raw.replace(/(?:^|\s)--force(?:\s|$)/, " ").trim().split(/\s+/);
			// /role 隐式本窗（identity-backfill ④，2026-11-24）：动作词后缺目标 →
			// 默认目标=本窗（TMUX_PANE 自证）；显式目标形态不变。此前 "pm" 被当
			// 窗口寻址参数（报 "window @pm is not a managed tab"）。
			// U4 (DESIGN-SESSION-IDENTITY rule 4): /role resolves the row by THIS
			// session's sessionId only. Implicit self (action word only) = target
			// "self"; explicit targets go through the unified addressing layer
			// (T-number / label / project path). The window key never resolves a
			// role write, so "already PM" can no longer lie (T8436 case).
			const implicitSelf = isRoleAction(parts[0] ?? "") && parts.length === 1;
			const targetRef = implicitSelf ? "self" : parts[0]!;
			const action = (implicitSelf ? parts[0]! : (parts[1] ?? "")).toLowerCase();
			if (!implicitSelf) {
				const addr = resolveTabAddress(targetRef, tabs as AddressableRow[]);
				if (!addr.ok) {
					notifyQuiet(ctx, addr.error, "error");
					return;
				}
				if (!action) {
					notifyQuiet(ctx, roleLine(addr.row as TabRecord), "info");
					return;
				}
			}
			// Change segment = the shared role-op core (same as the tab_role tool;
			// guardrails and the event trail live in role-op).
			const outcome = await setTabRole(
				{
					listTabs: () => registry.reconcile(alive),
					patch: (id, patch) => registry.patch(id, patch),
					mutateByTabId: (tabId, fields) => registry.mutateByTabId(tabId, fields),
					currentWindowId: () => tmux.currentWindowId(),
					excludedByRow: (row) => loadUnmanagedConfig().excluded.has(physicalKeyOf(row) ?? ""),
					...(s.mySessionId ? { ownSessionId: s.mySessionId } : {}),
				},
				targetRef,
				action as "pm" | "worker" | "clear",
				"user:/role",
				{ force: /\s--force|^--force/.test(raw) || false },
			);
			// 呈现层翻译（三件套②；窗 id 退役单收敛）：回执里的裸窗 id → 「T号·窗名」人机形态
			// （内部寻址 id 不变，事件层保留原始形态）。
			notifyQuiet(
				ctx,
				translateWindowIdsInMessage(
					outcome.message,
					alive,
					new Map(alive.map((w) => [w.windowId, w.index] as const)),
				),
				outcome.level,
			);
		},
	});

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
				const unmanaged = unmanagedPiWindows(
					alive,
					tabs.map((t) => t.windowId),
					selfId,
					loadUnmanagedConfig().excluded,
				);
				const self = selfId ? alive.find((w) => w.windowId === selfId) : undefined;
				const selfRow = selfId ? tabs.find((t) => t.windowId === selfId) : undefined;
				const lines = [
					...(selfRow ? [`${tabRef(selfRow)}  ${self!.currentPath}  (this window)`] : self ? [`${self.name}  ${self.currentPath}  (this window; not registered)`] : []),
					...tabs.map((t) => `${tabRef(t)}  ${t.project}  (${sourceLabel(t)})`),
					...unmanaged.map((w) => `${w.name}  ${w.currentPath}  (excluded; window id ${w.windowId})`),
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
			const excludedNow = loadUnmanagedConfig().excluded;
			const unmanaged = unmanagedPiWindows(alive, tabs.map((t) => t.windowId), selfId, excludedNow);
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
					label: `${t.label} — ${projectName(t.project)} · 来源=${sourceLabel(t)} · ${age(t.createdAt)} ago${
						t.windowId === selfId ? " · this window" : ""
					}`,
					isTab: true,
				});
			}
			for (const w of unmanaged) {
				entries.push({
					windowId: w.windowId,
					label: `${w.name} — ${w.currentPath} · excluded from management (/attach to re-adopt)`,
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

			// 补录四十七：自动认领窗（默认全纳管）——用户面给 focus / detach / close；
			// detach = 写排除清单并移出纳管面（不杀进程），与 /detach 命令同一语义。
			if (tab.type === "auto-adopted") {
				const a = await ctx.ui.select(`Tab ${tab.label} (来源=自动)`, [
					"focus — switch this window to it",
					"detach — exclude it from management (window keeps running, /attach to re-adopt)",
					"close — /quit the window, then remove it",
					"back",
				]);
				if (!a || a === "back") return;
				if (a.startsWith("focus")) {
					const ok = await tmux.focusTab(tab.windowId);
					notifyQuiet(ctx, ok ? `switched to ${tab.label}` : "tmux select-window failed", ok ? "info" : "error");
				} else if (a.startsWith("detach")) {
					registry.remove(tab.windowId);
					excludeWindowId(tab.windowId);
					emitEvent({
						type: "system",
						subtype: "detach",
						tab: tab.label,
						...(tab.project ? { project: tab.project } : {}),
						windowId: tab.windowId,
						previousSource: sourceLabel(tab),
						by: "user:/tabs",
					});
					notifyQuiet(
						ctx,
						`detached ${tabRef(tab)} — out of the board and the tools, process untouched; /attach ${tab.windowId} re-adopts it (input side accepts the window id).`,
						"info",
					);
				} else if (a.startsWith("close")) {
					const sent = await tmux.sendText(tab.windowId, "/quit");
					if (sent) {
						notifyQuiet(ctx, `asked ${tab.label} to quit`, "info");
					} else {
						const killed = await tmux.killTab(tab.windowId);
						if (killed) registry.remove(tab.windowId);
						notifyQuiet(ctx, killed ? `closed ${tab.label}` : "failed to close tab", killed ? "info" : "error");
					}
				}
				return;
			}

			// P10 老 attached 窗（自动认领时代前落的记录）：只授权干预（steer/abort 走
			// tab_steer/tab_abort），不授权搬动/处置（swap/close 仍是用户领地）。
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

	// 补录四十七（2026-11-18 默认全纳管）：/attach 语义翻转。默认全纳管后它大幅缩水，
	// 保留命令是因为它与 /detach 凑成一对**显式开关**：
	//   已纳管（自动认领/派遣/手动）→ 提示「已纳管无需 attach」（绝不重复写台账、不降格来源）；
	//   被 /detach 或被 env 排除 → **重新纳管**路径（认窗 + upsert，类型仍记 auto-adopted，
	//   并把它从排除清单里删掉，免得下次 tick 又把它当排除项）；
	//   未纳管的新 pi 窗（尚未到认领拍）→ 立即纳管（等同提前一拍认领），省得用户等 15s。
	pi.registerCommand("attach", {
		description:
			"Re-adopt a pi window into management (after /detach or an env exclusion) or adopt one immediately: /attach <windowId>; no argument lists candidates",
		handler: async (args, ctx) => {
			if (!insideTmux()) {
				notifyQuiet(ctx, tmuxUnavailableMessage(), "error");
				return;
			}
			const alive = await tmux.listWindows();
			const tabs = registry.reconcile(alive);
			const selfId = await tmux.currentWindowId();
			const cfg = loadUnmanagedConfig();
			const attachable = unmanagedPiWindows(alive, tabs.map((t) => t.windowId), selfId, cfg.excluded);
			const raw = (args ?? "").trim();
			if (!raw) {
				const managed = tabs.map((t) => `${tabRef(t)} (${sourceLabel(t)})`);
				notifyQuiet(
					ctx,
					[
						managed.length ? `Managed (已纳管，无需 attach): ${managed.join(";  ")}` : "No managed windows.",
						attachable.length
							? `Candidates (excluded or not yet adopted): ${attachable
									.map((w) => `${w.name} (${w.currentPath}; /attach ${w.windowId})`)
									.join(";  ")} — run /attach <windowId>`
							: autoAdoptEnabled()
								? `No candidates: every pi window is already managed (new ones are auto-adopted within ~${Math.round(ADOPT_TICK_MS / 1000)} s).`
								: "No candidates: every pi window is already managed.",
					].join("\n"),
					"info",
				);
				return;
			}
			const windowId = raw.startsWith("@") ? raw : `@${raw}`;
			const decision = attachDecision(tabs, alive, cfg.excluded, selfId, windowId);
			if (decision.kind === "error") {
				notifyQuiet(ctx, decision.error, "error");
				return;
			}
			if (decision.kind === "already-managed") {
				notifyQuiet(
					ctx,
					`${tabRef(decision.record)} is already managed (来源=${sourceLabel(decision.record)}); no /attach needed. ` +
						`To release it, use /detach ${windowId} (auto-adopted rows only) or tab_close / /tabs.`,
					"info",
				);
				return;
			}
			let reAdoptTarget: typeof alive[number];
			// readopt = 被 /detach 或 env 排除过；adopt-pi-window = 尚未到自动认领拍的 pi 窗。
			// 被排除的窗默认不可管理 → 显式路径允许用户级 re-adopt（沿用 P10 认窗协议）。
			if (decision.kind === "readopt") {
				includeWindowId(windowId);
				const win = alive.find((w) => w.windowId === windowId);
				if (!win) {
					notifyQuiet(ctx, `no tmux window ${windowId}`, "error");
					return;
				}
				reAdoptTarget = win;
			} else {
				reAdoptTarget = decision.window;
			}
			// 认窗：探测 ctl/ 下全部 socket 的 getState 自报 windowId（P10 协议新增字段）。
			// 旧版扩展的会话不自报 windowId → 探测不中，如实报错。
			// 隔离正确性（e2e 实证）：枚举用 resolveStateRoot()（env 覆盖生效），探测路径
			// 必须**同一个 root**——原实现 callCtl(ctlSocketPath(id)) 走模块常量 STATE_ROOT
			// （进程首载时冻结），场地重定位后枚举到 A 目录、探测 B 目录，永远 probe 不中。
			const ctlRoot = resolveStateRoot();
			const socketIds = (() => {
				try {
					return readdirSync(ctlDir(ctlRoot))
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
						const resp = await callCtl(ctlSocketPath(id, ctlRoot), { type: "getState" }, 400);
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
			// 记录类型仍记 auto-adopted（默认纳管语义：全套工具面可用，含 tab_close）；
			// 不再用 attached（那一种按旧 P10 语义只授权 steer/abort，不授权处置）。
			const record = {
				...buildAttachedRecord(reAdoptTarget, sessionId, sessionFile, new Date().toISOString()),
				type: "auto-adopted" as const,
			};
			registry.upsert(record);
			const adopted = decision.kind === "readopt";
			emitEvent({
				type: "system",
				subtype: "auto-adopt",
				tab: record.label,
				...(record.project ? { project: record.project } : {}),
				sessionId,
				windowId,
				source: "user:/attach",
				hasSessionHint: true,
				by: "user:/attach",
			});
			notifyQuiet(
				ctx,
				`${adopted ? "re-adopted" : "adopted"} ${tabRef(record)} (session ${sessionId.slice(0, 8)}) — ` +
					`full tool surface: tab_message/tab_steer/tab_abort/tab_history/tab_close and the board. ` +
					`/detach ${windowId} releases it again.`,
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

	// Unattended (C unit 2026-11-30; per-project 2026-12-11): runtime switch of
	// THIS project's idle-injection admission. Key = this session's registry row
	// project (cwd fallback when row-less); persisted in
	// state-root/unattended-projects.json (cross-process + restart). The
	// no-argument form names the project and the state; only explicit on|off
	// remain (a bare toggle is removed — silent flips are how the setting got lost).
	pi.registerCommand("unattended", {
		description:
			"Unattended idle wake (idle board injection) for the CURRENT project: /unattended on|off; no argument shows this project's current state. Persisted across processes and restarts",
		handler: async (args, ctx) => {
			const raw = (args ?? "").trim().toLowerCase();
			const project = selfTabRecordBySession(ctx.sessionManager.getSessionId())?.project ?? process.cwd();
			if (raw === "") {
				const src = unattendedSourceForProject(project);
				const on = isUnattendedForProject(project);
				notifyQuiet(ctx, `unattended [${project}]: ${on ? "on" : "off"} (source ${src || "default"}; idle wake ${on ? "on: inject when silent >= threshold and changed" : "off: never inject"})`, "info");
				return;
			}
			if (raw !== "on" && raw !== "off") {
				notifyQuiet(ctx, `usage: /unattended [on|off] — got "${raw}"`, "error");
				return;
			}
			setUnattendedForProject(raw === "on", project); // persist + system(unattended-set) trace (domain-side, one call)
			notifyQuiet(ctx, `unattended [${project}]: ${raw === "on" ? "on — inject when silent >= threshold and changed (first qualifying tick carries the backlog; persisted across processes/restarts)" : "off — never inject (persisted)"}`, "info");
		},
	});

	// 召集护栏临时放开（2026-11-30 用户拍板）：运行时越过域内拦截的开关，替代
	// 改 PI_PPS_CONVOCTION_GUARD env 重启。三形态：无参=查/开缺省 30min；
	// /guard-off 60 = 放开 60min；cancel/再次切换 = 立即恢复。状态存 state root
	// guard-off.json——重启后未到期仍生效（临时语义，到期自然恢复，文件可手删）。
	pi.registerCommand("guard-off", {
		description:
			`Temporarily lift the convocation guard: /guard-off [min|cancel] — no argument lifts for ${GUARD_OFF_DEFAULT_MIN} min, a number lifts for that many minutes, cancel (or toggling back) restores immediately. Survives restart until expiry; state file ${"guard-off.json"} in the state root`,
		handler: async (args, ctx) => {
			const parsed = parseGuardOffArg(args ?? "");
			if (parsed.kind === "usage") {
				notifyQuiet(ctx, `usage: /guard-off [min|cancel] — got "${(args ?? "").trim()}"`, "error");
				return;
			}
			if (parsed.kind === "show") {
				if (guardWindowActive()) {
					const st = readGuardOffState();
					const minLeft = st ? Math.ceil((st.until - Date.now()) / 60_000) : 0;
					notifyQuiet(ctx, `护栏已临时放开（剩余约 ${minLeft} 分钟，至 ${st ? new Date(st.until).toLocaleTimeString("zh-CN", { hour12: false }) : "?"}）`, "info");
				} else {
					notifyQuiet(ctx, `护栏生效中（域内拦截开）。/guard-off ${GUARD_OFF_DEFAULT_MIN} 临时放开 ${GUARD_OFF_DEFAULT_MIN} 分钟`, "info");
				}
				return;
			}
			if (parsed.kind === "cancel") {
				cancelGuardOffWindow();
				notifyQuiet(ctx, "护栏已恢复（域内拦截重新生效）", "info");
				return;
			}
			const st = setGuardOffWindow(parsed.min);
			const hhmm = new Date(st.until).toLocaleTimeString("zh-CN", { hour12: false });
			notifyQuiet(ctx, `护栏已临时放开至 ${hhmm}（${Math.round(parsed.min)} 分钟）——护栏拦截暂停；到期自动恢复，/guard-off cancel 立即恢复`, "info");
		},
	});

	// bash 预算闸运行时开关（2026-12-01 拍板：闸门降级为可选项）：/budget 查询/
	// off/on/改额。状态存单例（domain/bash-budget.ts getBudgetOverride）；持久化单
	// 2026-12-08：落盘 `<state-root>/budget.json`（甲方案仿 unattended）——set 写盘、
	// init 读盘为真值、tick mtime 低频重读跨进程可见；override 是读取层分支，
	// 拦截面状态机主体不动（红线）。本回合立即生效；跨回合持续（reset 只重置计数，
	// 不清 override）。
	pi.registerCommand("budget", {
		description:
			"Bash budget gate runtime control: /budget shows state; off = both dims off; on = defaults (3/turn, 60s, warn 30s); N = count/turn; N Ms = count + time; count|time off|on|N. Persisted to budget.json — survives restart and window switch",
		handler: async (args, ctx) => {
			const raw = args ?? "";
			const plan = parseBudgetArgs(raw);
			if (plan.kind === "usage") {
				notifyQuiet(ctx, `usage: /budget [off|on|N|N <120s|120>|count off|on|N|time off|on|S] — got "${plan.got}"`, "error");
				return;
			}
			if (plan.kind === "show") {
				notifyQuiet(ctx, budgetStatusText({
					override: getBudgetOverride(),
					countBudget: effectiveCountBudget(getBudgetOverride(), s.bashBudgetConfig),
					exemptUsed: s.bashBudget?.exemptUsed ?? false,
					frontMs: s.timeBudget?.frontMs ?? 0,
					timeCfg: effectiveTimeBudget(getBudgetOverride(), s.timeBudgetConfig),
				}), "info");
				return;
			}
				// set 形态：空 override = on（恢复默认 → null，存储归一为 null）；否则合并进现有 override
			//（单维 on = 清该维，其余维不动）。setBudgetOverride 同步落盘（甲方案）。
			if (Object.keys(plan.override).length === 0) {
				setBudgetOverride(null);
			} else {
				const next: BashBudgetOverride = { ...(getBudgetOverride() ?? {}) };
				for (const [k, v] of Object.entries(plan.override)) {
					if (v === undefined) delete next[k as keyof BashBudgetOverride];
					else next[k as keyof BashBudgetOverride] = v as never;
				}
				setBudgetOverride(Object.keys(next).length === 0 ? null : next);
			}
			try {
				emitEvent({ type: "system", subtype: "budget-set", by: "user:/budget", note: raw.trim() });
			} catch { /* 留痕失败不影响切换 */ }
			notifyQuiet(ctx, budgetSetText(getBudgetOverride()), "info");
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
