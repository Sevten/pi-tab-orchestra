/**
 * tools/supervision — 监督面工具注册（自 index.ts 巨石拆出，2026-11-14 重构单）。
 *
 * - tab_ack：§6 处置台账的 origin 标记（补录十七）——只写台账、零 LLM、
 *   零判断、不回 tab；默认作用于该 tab 最新「待处置」投递；幂等且留变更
 *   历史；单 2 方案 D：身份解析与活性解耦（离线可 ack）。
 * - watchdog_events：watchdog 告警反馈（real / false-alarm 标注），
 *   阈值校准的数据源。
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { textResult } from "../core/ui-util.ts";
import { insideTmux } from "../infra/tabs.ts";
import { physicalKeyOf, rowByPhysicalKey } from "../domain/registry.ts";
import { windowIndexOf, windowKeyOf } from "../core/tab-env.ts";
import { ctlSocketPath, sessionIdFromSessionFile } from "../domain/snapshot.ts";
import type { SignalKind } from "../domain/watchdog-core.ts";
import { DISPOSITIONS } from "../domain/dispositions.ts";
import { anchorWakeBaseline } from "../board/board.ts";
import { emitEvent, projectForTab } from "../core/events.ts";
import { resolveHistoryTarget } from "../domain/history-resolve.ts";
import { readSessionReading } from "../domain/session-reader.ts";
import { lastReplyOf, oneLineSummary } from "../domain/pending.ts";
import { parseKindMarker } from "../delivery/delivery.ts";
import {
	annotateByIdsOnDisk,
	annotateEventOnDisk,
	annotatePendingByKindOnDisk,
	loadEvents,
	resolveWatchdogStateRoot,
} from "../watchdog/watchdog.ts";
import { projectName } from "../dispatch/dispatch.ts";
import { tmuxUnavailableMessage, refreshQuestionStatus, type ExtensionState } from "../context.ts";
import { openRegistry } from "../domain/registry.ts";
import { loadUnmanagedConfig } from "../infra/adopt-auto.ts";
import { readFileSync } from "node:fs";
import { setTabRole, translateWindowIdsInMessage, isRoleAction, ROLE_ACTIONS, type RoleAction } from "../domain/role.ts";
import { checkHandsOnTarget, deriveActionCaller } from "../domain/convocation-action.ts";
import { resolveTabAddress, type AddressableRow } from "../domain/tab-address.ts";
import { type OwnIdentityFacts } from "../domain/role-identity-backfill.ts";

export function registerSupervisionTools(pi: ExtensionAPI, s: ExtensionState): void {
	/** ② 钉定角色写点身份回填（2026-11-20 拍板）：本进程会话事实（tab_role 工具侧；
	 *  与 /role 命令侧同口径）。tmux 不可用/窗 id 取不到时 undefined，行为同旧版。 */
	const ownIdentity = async (): Promise<OwnIdentityFacts | undefined> => {
		try {
			const windowId = await s.tmux.currentWindowId();
			return windowId
				? {
						tmuxWindowId: windowId,
						sessionId: s.mySessionId || undefined,
						sessionFile: s.mySessionFile || undefined,
					}
				: undefined;
		} catch {
			return undefined;
		}
	};
	/** tab_ack 参数形状（execute 改 rest 传参后手写镜像；与上方 Type.Object 对齐）。 */
	interface TabAckParams {
		tab?: string;
		label?: string;
		sessionId?: string;
		turnId?: string;
		outcome: string;
		note?: string;
		/** Retired addressing keys (kept for the one-release error hint). */
		deliveryId?: string;
		deliveryIds?: string[];
		from?: string;
		outcomes?: string[];
		notes?: string[];
	}
	pi.registerTool({
		name: "tab_ack",
		label: "Acknowledge a tab turn (pull-mode)",
		description:
			"Ack a worker turn so it leaves the board pending column. Addressing is sessionId + turnId " +
			"(omit turnId = the last turn). tab/label are only ways to find the sessionId. " +
			"Writes an ack event bound to that turn id — zero LLM, no judgment, nothing is sent back to the tab. " +
			"deliveryId addressing and the batch forms are retired: pass sessionId + turnId instead. " +
			"Dispositions: 待处置 / 已交付 / 有欠账 (creates an open item whose description is the note verbatim) / " +
			"需追问 / 已放弃. The note is stored verbatim; missing notes get a programmatic fallback.",
		parameters: Type.Object({
			tab: Type.Optional(
				Type.String({ description: "Tab id (T-number), label, or project path — only used to resolve the sessionId." }),
			),
			label: Type.Optional(Type.String({ description: "Tab label — only used to resolve the sessionId (works offline)." })),
			sessionId: Type.Optional(Type.String({ description: "Target tab session id (preferred addressing key)." })),
			turnId: Type.Optional(Type.String({ description: "Turn id (the assistant reply entry id). Omit = the last turn." })),
			outcome: Type.String({
				description: "Disposition: 待处置 | 已交付 | 有欠账 | 需追问 | 已放弃",
				enum: [...DISPOSITIONS],
			}),
			note: Type.Optional(Type.String({ description: "Origin's own note, stored verbatim. Missing → programmatic fallback." })),
			deliveryId: Type.Optional(Type.String({ description: "Retired — deliveryId addressing no longer exists." })),
			deliveryIds: Type.Optional(Type.Array(Type.String(), { description: "Retired — batch forms no longer exist." })),
			outcomes: Type.Optional(Type.Array(Type.String(), { description: "Retired — batch forms no longer exist." })),
			from: Type.Optional(Type.String({ description: "Retired — batch forms no longer exist." })),
			notes: Type.Optional(Type.Array(Type.String(), { description: "Retired — batch forms no longer exist." })),
		}),
		async execute(...execArgs: unknown[]) {
			const [_id, params] = execArgs as [string, TabAckParams];
			// codemode 脚本发起留痕（CODEMODE-PIPELINE §3）：嵌套调用带 parentToolCallId
			//（第 6 参 opts，本版 .d.ts 未声明时运行时仍传）→ by 加 " (via codemode script)"。
			const callOpts = execArgs[5] as { parentToolCallId?: string } | undefined;
			const viaScript = typeof callOpts?.parentToolCallId === "string" && callOpts.parentToolCallId !== "";
			const rawOutcome = params.outcome as (typeof DISPOSITIONS)[number] | undefined;
			if (rawOutcome !== undefined && !DISPOSITIONS.includes(rawOutcome)) {
				return textResult(`Error: outcome must be one of ${DISPOSITIONS.join(" / ")}.`);
			}
			if (params.deliveryId || (Array.isArray(params.deliveryIds) && params.deliveryIds.length > 0) || params.from) {
				return textResult(
					"Error: deliveryId addressing is retired. Pending is now derived from the session file; " +
						"pass sessionId + turnId (or omit turnId to ack the last turn).",
				);
			}
			if (params.outcomes || params.notes) {
				return textResult("Error: batch forms are retired. Ack one turn at a time with sessionId + turnId.");
			}
			if (!rawOutcome) return textResult("Error: outcome is required.");
			// Resolve the target session id: explicit sessionId first, then tab/label.
			let sessionId = params.sessionId?.trim() || undefined;
			let label = params.label?.trim() || undefined;
			if (params.tab) {
				const addr = resolveTabAddress(params.tab, openRegistry().load() as AddressableRow[]);
				if (!addr.ok) return textResult(addr.error);
				sessionId = sessionId ?? addr.row.sessionId;
				label = label ?? addr.row.label;
			}
			const resolved = resolveHistoryTarget(
				{ ...(label ? { label } : {}), ...(sessionId ? { sessionId } : {}) },
				{ registryTabs: openRegistry().load() },
			);
			if ("error" in resolved) return textResult(`Error: ${resolved.error}`);
			const targetSessionId = resolved.sessionId;
			if (!targetSessionId) return textResult("Error: could not resolve a sessionId for the target tab.");
			const targetLabel = resolved.label ?? label ?? targetSessionId;
			// Pull-mode leg B: ack is bound to a turn id (the assistant reply entry id).
			let turnId = params.turnId?.trim() || undefined;
			let summary: string | undefined;
			let kind: string | undefined;
			try {
				const reading = readSessionReading(resolved.sessionFile);
				const last = lastReplyOf(reading);
				if (!turnId) turnId = last?.turnId;
				if (last && last.turnId === turnId) {
					kind = parseKindMarker(last.text).kind;
					summary = oneLineSummary(last.text);
				}
			} catch {
				/* unreadable session file: keep explicit turnId, ack still records */
			}
			if (!turnId) return textResult(`Error: no assistant turn found for session ${targetSessionId}; pass turnId explicitly.`);
			const by = `${projectName(process.cwd())} origin${viaScript ? " (via codemode script)" : ""}`;
			const note = params.note?.trim() || DISPOSITION_FALLBACK_NOTE;
			// The ack event is the mark: board pending derivation folds turnId marks.
			const projectOfTarget = resolved.label ? projectForTab(resolved.label) : undefined;
			emitEvent({
				type: "ack",
				tab: targetLabel,
				...(projectOfTarget ? { project: projectOfTarget } : {}),
				sessionId: targetSessionId,
				turnId,
				disposition: rawOutcome,
				note,
				by,
				offline: true,
				...(summary ? { summary } : {}),
			});
			// U3 obligation closure (DESIGN-DELIVERY-LOOP §3.1): the ack IS the
			// disposition fact — one `report-acked` event bound to the same turnId
			// so pendingObligations() retires the row. Same write face as above.
			emitEvent({
				type: "report-acked",
				tab: targetLabel,
				...(projectOfTarget ? { project: projectOfTarget } : {}),
				sessionId: targetSessionId,
				turnId,
				disposition: rawOutcome,
				note,
				by,
			});
			// A question-kind turn is settled here: withdraw its card.
			if (kind === "提问") {
				for (const q of s.board.list()) {
					if (q.tabSessionId === targetSessionId) s.board.remove(q.n);
				}
				refreshQuestionStatus(s);
			}
			anchorWakeBaseline();
			return textResult(
				`Recorded: turn ${turnId} of ${targetLabel} (session ${targetSessionId}) → ${rawOutcome}` +
					(kind ? ` [kind:${kind}]` : "") +
					`. Note: ${note}`,
			);
		},
	});
	const DISPOSITION_FALLBACK_NOTE = "（origin 未附说明）";

	pi.registerTool({
		name: "watchdog_events",
		label: "Watchdog alert feedback",
		description:
			"List recent watchdog alert events and annotate each as a real problem or a false alarm. " +
			"Every [watchdog] wake-up mail cites event ids like {event wd-...}: after handling them, " +
			"annotate each with verdict 'real' or 'false-alarm'. This feedback log (watchdog-events.json) " +
			"is the data source for calibrating watchdog thresholds; unannotated events are noise candidates.",
		parameters: Type.Object({
			tail: Type.Optional(Type.Number({ description: "List only the newest N events (default 20)." })),
			annotateId: Type.Optional(
				Type.String({ description: "Event id to annotate (from a [watchdog] mail or a previous listing)." }),
			),
			annotateIds: Type.Optional(
				Type.Array(Type.String(), {
					description: "Batch: explicit event id list to annotate (per-item result echoed).",
				}),
			),
			annotateKind: Type.Optional(
				Type.String({
					description:
						"Batch: annotate all PENDING (unannotated) events of this kind (e.g. err-burst). " +
						"Only touches unannotated events — never overrides existing verdicts.",
				}),
			),
			verdict: Type.Optional(
				Type.String({ description: '"real" (true problem) or "false-alarm". Required with annotateId/Ids/Kind.' }),
			),
		}),
		async execute(_id, params) {
			const root = resolveWatchdogStateRoot();
			const annotateTarget = params.annotateId || params.annotateIds?.length || params.annotateKind;
			let note = "";
			if (annotateTarget) {
				if (params.verdict !== "real" && params.verdict !== "false-alarm") {
					return textResult('Error: verdict must be "real" or "false-alarm".');
				}
				if (params.annotateKind) {
					const annotated = annotatePendingByKindOnDisk(root, params.annotateKind as SignalKind, params.verdict);
					note += annotated.length
						? `\nBatch by kind ${params.annotateKind}: annotated ${annotated.length} pending event(s) as ${params.verdict}: ${annotated.join(", ")}`
						: `\nBatch by kind ${params.annotateKind}: no pending events matched (nothing changed).`;
				}
				if (params.annotateIds?.length) {
					const results = annotateByIdsOnDisk(root, params.annotateIds, params.verdict);
					note +=
						"\nBatch by ids:\n" +
						results.map((r) => `- ${r.id}: ${r.status}`).join("\n");
				}
				if (params.annotateId) {
					const changed = annotateEventOnDisk(root, params.annotateId, params.verdict);
					note += changed
						? `\nAnnotated ${params.annotateId} as ${params.verdict}.`
						: `\nNo change: ${params.annotateId} not found or already annotated.`;
				}
			}
			const events = loadEvents(root).slice(-(params.tail ?? 20)).reverse();
			const lines = events.map(
				(e) =>
					`${e.verdict ? `[${e.verdict}]` : "[pending]"} ${e.id} ${e.kind} ${e.tabLabel} (${e.tabProject}) @${e.at} — ${e.detail}`,
			);
			return textResult(
				(lines.length ? lines.join("\n") : "No watchdog events recorded yet.") + note,
			);
		},
	});

	// tab_role（2026-11-19 用户拍板）：agent 侧角色操作。语义与 /role 命令同一共享核心
	// （domain/role.ts setTabRole）：一项目一 PM（重复时提示不硬拒，显式角色 last-write-wins）、
	// 每次改动 emitEvent system(role-set) 留痕（by:"agent:tab_role"，人侧为 "user:/role"——
	// 两署名共用同一事件流，即本地审计形态）。覆盖 tab_spawn role:"pm" 之外的
	// 「只罢黜/降级不重建」场景。
	const TAB_ROLE_DESCRIPTION =
		"Set / demote a managed tab's role: action pm | worker (clear is accepted as a retired alias of worker). " +
		'Semantics identical to the human-side /role command (shared core, role-collapse P1 2026-11-25): single role field {pm, worker}, default worker. ' +
		"One project holds one PM role: promoting pm while another live PM exists is HARD-REFUSED — re-run with --force to take over (the old PM role is demoted to worker in the same action, event-traced). " +
		"Every change emits a system(role-set) event signed by agent:tab_role; the human /role command signs " +
		"user:/role — both feed the same local audit stream. " +
		'Demote-only scenarios that tab_spawn role:"pm" (demote + rebuild combo) does not cover.';
	pi.registerTool({
		name: "tab_role",
		label: "Set / clear a tab's role (agent-side /role)",
		description: TAB_ROLE_DESCRIPTION,
		parameters: Type.Object({
			// 隐式本窗（identity-backfill ④，2026-11-24）：windowId 可省略 → 默认目标=本窗
			// （TMUX_PANE 自证）。显式目标形态不变。
			tab: Type.Optional(Type.String({ description: "Target tab by tab id (T-number), label (exact or unique prefix), or project path — from tab_board. Omit = this window itself (TMUX_PANE self-resolved). Window/pane ids are retired and refused." })),
			action: Type.Union(
				ROLE_ACTIONS.map((a) => Type.Literal(a)),
				{ description: "pm = pin as project manager role (one per project — hard-refused if another live PM exists, pass force to take over and demote the old PM to worker); worker = demote to worker; clear = retired alias of worker." },
			),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			if (!insideTmux()) return textResult(`Error: ${tmuxUnavailableMessage()}`);
			const action: string = params.action;
			if (!isRoleAction(action)) {
				return textResult(`Error: role action takes pm | worker (got "${action}").`);
			}
			// M5 动手面跨项目拒（2026-11-20 拍板）：他项目行改角色 = 角色治理越权，机械拒+召集引导。
			const roleTabs = s.registry.reconcile(await s.tmux.listWindows());
			// 窗 id 退役单（2026-12-01）：统一寻址层；隐式本窗（identity-backfill ④）：tab 缺省 → 本窗自证。
			let targetWindowId: string;
			if (params.tab) {
				const addr = resolveTabAddress(params.tab, roleTabs as AddressableRow[]);
				if (!addr.ok) return textResult(addr.error);
				targetWindowId = physicalKeyOf(addr.row) ?? "";
			} else {
				const selfId = await s.tmux.currentWindowId();
				if (!selfId) {
					return textResult("Error: no target given and this process is not inside tmux (cannot self-resolve). Provide the tab parameter.");
				}
				targetWindowId = selfId;
			}
			const m5Deny = checkHandsOnTarget("tab_role", targetWindowId, {
				caller: deriveActionCaller(roleTabs, ctx?.sessionManager?.getSessionId?.(), process.cwd()),
				registryRows: roleTabs,
			});
			if (m5Deny) return textResult(m5Deny);
			const alive = await s.tmux.listWindows();
			const readText = (f: string) => {
				try {
					return readFileSync(f, "utf8");
				} catch {
					return "";
				}
			};
			const outcome = await setTabRole(
				{
					listTabs: () => s.registry.reconcile(alive),
					patch: (id, patch) => s.registry.patch(id, patch),
					currentWindowId: () => s.tmux.currentWindowId(),
					excluded: (id) => loadUnmanagedConfig().excluded.has(id),
					...(await (async () => { const oi = await ownIdentity(); return oi ? { ownIdentity: oi } : {}; })()),
				},
				targetWindowId,
				action as RoleAction,
				"agent:tab_role",
			);
			// 呈现层翻译（三件套②；窗 id 退役单收敛）：回执里的裸窗 id → 「T号·窗名」人机形态。
			const idxByWid = new Map(alive.map((w) => [windowKeyOf(w), windowIndexOf(w)] as const));
			return textResult(translateWindowIdsInMessage(outcome.message, alive, idxByWid));
		},
	});
}
