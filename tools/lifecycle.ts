/**
 * tools/lifecycle — tab 生命周期工具注册（自 index.ts 巨石拆出，2026-11-14 重构单）。
 *
 * - tab_remodel：ctl 直通换活会话模型（补录五）；
 * - tab_handoff / handoffFactsFor / performHandoff / handoffReceipt：
 *   Phase 8 前台切换与交接（§2.6；纯逻辑在 handoff.ts，这里只接线）；
 * - tab_close：分级关窗（graceful /quit → kill 兜底）+ close 事件审计；
 * - tab_reopen：零消息重开持久会话（补录六）；
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import { Type } from "typebox";
import { textResult } from "../core/ui-util.ts";
import {
	TAB_CLOSE_DESCRIPTION,
	TAB_REOPEN_DESCRIPTION,
	TAB_REMODEL_DESCRIPTION,
	TAB_COMPACT_DESCRIPTION,
	TAB_HANDOFF_DESCRIPTION,
	handoffMarker,
	buildHandoffBrief,
	buildReceiptHeader,
} from "../dispatch/templates.ts";
import { listSessions, resolveAdoptTarget } from "../infra/discovery.ts";
import { insideTmux } from "../infra/tabs.ts";
import { physicalKeyOf, rowByPhysicalKey, rowBySessionId } from "../domain/registry.ts";
import { windowIndexOf, windowKeyOf } from "../core/tab-env.ts";
import { callCtl } from "../infra/ctl-socket.ts";
import {
	ctlSocketPath,
	removeSnapshotFile,
	sessionIdFromSessionFile,
} from "../domain/snapshot.ts";
import { backfillSessionNameLines, buildReopenPiArgs, decideReopen, reopenLabel } from "../domain/reopen-core.ts";
import { sessionHeldByLiveProcess } from "../domain/proc-liveness.ts";
import { decideClose, quitTabMechanically, cleanupAfterClose, type CloseDecisionInput } from "../infra/close.ts";
import {
	readHandoff,
	writeHandoff,
	type HandoffFacts,
} from "../infra/handoff.ts";
import { renderHistory, readSessionReading, countActiveStepsFile } from "../domain/session-reader.ts";
import { loadMergedDeliveryLedger, applyEventOverlay, resolveStateRoot } from "../domain/dispositions.ts";
import { readProjection, inheritGoal } from "../domain/projection.ts";
import { anchorWakeBaseline } from "../board/board.ts";
import { projectName } from "../dispatch/dispatch.ts";
import { emitEvent } from "../core/events.ts";
import { notifyQuiet } from "../core/ui-util.ts";
import { makeSpawnVersionDeps, startSpawnVersionCheck } from "../core/spawn-version-check.ts";
import { readMergedLedger } from "../board/board.ts";
import { openRegistry } from "../domain/registry.ts";
import { execGit, parseStatus } from "../domain/evidence.ts";
import { translateWindowIdsInMessage, windowDisplayForm, tabRef } from "../domain/role.ts";
import { resolveTabAddress, type AddressableRow } from "../domain/tab-address.ts";
import { checkHandsOnTarget, deriveActionCaller } from "../domain/convocation-action.ts";
import {
	piSend,
	refreshQuestionStatus,
	resolveManagedSocket,
	factCheckTargetSession,
	identityReceipt,
	tmuxUnavailableMessage,
	unreachableHint,
	type ExtensionState,
} from "../context.ts";

/** ManagedTab：registry.reconcile 产物行。 */
type ManagedTab = ReturnType<ReturnType<typeof import("../domain/registry.ts").openRegistry>["reconcile"]>[number];

/**
 * 交接助手工厂（tab_handoff 工具与 /handoff 命令复用同一份闭包逻辑）：
 * 返回绑定到本会话共享态的 handoffFactsFor / performHandoff / handoffReceipt。
 */
