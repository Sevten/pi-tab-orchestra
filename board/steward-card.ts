/**
 * steward-card — P1 1.5：大管家镜头卡 + 台账块注入（DESIGN-STEWARDS §6/§10）。
 *
 * 镜头判定选型（渲染视角，非 1.4 的寻址问题）：**无派遣身份的会话** ——
 * 无派遣身份（dispatchedForm=false，registry 行无 originSessionId）且自己会话里无 enter 面包屑（resolveStewardRef
 * 同口径）＝「没人派我、我不是任何 tab」＝ origin 角色 → 大管家镜头。
 * 被派遣会话（任务 tab / 1.3 供给的项目管家）不渲染本卡：tab 保持既有看板
 * 不变（红线），项目管家走 PM 镜头 = 现有看板 + 自动 project 过滤（board.ts）。
 *
 * 注入机制与看板卡同构：input 搭便车（triggerTurn:false）+ session_compact 后
 * 重注（台账块「不参与压缩」的实现形态：条目不豁免压缩，但压缩后确定性重注，
 * 零 LLM）。全部数据 = 事件投影 fold，单一数据源，无新事件类型。
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { dispatchedForm, selfTabRecordBySession } from "../core/self-tab.ts";
import { openRegistry } from "../domain/registry.ts";
import { prepareBoard } from "../domain/scope.ts";
import { fixedStateRoot } from "../core/events.ts";
import { readProjection } from "../domain/projection.ts";
import {
	buildStewardRollup,
	collectRouteEdges,
	renderLedgerBlock,
	renderStewardLens,
} from "../domain/steward-lens.ts";
import { resolveStewardRef, type EntryLike } from "../core/breadcrumbs.ts";
import type { ExtensionState } from "../context.ts";
import { Box, Text } from "@earendil-works/pi-tui";

export const MSG_STEWARD_BOARD = "steward-board";

/**
 * 本会话是否按大管家镜头渲染（机械判定；见文件头选型说明）。
 * 身份单账本迁移（2026-11-22）：非派遣形态 = dispatchedForm=false（registry 行无
 * originSessionId），env 派遣标记已退役；sessionId 取会话文件内含 uuid 口径
 *（selfTabRecordBySession 同 pinnedRoleOf）。 */
export function isStewardLens(
	entries: unknown[],
	_env: Record<string, string | undefined> = process.env,
	sessionId?: string,
): boolean {
	if (dispatchedForm(selfTabRecordBySession(sessionId))) return false;
	return resolveStewardRef(entries as EntryLike[]) === null;
}

/** 组装大管家镜头文本（确定性投影；投影降级时如实标注，宁缺勿假）。 */
export function buildStewardLensText(
	entries: unknown[],
	nowMs = Date.now(),
	stateRoot = fixedStateRoot(),
): string {
	const registry = openRegistry();
	const windowsAlive = new Set<string>(); // 活窗集在卡路径不可得（不拉 tmux，纯投影）；
	// 相位以投影/registry 推导：活窗判定留给 tab_board 全量，镜头行给相位三态近似。
	void windowsAlive;
	// 单一装配出口（2026-11-23 三修③）：镜头卡行集与 buildBoardText/tab_board 同源——
	// prepareBoard 一次组装 resolve+filter。镜头卡（/steward-board）本就是手动拉取，
	// 语义 = 全量目视；PM 域下经 prepareBoard 收窄到本会话血缘（与其他入口同口径）。
	const allRows = registry
		.load()
		.filter((r) => !r.releasedAt)
		.map((r) => ({ label: r.label, project: r.project, sessionId: r.sessionId, /** @internal - physical key (adapter-only) */ windowId: r.windowId }));
	const prepared = prepareBoard(allRows as never, {
		tabMarkerPresent: dispatchedForm(selfTabRecordBySession(undefined)),
		stewardRef: resolveStewardRef(entries as EntryLike[]),
		registryRows: (() => {
			try {
				return registry.load() as never;
			} catch {
				return [];
			}
		})(),
		cwd: process.cwd(),
	});
	const records = prepared.rows as typeof allRows;
	const proj = readProjection(stateRoot);
	const edges = collectRouteEdges(stateRoot);
	// 活窗集（展示层口径）：registry 未释放记录的 label 集 = 当前实际打开的窗口；
	// 卡路径不拉 tmux（真活窗判定留给 tab_board 全量），此处只用于折叠陈旧路由边
	// （2026-11-19 用户拍板收紧：弃投影 phase=running，改 registry 活窗集）。活窗为 0
	// 时不会全列任何边。
	const activeLabels = new Set<string>(records.map((r) => r.label));
	const ledger = renderLedgerBlock(edges, { activeLabels });
	if (proj.degraded) {
		return `[管家看板] 投影降级：${proj.reason}\n${ledger}`;
	}
	const rollup = buildStewardRollup({
		records,
		aliveWindowIds: new Set(records.map((r) => r.windowId)),
		tabs: proj.tabs as never,
		debts: proj.debts as never,
		edges,
	});
	void nowMs;
	return renderStewardLens(rollup, ledger);
}

/** 注入大管家镜头卡（triggerTurn:false；失败静默——显示层，与看板卡同纪律）。 */
const injectStewardCard = (pi: ExtensionAPI, entries: unknown[], sessionId?: string): void => {
	if (!isStewardLens(entries, undefined, sessionId)) return;
	try {
		const text = buildStewardLensText(entries);
		pi.sendMessage(
			{ customType: MSG_STEWARD_BOARD, content: text, display: true, details: { at: new Date().toISOString() } },
			{ triggerTurn: false },
		);
	} catch {
		return; // stale：放弃注入（新运行时自行接管）
	}
};

export function registerStewardCard(pi: ExtensionAPI, _s: ExtensionState): void {
	// 2026-11-21 看板合一拍板①②：镜头卡与台账块的**常态注入撤除**（input 搭便车
	// 与 session_compact 重注退役）——统一 [tab 看板] 是唯一常态注入面；镜头视角
	// 与台账经 /steward-board 手动按需拉取，正文 tab_history 按需拉。
	void injectStewardCard;
	// 渲染器：与看板卡同款 Box 风格
	pi.registerMessageRenderer<{ at?: string }>(MSG_STEWARD_BOARD, (message, { outputPad }, theme) => {
		const raw = typeof message.content === "string" ? message.content : "";
		const box = new Box(outputPad, 1, (t: string) => theme.bg("customMessageBg", t));
		box.addChild(new Text(raw, 0, 0));
		return box;
	});
	// 手动拉取（等同看板 /tab-board 的拉取兜底）
	pi.registerCommand("steward-board", {
		description: "Render the steward-lens board (ledger of route edges + per-project rollup) on demand.",
		handler: async (_args, ctx) => {
			const sid = ctx.sessionManager.getSessionId();
			const text = buildStewardLensText(ctx.sessionManager.getEntries());
			void sid;
			pi.sendMessage(
				{ customType: MSG_STEWARD_BOARD, content: text, display: true, details: { at: new Date().toISOString(), manual: true } },
				{ triggerTurn: false },
			);
		},
	});
}
