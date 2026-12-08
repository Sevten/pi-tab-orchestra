/**
 * tools/communication — 通信面工具注册（自 index.ts 巨石拆出，2026-11-14 重构单）。
 *
 * - tab_steer / tab_message / tab_abort：活窗控制面三件套（steer 中途纠偏、
 *   §2.1 下行队列追加任务、abort 清回合）；
 * - tab_urgent：紧急唤醒通道（2026-11-12 落地，封闭理由码直唤 origin）；
 * - return_project / ask_user：退役工具（补录十三④，schema 兼容期保留，
 *   只剩诚实说明文案）。
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { basename } from "node:path";
import { Type } from "typebox";
import { textResult } from "../core/ui-util.ts";
import {
	TAB_ABORT_DESCRIPTION,
	TAB_STEER_DESCRIPTION,
	TAB_MESSAGE_DESCRIPTION,
	ASK_USER_DESCRIPTION,
	RETURN_PROJECT_DESCRIPTION,
} from "../dispatch/templates.ts";
import { insideTmux } from "../infra/tabs.ts";
import { openRegistry, physicalKeyOf, rowByPhysicalKey, type RegistryRowPhysicalKey } from "../domain/registry.ts";
import { windowIndexOf, windowKeyOf } from "../core/tab-env.ts";
import { checkHandsOnTarget, deriveActionCaller } from "../domain/convocation-action.ts";
import { URGENT_REASONS, sendUrgentWake } from "../delivery/urgent.ts";
import { callCtl } from "../infra/ctl-socket.ts";
import { anchorWakeBaseline } from "../board/board.ts";
import { ctlSocketPath } from "../domain/snapshot.ts";
import { writeDownlink } from "../delivery/downlink.ts";
import { listDownlinksFor } from "../delivery/downlink.ts";
import {
	planRevoke,
	executeRevoke,
	revokeResultText,
	planDownlinkQuery,
	formatDownlinkQueryText,
} from "../delivery/revoke.ts";
import { projectName } from "../dispatch/dispatch.ts";
import { selfTabRecordBySession, markerFromIdentity } from "../core/self-tab.ts";
import { reportTargetOf } from "../domain/report-target.ts";
import { sourceCoordsLine } from "../dispatch/templates.ts";
import { countActiveTurnsFile } from "../domain/session-reader.ts";
import { emitEvent, projectForTab } from "../core/events.ts";
import { classifyInjection, steerReceiptText } from "../domain/steer-visibility.ts";
import { translateWindowIdsInMessage, windowDisplayForm } from "../domain/role.ts";
import {
	MSG_DELIVERY,
	MSG_DOWNLINK,
	downlinkCardText,
	type DownlinkDetails,
} from "../questions/questions.ts";
import { findDeadTabIdentity, readAllTabEvents, formatDeadTabMessage, DEAD_TAB_ADVICE } from "../domain/dead-tab-lookup.ts";
import { resolveTabAddress, type AddressableRow } from "../domain/tab-address.ts";
import { resolveLiveTargetFromSystem, livenessViewFromSystem } from "../domain/reconcile-core.ts";
import { sessionIdFromSessionFile } from "../domain/snapshot.ts";

import { resolveStateRoot } from "../domain/dispositions.ts";
import { readSnapshotFile } from "../domain/snapshot.ts";
import { resolveLockKey } from "../domain/dir-lock.ts";

import { findSameKeyHolder, enqueueFor, queueReceiptText, lockKeyOfRow } from "../domain/dir-queue-wiring.ts";
import { probeHolderIdle } from "../domain/dir-queue-runner.ts";
import { parseStatus } from "../domain/evidence.ts";

/** 本模块内缓存存活反投影（一次执行一读；读失败 = undefined 保守）。 */
function livenessAvailableView() {
	try { return livenessViewFromSystem(resolveStateRoot()); } catch { return undefined; }
}
import {
	piSend,
	refreshQuestionStatus,
	assertDownlinkTargetAnchored,
	resolveManagedSocket,
	tmuxUnavailableMessage,
	factCheckTargetSession,
	identityReceipt,
	unreachableHint,
	type ExtensionState,
} from "../context.ts";

