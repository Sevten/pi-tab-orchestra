/**
 * unified-compaction — unified 压缩管线（2026-11-24 /compact 对齐重构单）。
 *
 * 用户拍板：「在 /compact 基础上优化，至少大部分维持 /compact 效果」。
 * 重构方向：**LLM 摘要内核整体切换为 pi 原生 compact()**——七段 EXACT format
 * （Goal 多条 / Constraints & Preferences / Progress 三子段 / Key Decisions /
 * Next Steps / Critical Context）、UPDATE 累积语义（PRESERVE all + 增量合并 +
 * In Progress→Done 迁移）、split-turn 双段各自摘要机械合并（Turn Context），
 * 全部与 /compact 逐字节同源；分拣员填槽范式、机械审计、钳制、蒸发段整体退役
 * （拍板①「彻底抛弃 /unified 之前的全部逻辑」）。
 *
 * /unified 独有价值保留（/compact 没有的增益，2026-11-25 差异面清理单后）：
 * ① 拦截来源区分：只有扩展发起（/unified、tab_compact 遥控）才拦截——原生
 *    /compact 与自动压缩不拦截（拦截标志 TTL 语义不变，换的只是摘要生成内核）；
 * ② 项目上下文一行 customInstructions（本扩展角色形态的自报，软提示非硬钳）。
 * （已拆除：卡尾活看板卡——看板到达模型有三通道：回合末自动推送 / idle+搭便车线 /
 * 用户转发；压缩时刻基线无增量价值。差异面仅剩拦截区分 + 一行自报 + 体积收敛软指令。）
 *
 * 退役面（拍板①）：skeletonInstructions/auditSkeleton/clampSkeleton/EVAPORATED_
 * SECTIONS/extractSkeletonBaseline/previousSkeleton/emptyMaterialDeclaration/
 * selectCompactionMessages（split-turn 口径由原生 compact() 双段路径承接）。
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { compact as nativeCompact } from "@earendil-works/pi-coding-agent";
import { debugLog } from "../core/debug.ts";
import { notifyQuiet } from "../core/ui-util.ts";
import { auditCompactionExit } from "./compaction-audit.ts";
import {
	convergenceInstructions,
	extractRetainSet,
	injectVolumeHeader,
} from "./compaction-convergence.ts";

/** 结构化事件类型（与新旧版 pi 的 SessionBeforeCompactEvent 均兼容；本仓
 * node_modules 是 0.85.1 旧类型，不导出该事件类型，故本地声明 + 注册处收窄）。 */
export type CompactEvent = {
	preparation: {
		messagesToSummarize: unknown[];
		/** split-turn 的轮前缀段（cut 点落在轮中时，本轮轮头到 cut 点之间的消息）。 */
		turnPrefixMessages?: unknown[];
		/** 本次压缩是否切在轮中（pi findCutPoint 的 isSplitTurn）。 */
		isSplitTurn?: boolean;
		firstKeptEntryId: string;
		tokensBefore: number;
		previousSummary?: string;
		settings: { reserveTokens: number };
	};
	branchEntries: unknown[];
	signal?: AbortSignal;
};

export interface UnifiedCompactionDeps {
	/** 看板侧会话 id（board.ts 模块级 lastSessionId 的读写通道）。 */
	getLastSessionId(): string | undefined;
	setLastSessionId(id: string): void;
}

