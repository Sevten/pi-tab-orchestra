/**
 * tools/board — 看板与历史读取面工具注册（自 index.ts 巨石拆出，2026-11-14 重构单）。
 *
 * - list_tabs：活窗清单（含 unmanaged 手动窗提示）；
 * - tab_history：tab 会话史只读回放（tmux 路径 + 文件回退路径），
 *   拉取即销读（emitReadEvents，未读层机械消费）；
 * - tab_board：确定性生命周期看板（与 /tab-board、活卡同一取数管线）。
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Type } from "typebox";
import { debugLogger } from "../core/debug.ts";
import { textResult } from "../core/ui-util.ts";
import { LIST_TABS_DESCRIPTION } from "../dispatch/templates.ts";
import { insideTmux, unmanagedPiWindows } from "../infra/tabs.ts";
import { loadUnmanagedConfig } from "../infra/adopt-auto.ts";
import { sourceLabel } from "../infra/manage-scope.ts";
import {openRegistry} from "../domain/registry.ts";
import { isTabIdRef, resolveTabIdRow, tabTerminatedError } from "../domain/tab-id.ts";
import {resolveSeat} from "../domain/seat.ts";
import { filterBoardRowsByScope, prepareBoard } from "../domain/scope.ts";
import { resolveStewardRef } from "../core/breadcrumbs.ts";
import { dispatchedForm, resolveCallerIdentity, selfTabRecordBySession } from "../core/self-tab.ts";
import { renderHistory, readSessionReading, type HistoryView } from "../domain/session-reader.ts";
import { resolveHistoryTarget } from "../domain/history-resolve.ts";
import { checkHistoryLineage, type LineageEvent } from "../domain/history-lineage.ts";
import { readEvents, resolveEventsRoot, UNKNOWN_PROJECT_SLUG, DEGRADED_DIR_NAME } from "../core/events.ts";
import { collectRecords, currentSnapshots, assembleBoardWithTmux, anchorWakeBaseline, lastCallerSid } from "../board/board.ts";
import { annotateSnapshotRunning } from "../domain/reconcile-core.ts";
import { applyBoardFilter, validateBoardFilter, zeroHitNote } from "../domain/board-filter.ts";
import { loadMergedDeliveryLedger, applyEventOverlay, resolveStateRoot } from "../domain/dispositions.ts";
import { emitEvent, projectForTab, readEmitFailures } from "../core/events.ts";
import { deliveryReconcileLine, reconcileDeliveryEvents, reconcileLedgerSentinel } from "../delivery/delivery-reconcile.ts";
import { readProjection, projectionRowFor, tabLevelReadNeeded, selfDeliverSessionIds } from "../domain/projection.ts";
import { collectTaskbooks, renderTaskbookList, renderTaskbookFull, matchTaskbookId, taskbookReminderLine, fallbackTaskbookFromSession, latestDeliverInfo } from "../domain/taskbook.ts";
import { presentedAnomaly, resolveRecentWindowMs, resolveFullLimit, boundHistoryRows, detailPendingDeliveries, BOARD_FULL_LIMIT_DEFAULT, BOARD_FULL_LIMIT_CAP } from "../domain/board/board-render.ts";
import type { AnomalyWindowContext } from "../domain/board/board-render.ts";
import { reconcileLedgersFireAndForget } from "../board/reconcile.ts";
import { tmuxUnavailableMessage, type ExtensionState } from "../context.ts";

export function registerBoardTools(pi: ExtensionAPI, s: ExtensionState): void {
	// 销读（未读层）：拉取工具实际返回了投递内容才发 read 事件——summary 只销
	// 最新一条、full/messages 全销；tab_ledger --detail 同 tab 级全销。零 LLM。
	const emitReadEvents = (label: string, view: "summary" | "full"): void => {
		try {
			const proj = readProjection();
			if (proj.degraded) return;
			const t = projectionRowFor(proj, { label });
			if (!t) return;
			const sid = t.sessionId;
			const unread = [...t.unacked.values()].filter((u) => !(t.readDeliveryIds?.has(u.id)));
			// tab 级查看标记（审计必修 3 + 复审：无变化不写）：只有确实有「非投递类未读」
			// 需要销（异常未读/退场未读）或存在未读投递时才发；无 deliveryId 的 read 推进
			// lastReadAt，清异常/退场未读。已全部看过 → 零写入（不刷无意义事件）。
			// 无未读内容 → 零写入（复审附带：不刷无意义 read 事件）
			const presentedAtByLabel = new Map<string, string>();
			for (const fp of presentedAnomaly.keys()) {
				const labelOf = fp.slice(fp.lastIndexOf(":") + 1);
				const at = presentedAnomaly.get(fp);
				if (at) presentedAtByLabel.set(labelOf, at);
			}
			const projSlug = projectForTab(label);
			// 单 6：台账独有待处置（事件侧缺失的旧写侧产物）不在投影 unacked 里，但看板按
			// 「宁可多显」把它们算成未读。它们只能靠 **tab 级** read 销——判据 = 该记录
			// settledAt 晚于最近一次 tab 级查看。否则又是一条拉取也销不掉的幽灵未读。
			let ledgerOnlyUnreadAt: string | undefined;
			try {
				const led = loadMergedDeliveryLedger(s.mySessionId || "unknown", resolveStateRoot());
				applyEventOverlay(led, proj);
				for (const r of Object.values(led.deliveries)) {
					if (r.tab !== label || r.voided || r.disposition !== "待处置") continue;
					if (t.unacked.has(r.id)) continue; // 投影已覆盖：走逐 id 精确销读
					if (!ledgerOnlyUnreadAt || r.settledAt > ledgerOnlyUnreadAt) ledgerOnlyUnreadAt = r.settledAt;
				}
			} catch {
				/* 台账不可读：只走投影判据 */
			}
			const ledgerOnlyUnread = Boolean(
				ledgerOnlyUnreadAt && (!t.lastReadAt || ledgerOnlyUnreadAt > t.lastReadAt),
			);
			if (tabLevelReadNeeded(t, presentedAtByLabel) || ledgerOnlyUnread) {
				emitEvent({ type: "read", tab: label, ...(sid ? { sessionId: sid } : {}), ...(projSlug ? { project: projSlug } : {}), by: "origin" }, {});
			}
			if (unread.length === 0) return;
			const sorted = [...unread].sort((a, b) => (a.settledAt < b.settledAt ? -1 : 1));
			const ids = view === "summary" ? [sorted[sorted.length - 1]!.id] : sorted.map((u) => u.id);
			for (const id of ids) {
				emitEvent({ type: "read", tab: label, ...(sid ? { sessionId: sid } : {}), ...(projSlug ? { project: projSlug } : {}), deliveryId: id, by: "origin" }, {});
			}
		} catch {
			/* 销读失败不致命：未读保持，下次拉取再销 */
		}
	};

	pi.registerTool({
		name: "list_tabs",
		label: "List background tabs",
		description: LIST_TABS_DESCRIPTION,
		parameters: Type.Object({}),
		async execute() {
			if (!insideTmux()) {
				return textResult(`Error: ${tmuxUnavailableMessage()}`);
			}
			const alive = await s.tmux.listWindows();
			const tabs = openRegistry().reconcile(alive);
			const cfg = loadUnmanagedConfig();
			const selfId = await s.tmux.currentWindowId();
			// 默认全纳管（补录四十七）：pi 窗口自动进 registry（来源「自动」），
			// 只剩用户显式排除的窗留在 unmanaged 区（旧只读形态，/attach 可重新纳管）。
			const unmanaged = unmanagedPiWindows(alive, tabs.map((t) => t.windowId), selfId, cfg.excluded);
			if (tabs.length === 0 && unmanaged.length === 0) {
				return textResult("No live tabs.");
			}
			const lines = tabs.map((t) => ({
				// tab-id 单：T 号展示（@N 只保留在 windowId 字段作内部寻址）；老行无号
				//（惰性待发）→ tabId 如实缺省（下拍补号）。
				...(typeof t.tabId === "string" ? { tabId: t.tabId } : {}),
				windowId: t.windowId,
				label: t.label,
				project: t.project,
				sessionFile: t.sessionFile,
				manual: Boolean(t.manual),
				reportContract: Boolean(t.originSessionId),
				source: sourceLabel(t),
				createdAt: t.createdAt,
			}));
			const unmanagedNote = unmanaged.length
				? `\n(+${unmanaged.length} excluded pi window(s) (user /detach or PI_PPS_UNMANAGED_WINDOWS): ${unmanaged.map((w) => `${w.windowId} ${w.name}`).join(", ")} — not managed, not on the board; /attach <windowId> re-adopts one)`
				: "";
			return textResult(
				(lines.length ? JSON.stringify(lines, null, 2) : "No managed tabs.") + unmanagedNote,
			);
		},
	});

	pi.registerTool({
		name: "tab_history",
		label: "Tab history replay",
		description:
			"Read a managed tab's session history from its append-only session file (pull-only, zero " +
			"cooperation needed). Works even when tmux/the tab's ctl socket is unreachable (pi-web " +
			"continuation, non-tmux origin) or the tab already exited: pass label or sessionId and the " +
			"session file is located read-only on disk; windowId works as before when tmux is up. " +
			"Identify the tab by ONE of windowId (tmux window id, from tab_board), sessionId " +
			"(from list_sessions), or label (exact or prefix; exited tabs resolved via the event log). " +
			"A turn = one user message plus everything until the next user message " +
			"(the injected kickoff/steer counts as a turn start). Views: 'summary' (last assistant reply — " +
			"also how you pull an exited tab's final report), " +
			"'messages' (user/assistant dialogue), 'full' (also tool calls and results), 'tree' (list all " +
			"/tree branches with turn counts and last-message snippets), 'raw' (per-entry JSONL view: " +
			"type/id/timestamp + key fields per line — compaction shows summary/tokensBefore/firstKeptEntryId/details, " +
			"custom shows customType/data; for compaction/event debugging; assistant lines include declared " +
			"toolCall names + timeout so long calls are distinguishable from hangs). All timestamps are " +
			"rendered in the local timezone (HH:MM:SS+H). Content search: pass 'q' with " +
			"summary/messages/full/raw to keep only turns (raw: entries) mentioning it (e.g. q='Error' to locate a failure). " +
			"Range via fromTurn/toTurn (inclusive, 1-based, machine coordinates from the result header — " +
			"the header always reports totalRounds and the incremental cursor: next fromTurn + branchLeaf; " +
			"copy those, don't guess numbers). tail keeps the newest N of the selection (default 20; " +
			"summary/messages/full count turns, raw counts entries). " +
			"Default branch = active path; branchLeaf selects another branch from the tree view (short unique prefixes OK).",
		parameters: Type.Object({
			windowId: Type.Optional(Type.String({ description: "tmux window id of the tab (from tab_board). Requires tmux; for tmux-less origins or exited tabs use label or sessionId." })),
			label: Type.Optional(Type.String({ description: "Tab label, exact or prefix (from tab_board). Resolves via registry, then the event log — works for exited/closed tabs. A prefix matching several tabs is an explicit error." })),
			sessionId: Type.Optional(Type.String({ description: "Session id of the tab (from list_sessions or tab_history footer). Locates the session file read-only." })),
			view: Type.Optional(
				Type.String({ description: '"summary" | "messages" | "full" | "tree" | "raw" | "taskbook". Default "summary". taskbook = dispatch task books for this tab (no id = list all; id = full text of one).', }),
			),
			taskbookId: Type.Optional(
				Type.String({ description: 'With view="taskbook": specific downlink id (exact or unique prefix). Omit = list all task books.' }),
			),
			fromTurn: Type.Optional(Type.Number({ description: "First turn to include (inclusive, 1-based)." })),
			toTurn: Type.Optional(Type.Number({ description: "Last turn to include (inclusive)." })),
			tail: Type.Optional(Type.Number({ description: "Keep only the newest N of the selection (default 20). Semantics by view: summary/messages/full = number of TURNS; raw = number of ENTRIES." })),
			branchLeaf: Type.Optional(
				Type.String({ description: "Entry id of a branch leaf (from tree view) to replay that branch. Prefix tolerance: first 8+ chars suffice — uniquely-matched leaf ids are auto-completed." }),
			),
			entryId: Type.Optional(
				Type.String({ description: "Entry id of a branch leaf (from tree view) to replay that branch." }),
			),
			q: Type.Optional(
				Type.String({
					description: "Content filter for summary/messages/full/raw: keep only turns (raw: entries) mentioning this text (case-insensitive).",
				}),
			),
			from: Type.Optional(
				Type.String({
					description: 'Author filter for messages/full: "user" keeps only turns containing a direct user reply (messages prefixed "[reply from user …]"), paired with the tab reply that follows.',
				}),
			),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			const callerSessionId = ctx.sessionManager.getSessionId();
			// tab-id 单：T 号寻的前置解析（终止报错；@N 别名透传旧路）。label/sessionId
			// 寻址不受影响（原样走旧路）。
			if (params.windowId && isTabIdRef(params.windowId)) {
				const tabs = openRegistry().load();
				const res = resolveTabIdRow(tabs as never[], params.windowId.trim());
				if (!res) return textResult(tabTerminatedError(params.windowId.trim()));
				// 行命中：转为其现行 windowId 继续（活窗性由下方旧路径如实校验——窗已
				// 不在则旧路径报 unknown or gone，不猜）。
				params.windowId = res.windowId;
			}
			const lineageDeny = (display: string, reason: string) =>
				textResult(`Error: ${reason}`);
			// 血缘门禁（2026-11-20 拍板）：深度内容读取限本席血缘；台账级（tab_board/
			// tab_ledger/list_sessions）不受限。逃生口 PI_PPS_CONVOCATION_GUARD=off。
			const lineageCheck = (): { display: string; deny?: string } => {
				try {
					const rows = openRegistry().load();
					// 事件血缘读点：stateRoot/events/<slug>/events.jsonl 全 slug 合并（读，不加锁、不写）。
					const events: LineageEvent[] = [];
					const stateRoot = process.env["PI_TAB_ORCHESTRA_STATE_ROOT"]?.trim() || undefined;
					const eventsDir = join(resolveEventsRoot(undefined, stateRoot), "..");
					if (existsSync(eventsDir)) {
						for (const d of readdirSync(eventsDir, { withFileTypes: true })) {
							if (!d.isDirectory() || d.name === DEGRADED_DIR_NAME || d.name === UNKNOWN_PROJECT_SLUG) continue;
							try {
								events.push(...(readEvents(join(eventsDir, d.name)) as LineageEvent[]));
							} catch { /* 单 slug 损坏跳过 */ }
						}
					}
					const verdict = checkHistoryLineage(
						{ ...(params.windowId ? { windowId: params.windowId } : {}), ...(params.label ? { label: params.label } : {}), ...(params.sessionId ? { sessionId: params.sessionId } : {}) },
						{ callerSessionId, registryRows: rows, events },
					);
					if (!verdict.ok) {
						const display = params.label ?? params.sessionId ?? params.windowId ?? "target";
						return { display, deny: verdict.reason };
					}
				} catch { /* 门禁读点异常：保守不拦（护栏是教学性反馈，非安全边界） */ }
				return { display: params.label ?? params.sessionId ?? params.windowId ?? "target" };
			};
			const readAndRender = (sessionFile: string, display: string, resolvedSessionId?: string) => {
				// view=taskbook（派遣上下文回带单③）：不带参 = 列出全部任务书；带 id = 单封全文。
				if (params.view === "taskbook") {
					const sid = resolvedSessionId;
					if (!sid) {
						return textResult(`Error: view=taskbook needs the tab's sessionId（无 sessionId 无法寻址任务书；用 label/windowId 定位或 list_sessions 取 id）`);
					}
					const entries = collectTaskbooks(resolveStateRoot(), sid);
					if (entries.length === 0) {
						// 兑底 = 工人 session 首条消息（事件流缺失时降级重建，只一条）
						const fb = fallbackTaskbookFromSession(sessionFile);
						if (fb) {
							return textResult(params.taskbookId ? `Error: 事件流无 downlink，兑底不可按 id 取件。${fb.summary}` : renderTaskbookList([fb], sid));
						}
						return textResult(renderTaskbookList([], sid));
					}
					if (params.taskbookId) {
						const m = matchTaskbookId(entries, params.taskbookId);
						return textResult("error" in m ? `Error: ${m.error}` : renderTaskbookFull(m.entry));
					}
					return textResult(renderTaskbookList(entries, sid));
				}
				const view: HistoryView =
					params.view === "messages" || params.view === "full" || params.view === "tree" || params.view === "raw"
						? params.view
						: "summary";
				if (params.q && view !== "messages" && view !== "full" && view !== "raw" && view !== "summary") {
					return textResult('Error: "q" content filter only applies to view "summary", "messages", "full" or "raw".');
				}
				if (params.from && params.from !== "user") {
					return textResult('Error: "from" only accepts "user" (direct user\u2194tab replies).');
				}
				if (params.from && view !== "messages" && view !== "full") {
					return textResult('Error: "from" filter only applies to view "messages" or "full".');
				}
				try {
					const reading = readSessionReading(sessionFile, params.branchLeaf);
					const tail = params.tail ?? (view === "summary" || view === "tree" ? undefined : 20);
					const out = renderHistory(reading, {
						view,
						...(params.fromTurn != null ? { fromTurn: params.fromTurn } : {}),
						...(params.toTurn != null ? { toTurn: params.toTurn } : {}),
						...(params.entryId ? { entryId: params.entryId } : {}),
						...(tail != null ? { tail } : {}),
						...(params.q ? { q: params.q } : {}),
						...(params.from === "user" ? { from: "user" as const } : {}),
					});
					// 未读层销读：summary 拉取只销最新一条，full/messages 全销（机械，零 LLM）
					// 未读层销读：summary 拉取只销最新一条，full/messages 全销（机械，零 LLM）
				emitReadEvents(display, view === "summary" ? "summary" : "full");
				// ④回执头提醒行（派遣上下文回带单）：summary 取回执正文时机械前置。
				if (view === "summary" && resolvedSessionId) {
					const info = latestDeliverInfo(resolveStateRoot(), resolvedSessionId);
					if (info) {
						const entries = collectTaskbooks(resolveStateRoot(), resolvedSessionId);
						const reminder = taskbookReminderLine(info, (id) => entries.find((e) => e.id === id));
						return textResult(`${reminder}\n${out.text}`);
					}
				}
				return textResult(out.text);
				} catch (err) {
					return textResult(
						`Error reading session file for tab ${display}: ${err instanceof Error ? err.message : String(err)}`,
					);
				}
			};
			if (params.windowId && insideTmux()) {
				// 血缘门禁（2026-11-20 拍板）：先判后读，两路径共守
				const lin = lineageCheck();
				if (lin.deny) return lineageDeny(lin.display, lin.deny);
				// 补录二十二④不回归：原 tmux 路径（权威名单 + registry 对账）原样保留。
				const registry = openRegistry();
				const alive = await s.tmux.listWindows();
				const tabs = registry.reconcile(alive);
				const tab = tabs.find((t) => t.windowId === params.windowId);
				if (!tab) {
					return textResult(
						`Error: window ${params.windowId} is not a managed tab (unknown or gone). ` +
							"tab_history reads managed tabs' session files; unmanaged windows have no session record here.",
					);
				}
				if (!tab.sessionFile) {
					// 自动认领行（补录四十七）：认领时拿不到会话文件是常态（目标进程 env 不可读）。
					// 有 sessionId 就走磁盘定位；都没有就**如实降级**说明，不伪造会话。
					if (tab.sessionId) {
						const byId = resolveHistoryTarget(
							{ sessionId: tab.sessionId },
							{ registryTabs: openRegistry().load() },
						);
						if (!("error" in byId)) return readAndRender(byId.sessionFile, tab.label ?? tab.windowId, tab.sessionId);
					}
					return textResult(
						`Error: tab ${tab.label ?? tab.windowId} has no session file recorded` +
							(sourceLabel(tab) === "自动"
								? " (auto-adopted while its session could not be identified — honest degradation, no session was guessed)."
								: "."),
					);
				}
				return readAndRender(tab.sessionFile, tab.label ?? tab.windowId, tab.sessionId);
			}
			// 补录二十二①③：文件回退路径——tmux 不可达，或按 label/sessionId 定位
			// （含已自退/已回执 tab：registry 已被 reconcile 清掉时走事件日志）。只读，不写目标会话。
			const lin = lineageCheck();
			if (lin.deny) return lineageDeny(lin.display, lin.deny);
			const resolved = resolveHistoryTarget(
				{ windowId: params.windowId, label: params.label, sessionId: params.sessionId },
				{ registryTabs: openRegistry().load() },
			);
			if ("error" in resolved) {
				const tmuxNote = insideTmux() ? "" : " (tmux unavailable — resolved read-only from disk instead)";
				return textResult(`Error: ${resolved.error}${tmuxNote}`);
			}
			return readAndRender(
				resolved.sessionFile,
				resolved.label ?? resolved.sessionId ?? params.windowId ?? resolved.sessionFile,
				resolved.sessionId,
			);
		},
	});

	pi.registerTool({
		name: "tab_board",
		label: "Tab lifecycle board (read-only)",
			description:
			"Read-only view of the deterministic tab lifecycle board — the same single source and renderer as /tab-board and the live board card. " +
			"Each line = one tab: label (project) · phase (running/reported/exited/closed) · turns · age · ctx%, plus " +
			"report outcome, changes and open items where present, and counts written in plain Chinese: 待处置 N (deliveries the tab handed " +
			"back that you have not yet accepted; ⚑ = pending questions among them), 未读 N (you have not looked), ⚠异常 (needs checking). " +
			"A header legend explains the markers. 出 N (origin→tab unforeseen downlinks) appears only with full=true. " +
			"Default shows running tabs plus tabs with open debts plus unread rows, then a single counter line for settled history; " +
			"full=true unfolds full history (no collapse) — bounded: default limit 100 settled rows, newest first, cap 500 (over cap errors; " +
			"use label/status/q/debt filters or grep events.jsonl for full archaeology); since=<ISO date> narrows settled rows and stacks with limit; " +
			"all=true is a deprecated alias of full; " +
			"detail=true prints each tab's full Outcome/Changes/Open items untruncated (same bounded fold as full) — 待处置明细已降级为纯考古：逐条明细只留计数行，验收清单走 debtIds=true; " +
			"debt=true filters to tabs with " +
			"待处置/有欠账/需追问 deliveries (§6 disposition ledger, 补录十七). " +
			"debtIds=true = 验收工作台（tab-board-debtids 单）：纯清单输出，每行 `deliveryId | kind | 主题行`，可直接喂 tab_ack；不输出行区/历史折叠/回执三字段/任务书指针/本席行。与 label 组合定位目标 tab（也兼容 status/q 过滤），与 kind 组合只列该 kind（如 kind=提问 → 只列待我回答的）。debtIds 隐含 detail=false、full=false（互斥时 debtIds 优先）。机器可解析：每行第一段即 deliveryId。Zero-LLM; never disturbs a tab.",
		parameters: Type.Object({
			full: Type.Optional(Type.Boolean({ description: "Full history: unfold settled historical tabs (bounded: default limit 100, cap 500, newest first). The one history switch." })),
			all: Type.Optional(Type.Boolean({ description: "(deprecated alias of full — use full=true) Full history: do not collapse settled tabs into a counter line." })),
			limit: Type.Optional(Type.Number({ description: "Full mode: max settled history rows (default 100, cap 500; over cap errors). Live/debt rows always shown." })),
			since: Type.Optional(Type.String({ description: "Full mode: only settled rows with recency >= this ISO date; stacks with limit." })),
			detail: Type.Optional(Type.Boolean({ description: "Per-tab full report fields (Outcome/Changes/Open items) on continuation lines; 待处置 list shown in full with ⚑ questions pinned first." })),
			kind: Type.Optional(Type.String({ description: 'With detail=true: filter the 待处置 list by delivery kind (e.g. "结论" | "提问"); shows shown/total and lists the remainder count.' })),
			debt: Type.Optional(Type.Boolean({ description: "Only tabs with 待处置/有欠账/需追问 deliveries (§6 处置台账)." })),
			debtIds: Type.Optional(Type.Boolean({ description: "验收工作台纯清单：每行 `deliveryId | kind | 主题行(≤60字)`，首段即 deliveryId 可直接喂 tab_ack。不输出行区/历史折叠/回执三字段/任务书指针/本席行；与 label/status/q/kind 过滤组合。隐含 detail=false、full=false（互斥时 debtIds 优先）。" })),
			label: Type.Optional(Type.String({ description: 'Filter by tab label prefix (e.g. "api-" matches api-1a2b3c4d). Empty result says so explicitly.' })),
			status: Type.Optional(Type.String({ description: 'Filter by board five-state: "在跑" | "已结束" | "待答" | "异常" | "挂账".' })),
			q: Type.Optional(Type.String({ description: "Fuzzy filter over label/project/outcome/changes/open items/note/last action (case-insensitive substring)." })),
			scope: Type.Optional(Type.String({ description: '"global" = PM seat opts in to the full cross-project board (default: own project lineage). steward seats are always global; plain tabs unaffected. env PI_PPS_BOARD_SCOPE=global is the persistent equivalent.' })),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			try {
				const sid = ctx.sessionManager.getSessionId();
				// 台账对账 GC（补录十七，触发①看板渲染）：fire-and-forget，不阻塞渲染
				reconcileLedgersFireAndForget(debugLogger("[pi-tab-orchestra reconcile]"));
				const entries = ctx.sessionManager.getEntries();
				// 归属判定上下文现势化（补录十九）：tmux 不可用时降级保守（数据面取数；
				// 装配体自身的 tmux 现刷由 assembleBoardWithTmux 承担）
				const ownership = await (await import("../board/board.ts")).refreshOwnershipContext();
				// board-ledger-unify 单①：caller 身份单一 resolver（两链同参）——工具链以 ctx id
				// 为真值传入，lastSessionId 由 board.ts 模块态注入（lastCallerSid 桥接，两链同序）。
				const caller = resolveCallerIdentity(sid, ...(lastCallerSid() ? [{ lastSessionId: lastCallerSid()! }] : []));
				const selfExclude = caller.selfExclude;
				// 与 /tab-board、活卡同一取数管线；投影读唯一调用点随取数下发（单②），
				// 下游对账/清单复用，不再另起 readProjection。
				const { records, ownership: summary, unlocatableDeliveries, projection: collectedProj } = collectRecords(entries, caller.sid, ownership, {
					excludeDeliverSessionIds: selfExclude,
					...(caller.selfOrigin ? { selfOrigin: caller.selfOrigin } : {}),
					selfProject: process.cwd(),
				});
				// 视角统一（2026-11-23 追加拍板 #6）：调用者席位判定复用 caller 侧同款管线——
				// registry 行按会话 id/sessionFile 匹配（resolveBoardScope 内 sessionHomeProject
				// 同款）。席位模型坍缩·阶段一：单字段 seat 现势，无启发式补判。
				// 看板作用域分档 → 单一装配出口（2026-11-23 三修③ + 视角统一 #6）：
				// prepareBoard 同源组装（席位模型坍缩·阶段一：启发式补判退役，
				// registry 单字段 seat 即现势）。
				const prepared = prepareBoard(records, {
					tabMarkerPresent: dispatchedForm(caller.self),
					stewardRef: resolveStewardRef(entries as never),
					registryRows: (() => {
						try {
							return openRegistry().load() as never;
						} catch {
							return [];
						}
					})(),
					...(sid ? { callerSessionId: sid } : {}),
					cwd: process.cwd(),
					...(params.scope === "global" ? { globalRequested: true } : {}),
				});
				
				// 自发会话兜底：近窗内有快照但台账无记录的（手工/reopen 的 pi 会话）
				// 也以在跑行呈现——tab_status 的可见性职责由看板口径继承。
				const known = new Set(records.map((r) => r.label));
				const nowMs = Date.now();
				for (const snap of currentSnapshots()) {
					if (known.has(snap.label)) continue;
					const at = Date.parse(snap.lastEventAt ?? "");
					if (!Number.isFinite(at) || nowMs - at > resolveRecentWindowMs(process.env)) continue;
					records.push({
						label: snap.label,
						project: snap.project,
						status: "running",
						lastAt: snap.lastEventAt ?? "",
						live: {
							phase: snap.phase,
							...(typeof snap.turns === "number" ? { turns: snap.turns } : {}),
							...(snap.startedAt ? { startedAt: snap.startedAt } : {}),
							...(snap.ctxPercent != null ? { ctxPercent: snap.ctxPercent } : {}),
							...(snap.lastAction ? { lastAction: snap.lastAction } : {}),
							...(snap.model ? { model: snap.model } : {}),
							...(snap.errStreak ? { errStreak: snap.errStreak } : {}),
							...(snap.lastError ? { lastError: snap.lastError } : {}),
						},
					});
				}
				// 自发会话兼快照行（补录十九）：与主管线同口径的归属判定
				const snapOrigin = new Set(currentSnapshots().map((sh) => sh.label).filter((l) => !known.has(l)));
				const annotated = annotateSnapshotRunning(records, snapOrigin, ownership);
				// 补录二十二②：行级筛选（label 前缀 / 五态 / q 模糊），AND 组合；
				// 零命中一句明示。默认无参 = 现状不过滤。渲染核心不动（@114 域）。
				const f = { label: params.label, status: params.status, q: params.q };
				const filterErr = validateBoardFilter(f);
				if (filterErr) return textResult(`Error: ${filterErr}`);
				// 补录四十一·追加：status=异常 同样过窗口持有前提（陈旧快照 errStreak 不外溢）。
				// 与看板 ⚠ 标记同源判据；tmux 不可用（ownership.available=false）→ 无上下文 →
				// 保守全认（行为同旧版）。
				const anomalyWindows: AnomalyWindowContext | undefined = ownership.available
					? {
							windowIdByLabel: ownership.windowIdByLabel,
							aliveWindowIds: ownership.aliveWindowIds,
							...(ownership.legacy ? { legacy: ownership.legacy } : {}),
						}
					: undefined;
				const filtered = applyBoardFilter(annotated.records, f, { anomalyWindows });
				if (filtered.active && filtered.rows.length === 0) {
					return textResult(zeroHitNote(f, filtered.total));
				}
				const full = params.full === true || params.all === true; // all = 废弃别名（等价 full）
				const detail = params.detail === true;
				// 补录三十一：full/detail 展开受 limit（默认 100 封顶 500，超限报错）+ since 约束；
				// 默认视图（三区呈现）不动。活窗/欠账行全保留，限量只作用于历史行。
				let boardRows = filtered.rows;
				let historyFold: { shown: number; total: number } | undefined;
				if (full || detail) {
					const lim = resolveFullLimit(params.limit, BOARD_FULL_LIMIT_DEFAULT, BOARD_FULL_LIMIT_CAP);
					const b = boundHistoryRows(filtered.rows, { limit: lim, ...(params.since ? { since: params.since } : {}) });
					boardRows = b.rows;
					// 历史折叠行数（数据参数）：装配体与注入线同一折叠口径，行数随 full 限量如实传递。
					if (b.shown < b.total) historyFold = { shown: b.shown, total: b.total };
				}
				// 作用域取数域过滤（tab_board 数据面预处理）：行筛选/限量/零命中注记——
				// 装配逻辑本身已收进唯一装配体（assembleBoard），这里只准备数据参数。
				const scopeRes = filterBoardRowsByScope(boardRows, {
					scope: prepared.scope,
					...(params.scope === "global" ? { globalRequested: true } : {}),
					...(sid ? { callerSessionId: sid } : {}),
				});
				boardRows = scopeRes.rows;
				// 验收工作台纯清单（tab-board-debtids 单，2026-11-29 用户拍板）：debtIds=true
				// 输出 = 每行 `deliveryId | kind | 主题行`，直接喂 tab_ack。不输出行区/
				// 历史折叠/回执三字段/任务书指针/本席行（本席状态在常规看板永远可得）。
				// detail/full 隐含关闭（互斥时 debtIds 优先）；kind 过滤同口径（提问置顶无意义化
				// 为顺序过滤）。本席行剔除：label 查询语义 =「看 X 的账」。
				if (params.debtIds === true) {
					const rows: { id: string; kind: string; summary?: string }[] = [];
					for (const r of boardRows) {
						for (const d of detailPendingDeliveries(r, params.kind ? { kind: params.kind } : undefined).rows) {
							rows.push({ id: d.id, kind: d.kind, ...(d.summary ? { summary: d.summary } : {}) });
						}
					}
					if (rows.length === 0) return textResult(zeroHitNote(f, filtered.total) + `（debtIds 清单为空：待处置 0 笔${params.kind ? `（kind=${params.kind} 过滤后）` : ""}）`);
					anchorWakeBaseline();
					return textResult(rows.map((d) => `${d.id} | ${d.kind} | ${(d.summary ?? "").slice(0, 60)}`).join("\n"));
				}
				// 单一装配出口（2026-11-25 双视角归一单·方案 C）：tab_board 与注入线同一
				// 装配体（assembleBoard）；本路径差异仅为数据面——行筛选/限量后的行集与
				// 历史折叠行数经数据参数传入，装配逻辑无法分叉。
				const { text } = await assembleBoardWithTmux(entries, caller.sid, {
					excludeDeliverSessionIds: selfExclude,
					...(full || detail ? { allHistory: true } : {}),
					...(detail ? { detail: true } : {}),
					...(params.kind ? { detailKind: params.kind } : {}),
					...(params.debt === true ? { debtOnly: true } : {}),
					// 本席行退出 label 查询输出（tab-board-debtids 单 ②）：label 过滤命中时置位。
					...(params.label ? { labelFiltered: true } : {}),
					...(params.scope === "global" ? { scopeGlobal: true } : {}),
					rowsOverride: boardRows,
					snapshotRowsOverride: annotated.records.filter((r) => !known.has(r.label) && snapOrigin.has(r.label)),
					...(historyFold ? { historyFold } : {}),
				});
				// 锚点②（2026-11-26 唤醒触发面收紧单）：tab_board 工具渲染成功 = 管家看到了
				// 本次看板 → 取当前指纹推进基线，销掉既有变化的唤醒义务。/tab-board 命令路径
				//（board.ts 命令区，走 notifyQuiet 只进 TUI 画面）明确不锚定——用户查看不替
				// 管家销唤醒义务（人机各看各的，互不污染）。
				anchorWakeBaseline();
				// 单 1 必修 3：账实对账（账本有投递、事件里没有）——缺口计数直接随
				// 看板回报，不漏在日志里；无缺口不刷行。
				const reconcile = reconcileDeliveryEvents({ stateRoot: resolveStateRoot() });
				const reconcileLine = deliveryReconcileLine(reconcile);
				// 计数一路化单③：哨兵（投影↔台账互核）必留——缺口必报警（reconcile 事件
				// + watchdog 反馈记录），一致零留痕；互核未做完（skipped）如实呈现。
				const sentinel = reconcileLedgerSentinel({ stateRoot: resolveStateRoot() });
				const sentinelLine = sentinel.gaps.length > 0
					? `台账↔投影哨兵：${sentinel.gaps.length} 笔缺口（${[...new Set(sentinel.gaps.map((g) => g.direction))].join("/")}；本轮报警 ${sentinel.alerted}）——已落 reconcile 事件+watchdog 反馈记录`
					: sentinel.skipped
						? `台账↔投影哨兵未完成：${sentinel.skipped}`
						: undefined;
				const emitFails = readEmitFailures(resolveStateRoot(), 3).filter((x) => x.eventType === "deliver" || x.eventType === "system");
				const failLine = emitFails.length > 0
					? `事件写入失败（最近 ${emitFails.length} 条）：${emitFails[emitFails.length - 1]!.at.slice(11, 16)} ${emitFails[emitFails.length - 1]!.eventType}→${emitFails[emitFails.length - 1]!.targetSlug} · ${emitFails[emitFails.length - 1]!.reason}`
					: undefined;
				// 单 6：不可定位投递（无会话归属）——不计未读/不成行/不唤醒，但必须可发现、
				// 可清理；--full/--detail 才列 id，默认只报计数（避免又成一条"看不见的账"）。
				const unloc = unlocatableDeliveries ?? [];
				const unlocLine =
					unloc.length > 0
						? `不可定位投递 ${unloc.length} 笔（无会话归属，不计未读/不唤醒${full || detail ? `：${unloc.slice(0, 5).map((d) => `${d.tab}/${d.id.slice(-8)}`).join(" · ")}` : ""}；可 --void-stale 清理）`
						: undefined;
				// 历史限量注记（数据面）：装配体负责折叠行呈现，此处只保留工具回执的注记行。
				const boundNote = historyFold ? `历史限量：限显 ${historyFold.shown}/${historyFold.total} 单（--full 展开受 limit 约束）；全量考古 grep events.jsonl，定点回放用 tab_history` : undefined;
				const tail = [boundNote, reconcileLine, sentinelLine, failLine, unlocLine].filter(Boolean).join("\n");
				return textResult(tail ? `${text}\n${tail}` : text);
			} catch (err) {
				return textResult(`Error building tab board: ${err instanceof Error ? err.message : String(err)}`);
			}
		},
	});
}