export function makeHandoffHelpers(s: ExtensionState) {
	const { tmux, registry } = s;

/** 交接简报的机械事实：registry 行 + board 台账行 + 最后回复摘要。 */
	const handoffFactsFor = (tab: ManagedTab): HandoffFacts | { error: string } => {
		if (!s.mySessionId) return { error: "session id not captured yet (session not started)" };
		const facts: HandoffFacts = {
			originProject: projectName(process.cwd()),
			label: tab.label,
			project: tab.project,
			...(tab.branch ? { branch: tab.branch } : {}),
		};
		try {
			const rec = readMergedLedger(s.mySessionId).tabs[tab.label];
			if (rec) {
				facts.board = {
					status: rec.status,
					...(rec.outcome ? { outcome: rec.outcome } : {}),
					...(rec.openItems ? { openItems: rec.openItems } : {}),
					...(rec.lastAt ? { lastAt: rec.lastAt } : {}),
				};
		}
		} catch {
			/* 无台账记录：简报照发，骨架自降级 */
		}
		if (tab.sessionFile) {
			try {
				facts.lastReply = renderHistory(readSessionReading(tab.sessionFile), { view: "summary" }).text;
			} catch {
				/* 文件不可读：不带最后回复 */
			}
		}
		return facts;
	};

	/** 交接本体：注入简报（[handoff from dispatcher] 标注）→ 记 sinceStep 检查点 → swap。 */
	const performHandoff = async (
		tab: ManagedTab,
		userNotes?: string,
	): Promise<{ ok: true; message: string } | { ok: false; error: string }> => {
		if (!s.mySessionId) return { ok: false, error: "session id not captured yet (session not started)" };
		const resolved = resolveManagedSocket(
			(await openRegistry().reconcile(await tmux.listWindows())),
			// This process's own target row: physical key via the Layer-1 controlled
			// exit (gate 2 scan 3).
			physicalKeyOf(tab) ?? "",
		);
		if ("error" in resolved) return { ok: false, error: resolved.error ?? "tab not resolvable" };
		const facts = handoffFactsFor(tab);
		if ("error" in facts) return { ok: false, error: facts.error };
		const brief = buildHandoffBrief({ ...facts, ...(userNotes ? { userNotes } : {}) });
		try {
			const resp = await callCtl(ctlSocketPath(resolved.sessionId), {
				type: "steer",
				message: `${handoffMarker(facts.originProject)} ${brief}`,
			});
			if (!resp.success)
				return { ok: false, error: `brief rejected by ${resolved.label}: ${resp.error?.message ?? "unknown"}` };
		} catch (err) {
			return {
				ok: false,
				error: unreachableHint(resolved.label, "handoff") + ` (${err instanceof Error ? err.message : String(err)})`,
			};
		}
		const sinceStep = tab.sessionFile ? countActiveStepsFile(tab.sessionFile) : 0;
		writeHandoff(resolveStateRoot(), s.mySessionId, {
			windowId: physicalKeyOf(tab) ?? "",
			label: tab.label,
			project: tab.project,
			sinceStep,
			at: new Date().toISOString(),
		});
		const selfId = await tmux.currentWindowId();
		if (!selfId) return { ok: false, error: "cannot find the current window for swap (brief was delivered)" };
		// swap by physical key via the Layer-1 controlled exit (gate 2 scan 3)
		const swapped = await tmux.swapTabs(selfId, physicalKeyOf(tab) ?? "");
		return {
			ok: true,
			message: swapped
				? `handed off to ${tab.label}: brief delivered ([handoff from dispatcher] marker), checkpoint saved, slots swapped — you are now facing the tab. Come back with /handoff back.`
				: `brief delivered and checkpoint saved, but tmux swap-window failed — focus the tab manually (/tabs)`,
		};
	};

	/** 切回回执：机械生成，自 sinceStep+1 增量压缩，不依赖 tab 自述。 */
	const handoffReceipt = (
		tabs: ManagedTab[],
	): { ok: true; text: string } | { ok: false; error: string } => {
		const record = readHandoff(resolveStateRoot(), s.mySessionId);
		if (!record) return { ok: false, error: "no open handoff record in this session" };
		if (record.receiptAt) return { ok: false, error: "the last handoff already has its receipt" };
		// Receipt row lookup by the recorded physical key via the Layer-1
		// controlled join exit (gate 2 scan 3).
		// Receipt row lookup by the recorded physical key via the Layer-1
		// controlled join exit (gate 2 scan 3).
		// Identity is sessionId (U4): the handoff record only carries the window
		// key, so the row lookup stays on the action surface (whitelisted).
		const tab = rowByPhysicalKey(tabs, physicalKeyOf(record)) as ManagedTab | undefined;
		if (!tab?.sessionFile)
			return {
					ok: false,
					error: `tab ${tab ? tabRef(tab) : record.label} is no longer a managed tab — its window is gone or unmanaged; read the project's session history directly if needed`,
				};
		let reading;
		try {
			reading = readSessionReading(tab.sessionFile);
		} catch (err) {
			return { ok: false, error: `cannot read ${tab.label}'s session file: ${err instanceof Error ? err.message : String(err)}` };
		}
		const steps = Math.max(0, reading.totalSteps - record.sinceStep);
		const body = renderHistory(reading, { view: "messages", fromStep: record.sinceStep + 1, tail: 20 });
		writeHandoff(resolveStateRoot(), s.mySessionId, { ...record, receiptAt: new Date().toISOString() });
		return {
			ok: true,
			text: `${buildReceiptHeader({ ...record, turns: steps })}\n\n${body.text}`,
		};
	};


	return { handoffFactsFor, performHandoff, handoffReceipt };
}