export function registerCommunicationTools(pi: ExtensionAPI, s: ExtensionState): void {
	/**
	 * 活窗未登记归因（role-rename 单三件套②，2026-12-01 用户拍板，纯函数可单测）：
	 * tmux 活窗里 label 匹配目标（精确/前缀）但 registry 无行 → 「活窗未登记」
	 * 指引 /attach；无活窗命中 → null（真未知，沿用现有文案，不建议 list_tabs——
	 * 它不列未纳管窗）。
	 */
	const aliveUnregisteredHint = (ref: string, alive: { name?: string; label?: string }[]): string | null => {
		const t = ref.trim();
		if (!t) return null;
		const hit = alive.find((w) => w.label === t || w.name === t || (t.length > 0 && (typeof w.label === "string" && w.label.startsWith(t) || typeof w.name === "string" && w.name.startsWith(t))));
		if (!hit) return null;
		return (
			`Error: "${t}" is alive but not registered as a managed tab ` +
			"(not dispatched, not /attach-ed); run /attach in this window to manage it, then re-address."
		);
	};
	/**
	 * 死 tab 结构化报错（2026-11-22 拍板单）：寻址失败时查 registry 全量行 + 事件
	 * 日志 close/exit，能定位目标会话身份则返回结构化建议（三选一）替代裸报错；
	 * 定位不到（真未知窗口）返回 null，调用方沿用原报错。只读，不复活不寄存。
	 */
	const deadTabError = (
		tmuxWindowId: string,
		tabs: { windowId: RegistryRowPhysicalKey; label?: string; sessionFile?: string; sessionId?: string }[],
	): string | null => {
		// 先看 reconcile 后的活行集——行在但无 socket 身份是另一条报错路径，不混入。
		// Row presence via the Layer-1 controlled join exit (gate 2 scan 3).
		if (rowByPhysicalKey(tabs, tmuxWindowId)) return null;
		try {
			const all = openRegistry().load();
			const hit = findDeadTabIdentity(tmuxWindowId, all, readAllTabEvents(resolveStateRoot()));
			return hit ? formatDeadTabMessage(hit) : null;
		} catch {
			return null; // 身份查证失败：裸报错兜底，不虚构
		}
	};
		// 窗 id 退役单：统一寻址失败（no-match）时的死 tab 兜查——reconcile 每次调用
		// 都会把死行清账，后续调用的 registry.load() 已无该行；按 ref（T号/label）在
		// 事件流 close/exit 里兜身份，命中则返回结构化建议（本测 ⑦ 场景）。
		const deadTabErrorByRef = (ref: string): string | null => {
			try {
				const events = readAllTabEvents(resolveStateRoot());
				const hit = events
					.filter((e) => (e.type === "close" || e.type === "exit") && (e.tab === ref || (e as { tabId?: string }).tabId === ref))
					.sort((a, b) => (a.at ?? "") < (b.at ?? "") ? 1 : -1)[0];
				if (!hit) return null;
				const identity: { label?: string; sessionId?: string } = {
					...(hit.tab ? { label: hit.tab } : {}),
					...(typeof hit.sessionId === "string" ? { sessionId: hit.sessionId } : {}),
				};
				if (!identity.label && !identity.sessionId) return null;
				const lines = [
					`Error: tab "${ref}" is CLOSED (not running). Structured lookup follows; nothing was delivered.`,
					`- target session: label=${identity.label ?? "(unknown)"} sessionId=${identity.sessionId ?? "(unknown)"}`,
					identity.sessionId ? `- history: tab_history sessionId=${identity.sessionId} (read-only, works for closed tabs)` : null,
					`- advice: ${DEAD_TAB_ADVICE}`,
				];
				return lines.filter((l) => l !== null).join("\n");
			} catch {
				return null;
			}
		};
	pi.registerTool({
		name: "tab_steer",
		label: "Steer tab mid-run",
		description: TAB_STEER_DESCRIPTION,
		parameters: Type.Object({
			tab: Type.String({ description: "Target tab: tab id (T-number), label (exact or unique prefix), or project path — from tab_board. Window/pane ids are retired and refused." }),
			message: Type.String({ description: "The steering message; injected into the tab's current turn when it is idle, or queued until the current tool call ends." }),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			if (!insideTmux()) return textResult(`Error: ${tmuxUnavailableMessage()}`);
			const registry = openRegistry();
			// 窗 id 退役单（2026-12-01）：统一寻址层（T 号/label/项目路径；窗 id fail-closed 拒绝带真身份）。
			// 行集 = reconcile **之前**的 registry 全量（含死行）——reconcile 会把死行清账，
			// 先寻址后清账，死 tab 命中行 → 落下方 resolveManagedSocket 报错路径，
			// deadTabError 结构化建议可达；活窗性仍由 reconciled 集如实校验。
			const fullRows = registry.load() as AddressableRow[];
			const addr = resolveTabAddress(params.tab, fullRows);
			if (!addr.ok) {
				const dead = deadTabErrorByRef(params.tab);
				if (dead) return textResult(dead);
				return textResult(addr.error);
			}
			const tabs = registry.reconcile(await s.tmux.listWindows());
			const tabWindowId = physicalKeyOf(addr.row) ?? "";
			// M5 动手面跨项目拒（2026-11-20 拍板）：他项目行机械拒+召集引导。
			const m5Deny = checkHandsOnTarget("tab_steer", tabWindowId, {
				caller: deriveActionCaller(tabs, ctx?.sessionManager?.getSessionId?.(), process.cwd()),
				registryRows: tabs,
			});
			if (m5Deny) return textResult(m5Deny);
			const resolved = resolveManagedSocket(tabs, tabWindowId);
			if ("error" in resolved) {
				const dead = deadTabError(tabWindowId, tabs);
				if (dead) return textResult(dead);
				return textResult(String(resolved.error));
			}
			const factErr = factCheckTargetSession(tabWindowId, resolved.sessionId, resolved.label, new Set(tabs.map((t) => physicalKeyOf(t) ?? "")));
			if (factErr) return textResult(factErr);
			// B 单 §2.5 steer 排队语义：目标回合内 → 立即注入（真纠偏，不改现状）；
			// 目标空闲 → 排队（无在发生的事可纠，本质是派活）；目标空闲但同键有另一
			// tab 回合内 → 一律排队到其回合结束（避免两进程同写一目录）。
			const steerVerdict = (() => {
				try { return classifyInjection(readSnapshotFile(resolveStateRoot(), resolved.sessionId)); } catch { return { state: "unknown" } as const; }
			})();
			const sameKeyBusy = await (async () => {
				try {
					// single key definition (dqfix unit): key from the TARGET ROW (cwd ?? project),
					// not the attribution field - previously this keyed off row.project, so the
					// no-cwd PM row always matched and the worker never participated.
					const targetRow = rowByPhysicalKey(tabs, tabWindowId) as typeof tabs[number] | undefined;
					const lk = targetRow ? await lockKeyOfRow(targetRow as never) : undefined;
					if (!lk) return null;
					const others = tabs.filter((t) => (physicalKeyOf(t) ?? "") !== tabWindowId);
					const holder = await findSameKeyHolder(lk, others);
					if (!holder?.sessionId) return null;
					const idle = await probeHolderIdle(holder.sessionId);
					return idle === false ? holder : null;
				} catch { return null; }
			})();
			const mustQueueSteer = steerVerdict.state !== "queued" || sameKeyBusy !== null;
			if (mustQueueSteer) {
				const targetRow = rowByPhysicalKey(tabs, tabWindowId) as typeof tabs[number] | undefined;
				if (targetRow) {
					try {
						const lk = await lockKeyOfRow(targetRow as never);
						if (!lk) throw new Error("target row has no lock key (no cwd/project)");
						const r = enqueueFor({
							lockKey: lk,
							kind: "steer" as const,
							payload: { kind: "steer" as const, tabRef: params.tab, text: `[steer from dispatcher ${basename(process.cwd())}] ${params.message}` },
							dispatcherSessionId: ctx?.sessionManager?.getSessionId?.(),
							blockReason: steerVerdict.state === "queued" ? "同键另一 tab 回合内" : "目标空闲（排队派活）",
						});
						return textResult(queueReceiptText(r, lk));
					} catch { /* 锁键解析失败：退回直接注入路径 */ }
				}
			}
			const prefixed = `[steer from dispatcher ${basename(process.cwd())}] ${params.message}`;
			try {
				const resp = await callCtl(ctlSocketPath(resolved.sessionId), { type: "steer", message: prefixed });
			if (!resp.success) return textResult(`Error: steer rejected by ${resolved.label}: ${resp.error?.message ?? "unknown"}`);
			// 催办解除证据（复审尾巴）：干预也是「人已经动过了」——落 intervene 事件，
			// 投影 lastInterventionAt 由此推进（此前全仓无生产者，解除催办形同虚设）。
			// 单①（2026-11-24）：注入时机两态判定——读收方状态快照 currentTool，
			// 空闲=injected、在跑=queued、快照缺/过期=unknown；文案与判定同源，
			// 杜绝「delivered into its current turn」单义乐观措辞引发误诊。
			let verdict: ReturnType<typeof classifyInjection> = { state: "unknown" };
			try {
				verdict = classifyInjection(readSnapshotFile(resolveStateRoot(), resolved.sessionId));
			} catch {
				/* 快照读不到：unknown 兜底，不虚构分级 */
			}
			emitEvent({ type: "intervene", tab: resolved.label, ...(resolved.sessionId ? { sessionId: resolved.sessionId } : {}), ...(projectForTab(resolved.label) ? { project: projectForTab(resolved.label) } : {}), action: "steer", by: "origin" }, {});
			// §8-9：origin→tab 消息也渲染给用户（原文只进 details，上下文留信封头）。
			const echo: DownlinkDetails = {
				tabLabel: resolved.label,
				...((rowByPhysicalKey(tabs, tabWindowId) as typeof tabs[number] | undefined)?.project
					? { tabProject: (rowByPhysicalKey(tabs, tabWindowId) as typeof tabs[number] | undefined)!.project }
					: {}),
				tmuxWindowId: tabWindowId,
				text: params.message,
				at: new Date().toISOString(),
			};
			piSend(() =>
				pi.sendMessage(
					{ customType: MSG_DOWNLINK, content: downlinkCardText(echo), display: true, details: echo },
					{ triggerTurn: false },
				),
			);
			// 锚点③（2026-11-26 唤醒触发面收紧单）：steer = 管家自操作——intervene 事件
			// 已落，即刻锚定基线（作者免报）。失败/拒收不锚定（catch 路径不走此处）。
			anchorWakeBaseline();
			return textResult(
				// 呈现层翻译（三件套②；窗 id 退役单收敛）：回执里的裸窗 id → 「T号·窗名」人机形态。
				translateWindowIdsInMessage(
					steerReceiptText(resolved.label, verdict),
					tabs,
					new Map((await s.tmux.listWindows()).map((w) => [windowKeyOf(w), windowIndexOf(w)] as const)),
				),
			);
		} catch (err) {
			return textResult(unreachableHint(resolved.label, "steering") + ` (${err instanceof Error ? err.message : String(err)})`);
		}
		},
	});

	// §2.1 独立投递面：给已存在的 tab 追加下行消息（不重派，不打断当前回合）。
	pi.registerTool({
		name: "tab_message",
		label: "Send downlink message to tab",
		description: TAB_MESSAGE_DESCRIPTION,
		parameters: Type.Object({
			tab: Type.String({ description: "Target tab: tab id (T-number), label (exact or unique prefix), or project path — from tab_board. Window/pane ids are retired and refused." }),
			message: Type.String({ description: "Downlink message body (task instruction / follow-up)." }),
			task: Type.Optional(
				Type.Boolean({
					description:
						"true = inject verbatim as a task book (same shape tab_spawn uses); false/default = appended task, prefixed with [downlink from dispatcher <project>].",
				}),
			),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			if (!insideTmux()) return textResult(`Error: ${tmuxUnavailableMessage()}`);
			// role-rename 单三件套②（2026-12-01 用户拍板）：归因决策树——第一判定（与登记
			// 状态无关）= 目标是本窗 → 硬拒绝 cannot message yourself。这个窗就是你的
			// 会话，能否投递与你登记没登记无关；后两者（活窗未登记 / 真未知）是「目标
			// 不是你、但也找不到」的两种归因，不是「自己给自己」的子类。
			if (s.myTmuxWindowId) {
				const selfRow = selfTabRecordBySession(s.mySessionId);
				const selfTabId = selfRow?.record.tabId;
				const selfAddr = resolveTabAddress(params.tab, [
					{ /** @internal - physical key (adapter-only) */ windowId: s.myTmuxWindowId, label: selfRow?.label ?? basename(process.cwd()), ...(selfTabId ? { tabId: selfTabId } : {}) },
				] as AddressableRow[]);
				const selfHit = selfAddr.ok || params.tab === selfTabId;
				if (selfHit) {
					return textResult(
						`Error: cannot message yourself — ${selfTabId ?? "this window"} is this window (your own session); handle the task in this turn.`,
					);
				}
			}
			const registry = openRegistry();
			// 窗 id 退役单（2026-12-01）：统一寻址层（同 tab_steer：先寻址后 reconcile）。
			const fullRows = registry.load() as AddressableRow[];
			const addr = resolveTabAddress(params.tab, fullRows);
			if (!addr.ok) {
				const dead = deadTabErrorByRef(params.tab);
				if (dead) return textResult(dead);
				// role-rename 单三件套②：活窗未登记归因——tmux 有活窗 + pi 进程在跑，但
				// registry 无行（未派遣、未 /attach）→ 给 /attach 指引，不与真未知混淆。
				const aliveHint = aliveUnregisteredHint(params.tab, await s.tmux.listWindows());
				if (aliveHint) return textResult(aliveHint);
				return textResult(addr.error);
			}
			const tabs = registry.reconcile(await s.tmux.listWindows());
			const tabWindowId = physicalKeyOf(addr.row) ?? "";
			// M5 动手面跨项目拒（2026-11-20 拍板）：他项目行机械拒+召集引导。
			const m5Deny = checkHandsOnTarget("tab_message", tabWindowId, {
				caller: deriveActionCaller(tabs, ctx?.sessionManager?.getSessionId?.(), process.cwd()),
				registryRows: tabs,
			});
			if (m5Deny) return textResult(m5Deny);
			const resolved = resolveManagedSocket(tabs, tabWindowId);
			if ("error" in resolved) {
				const dead = deadTabError(tabWindowId, tabs);
				if (dead) return textResult(dead);
				return textResult(String(resolved.error));
			}
			const factErr = factCheckTargetSession(tabWindowId, resolved.sessionId, resolved.label, new Set(tabs.map((t) => physicalKeyOf(t) ?? "")));
			if (factErr) return textResult(factErr);
			// 发件寻址真身校验（2026-11-20 最小修复单）：解析产物必须锚定 registry 真身，
			// 否则拒发不落邮箱（幽灵地址邮件永不可取且无任何可见信号）。
			const anchorError = assertDownlinkTargetAnchored(tabs, tabWindowId, resolved.sessionId);
			if (anchorError) return textResult(anchorError);
			// 源会话坐标（2026-11-17 拍板「无条件附加」）：task:true 任务书与 tab_spawn
			// 同口径，尾部机械追加定位坐标；task:false 通知类不占版面。
			const text = params.task
				? `${params.message}\n\n${sourceCoordsLine(
						{ sessionId: s.mySessionId, ...(s.mySessionFile ? { file: s.mySessionFile } : {}) },
						s.mySessionFile ? countActiveTurnsFile(s.mySessionFile) : null,
					)}`
				: params.message;
			// B 单 §2.5：目标空闲但同键有另一 tab 回合内 → 一律排队到其回合结束。
			{
				let queuedText: string | null = null;
				try {
					// single key definition (dqfix unit): key from the TARGET ROW (cwd ?? project).
					const targetRow = rowByPhysicalKey(tabs, tabWindowId) as typeof tabs[number] | undefined;
					if (targetRow) {
						const lk = await lockKeyOfRow(targetRow as never);
						if (!lk) throw new Error("target row has no lock key (no cwd/project)");
						const others = tabs.filter((t) => (physicalKeyOf(t) ?? "") !== tabWindowId);
						const holder = await findSameKeyHolder(lk, others);
						if (holder?.sessionId) {
							const idle = await probeHolderIdle(holder.sessionId);
							if (idle === false) {
								const r = enqueueFor({
									lockKey: lk,
									kind: "message" as const,
									payload: { kind: "message" as const, tabRef: params.tab, text, ...(params.task ? { task: true } : {}) },
									dispatcherSessionId: ctx?.sessionManager?.getSessionId?.(),
									blockReason: "同键另一 tab 回合内",
								});
								queuedText = queueReceiptText(r, lk);
							}
						}
					}
				} catch { /* 锁键面失败：走既有直接投递 */ }
				if (queuedText) return textResult(queuedText);
			}
			try {
				const dl = writeDownlink(s.mailboxDir, {
					targetSessionId: resolved.sessionId,
					sender: {
						label: basename(process.cwd()),
						project: process.cwd(),
						...(s.mySessionId ? { sessionId: s.mySessionId } : {}),
					},
					text,
					...(params.task ? { task: true } : {}),
					at: new Date().toISOString(),
				});
				// ⚑盲区单：下行即接管——该 tab 的挂起提问随下行清除（状态行走 refreshQuestionStatus）。
				// 理由见 §P17：管家下行是「问题有人管了」的最强机械信号；过时 ⚑ 招揽重复答案的代价
				// 大于罕见误清（误清后用户答案落到管家，再转达即可）。
				const pendQs = s.board.list().filter((qb) => qb.tabSessionId === resolved.sessionId);
				for (const qb of pendQs) s.board.remove(qb.n);
				if (pendQs.length) refreshQuestionStatus(s);
				// §8-9：同一条消息也回显给用户。
				const echo: DownlinkDetails = {
					tabLabel: resolved.label,
					...((rowByPhysicalKey(tabs, tabWindowId) as typeof tabs[number] | undefined)?.project
						? { tabProject: (rowByPhysicalKey(tabs, tabWindowId) as typeof tabs[number] | undefined)!.project }
						: {}),
					tmuxWindowId: tabWindowId,
					text: params.message,
					...(params.task ? { task: true } : {}),
					at: new Date().toISOString(),
				};
				piSend(() =>
					pi.sendMessage(
						{ customType: MSG_DELIVERY, content: downlinkCardText(echo), display: true, details: echo },
						{ triggerTurn: false },
					),
				);
				return textResult(
					// 呈现层翻译（三件套②；窗 id 退役单收敛）：裸窗 id → 「T号·窗名」人机形态。
				`Queued downlink ${dl.id} to ${resolved.label} (${addr.display}) in ${s.mailboxDir}; ` +
						"the tab's extension claims it at session_start or within ~3s via polling and injects it as a user message " +
						(params.task ? "verbatim (task book)." : "with a [downlink from dispatcher] prefix.") +
						" The message was also rendered to you as a card (§8-9). No re-dispatch happened; the tab keeps its session.",
				);
			} catch (err) {
				return textResult(
					`Error: could not queue downlink to ${resolved.label}: ${err instanceof Error ? err.message : String(err)}`,
				);
			}
		},
	});

	// dispatch-revoke 单（2026-11-24 用户拍板「现在派」+ 语义重定义）：作废已发出的
	// 下行消息。未消费 = 无条件完全撤回（队列物理移除，worker 零感知）；已消费 =
	// [revoke] 通知入队（机械层只保证标记可达，半成品处置由 worker 侧 LLM 判断）。
	pi.registerTool({
		name: "tab_revoke",
		label: "Revoke a downlink message sent to a tab",
		description:
			"Revoke a downlink message you previously sent to a managed tab (tab_message / tab_spawn task book). " +
			"Two tenses: UNCONSUMED (still in the queue, not yet claimed) = unconditionally fully retracted — the " +
			"queue entry is physically removed and the tab will never see it (zero perception); you may then send a " +
			"revised message via tab_message or nothing at all. CONSUMED (already injected/started) = a [revoke] " +
			"notice is queued as an ordinary downlink; the tab-side agent decides how to handle any work in progress " +
			"(mechanical layer only guarantees the marker arrives). Default: retracts the NEWEST unconsumed downlink " +
			"of that tab (zero-arg quick form); pass deliveryId to target a specific one (or to send a revoke notice " +
			"for an already-consumed downlink). Idempotent: re-revoking the same id is a no-op. Receipt distinguishes " +
			"retracted (queue removal) vs notified ([revoke] notice queued) vs cannot-retract-only-notify (consumed). " +
			"Read-only QUERY mode ({query:true}): returns the tab's downlink three-state list (pending in order / " +
			"recently consumed from the event projection / revoked markers) with ZERO side effects — no queue touch, " +
			"no events. Before revoking or replacing an already-sent instruction, query first: unconsumed → revoke " +
			"(physical retraction, zero pollution); consumed → dispatch a replacement task book, do NOT try revoke.",
		parameters: Type.Object({
			tab: Type.String({ description: "Target tab: tab id (T-number), label (exact or unique prefix), or project path — from tab_board. Window/pane ids are retired and refused." }),
			query: Type.Optional(
				Type.Boolean({
					description:
						"true = read-only three-state downlink list (pending/consumed/revoked), zero side effects; no revoke happens.",
				}),
			),
			deliveryId: Type.Optional(
				Type.String({
					description:
						"Downlink id to revoke (from your earlier tab_message 'Queued downlink <id>' receipt or tab_board). " +
						"Omit = retract the tab's newest unconsumed downlink.",
				}),
			),
			reason: Type.Optional(Type.String({ description: "Optional reason, delivered verbatim in the [revoke] notice (consumed path) and echoed in the receipt." })),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			if (!insideTmux()) return textResult(`Error: ${tmuxUnavailableMessage()}`);
			const registry = openRegistry();
			const tabs = registry.reconcile(await s.tmux.listWindows());
			// 窗 id 退役单（2026-12-01）：统一寻址层（同 steer/message）。
			const addr = resolveTabAddress(params.tab, openRegistry().load() as AddressableRow[]);
			if (!addr.ok) return textResult(addr.error);
			const tabWindowId = physicalKeyOf(addr.row) ?? "";
			// M5 动手面跨项目拒（2026-11-20 拍板）：他项目行机械拒+召集引导。
			const m5Deny = checkHandsOnTarget("tab_revoke", tabWindowId, {
				caller: deriveActionCaller(tabs, ctx?.sessionManager?.getSessionId?.(), process.cwd()),
				registryRows: tabs,
			});
			if (m5Deny) return textResult(m5Deny);
			const resolved = resolveManagedSocket(tabs, tabWindowId);
			if ("error" in resolved) {
				const dead = deadTabError(tabWindowId, tabs);
				if (dead) return textResult(dead);
				return textResult(String(resolved.error));
			}
			const factErr = factCheckTargetSession(tabWindowId, resolved.sessionId, resolved.label, new Set(tabs.map((t) => physicalKeyOf(t) ?? "")));
			if (factErr) return textResult(factErr);
			try {
				const allEvents = readAllTabEvents(resolveStateRoot());
				const pending = listDownlinksFor(s.mailboxDir, resolved.sessionId);
				// query 只读模式（revoke-query-mode 单，2026-11-27）：三态清单，零副作用。
				if (params.query === true) {
					const q = planDownlinkQuery({
						sessionId: resolved.sessionId,
						pending,
						events: allEvents,
						blobRoot: resolveStateRoot(),
					});
					return textResult(formatDownlinkQueryText(q, resolved.label));
				}
				const decision = planRevoke({
					pending,
					events: allEvents,
					sessionId: resolved.sessionId,
					...(params.deliveryId ? { deliveryId: params.deliveryId } : {}),
				});
				if (!decision.ok) return textResult(`Error: ${decision.error}`);
				const exec = executeRevoke({
					dir: s.mailboxDir,
					sessionId: resolved.sessionId,
					decision,
					sender: {
						label: basename(process.cwd()),
						project: process.cwd(),
						...(s.mySessionId ? { sessionId: s.mySessionId } : {}),
					},
					...(params.reason ? { reason: params.reason } : {}),
				});
				// Fourth-state close (revoke fourth-state fix, 2026-12-07): after an
				// unconsumed revoke, tell the tab via ctl to append the dl-revoke session
				// marker, closing the injected-but-not-landed pending trace (blocks
				// reinjection/redelivery). Best effort: if ctl is unreachable (older
				// build / process exited) report honestly as partially-retracted - never
				// force-clear and never claim zero perception.
				if (!decision.idempotent && exec.outcome === "unconsumed") {
					try {
						const resp = await callCtl(ctlSocketPath(resolved.sessionId), { type: "revoke-pending", downlinkId: exec.downlinkId });
						// callCtl resolves on connect: a protocol-level refusal (older build's
						// E_UNKNOWN_COMMAND etc.) also counts as session-side not closed,
						// reported honestly as unreachable.
						exec.sessionCopy = resp.success ? "cleared" : "unreachable";
					} catch {
						exec.sessionCopy = "unreachable";
					}
				}
				// 事件留痕（BOARD-EVENTS-UNIFY P1）：revoke 事件供投影出 N 配对销账与幂等判定。
				if (!decision.idempotent) {
					emitEvent(
						{
							type: "revoke",
							sessionId: resolved.sessionId,
							tab: resolved.label,
							downlinkId: exec.downlinkId,
							outcome: exec.outcome,
							...(params.reason ? { reason: params.reason } : {}),
							by: "origin",
						},
						{ stateRoot: resolveStateRoot() },
					);
				}
				return textResult(
					revokeResultText(exec, {
						label: resolved.label,
						...(params.reason ? { reason: params.reason } : {}),
						...(decision.idempotent ? { idempotent: true } : {}),
					}),
				);
			} catch (err) {
				return textResult(
					`Error: revoke failed for ${resolved.label}: ${err instanceof Error ? err.message : String(err)}`,
				);
			}
		},
	});

	pi.registerTool({
		name: "tab_abort",
		label: "Abort tab's current run",
		description: TAB_ABORT_DESCRIPTION,
		parameters: Type.Object({
			tab: Type.String({ description: "Target tab: tab id (T-number), label (exact or unique prefix), or project path — from tab_board. Window/pane ids are retired and refused." }),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			if (!insideTmux()) return textResult(`Error: ${tmuxUnavailableMessage()}`);
			const registry = openRegistry();
			const tabs = registry.reconcile(await s.tmux.listWindows());
			// 窗 id 退役单（2026-12-01）：统一寻址层（同 steer/message）。
			const addr = resolveTabAddress(params.tab, openRegistry().load() as AddressableRow[]);
			if (!addr.ok) return textResult(addr.error);
			const tabWindowId = physicalKeyOf(addr.row) ?? "";
			// M5 动手面跨项目拒（2026-11-20 拍板）：他项目行机械拒+召集引导。
			const m5Deny = checkHandsOnTarget("tab_abort", tabWindowId, {
				caller: deriveActionCaller(tabs, ctx?.sessionManager?.getSessionId?.(), process.cwd()),
				registryRows: tabs,
			});
			if (m5Deny) return textResult(m5Deny);
			const resolved = resolveManagedSocket(tabs, tabWindowId);
			if ("error" in resolved) {
				const dead = deadTabError(tabWindowId, tabs);
				if (dead) return textResult(dead);
				return textResult(String(resolved.error));
			}
			const factErr = factCheckTargetSession(tabWindowId, resolved.sessionId, resolved.label, new Set(tabs.map((t) => physicalKeyOf(t) ?? "")));
			if (factErr) return textResult(factErr);
			try {
				const resp = await callCtl(ctlSocketPath(resolved.sessionId), { type: "abort" });
				if (!resp.success) return textResult(`Error: abort rejected by ${resolved.label}: ${resp.error?.message ?? "unknown"}`);
			emitEvent({ type: "intervene", tab: resolved.label, ...(resolved.sessionId ? { sessionId: resolved.sessionId } : {}), ...(projectForTab(resolved.label) ? { project: projectForTab(resolved.label) } : {}), action: "abort", by: "origin" }, {});
			return textResult(`Aborted ${resolved.label}'s current run. Process and window are alive; the user can still switch to it (/tabs) and continue.`);
			} catch (err) {
				return textResult(unreachableHint(resolved.label, "aborting") + ` (${err instanceof Error ? err.message : String(err)})`);
			}
		},
	});

	/* -------------------------------------------------------------- */
	/* 紧急唤醒通道（2026-11-12 讨论留痕落地）：tab 侧唯一允许直接唤醒 origin
	 * 回合的通道。封闭理由码枚举，无自由文本的急迫自述入口——「不知道选哪个
	 * 方案」在这套枚举里无法成句。节流 + 每日上限在 tab 侧机械判定（urgent.ts）；
	 * origin 侧消费 kind:"urgent" 邮件：落 urgent-wake 事件 + sendUserMessage
	 * 直接唤醒。事后复盘写在派遣契约里（templates.contractReturn）。        */
	/* -------------------------------------------------------------- */
	pi.registerTool({
		name: "tab_urgent",
		label: "Urgent wake of the dispatching session",
		description:
			"Urgently wake the dispatching session (唯一允许直接唤醒 origin 的 tab 侧通道): the world the tab observes is going wrong and waiting makes it worse. ONLY four closed reason codes are accepted — there is no free-text urgency entry: evidence-expiring (现场会过期：日志在滚、进程在崩), irreversible-half-open (半开着的门：不可逆操作做了一半停住), deadline-approaching (窗口将关闭：维护/凭据/发布窗口), data-loss-in-progress (数据正在丢：磁盘满、备份轮转、队列积压). Not for: choosing between approaches, slow progress, or found-and-continued issues — those go through the normal delivery pipeline. Throttled (10 min) and capped (3/day/tab) mechanically; over-limit calls are rejected honestly. You MUST post-mortem every wake in your final report (reason code + fact). Dispatch task books may declare an irreversible-operations red-line list: hitting one while stopping is exactly reason: irreversible-half-open.",
		parameters: Type.Object({
			reason: Type.Union(
				URGENT_REASONS.map((r) => Type.Literal(r)),
				{ description: "Closed reason-code enum (no free-text urgency)." },
			),
			fact: Type.String({
				description:
					"One-sentence objective fact about what is happening in the world (e.g. \"error log rotating out in ~30 min; need the tail now\") — NOT how urgent you feel.",
			}),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			// Urgent-wake recipient = the row reportTarget, else the project PM;
			// 不再走血统面包屑。无派遣形态/无 PM 在位 → 如实拒绝（fail-closed）。
			const self = selfTabRecordBySession(s.mySessionId);
			const marker = markerFromIdentity(self);
			const originSessionId = self ? reportTargetOf(self.record, openRegistry().load()) : null;
			if (!marker || !originSessionId) {
				return textResult(
					"Error: not a dispatched tab with an owning PM (no dispatched marker or no active PM for the owning project) — tab_urgent only works in dispatched tabs; there is no PM to wake. End your turn normally instead.",
				);
			}
			if (!s.mySessionId) {
				return textResult("Error: current session has no id; cannot route the urgent wake.");
			}
			const project = (process.cwd().replace(/\/+$/, "").split("/").pop() || process.cwd()) as string;
			const outcome = sendUrgentWake({
				originSessionId,
				sessionId: s.mySessionId,
				label: marker?.label ?? "tab",
				project,
				reason: params.reason,
				fact: params.fact,
				mailboxDir: marker?.mailbox ?? s.mailboxDir,
				stateRoot: resolveStateRoot(),
			});
			return textResult(outcome.message);
		},
	});

	pi.registerTool({
		name: "return_project",
		label: "Mail report to dispatching session",
		description: RETURN_PROJECT_DESCRIPTION,
		parameters: Type.Object({
			report: Type.String({ description: "Report following the [RETURN REPORT | ...] skeleton." }),
		}),
		async execute() {
			// 补录十三④：return_project 退役（schema 兼容期保留）。投递是扩展的
			// 机械职责：回合结束（agent_settled）自动打包最后一条正文投邮箱。
			return textResult(
				"return_project is retired (补录十三 通信架构 v2). Delivery is mechanical now: " +
					"ending your turn IS the delivery — the extension automatically mails your final reply to the " +
					'dispatching session. Optionally mark the kind with a final line "kind: 结论|提问|中间叙述" ' +
					"(unmarked = 结论). Nothing was mailed by this call.",
			);
		},
	});

	pi.registerTool({
		name: "ask_user",
		label: "Ask the user via the steward session",
		description: ASK_USER_DESCRIPTION,
		parameters: Type.Object({
			question: Type.String({
				description: "The question for the user. One decision per call; state the options and the trade-off.",
			}),
		}),
		async execute() {
			// 补录十三④：ask_user 退役（schema 兼容期保留）。提问与结论同管线：
			// 把问题写成最终消息（末行 kind: 提问），回合结束扩展自动投递，
			// 用户答复经 [steer from dispatcher] 回来。
			return textResult(
				"ask_user is retired (补录十三 通信架构 v2). Delivery is mechanical now: " +
					'end your turn with the question as your final message and mark it with a final line "kind: 提问" ' +
					"(unmarked finals are delivered as 结论). The user sees it directly as a card, and their answer " +
					"comes back as a [steer from dispatcher] message. Nothing was mailed by this call.",
			);
		},
	});
}
