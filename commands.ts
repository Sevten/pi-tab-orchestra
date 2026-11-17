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
import { seatSetPatch, resolveSeat, type TabRecord } from "./domain/ownership.ts";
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
							? `Auto-adopted windows (默认纳管，来源=自动): ${auto.map((t) => `${t.windowId} ${t.label} (${t.project})`).join(";  ")}`
							: "No auto-adopted windows right now.",
						cfg.excluded.size
							? `Excluded (不纳管): ${[...cfg.excluded].join(", ")} — /attach <windowId> re-adopts one.`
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
				`detached ${plan.record.label} (${windowId}) — out of the board and the tools, process untouched. ` +
					`It stays excluded across restarts (${unmanagedFile()}); /attach ${windowId} re-adopts it.`,
				"info",
			);
		},
	});

	// 席位修复单③（2026-11-18 用户拍板）：/seat 声明+修复+审计三职。优先级链
	// = 显式 /seat > 钉座 > 启发式；显式写 registry（last-write-wins 覆盖钉座），
	// system(subtype=seat-set) 事件留痕；clear = 摘显式席回退启发式重判（钉座保留）。
	pi.registerCommand("seat", {
		description:
			"Set / clear / inspect a tab's seat: /seat <windowId> pm|worker|clear; no argument lists all managed tabs with seat and its source (explicit/pinned/heuristic)",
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
			const seatLine = (t: TabRecord) => {
				const v = resolveSeat(t, readText);
				const src = v.source === "explicit" ? "显式" : v.source === "pinned" ? "钉" : "启发";
				return `${t.windowId} ${t.label} (${t.project}) — seat=${v.seat}（来源：${src}${t.seatExplicit ? "，钉座=" + (t.seat ?? "-") : ""}）`;
			};
			const raw = (args ?? "").trim();
			if (!raw) {
				// 审计形态：全列席位 + 来源（优先级链一眼可辨）
				const lines = tabs.length ? tabs.map(seatLine).join("\n") : "No managed tabs right now.";
				notifyQuiet(ctx, `Seats (优先级：显式 /seat > 钉座 > 启发式)：\n${lines}\n/set <windowId> pm|worker|clear`, "info");
				return;
			}
			const parts = raw.split(/\s+/);
			const windowId = (parts[0]?.startsWith("@") ? parts[0] : `@${parts[0]}`) as string;
			const action = (parts[1] ?? "").toLowerCase();
			const record = tabs.find((t) => t.windowId === windowId);
			if (!record) {
				notifyQuiet(ctx, `Error: window ${windowId} is not a managed tab — see /seat (no argument) for the list.`, "error");
				return;
			}
			// /detach 排除窗不可用（不在纳管面 = 无席位可改）
			const cfg = loadUnmanagedConfig();
			if (cfg.excluded.has(windowId)) {
				notifyQuiet(ctx, `Error: window ${windowId} is excluded from management (/detach) — re-adopt with /attach ${windowId} before setting its seat.`, "error");
				return;
			}
			if (!action) {
				notifyQuiet(ctx, seatLine(record), "info");
				return;
			}
			if (action !== "pm" && action !== "worker" && action !== "clear") {
				notifyQuiet(ctx, `Error: /seat takes pm | worker | clear (got "${action}"). Usage: /seat <windowId> pm|worker|clear`, "error");
				return;
			}
			// 本席不可自改席（改自家席位是自我拔插，避免自指翻转；用 /tabs 切过去后由对方席面管）
			const selfId = await tmux.currentWindowId();
			if (selfId && selfId === windowId) {
				notifyQuiet(ctx, "Error: cannot change this session's own seat (/seat targets other tabs only).", "error");
				return;
			}
			// 同项目唯一 pm 落点保护：把目标钉成 pm 时，若该项目已有另一活 pm（显式/钉座），
			// 提示而不硬拒（显式席是用户意志，last-write-wins；但事前可见）。
			if (action === "pm") {
				const others = tabs.filter(
					(t) => t.windowId !== windowId && t.project.replace(/\/+$/, "") === record.project.replace(/\/+$/, "") && resolveSeat(t, readText).seat === "pm" && !t.releasedAt,
				);
				if (others.length > 0) {
					notifyQuiet(
						ctx,
						`note: project ${record.project} already has live PM-seat tab(s): ${others.map((t) => `${t.label} (${t.windowId})`).join(", ")} — one project holds one PM seat; consider /seat ${others[0]!.windowId} clear first.`,
						"warning",
					);
				}
			}
			const patch = seatSetPatch(action);
			const next = registry.patch(windowId, patch);
			if (!next) {
				notifyQuiet(ctx, `Error: window ${windowId} vanished between listing and patching — try again.`, "error");
				return;
			}
			const before = resolveSeat(record, readText);
			emitEvent({
				type: "system",
				subtype: "seat-set",
				tab: record.label,
				...(record.project ? { project: record.project } : {}),
				...(record.sessionId ? { sessionId: record.sessionId } : {}),
				windowId,
				action,
				from: { seat: before.seat, source: before.source },
				to: resolveSeat(next, readText),
				by: "user:/seat",
			});
			notifyQuiet(
				ctx,
				`seat ${action === "clear" ? "cleared" : `set to ${action}`} for ${record.label} (${windowId}): ${before.seat}（${before.source}） → ${resolveSeat(next, readText).seat}（${resolveSeat(next, readText).source}）. History: system(seat-set) events, last-write-wins.`,
				"info",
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
				const lines = [
					...(self ? [`${self.windowId}  ${self.name}  ${self.currentPath}  (this window)`] : []),
					...tabs.map((t) => `${t.windowId}  ${t.label}  ${t.project}  (${sourceLabel(t)})`),
					...unmanaged.map((w) => `${w.windowId}  ${w.name}  ${w.currentPath}  (excluded)`),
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
						`detached ${tab.label} — out of the board and the tools, process untouched; /attach ${tab.windowId} re-adopts it.`,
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
				const managed = tabs.map((t) => `${t.windowId} ${t.label} (${sourceLabel(t)})`);
				notifyQuiet(
					ctx,
					[
						managed.length ? `Managed (已纳管，无需 attach): ${managed.join(";  ")}` : "No managed windows.",
						attachable.length
							? `Candidates (excluded or not yet adopted): ${attachable
									.map((w) => `${w.windowId} ${w.name} (${w.currentPath})`)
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
					`${decision.record.label} (${windowId}) is already managed (来源=${sourceLabel(decision.record)}); no /attach needed. ` +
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
				`${adopted ? "re-adopted" : "adopted"} ${record.label} (${windowId}, session ${sessionId.slice(0, 8)}) — ` +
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
