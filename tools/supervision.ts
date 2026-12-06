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
import {
	DISPOSITIONS,
	loadMergedDeliveryLedger,
	applyEventOverlay,
	ackDelivery,
	resolveStateRoot,
	type Disposition,
} from "../domain/dispositions.ts";
import { readProjection } from "../domain/projection.ts";
import { anchorWakeBaseline } from "../board/board.ts";
import { emitEvent, projectForTab } from "../core/events.ts";
import {
	mergeAckCandidates,
	resolveAckTarget,
	gatherAllCandidates,
	resolveAckBatchFrom,
	type AckCandidate,
} from "../domain/ack-target.ts";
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
		deliveryId?: string;
		tab?: string;
		label?: string;
		sessionId?: string;
		deliveryIds?: string[];
		outcomes?: string[];
		from?: string;
		outcome: string;
		note?: string;
		notes?: string[];
	}
	pi.registerTool({
		name: "tab_ack",
		label: "Acknowledge a tab delivery in the §6 disposition ledger",
		description:
			"Mark the disposition of tab delivery(ies) in the §6 ledger: only writes disposition records — zero LLM, " +
			"no judgment, nothing is sent back to the tab. Works offline too. THREE forms:\n" +
			"1) Single (legacy): identify ONE delivery with deliveryId (preferred) / tab (live) / label / sessionId.\n" +
			"2) Batch by ids: deliveryIds[] + outcomes[] (same length, per-item) — or omit outcomes to apply the single " +
			"outcome to all ids. An invalid id fails alone and does NOT block the rest; the result lists successes and " +
			"failures separately.\n" +
			"3) Batch by label: from=<label> applies ONE outcome to ALL pending deliveries under that label (settled " +
			"and dead-letter excluded), returning the per-item list.\n" +
			"note applies to all items in batch form (or notes[] aligned with deliveryIds). Dispositions: 待处置 " +
			"(default) / 已交付 / 有欠账 (auto-creates an open item whose description is the note verbatim; cleared by " +
			"re-acking to 已交付/已放弃) / 需追问 / 已放弃. Idempotent (same outcome + same note = no-op); every real " +
			"change is kept in the record's history. The note is stored verbatim — missing notes get a programmatic " +
			"fallback, never generated content.",
		parameters: Type.Object({
			tab: Type.Optional(
				Type.String({ description: "Tab id (T-number), label, or project path of a LIVE tab (from tab_board). Acts on that tab's newest pending delivery. Single form only." }),
			),
			deliveryId: Type.Optional(
				Type.String({ description: "Delivery id (from tab_board --detail / tab_ledger). Preferred identifier for the SINGLE form; works for closed/exited tabs." }),
			),
			label: Type.Optional(
				Type.String({ description: "Tab label (works offline). Single form: errors out if several pending deliveries match — pass deliveryId or deliveryIds instead." }),
			),
			sessionId: Type.Optional(
				Type.String({ description: "Tab session id (works offline). Errors out if several pending deliveries match." }),
			),
			deliveryIds: Type.Optional(
				Type.Array(Type.String(), {
					description: "Batch by ids: list of delivery ids (from tab_board --detail / tab_ledger). Pair with outcomes[] (same length) or omit outcomes for same-outcome-for-all. Single invalid id fails alone, does not block the rest.",
				}),
			),
			outcomes: Type.Optional(
				Type.Array(Type.String({ enum: [...DISPOSITIONS] }), {
					description: "Per-item outcomes aligned with deliveryIds (same length). Omit to apply the single outcome to all ids.",
				}),
			),
			from: Type.Optional(
				Type.String({ description: "Batch by label: apply the single outcome to ALL pending deliveries under this tab label at once; returns the per-item list. Mutually exclusive with deliveryId/deliveryIds/tab." }),
			),
			outcome: Type.String({
				description: "Disposition: 待处置 | 已交付 | 有欠账 | 需追问 | 已放弃",
				enum: [...DISPOSITIONS],
			}),
			note: Type.Optional(Type.String({ description: "Origin's own note, stored verbatim. Missing → programmatic fallback. In batch form applies to all items." })),
			notes: Type.Optional(
				Type.Array(Type.String(), {
					description: "Per-item notes aligned with deliveryIds (same length). Omit to use the shared note for all.",
				}),
			),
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
			const ids = params.deliveryIds;
			const outcomes = params.outcomes as (typeof DISPOSITIONS)[number][] | undefined;
			const batchFrom = params.from;
			const isBatchIds = Array.isArray(ids) && ids.length > 0;
			// 形态互斥校验：from / deliveryIds / 单笔标识不混用
			if (batchFrom && (isBatchIds || params.deliveryId || params.tab || params.label || params.sessionId)) {
				return textResult("Error: from=<label> is a standalone batch form; do not combine it with deliveryId/deliveryIds/tab/label/sessionId.");
			}
			if (isBatchIds && (params.deliveryId || params.tab || params.label || params.sessionId)) {
				return textResult("Error: deliveryIds is the batch form; do not combine it with deliveryId/tab/label/sessionId.");
			}
			if (outcomes && !isBatchIds) {
				return textResult("Error: outcomes[] only applies to the deliveryIds batch form.");
			}
			if (isBatchIds && outcomes && outcomes.length !== ids!.length) {
				return textResult(`Error: outcomes (${outcomes.length}) must match deliveryIds length (${ids!.length}), or omit outcomes to apply one outcome to all ids.`);
			}
			if (outcomes?.some((o) => !DISPOSITIONS.includes(o))) {
				return textResult(`Error: outcomes must each be one of ${DISPOSITIONS.join(" / ")}.`);
			}
			if (!isBatchIds && !batchFrom && !rawOutcome) {
				return textResult(`Error: outcome is required (or use deliveryIds+outcomes / from=<label> batch forms).`);
			}
			if (params.notes && !isBatchIds) {
				return textResult("Error: notes[] only applies to the deliveryIds batch form.");
			}
			if (params.notes && (!Array.isArray(params.notes) || params.notes.length !== ids!.length)) {
				return textResult(`Error: notes (${params.notes.length}) must match deliveryIds length (${ids!.length}), or use one shared note.`);
			}
			if (!s.mySessionId) return textResult("Error: no session id; the disposition ledger is per-origin-session.");
			// 单 2（方案 D）：身份解析与活性解耦——不再一上来就要求 insideTmux + 活窗。
			// 活窗路径（tab）保持旧行为与旧文案；离线路径按 deliveryId/label/sessionId 解析；
			// 批量形态（deliveryIds / from=<label>，补录二十九）纯离线，不与活窗路径混用。
			let liveLabel: string | undefined;
			let liveProject: string | undefined;
			let liveSessionId: string | undefined;
			if (params.tab) {
				// 窗 id 退役单（2026-12-01）：统一寻址层（T 号/label/项目路径；窗 id fail-closed 拒绝）。
				const addr = resolveTabAddress(params.tab, openRegistry().load() as AddressableRow[]);
				if (!addr.ok) return textResult(addr.error);
				if (!insideTmux()) return textResult(`Error: ${tmuxUnavailableMessage()}`);
				const tabs = s.registry.reconcile(await s.tmux.listWindows());
				// Row lookup by the resolved row's physical key via the Layer-1
				// controlled join exit (gate 2 scan 3).
				const tab = rowByPhysicalKey(tabs, physicalKeyOf(addr.row));
				if (!tab) return textResult(`Error: tab ${addr.display} is not a managed tab (unknown or gone).`);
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

			// 逐笔写路径（批量与单笔共用同一套；补录二十九只加批量入口，不动写语义）：
			// ackDelivery（幂等 + open item 联动）→ ack 事件双写 → kind:提问 撤卡。返回逐笔文本行。
			const ackOne = (target: AckCandidate, outc: Disposition, note: string | undefined, live: { project?: string; sessionId?: string } | undefined): string => {
				const res = ackDelivery(ledger, {
					deliveryId: target.id,
					tab: target.tab,
					outcome: outc,
					...(note ? { note } : {}),
					by: `${projectName(process.cwd())} origin${viaScript ? " (via codemode script)" : ""}`,
					now: new Date().toISOString(),
				});
				if (!res.ok) return `✗ ${target.id}: ${res.error}`;
				// P3a：不再写旧格式账本文件——ack 事件即处置账目（单一事实来源）
				// 事件日志：ack 蕴含 consume（处置即已读，§3.3 拍板）
				const projectOfTarget = live?.project ?? projectForTab(target.tab);
				emitEvent({
					type: "ack",
					tab: target.tab,
					...(projectOfTarget ? { project: projectOfTarget } : {}),
					...((target.sessionId ?? live?.sessionId) ? { sessionId: target.sessionId ?? live?.sessionId } : {}),
					// 自伤豁免血缘标记（假唤醒修复单 C，2026-11-28）：ack 事件的 originSessionId
					// = 本会话会话 id——fold 层据此判「本会话对自己派遣血缘的处置」，指纹层豁免
					// 该贡献（PM 自 ack 清账不翻转指纹）；他会话/用户 ack 不带本会话 id，照常翻转。
					...(s.mySessionId ? { originSessionId: s.mySessionId } : {}),
					deliveryId: res.record.id,
					disposition: res.record.disposition,
					note: res.record.note,
					by: `${projectName(process.cwd())} origin${viaScript ? " (via codemode script)" : ""}`,
					// 离线处置留痕：无活窗（或投递来自已退 tab）时标 offline，审计可辨
					offline: !liveLabel,
					...(target.summary ? { summary: target.summary } : {}),
				});
				// ack 蕴含 consume（BOARD-EVENTS-UNIFY §3.3）：kind:提问 处置即已读，
				// 待答路由同步撤卡（不需再 @编号 回答）。
				if (res.record.kind === "提问") {
					for (const q of s.board.list()) {
						if (q.mailId === res.record.id) s.board.remove(q.n);
					}
					refreshQuestionStatus(s);
				}
				const r = res.record;
				return (res.changed ? "" : "(no-op; idempotent) ") +
					`${r.id} (tab ${r.tab}, kind:${r.kind}) → ${r.disposition}` +
					(r.openItem ? `; open item created: ${r.openItem}` : r.disposition === "已交付" || r.disposition === "已放弃" ? "; any open item cleared" : "") +
					`. Note: ${r.note}`;
			};

			/* ---------- 批量形态 from=<label>：一键同判 ---------- */
			if (batchFrom) {
				const labelCandidates: AckCandidate[] = proj && !proj.degraded
					? mergeAckCandidates(batchFrom, undefined, Object.values(ledger.deliveries).filter((d) => d.tab === batchFrom), [...(proj.tabs.get(batchFrom)?.unacked.values() ?? [])])
					: Object.values(ledger.deliveries).filter((d) => d.tab === batchFrom).map((d) => ({
							id: d.id,
							tab: d.tab,
							...(d.sessionId ? { sessionId: d.sessionId } : {}),
							...(d.kind ? { kind: d.kind } : {}),
							...(d.settledAt ? { settledAt: d.settledAt } : {}),
							...(d.disposition ? { disposition: d.disposition } : {}),
							...(d.voided ? { voided: true } : {}),
							source: "ledger" as const,
						}));
				const batch = resolveAckBatchFrom(batchFrom, labelCandidates);
				if (!batch.ok) return textResult(`Error: ${batch.error}`);
				const lines = batch.targets.map((t) => {
					const body = ackOne(t, rawOutcome!, params.note, undefined);
					return body.startsWith("✗") ? body : `✓ ${body}`;
				});
				const ok = lines.filter((l) => l.startsWith("✓")).length;
				return textResult(`Batch (from=${batchFrom}, outcome=${rawOutcome}): ${ok}/${lines.length} processed.\n` + lines.join("\n"));
			}

			/* ---------- 批量形态 deliveryIds（逐笔 id 映射 / 同判简写） ---------- */
			if (isBatchIds) {
				const all = gatherAllCandidates(Object.values(ledger.deliveries), proj && !proj.degraded ? [...proj.tabs.values()] : []);
				const notes = params.notes as string[] | undefined;
				const lines = ids!.map((id, i) => {
					const outc = (outcomes ? outcomes[i] : rawOutcome)! as Disposition;
					const hit = all.find((c) => c.id === id);
					if (!hit) return `✗ ${id}: no delivery with id ${id}`;
					if (hit.voided) return `✗ ${id}: delivery ${id} is voided (dead-letter); ack would mix void and disposition`;
					const body = ackOne(hit, outc, notes ? notes[i] : params.note, undefined);
					return body.startsWith("✗") ? body : `✓ ${body}`;
				});
				const ok = lines.filter((l) => l.startsWith("✓")).length;
				return textResult(`Batch: ${ok}/${lines.length} processed.\n` + lines.join("\n"));
			}

			/* ---------- 单笔形态（老路径，零改动语义） ---------- */
			const outcome = rawOutcome!;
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
				by: `${projectName(process.cwd())} origin${viaScript ? " (via codemode script)" : ""}`,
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
				// 自伤豁免血缘标记（假唤醒修复单 C，同上）：本会话会话 id 随 ack 事件落盘。
				...(s.mySessionId ? { originSessionId: s.mySessionId } : {}),
				deliveryId: res.record.id,
				disposition: res.record.disposition,
				note: res.record.note,
				by: `${projectName(process.cwd())} origin${viaScript ? " (via codemode script)" : ""}`,
				// 离线处置留痕：无活窗（或投递来自已退 tab）时标 offline，审计可辨
				offline: !liveLabel,
				...(target.summary ? { summary: target.summary } : {}),
			});
			// ack 蕴含 consume（BOARD-EVENTS-UNIFY §3.3）：kind:提问 处置即已读，
			// 待答路由同步撤卡（不需再 @编号 回答）。
			if (res.record.kind === "提问") {
				for (const q of s.board.list()) {
					if (q.mailId === res.record.id) s.board.remove(q.n);
				}
				refreshQuestionStatus(s);
			}
			const r = res.record;
			// 锚点③（2026-11-26 唤醒触发面收紧单）：处置 = 管家自操作——未处置计数变化
			// 即刻入基线（作者免报：「唤醒只响应有事发生，不响应我处理过」同源）。仅真变更
			// 锚定（幂等 no-op 无看板变化可销）。
			if (res.changed) anchorWakeBaseline();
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
