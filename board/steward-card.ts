/**
 * steward-card — P1 1.5：大管家镜头卡 + 台账块注入（DESIGN-STEWARDS §6/§10）。
 *
 * 镜头判定选型（渲染视角，非 1.4 的寻址问题）：**无派遣身份的会话** ——
 * 身上无 TAB_ENV_VAR 派遣标记 且 自己会话里无 enter 面包屑（resolveStewardRef
 * 同口径）＝「没人派我、我不是任何 tab」＝ origin 席位 → 大管家镜头。
 * 被派遣会话（任务 tab / 1.3 供给的项目管家）不渲染本卡：tab 保持既有看板
 * 不变（红线），项目管家走 PM 镜头 = 现有看板 + 自动 project 过滤（board.ts）。
 *
 * 注入机制与看板卡同构：input 搭便车（triggerTurn:false）+ session_compact 后
 * 重注（台账块「不参与压缩」的实现形态：条目不豁免压缩，但压缩后确定性重注，
 * 零 LLM）。全部数据 = 事件投影 fold，单一数据源，无新事件类型。
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { TAB_ENV_VAR } from "../infra/tabs.ts";
import { parseTabMarker } from "../dispatch/dispatch.ts";
import { openRegistry } from "../domain/ownership.ts";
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

/** 本会话是否按大管家镜头渲染（机械判定；见文件头选型说明）。 */
export function isStewardLens(entries: unknown[], env: Record<string, string | undefined> = process.env): boolean {
	if (parseTabMarker(env[TAB_ENV_VAR])) return false;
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
	const records = registry
		.load()
		.filter((r) => !r.releasedAt)
		.map((r) => ({ label: r.label, project: r.project, sessionId: r.sessionId, windowId: r.windowId }));
	const proj = readProjection(stateRoot);
	const edges = collectRouteEdges(stateRoot);
	// 活席集（展示层口径）：投影 phase=running 的标签（卡路径不拉 tmux，真活窗判定留给
	// tab_board 全量；此处只用于折叠陈旧路由边，2026-11-19）。活窗为 0 时不全列任何边。
	const activeLabels = new Set<string>([
		...[...proj.tabs.values()].filter((t) => t.phase === "running").map((t) => t.tab ?? ""),
	]);
	activeLabels.delete("");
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
const injectStewardCard = (pi: ExtensionAPI, entries: unknown[]): void => {
	if (!isStewardLens(entries)) return;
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
	// input 搭便车：大管家说话时镜头随回合入上下文（不独立起回合）
	pi.on("input", (_event, ctx) => {
		injectStewardCard(pi, ctx.sessionManager.getEntries());
		return undefined;
	});
	// 压缩后重注：台账块「不参与压缩」的实现形态——确定性重注，零 LLM
	pi.on("session_compact", (_event, ctx) => {
		injectStewardCard(pi, ctx.sessionManager.getEntries());
	});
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
			const text = buildStewardLensText(ctx.sessionManager.getEntries());
			pi.sendMessage(
				{ customType: MSG_STEWARD_BOARD, content: text, display: true, details: { at: new Date().toISOString(), manual: true } },
				{ triggerTurn: false },
			);
		},
	});
}