export function registerLifecycleTools(pi: ExtensionAPI, s: ExtensionState): void {
	const { tmux, registry } = s;
	const { handoffFactsFor, performHandoff, handoffReceipt } = makeHandoffHelpers(s);

		pi.registerTool({
		name: "tab_remodel",
		label: "Switch tab's model at runtime",
		description: TAB_REMODEL_DESCRIPTION,
		parameters: Type.Object({
			tab: Type.String({ description: "Target tab: tab id (T-number), label (exact or unique prefix), or project path — from tab_board. Window/pane ids are retired and refused." }),
			model: Type.String({ description: "Target model: \"id\", \"provider/id\", or \"name:thinking-level\" (resolved by the tab against its own catalog)." }),
		}),
		async execute(_id, params) {
			if (!insideTmux()) return textResult(`Error: ${tmuxUnavailableMessage()}`);
			const tabs = registry.reconcile(await tmux.listWindows());
			// 窗 id 退役单（2026-12-01）：统一寻址层（T 号/label/项目路径；窗 id fail-closed 拒绝）。
			const addr = resolveTabAddress(params.tab, tabs as AddressableRow[]);
			if (!addr.ok) return textResult(addr.error);
			const tabWindowId = physicalKeyOf(addr.row) ?? "";
			const resolved = resolveManagedSocket(tabs, tabWindowId);
			if ("error" in resolved) return textResult(String(resolved.error));
			const factErr = factCheckTargetSession(tabWindowId, resolved.sessionId, resolved.label, new Set(tabs.map((t) => physicalKeyOf(t) ?? "")));
			if (factErr) return textResult(factErr);
			try {
				const resp = await callCtl(ctlSocketPath(resolved.sessionId), { type: "remodel", model: params.model });
				if (!resp.success) return textResult(`Error: remodel rejected by ${resolved.label}: ${resp.error?.message ?? "unknown"}`);
				const applied = resp.data?.model ? String(resp.data.model) : "?";
				const level = resp.data?.thinkingLevel ? ` (thinking:${String(resp.data.thinkingLevel)})` : "";
				return textResult(`Remodeled ${resolved.label} → ${applied}${level}. Session history untouched; only the model backing subsequent turns changed.`);
			} catch (err) {
				return textResult(unreachableHint(resolved.label, "remodeling") + ` (${err instanceof Error ? err.message : String(err)})`);
			}
		},
	});

	pi.registerTool({
		name: "tab_compact",
		label: "Remotely compact a tab's context",
		description: TAB_COMPACT_DESCRIPTION,
		parameters: Type.Object({
			tab: Type.String({ description: "Target tab: tab id (T-number), label (exact or unique prefix), or project path — from tab_board. Window/pane ids are retired and refused." }),
		}),
		async execute(_id, params) {
			if (!insideTmux()) return textResult(`Error: ${tmuxUnavailableMessage()}`);
			const tabs = registry.reconcile(await tmux.listWindows());
			// 窗 id 退役单（2026-12-01）：统一寻址层。
			const addr = resolveTabAddress(params.tab, tabs as AddressableRow[]);
			if (!addr.ok) return textResult(addr.error);
			const tabWindowId = physicalKeyOf(addr.row) ?? "";
			const resolved = resolveManagedSocket(tabs, tabWindowId);
			if ("error" in resolved) return textResult(String(resolved.error));
			const factErr = factCheckTargetSession(tabWindowId, resolved.sessionId, resolved.label, new Set(tabs.map((t) => physicalKeyOf(t) ?? "")));
			if (factErr) return textResult(factErr);
			try {
				const resp = await callCtl(ctlSocketPath(resolved.sessionId), { type: "compact" });
				if (!resp.success) {
					const code = resp.error?.code ?? "?";
					const msg = resp.error?.message ?? "unknown";
					if (code === "E_BUSY")
						return textResult(
							`Error: ${resolved.label} is mid-run — compact refused (E_BUSY). A manual compaction aborts the running turn and it will NOT resume; retry when the tab is idle.`,
						);
					if (code === "E_COMPACTING")
						return textResult(`Error: ${resolved.label} is already compacting (E_COMPACTING); wait for it to finish.`);
					return textResult(`Error: compact rejected by ${resolved.label}: ${msg}`);
				}
				const d = (resp.data ?? {}) as {
					tokensBefore?: number | null;
					estimatedTokensAfter?: number | null;
					summaryLen?: number | null;
					unified?: boolean;
				};
				return textResult(
					`Compacted ${resolved.label}: tokensBefore=${d.tokensBefore ?? "?"} → estimatedTokensAfter=${d.estimatedTokensAfter ?? "?"}, ` +
						`summaryLen=${d.summaryLen ?? "?"}, unified=${d.unified === true ? "yes (skeleton card + live board landed)" : "no (native fallback)"}. ` +
						"Post-compaction context = summary + live tab board card.",
				);
			} catch (err) {
				return textResult(unreachableHint(resolved.label, "compacting") + ` (${err instanceof Error ? err.message : String(err)})`);
			}
		},
	});

	pi.registerTool({
		name: "tab_handoff",
		label: "Hand off to tab (brief + swap)",
		description: TAB_HANDOFF_DESCRIPTION,
		promptSnippet: "tab_handoff: switch the foreground to a tab with a handoff brief; /handoff back returns with a mechanical receipt.",
		parameters: Type.Object({
			tab: Type.String({ description: "Target tab: tab id (T-number), label (exact or unique prefix), or project path — from tab_board. Window/pane ids are retired and refused." }),
			userNotes: Type.Optional(
				Type.String({
					description: "Recent user preferences/constraints relevant to this task that the tab lacks (minimal; merged into the brief's User notes section).",
				}),
			),
		}),
		async execute(_id, params) {
			if (!insideTmux()) return textResult(`Error: ${tmuxUnavailableMessage()}`);
			const tabs = registry.reconcile(await tmux.listWindows());
			// 窗 id 退役单（2026-12-01）：统一寻址层。
			const addr = resolveTabAddress(params.tab, tabs as AddressableRow[]);
			if (!addr.ok) return textResult(addr.error);
			const tab = rowBySessionId(tabs, (addr.row as { sessionId?: string }).sessionId) as ManagedTab | undefined
				?? rowByPhysicalKey(tabs, physicalKeyOf(addr.row)) as ManagedTab | undefined;
			if (!tab) return textResult(`Error: tab ${addr.display} is not a managed tab (unknown or gone).`);
			const outcome = await performHandoff(tab, params.userNotes);
			return outcome.ok ? textResult(outcome.message) : textResult(`Error: ${outcome.error}`);
		},
	});

	pi.registerTool({
		name: "tab_close",
		label: "Close a managed tab's window",
		description: TAB_CLOSE_DESCRIPTION,
		parameters: Type.Object({
			tab: Type.String({ description: "Target tab: tab id (T-number), label (exact or unique prefix), or project path — from tab_board. Window/pane ids are retired and refused." }),
			reason: Type.String({ description: "Why this tab is being closed (audited into the ledger: who, why, when)." }),
			force: Type.Optional(
				Type.Boolean({ description: "Kill the window even mid-run (append-only session files keep everything written). Default false." }),
			),
			confirmClosingViaScript: Type.Optional(
				Type.Boolean({ description: "Required ONLY for codemode script-initiated closes: pass true explicitly (safety gate). Direct model calls omit it." }),
			),
		}),
		async execute(...execArgs: unknown[]) {
			const [_id, params, _signal, _onUpdate, ctx] = execArgs as [unknown, { tab: string; reason: string; force?: boolean; confirmClosingViaScript?: boolean }, AbortSignal | undefined, unknown, import("@earendil-works/pi-coding-agent").ExtensionContext];
			// codemode 安全边界来源判定：嵌套调用带 parentToolCallId（第 6 参 opts；本版
			// .d.ts 未声明时运行时仍传——结构兼容读取）。
			const callOpts = execArgs[5] as { parentToolCallId?: string } | undefined;
			const viaScript = typeof callOpts?.parentToolCallId === "string" && callOpts.parentToolCallId !== "";
			if (!insideTmux()) return textResult(`Error: ${tmuxUnavailableMessage()}`);
			const reason = params.reason?.trim();
			const alive = await tmux.listWindows();
			const tabs = registry.reconcile(alive);
			// 窗 id 退役单（2026-12-01）：统一寻址层（关窗也走统一寻址）。
			const closeAddr = resolveTabAddress(params.tab, tabs as AddressableRow[]);
			if (!closeAddr.ok) return textResult(closeAddr.error);
			const closeWindowId = physicalKeyOf(closeAddr.row) ?? "";
			// M5 动手面跨项目拒（2026-11-20 拍板）：他项目行机械拒+召集引导；血缘窗/
			// 本会话项目行/无主行放行。逃生口 PI_PPS_CONVOCATION_GUARD=off。
			const closeDeny = checkHandsOnTarget("tab_close", closeWindowId, {
				caller: deriveActionCaller(tabs, ctx?.sessionManager?.getSessionId?.(), process.cwd()),
				registryRows: tabs,
			});
			if (closeDeny) return textResult(closeDeny);
			const tab = rowBySessionId(tabs, (closeAddr.row as { sessionId?: string }).sessionId) as ManagedTab | undefined
				?? rowByPhysicalKey(tabs, closeWindowId) as ManagedTab | undefined;
			// 台账相位（reported/exited/closed = 已交付）
			const ledger = s.mySessionId ? readMergedLedger(s.mySessionId) : null;
			const ledgerStatusRaw = ledger?.tabs[tab?.label ?? ""]?.status;
			// orphan-snapshot 仅渲染层视图，不参与 close 决策口径（保守按运行中）
			const ledgerStatus = ledgerStatusRaw === "orphan-snapshot" ? ("running" as const) : ledgerStatusRaw;
			// 控制面 idle 探测（不可达 = null）
			let isIdle: boolean | null = null;
			if (tab?.sessionFile) {
				const sessionId = sessionIdFromSessionFile(tab.sessionFile);
				try {
					const resp = await callCtl(ctlSocketPath(sessionId), { type: "getState" }, 750);
					if (resp.success) isIdle = Boolean((resp.data as { isIdle?: boolean } | undefined)?.isIdle);
				} catch {
					isIdle = null;
				}
			}
			const [foregroundWindowId, ownWindowId] = await Promise.all([
				tmux.currentWindowId(),
				Promise.resolve(process.env.TMUX_PANE ? tmux.currentWindowId() : undefined),
			]);
			const decision = decideClose({
				tab: tab as unknown as CloseDecisionInput["tab"],
				foregroundWindowId,
				ownWindowId,
				isIdle,
				ledgerStatus,
				force: params.force === true,
				reason,
				// codemode 安全边界（CODEMODE-PIPELINE §3.3）：嵌套调用（parentToolCallId 在场）
				// = 脚本发起；直接模型调用无该字段。仅脚本路径要求显式确认字段。
				...(viaScript ? { viaScript: true, confirmClosingViaScript: params.confirmClosingViaScript === true } : {}),
			});
			if (!decision.ok) return textResult(`Error: ${decision.error}`);
			const label = tab!.label;

			// B 单 §2.7：关窗脏树告知不拦截——关闭前跑 status --porcelain，脏则回执附
			// 一行脏文件摘要 + close 事件留痕 dirtyFiles；force 同样留痕。不阻塞。
			let dirtyNote = "";
			let dirtyFiles: string[] | undefined;
			if (tab!.project) {
				try {
					const st = await execGit(["status", "--porcelain"], tab!.project);
					const lines = parseStatus(st?.stdout);
					if (lines && lines.length > 0) {
						dirtyFiles = lines;
						dirtyNote = ` 工作路径 ${tab!.project} 有未提交改动（${lines.length} 文件：${lines.slice(0, 5).join("; ")}${lines.length > 5 ? "; …" : ""}）。`;
					}
				} catch { /* git 不可用：不附摘要，不拦截 */ }
			}

			// 执行关闭
			let closedBy: "graceful-quit" | "kill-window";
			if (decision.mode === "graceful") {
				// 机械退出：Esc 清场 → /quit → 不死即 kill 兜底（退出指令绝不进模型回合）
				const quit = await quitTabMechanically(tmux, physicalKeyOf(tab!) ?? "");
				if (!quit.ok) return textResult(`Error: failed to close ${label} (both /quit and kill-window failed).`);
				closedBy = quit.closedBy;
			} else {
				const killed = await tmux.killTab(physicalKeyOf(tab!) ?? "");
				if (!killed) return textResult(`Error: failed to kill ${tabRef(tab as { label?: string; tabId?: string })} (kill-window failed).`);
				closedBy = "kill-window";
			}
			// 两种 closedBy 都同步清场（机械对账拍板 A，2026-11-24）：快照删除与关闭
			// 同步——graceful-quit 与 kill-window 一样删 registry 行 + 快照文件；
			// 「快照无窗即死」的对账兑底不再需要接住本路径的延迟残留。
			cleanupAfterClose(
				{
					removeRegistryRow: (wid) => registry.remove(wid),
					removeSnapshotFile: (sf) => {
						if (sf) removeSnapshotFile(resolveStateRoot(), sessionIdFromSessionFile(sf));
					},
				},
				{ windowId: physicalKeyOf(tab!) ?? "", sessionFile: tab!.sessionFile },
			);

			// 审计（谁/为何/何时）：P3a 起只落 close 事件（不再写磁盘台账）；
			// 未竟任务转挂账提示 = close 事件 openItem 字段（投影/挂账视图消费）
			const closedByWhom = `${projectName(process.cwd())} origin`;
			emitEvent({
				type: "close",
				tab: label,
				...(tab?.project ? { project: tab.project } : {}),
				...(tab!.sessionFile ? { sessionId: sessionIdFromSessionFile(tab!.sessionFile) } : {}),
				reason,
				closedBy,
				forced: closedBy === "kill-window",
				by: closedByWhom,
				...(decision.unfinished
					? { openItem: `未竟任务：tab 被 origin 强制关闭（${reason}），待重派` }
					: {}),
				...(dirtyFiles ? { dirtyFiles } : {}),
			});
			const unfinishedNote = decision.unfinished
				? ` The tab had unfinished work — it is recorded as an open item in the ledger (tab_ledger shows it); re-dispatch when appropriate.`
				: "";
			// §6 软提醒（补录十七）：该 tab 还有未处置投递 → 提示但不硬拒（放行）。
			// 单 2 S3：提醒升级为**可直接执行的 tab_ack 清单**（离线处置可用，不再需要活窗）。
			// 取数 = 台账 ∪ 事件投影（两侧各可能缺一半），按 id 去重。
			let ackReminder = "";
			try {
				if (s.mySessionId) {
					const dl = loadMergedDeliveryLedger(s.mySessionId);
					try {
						const p = readProjection();
						if (!p.degraded) applyEventOverlay(dl, p);
					} catch {
						/* 投影不可用：按台账口径提醒 */
					}
					const undisposed = Object.values(dl.deliveries)
						.filter((d) => d.tab === label && !d.voided && d.disposition === "待处置")
						.sort((a, b) => (a.settledAt < b.settledAt ? -1 : 1));
					if (undisposed.length > 0) {
						const list = undisposed
							.slice(0, 5)
							.map((d) => `  tab_ack { deliveryId: "${d.id}", outcome: "已交付" }  // kind:${d.kind}${d.summary ? ` · ${d.summary}` : ""}`)
							.join("\n");
						ackReminder = `
提醒：该 tab 有 ${undisposed.length} 封未处置投递——处置不必等活窗（离线可 ack），可执行清单：
${list}${undisposed.length > 5 ? `\n  …共 ${undisposed.length} 条（完整清单 tab_board --detail）` : ""}
（仅提醒，已放行关闭；不处置则看板继续以「已退 · 待处置 N」挂着。）`;
					}
				}
			} catch {
				/* 账本读不到：跳过软提醒 */
			}
			// 锚点③（2026-11-26 唤醒触发面收紧单）：关窗成功 = 管家自操作——行集/相位
			// 变化即刻入基线（作者免报）。close 事件已在上文 emit，投影现读已含本动作。
			anchorWakeBaseline();
			// winid-residue 单（2026-12-04）：身份段直接 tabRef（T 号/label），不再依赖
			// 事后翻译层——源串不含窗 id。
			return textResult(
				`Closed ${tabRef(tab as { label?: string; tabId?: string })} via ${closedBy}; reason: "${reason}"${dirtyNote}${unfinishedNote}${ackReminder}`,
			);
		},
	});

	pi.registerTool({
		name: "tab_reopen",
		label: "Reopen a session in a new tab (zero messages)",
		description: TAB_REOPEN_DESCRIPTION,
		promptSnippet:
			"tab_reopen: stage a persisted session back in a new background tab with no injected message — for browsing/deferred continuation, not task resumption (use tab_spawn adopt for that).",
		parameters: Type.Object({
			sessionId: Type.String({
				description:
					"Session id from list_sessions (or an absolute .jsonl session file path).",
			}),
			path: Type.String({ description: "Absolute project directory path the session belongs to." }),
		}),
		async execute(_id, params) {
			if (!insideTmux()) return textResult(`Error: ${tmuxUnavailableMessage()}`);
			const resolved = await resolveAdoptTarget(params.path, params.sessionId);
			if (!resolved.ok) return textResult(`Error: ${resolved.error}`);
			// 会话名（label 用）；拿不到（如直接传路径）则退化为 id 前缀。
			let sessionName: string | undefined;
			try {
				sessionName = (await listSessions(params.path)).find((sh) => sh.file === resolved.file)?.name;
			} catch {
				/* name 是尽力而为 */
			}
			const tabs = registry.reconcile(await tmux.listWindows());
			const holder = tabs.find((t) => t.sessionFile === resolved.file);
			const label = reopenLabel(sessionName, basename(resolved.file, ".jsonl"));
			// U1: the held check is the pid primitive - a dead lock holder does not
			// block the reopen (takeover is claim logic); a live holder refuses.
			const heldByLive = holder
				? sessionHeldByLiveProcess(sessionIdFromSessionFile(resolved.file), resolveStateRoot())
				: false;
			const decision = decideReopen({
				...(heldByLive && holder ? { holderLabel: holder.label } : {}),
				labelClash: tabs.some((t) => t.label === label),
			});
			if (!decision.ok) return textResult(`Error: ${decision.error}`);
			// 纳管标签回填会话名（收敛任务 ③）：无会话名才补（人设的不覆盖），
			// spawn 前写入——彼时目标 pi 进程尚未启动，本侧是唯一写者。
			let nameBackfilled = false;
			try {
				const raw = readFileSync(resolved.file, "utf8");
				const bf = backfillSessionNameLines(raw.split("\n"), label);
				if (bf.changed) {
					writeFileSync(resolved.file, bf.lines.join("\n"));
					nameBackfilled = true;
				}
			} catch {
				/* 读不到/写不进：回填尽力而为，不阻塞摆窗 */
			}
			const spawn = await tmux.spawnTab({
				cwd: params.path,
				label,
				piArgs: buildReopenPiArgs(resolved.file),
			});
			if (!spawn.ok || !physicalKeyOf(spawn)) return textResult(`Error: ${spawn.message}`);
			// Reopen is an origin-created tab (reopen-creator-rights, 2026-12-10):
			// always registered (visible / supervisable), creator fact written on
			// the row, but NO report contract (dispatched/reportTarget stay unset).
			registry.upsert({
				// row construction carries the physical key via the Layer-1
				// controlled exit (gate 2 scan 3)
				windowId: physicalKeyOf(spawn) ?? "",
				label,
				project: params.path,
				sessionFile: resolved.file,
				manual: true,
				createdBy: { kind: "origin", sessionId: s.mySessionId },
				createdAt: new Date().toISOString(),
			});
			// 补录五十：版本校验同样覆盖「重开既有会话」——重开的窗最容易按旧 ESM 缓存跑。
			// 纯读、异步、不抛、每窗只报一次；不参与摆窗成败。
			startSpawnVersionCheck(
				makeSpawnVersionDeps({
					tmux,
					root: resolveStateRoot(),
					notify: (msg) => notifyQuiet(s.lastCtx ?? s, msg, "warning"),
				}),
				{ tmuxWindowId: physicalKeyOf(spawn) ?? "", label },
			);
			// 事件日志双写（P1）：reopen（复用既有会话）
			// P3b 承诺清单：goal 从原会话继承（读事件日志最新非空；失败留空回退 tab 名）。
			const reopenGoal = inheritGoal(sessionIdFromSessionFile(resolved.file));
			emitEvent({
				type: "reopen",
				tab: label,
				sessionId: sessionIdFromSessionFile(resolved.file),
				sourceSession: resolved.file,
				...(s.mySessionId ? { sessionId: s.mySessionId } : {}),
				managed: true,
				...(reopenGoal ? { goal: reopenGoal } : {}),
				by: "origin",
			});
			// winid-residue 单（2026-12-04）：新窗落账行查 T 号（tabRef）；无号只写 label。
			const aliveNow = await tmux.listWindows();
			// Reopen row lookup by the spawn's physical key via the Layer-1
			// controlled join exit (gate 2 scan 3).
			const reopenRow = rowByPhysicalKey(registry.load(), physicalKeyOf(spawn));
			const idxByWid = new Map(aliveNow.map((w) => [windowKeyOf(w), windowIndexOf(w)] as const));
			const spawnWid = physicalKeyOf(spawn) ?? "";
			return textResult(
				`Reopened ${reopenRow ? tabRef(reopenRow) : label} in window ${windowDisplayForm(spawnWid, aliveNow, idxByWid)} (${params.path}) with zero messages — ` +
					`the agent waits at the initial prompt for the user. ` +
					"Registered (visible in /tabs), creator = this origin (closable by it); no report contract." +
					(nameBackfilled ? " Session name backfilled to the tab label." : ""),
				);
		},
	});

}

void readdirSync;
void refreshQuestionStatus;
void piSend;

