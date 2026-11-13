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
import { insideTmux } from "../tabs/tabs.ts";
import { ctlSocketPath, sessionIdFromSessionFile } from "../domain/snapshot.ts";
import type { SignalKind } from "../domain/watchdog-core.ts";
import {
	DISPOSITIONS,
	loadMergedDeliveryLedger,
	applyEventOverlay,
	ackDelivery,
	resolveStateRoot,
} from "../domain/dispositions.ts";
import { readProjection } from "../domain/projection.ts";
import { emitEvent, projectForTab } from "../core/events.ts";
import { mergeAckCandidates, resolveAckTarget, type AckCandidate } from "../domain/ack-target.ts";
import {
	annotateByIdsOnDisk,
	annotateEventOnDisk,
	annotatePendingByKindOnDisk,
	loadEvents,
	resolveWatchdogStateRoot,
} from "../supervision/watchdog.ts";
import { projectName } from "../dispatch/dispatch.ts";
import { tmuxUnavailableMessage, refreshQuestionStatus, type ExtensionState } from "../core/context.ts";

export function registerSupervisionTools(pi: ExtensionAPI, s: ExtensionState): void {
	pi.registerTool({
		name: "tab_ack",
		label: "Acknowledge a tab delivery in the §6 disposition ledger",
		description:
			"Mark the disposition of a tab delivery (§6): only writes the disposition record — zero LLM, no judgment, " +
			"nothing is sent back to the tab. Works offline too: a closed/exited tab's deliveries remain disposable " +
			"(identity resolution no longer requires a live window). Identify the target with ONE of: deliveryId " +
			"(preferred, one at a time — no batch), windowId (live tab), label, sessionId. A label/sessionId matching " +
			"several pending deliveries is an explicit error listing the candidate ids. Dispositions: 待处置 (default, " +
			"every delivery is recorded on arrival) / 已交付 / 有欠账 (auto-creates an open item whose description is the " +
			"note verbatim; cleared by re-acking to 已交付/已放弃) / 需追问 / 已放弃. Idempotent (same outcome + same note " +
			"= no-op); every real change is kept in the record's history. The note is stored verbatim as the origin wrote " +
			"it — missing notes get a programmatic fallback, never generated content.",
		parameters: Type.Object({
			windowId: Type.Optional(
				Type.String({ description: "tmux window id of a LIVE tab (from tab_board). Legacy path: acts on that tab's newest pending delivery." }),
			),
			deliveryId: Type.Optional(
				Type.String({ description: "Delivery id (from tab_board --detail / portfolio). Preferred identifier; works for closed/exited tabs. One at a time." }),
			),
			label: Type.Optional(
				Type.String({ description: "Tab label (works offline). Errors out if several pending deliveries match — pass deliveryId instead." }),
			),
			sessionId: Type.Optional(
				Type.String({ description: "Tab session id (works offline). Errors out if several pending deliveries match." }),
			),
			outcome: Type.String({
				description: "Disposition: 待处置 | 已交付 | 有欠账 | 需追问 | 已放弃",
				enum: [...DISPOSITIONS],
			}),
			note: Type.Optional(Type.String({ description: "Origin's own note, stored verbatim. Missing → programmatic fallback." })),
		}),
		async execute(_id, params) {
			const outcome = params.outcome as (typeof DISPOSITIONS)[number];
			if (!DISPOSITIONS.includes(outcome)) {
				return textResult(`Error: outcome must be one of ${DISPOSITIONS.join(" / ")}.`);
			}
			if (!s.mySessionId) return textResult("Error: no session id; the disposition ledger is per-origin-session.");
			// 单 2（方案 D）：身份解析与活性解耦——不再一上来就要求 insideTmux + 活窗。
			// 活窗路径（windowId）保持旧行为与旧文案；离线路径按 deliveryId/label/sessionId 解析。
			let liveLabel: string | undefined;
			let liveProject: string | undefined;
			let liveSessionId: string | undefined;
			if (params.windowId) {
				if (!insideTmux()) return textResult(`Error: ${tmuxUnavailableMessage()}`);
				const tabs = s.registry.reconcile(await s.tmux.listWindows());
				const tab = tabs.find((t) => t.windowId === params.windowId);
				if (!tab) return textResult(`Error: window ${params.windowId} is not a managed tab (unknown or gone).`);
				liveLabel = tab.label;
				liveProject = tab.project;
				liveSessionId = tab.sessionFile ? sessionIdFromSessionFile(tab.sessionFile) : undefined;
			}
			const ledger = loadMergedDeliveryLedger(s.mySessionId);
			// P3a：事件投影叠加（ack 目标解析与幂等判断以事件 fold 权威态为准）。
			// 叠加也会把「仅事件存在」的投递合成台账记录（离线路径必需）。
			let proj: ReturnType<typeof readProjection> | undefined;
			try {
				proj = readProjection();
				if (!proj.degraded) applyEventOverlay(ledger, proj);
			} catch {
				/* 投影不可用：按旧账本回放口径 ack（保守不丢目标） */
			}
			// 候选并集（台账 ∪ 事件投影；同 id 合并）。label/sessionId 缺省时只按 deliveryId 找。
			const labelScope = liveLabel ?? params.label;
			const wideLedgerRecords = Object.values(ledger.deliveries).filter((d) =>
				params.deliveryId
					? d.id === params.deliveryId
					: labelScope
						? d.tab === labelScope
						: params.sessionId
							? d.sessionId === params.sessionId
							: false,
			);
			const ledgerRecords = wideLedgerRecords;
			const eventRecords = labelScope && proj && !proj.degraded
				? [...(proj.tabs.get(labelScope)?.unacked.values() ?? [])]
				: [];
			const candidates: AckCandidate[] = labelScope
				? mergeAckCandidates(labelScope, liveSessionId ?? params.sessionId, wideLedgerRecords, eventRecords)
				: wideLedgerRecords.map((d) => ({
						id: d.id,
						tab: d.tab,
						...(d.sessionId ? { sessionId: d.sessionId } : {}),
						...(d.kind ? { kind: d.kind } : {}),
						...(d.settledAt ? { settledAt: d.settledAt } : {}),
						...(d.disposition ? { disposition: d.disposition } : {}),
						...(d.voided ? { voided: true } : {}),
						source: "ledger" as const,
					}));
			const resolved = resolveAckTarget(
				{
					...(params.deliveryId ? { deliveryId: params.deliveryId } : {}),
					...(params.label ? { label: params.label } : {}),
					...(params.sessionId ? { sessionId: params.sessionId } : {}),
					...(liveLabel ? { liveLabel } : {}),
				},
				candidates,
			);
			if (!resolved.ok) return textResult(`Error: ${resolved.error}`);
			const target = resolved.target;
			const res = ackDelivery(ledger, {
				deliveryId: target.id,
				tab: target.tab,
				outcome,
				...(params.note ? { note: params.note } : {}),
				by: `${projectName(process.cwd())} origin`,
				now: new Date().toISOString(),
			});
			if (!res.ok) return textResult(`Error: ${res.error}`);
			// P3a：不再写旧格式账本文件——ack 事件即处置账目（单一事实来源）
			// 事件日志：ack 蕴含 consume（处置即已读，§3.3 拍板）
			const projectOfTarget = liveProject ?? projectForTab(target.tab);
			emitEvent({
				type: "ack",
				tab: target.tab,
				...(projectOfTarget ? { project: projectOfTarget } : {}),
				...((target.sessionId ?? liveSessionId) ? { sessionId: target.sessionId ?? liveSessionId } : {}),
				deliveryId: res.record.id,
				disposition: res.record.disposition,
				note: res.record.note,
				by: `${projectName(process.cwd())} origin`,
				// 离线处置留痕：无活窗（或投递来自已退 tab）时标 offline，审计可辨
				offline: !liveLabel,
				...(target.summary ? { summary: target.summary } : {}),
			});
			// ack 蕴含 consume（BOARD-EVENTS-UNIFY §3.3）：kind:提问 处置即已读，
			// 待答路由同步撤卡（不需再 @N 回答）。
			if (res.record.kind === "提问") {
				for (const q of s.board.list()) {
					if (q.mailId === res.record.id) s.board.remove(q.n);
				}
				refreshQuestionStatus(s);
			}
			const r = res.record;
			return textResult(
				(res.changed ? `Recorded: ` : `No-op (idempotent): `) +
					`delivery ${r.id} (tab ${r.tab}, kind:${r.kind}) → ${r.disposition}` +
					(r.openItem ? `; open item created: ${r.openItem}` : r.disposition === "已交付" || r.disposition === "已放弃" ? "; any open item cleared" : "") +
					`. Note: ${r.note}`,
			);
		},
	});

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
}