export function createUnifiedCompaction(deps: UnifiedCompactionDeps) {
	/**
	 * unified 拦截标志：仅扩展自己发起的压缩（/unified、tab_compact 遥控）置位；
	 * session_before_compact 见标志才返回 unified 摘要并清除。原生 /compact
	 * 与自动溢出压缩无标志 → 不拦截，走内置管线（同一 compact() 内核，产出同构）。
	 * 带时间戳：发起后压缩迟迟未发生的边界下，标志过期自动失效，不劫持原生压缩。
	 */
	const UNIFIED_FLAG_TTL_MS = 5 * 60 * 1000;
	let unifiedNextCompactAt = 0;
	const requestUnified = (): boolean => {
		unifiedNextCompactAt = Date.now();
		return true;
	};
	const consumeUnified = (): boolean => {
		if (unifiedNextCompactAt && Date.now() - unifiedNextCompactAt <= UNIFIED_FLAG_TTL_MS) {
			unifiedNextCompactAt = 0;
			return true;
		}
		unifiedNextCompactAt = 0;
		return false;
	};

	/**
	 * unified 摘要内核（2026-11-24 /compact 对齐重构单）：直接调 pi 原生
	 * compact()——七段结构 / UPDATE 累积 / split-turn 双段合并 / 文件清单全部
	 * 与 /compact 同源同构；customInstructions 只注入一行项目形态自报（软提示）。
	 * 返回 undefined = 真空窗（两窗口合计 0 条），不调 LLM 交回原生决策（补录三十三②）。
	 */
	const buildUnified = async (
		event: CompactEvent,
		ctx: ExtensionContext,
	): Promise<{ summary: string; usage?: unknown } | undefined> => {
		const prep = event.preparation;
		const historyCount = prep.messagesToSummarize?.length ?? 0;
		const turnPrefixCount = prep.isSplitTurn ? (prep.turnPrefixMessages?.length ?? 0) : 0;
		if (historyCount === 0 && turnPrefixCount === 0) {
			// 真空窗：不调 LLM（空输入只会得空卡），不拦截 → 返回 undefined 让原生路径决策。
			debugLog("[pi-tab-orchestra]", `unified 取材空窗（split=${prep.isSplitTurn === true}），不拦截`);
			return undefined;
		}
		const model = ctx.model;
		if (!model) return undefined; // 无模型：交回原生路径（原生同样依赖模型，拦截无意义）
		// 体积收敛（2026-11-24 总目标拍板：多次压缩后累积摘要不得无限制增长）：
		// previousSummary 注入水位头（量级锚）+ customInstructions 携带收敛指令
		//（硬坐标留存清单 + 折叠/指针化/出清三档压力）。原生 /compact 不经此路，不受影响。
		const prev = prep.previousSummary ?? "";
		const { fed, pressure } = prev ? injectVolumeHeader(prev) : { fed: "", pressure: "normal" as const };
		const converge = convergenceInstructions(pressure, extractRetainSet(prev));
		const projectHint = [
			"本会话运行于 pi 多 tab 编排扩展（pi-tab-orchestra）的角色上；摘要请保留 tab 标签、看板/session 坐标与投递状态等编排坐标（verbatim）。",
			...(fed ? [`<summary-volume-anchor>请基于 <previous-summary> 更新（原文前缀 ${fed.slice(0, fed.indexOf("\n"))} 为体积水位标注，读取后不必复述）</summary-volume-anchor>`] : []),
			converge,
		].join("\n");
		try {
			const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
			const apiKey = auth && typeof auth === "object" && "ok" in auth && auth.ok ? auth.apiKey : undefined;
			const headers = auth && typeof auth === "object" && "ok" in auth && auth.ok ? auth.headers : undefined;
			const result = await nativeCompact(
				{
					firstKeptEntryId: prep.firstKeptEntryId,
					messagesToSummarize: prep.messagesToSummarize as never[],
					turnPrefixMessages: (prep.isSplitTurn ? prep.turnPrefixMessages : []) as never[],
					isSplitTurn: prep.isSplitTurn === true,
					tokensBefore: prep.tokensBefore,
					// 体积收敛：previousSummary 经注入面改写（水位头缀前）——只发生在
					// unified 拦截面，原生 /compact 喂料不变。
					...(fed ? { previousSummary: fed } : {}),
					// fileOps：preparation 事件若已供（新版 pi）透传；旧版事件缺省 → 空集
					//（文件清单仍由原生从消息面抽取——compact() 内部 extractFileOperations
					// 会对 messages 重算，fileOps 只是上一届 compaction 的累积继承面）。
					...((event.preparation as unknown as { fileOps?: unknown }).fileOps
						? { fileOps: (event.preparation as unknown as { fileOps: unknown }).fileOps }
						: { fileOps: { read: new Set<string>(), written: new Set<string>(), edited: new Set<string>() } }),
					settings: prep.settings as never,
				} as never,
				model as never,
				apiKey,
				headers as Record<string, string> | undefined,
				projectHint,
				event.signal,
				ctx.thinkingLevel,
				// streamFn 位（第 8 参）：测试注入面钩子；生产 undefined = completeSimple 正常路径。
				(ctx as unknown as { summaryStreamFn?: undefined }).summaryStreamFn as undefined,
				undefined,
				undefined,
				undefined,
				ctx.sessionManager.getSessionId(),
			) as { summary: string; usage: unknown };
			return { summary: result.summary, usage: result.usage };
		} catch (e) {
			// 原生同款失败语义：抛错 = 本轮压缩失败不落卡（getSummarizationFailure/
			// LLM 不可用统一走此路），session_compact_failed 上层可见。
			debugLog("[pi-tab-orchestra]", `unified 原生摘要失败：${e instanceof Error ? e.message : String(e)}`);
			throw e;
		}
	};

	/** 在原注册位置接线（board.ts 调用；事件/命令注册顺序与搬移前一致）。 */
	const registerUnified = (pi: ExtensionAPI): void => {
		(pi.on as unknown as (
			event: "session_before_compact",
			handler: (e: CompactEvent, ctx: ExtensionContext) => Promise<{ compaction: Record<string, unknown> } | undefined>,
		) => void)("session_before_compact", async (event, ctx) => {
			// 来源区分：仅扩展发起（/unified、tab_compact 遥控置位）才拦截为 unified 卡；
			// 原生 /compact、自动阈值/溢出压缩一律不拦截（同内核产出，无需接管）。
			if (!consumeUnified()) return undefined;
			deps.setLastSessionId(ctx.sessionManager.getSessionId());
			let built: { summary: string; usage?: unknown } | undefined;
			try {
				built = await buildUnified(event, ctx);
			} catch {
				built = undefined; // 失败不落卡（原生同款语义），撤销标志交回原生/由上层记录失败
				unifiedNextCompactAt = 0;
				return undefined;
			}
			if (!built) {
				// 真空窗：本管线不接，撤销拦截标志，交回原生摘要（补录三十三②）
				unifiedNextCompactAt = 0;
				return undefined;
			}
			// 卡片 = 原生七段摘要（含 split-turn Turn Context 与 <read-files>/<modified-files>
			// 附录，compact() 已拼好）+ <lost-items> 两轮升级附录。摘要内核零改动：
			// auditCompactionExit 是出口旁路观察员——只读 prep.previousSummary 与
			// built.summary，不重生成、不拦截失败、不改正文。丢坐标只 debugLog 计数
			//（2026-11-25 拍板①，零呈现）；看板卡附挂已拆除（拍板②）。
			const audited = auditCompactionExit(event.preparation.previousSummary ?? "", built.summary);
			if (audited.firstLossItems.length) {
				debugLog("[pi-tab-orchestra]", `压缩出口审计：首轮无着落条目 ${audited.firstLossItems.length} 条（仅日志不进卡）：${audited.firstLossItems.join(" | ")}`);
			}
			if (audited.lostItems.length) {
				debugLog("[pi-tab-orchestra]", `压缩出口审计：连续两轮无着落，升级 <lost-items> ${audited.lostItems.length} 条：${audited.lostItems.join(" | ")}`);
			}
			const lostCoordCount = audited.lostCoords.paths.length + audited.lostCoords.commits.length + audited.lostCoords.ids.length;
			if (lostCoordCount) {
				debugLog("[pi-tab-orchestra]", `压缩出口审计：硬坐标缺失 ${lostCoordCount} 项（仅计数不进卡）：${audited.lostCoords.paths.join(",")} | ${audited.lostCoords.commits.join(",")} | ${audited.lostCoords.ids.join(",")}`);
			}
			return {
				compaction: {
					summary: audited.summary,
					firstKeptEntryId: event.preparation.firstKeptEntryId,
					tokensBefore: event.preparation.tokensBefore,
					...(built.usage ? { usage: built.usage } : {}),
					details: { unified: true, native: true, at: new Date().toISOString() },
				},
			};
		});

		// /unified：直接发起真压缩（ctx.compact → session_before_compact unified
		// 管线落盘），压缩后上下文 = 原生七段摘要 + 项目形态自报。与 /compact 的关系：
		// 同一摘要内核；/unified 额外带拦截来源区分 + 一行自报。--preview 退役
		//（拍板①：预览的自研骨架面整体退役；要看现势走 /board，不占压缩面）。
		pi.registerCommand("unified", {
			description:
				"Run a real compaction through the unified pipeline (native /compact summary lands in context).",
			handler: async (_args, ctx) => {
				try {
					requestUnified();
					// 真压缩：结果（原生摘要+审计附录）经压缩事件落盘。compact 的异步失败
					//（如「Already compacted / Nothing to compact / session too small」）
					// 不会同步抛，必须经 onError 接住，否则用户只见"已发起"却无压缩
					//（fire-and-forget 静默吞错，诊断 2026-11-08 见 docs/DESIGN-final 对应拍板）。
					ctx.compact({
						onError: (error: Error) => {
							unifiedNextCompactAt = 0; // 失败：撤销拦截标志，不劫持原生压缩
							const msg = error?.message ?? String(error);
							const nothing = /nothing to compact|already compacted|session too small/i.test(msg);
							notifyQuiet(
								ctx,
								nothing
									? `unified 压缩未执行：${msg}（当前上下文没有可压缩内容，稍后再试）`
									: `unified 压缩失败：${msg}`,
								"error",
							);
						},
					});
					notifyQuiet(ctx, "已发起 unified 压缩：完成后上下文 = /compact 同款七段摘要（/board 可随时看现势）。", "info");
				} catch {
					unifiedNextCompactAt = 0; // 发起失败：撤销拦截标志，不劫持原生压缩
					notifyQuiet(ctx, "unified 压缩发起失败（ctx 可能已失效）", "error");
				}
			},
		});
	};

	return {
		requestUnified,
		/** 发起失败时撤销拦截标志（session_start 复位也走这里）。 */
		resetFlag: () => {
			unifiedNextCompactAt = 0;
		},
		registerUnified,
	};
}
