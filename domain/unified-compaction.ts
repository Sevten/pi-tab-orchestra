/**
 * unified-compaction — unified 压缩管线接线（纯搬移自 board.ts，2026-11-13 重构单 A）。
 *
 * 职责：session_before_compact 拦截 + /unified 命令 + 拦截标志态。
 * 骨架五段由受控 LLM 调用填槽（累积式，继承上一张卡），累积式继承上一张卡。
 * 摘要落盘只含骨架段——明细段唯一载体是压缩后注入的活看板卡（自定义
 * 消息条目，可被 context_edit 原地刷新；compaction 条目本身不是
 * ContextEditableContent，无法原地刷新）。LLM 失败时骨架段为空，压缩
 * 照常完成（活看板卡兜底明细）。
 *
 * 工厂形态（createUnifiedCompaction）：拦截标志是实例级闭包态（原 board.ts
 * boardExtension 内闭包变量，语义原样保留，不提升为模块级单例）；看板侧
 * 状态（lastSessionId / buildBoardText）经 deps 注入，避免循环 import。
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { convertToLlm, generateSummaryWithUsage } from "@earendil-works/pi-coding-agent";
import { debugLog } from "../core/debug.ts";
import { notifyQuiet } from "../core/ui-util.ts";
import {
	buildUnifiedCard,
	previousSkeleton,
	skeletonInstructions,
	auditSkeleton,
	clampSkeleton,
	createFileOps,
	extractFileOpsFromMessage,
	formatFileAppendix,
} from "./board-core.ts";

/**
 * 分拣失败时的显式声明骨架（补录三十三③）：不伪造内容、不落空卡，把
 * 「本次分拣未完成」写成可追溯的一条，工作台记待办，活看板卡仍然兜底明细。
 */
function emptyMaterialDeclaration(material: CompactionMaterial): string {
	return [
		"【主线】本轮压缩分拣未完成（模型对非空原料声称对话为空，已拦截空卡落盘）；明细见活看板卡。",
		`【工作台】重跑 /unified 或检查摘要模型取材（本次取料 ${material.totalAvailable} 条，mode=${material.mode}）。`,
	].join("\n");
}

/** 结构化事件类型（与新旧版 pi 的 SessionBeforeCompactEvent 均兼容；本仓
 * node_modules 是 0.85.1 旧类型，不导出该事件类型，故本地声明 + 注册处收窄）。
 * `turnPrefixMessages`/`isSplitTurn` 在旧版可能缺省——按空数组/假处理（见
 * selectCompactionMessages），不因字段缺失改变既有行为。 */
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

/** 摘要取材判定结果（纯函数，便于单测钉住 split-turn 口径）。 */
export interface CompactionMaterial {
	/** 送进摘要 LLM 的消息序列（history 段 + 轮前缀段，按时间序拼接）。 */
	messages: unknown[];
	/** 两窗口合计条数（0 = 真空窗，调用方不调 LLM）。 */
	totalAvailable: number;
	/** 本次是否走 split-turn 拼接口径（诊断/测试用）。 */
	mode: "history" | "turn-prefix" | "split-turn" | "empty";
}

/**
 * 取材窗口判定（2026-11-17 压缩空卡修复，补录三十三）。
 *
 * **背景**：pi 原生 `prepareCompaction` 按**轮次**取材——split-turn（cut 点落在
 * 轮中）时 `historyEnd = turnStartIndex`，于是 `messagesToSummarize = 0`，真正
 * 的料全在 `turnPrefixMessages` 里。原实现只读 `messagesToSummarize`，摘要 LLM
 * 收到空对话 → 诚实回答「本轮对话为空」→ 空卡落盘（audit 无对照判 ok）。
 *
 * **口径**（对齐 pi 原生 `compact()` 的 history+turnPrefix 双段拼接）：
 * - history 与轮前缀都有 → 按时间序拼接（history 在前），一次填槽完整卡片；
 * - 只有轮前缀（split-turn 取空的主症状）→ 用轮前缀填槽；
 * - 只有 history → 原行为，零变化；
 * - 两窗口皆空 → `mode:"empty"`，调用方**不得**调 LLM（走原生摘要兜底）。
 */
export function selectCompactionMessages(prep: {
	messagesToSummarize?: unknown[];
	turnPrefixMessages?: unknown[];
	isSplitTurn?: boolean;
}): CompactionMaterial {
	const history = prep.messagesToSummarize ?? [];
	const turnPrefix = prep.isSplitTurn ? (prep.turnPrefixMessages ?? []) : [];
	const totalAvailable = history.length + turnPrefix.length;
	if (history.length > 0 && turnPrefix.length > 0) {
		return { messages: [...history, ...turnPrefix], totalAvailable, mode: "split-turn" };
	}
	if (history.length > 0) return { messages: history, totalAvailable, mode: "history" };
	if (turnPrefix.length > 0) return { messages: turnPrefix, totalAvailable, mode: "turn-prefix" };
	return { messages: [], totalAvailable: 0, mode: "empty" };
}

export interface UnifiedCompactionDeps {
	/** 看板侧会话 id（原 board.ts 模块级 lastSessionId 的读写通道）。 */
	getLastSessionId(): string | undefined;
	setLastSessionId(id: string): void;
	/** 活看板卡渲染（board.ts 的 buildBoardText，顺带合并台账）。 */
	buildBoardText(entries: unknown[], sessionId: string): string;
}

export function createUnifiedCompaction(deps: UnifiedCompactionDeps) {
	/**
	 * unified 拦截标志：仅扩展自己发起的压缩（/unified、TTL 维护）置位；
	 * session_before_compact 见标志才返回 unified 摘要并清除。原生 /compact
	 * 与自动溢出压缩无标志 → 不拦截，走内置自由摘要（压缩后照旧追加活看板卡）。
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
	 * unified 管线：骨架五段由受控 LLM 调用填槽（累积式，继承上一张卡，上一届
	 * 丢弃段与文件清单已机械蒸发不继承）。
	 *
	 * 取材走 `selectCompactionMessages`（split-turn 口径，补录三十三）：
	 * 只看 `messagesToSummarize` 会在 cut 点落轮中时取空 → 空卡。
	 * 返回 `undefined` = 本管线不接（真空窗走原生摘要，不调 LLM）。
	 */
	const buildUnified = async (
		event: CompactEvent,
		ctx: ExtensionContext,
	): Promise<{ skeleton: string; usage?: unknown } | undefined> => {
		deps.buildBoardText(event.branchEntries, deps.getLastSessionId() ?? "unknown"); // 顺带合并台账（活看板卡注入时取现势）
		const material = selectCompactionMessages(event.preparation);
		if (material.mode === "empty") {
			// 兜底①（补录三十三）：两窗口皆空 → 不调 LLM（空输入只会得空卡），
			// 不拦截 → 返回 undefined 让原生摘要路径决策。
			debugLog("[pi-project-switcher]", `unified 取材空窗（split=${event.preparation.isSplitTurn === true}），不拦截`);
			return undefined;
		}
		if (material.mode === "turn-prefix" || material.mode === "split-turn") {
			debugLog(
				"[pi-project-switcher]",
				`unified 取材 split-turn 口径：mode=${material.mode} history=${event.preparation.messagesToSummarize?.length ?? 0} turnPrefix=${event.preparation.turnPrefixMessages?.length ?? 0}`,
			);
		}
		const model = ctx.model;
		if (!model) return { skeleton: "" }; // 无模型：骨架空，明细由活看板卡兜底
		const prevCard = previousSkeleton(event.preparation.previousSummary);
		try {
			const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
			const apiKey = auth && typeof auth === "object" && "ok" in auth && auth.ok ? auth.apiKey : undefined;
			const headers = auth && typeof auth === "object" && "ok" in auth && auth.ok ? auth.headers : undefined;
			const { text, usage } = await generateSummaryWithUsage(
				convertToLlm(material.messages as never[]),
				model,
				event.preparation.settings.reserveTokens,
				apiKey,
				headers as Record<string, string> | undefined,
				event.signal,
				skeletonInstructions(prevCard),
				undefined,
				ctx.thinkingLevel,
				undefined,
				undefined,
				undefined,
				undefined,
				ctx.sessionManager.getSessionId(),
			);
			// 分拣员机械审计（补录三第 4 条）：缺段/空主线 → 本轮分拣失败，
			// 兜底 clamp 原文不清空（摘要内容保住，标注/分拣降级）；通过则回填 ⚠️ 标注，
			// 违规（旧条目未申报去向）记日志。
			// 交叉核对（补录三十三③）：preparation 两窗口合计 >0 条而卡片主线声称
			// 「对话为空」→ 取料口径再错（空输入幻觉/模型偷懒），判分拣失败。
			const audit = auditSkeleton(text, prevCard, undefined, { materialCount: material.totalAvailable });
			// 文件清单机械附录（改进族 3b）：对被压缩消息统计 read/modified 文件，零 LLM
			const fileOps = createFileOps();
			for (const m of material.messages) extractFileOpsFromMessage(m, fileOps);
			const fileAppendix = formatFileAppendix(fileOps);
			if (!audit.ok) {
				debugLog("[pi-project-switcher]", `骨架审计未过：${audit.reason}`);
				// 空卡不得落盘（补录三十三③）：模型对非空原料回「对话为空」时，
				// 既不能保留这个误导性文本，也不能假装骨架成功——换成显式声明段，
				// 让下一届 /unified 或人工能看见「这次分拣没做」。
				if (audit.failure === "empty-claim") return { skeleton: emptyMaterialDeclaration(material), usage };
				// 其余失败（缺段/空主线）：clamp 原文兑底，内容不丢
				const clamped = clampSkeleton(text);
				if (!clamped.trim()) return { skeleton: emptyMaterialDeclaration(material), usage };
				return { skeleton: [clamped, fileAppendix].filter((s) => s.trim()).join("\n"), usage };
			}
			// 内容丢失条目已由 auditSkeleton 标进卡内（⚠️内容丢失）；此处只留调试级诊断
			for (const v of audit.violations) debugLog("[pi-project-switcher]", `内容丢失：${v}`);
			return { skeleton: [audit.skeleton, fileAppendix].filter((s) => s.trim()).join("\n"), usage };
		} catch {
			// LLM 不可用/失败：骨架空，压缩照常完成（活看板卡兜底明细）
			return { skeleton: "" };
		}
	};

	/** 在原注册位置接线（board.ts 调用；事件/命令注册顺序与搬移前一致）。 */
	const registerUnified = (pi: ExtensionAPI): void => {
		(pi.on as unknown as (
			event: "session_before_compact",
			handler: (e: CompactEvent, ctx: ExtensionContext) => Promise<{ compaction: Record<string, unknown> } | undefined>,
		) => void)("session_before_compact", async (event, ctx) => {
			// 来源区分：仅扩展发起（/unified、TTL 维护置位）才拦截为 unified 摘要；
			// 原生 /compact、自动阈值/溢出压缩一律不拦截（内置自由摘要照常，
			// 压缩后由 session_compact 追加活看板卡兜底）。
			if (!consumeUnified()) return undefined;
			deps.setLastSessionId(ctx.sessionManager.getSessionId());
			const built = await buildUnified(event, ctx);
			if (!built) {
				// 真空窗：本管线不接，撤销拦截标志，交回原生摘要（补录三十三②）
				unifiedNextCompactAt = 0;
				return undefined;
			}
			const { skeleton, usage } = built;
			return {
				compaction: {
					summary: buildUnifiedCard(skeleton, ""), // 只含骨架段；明细段=活看板卡
					firstKeptEntryId: event.preparation.firstKeptEntryId,
					tokensBefore: event.preparation.tokensBefore,
					...(usage ? { usage } : {}),
					details: { unified: true, skeletonOnly: true, at: new Date().toISOString() },
				},
			};
		});

		// 手动独立命令：对当前会话跑一次 unified 管线并展示（不写入上下文）；
		// /compact 保留为内置自由摘要兑底。
		// /unified：直接发起真压缩（ctx.compact → session_before_compact unified
		// 管线落盘），压缩后上下文 = 骨架摘要 + 活看板卡，上下文骤降即时可见。
		// 与 /compact 的关系：/compact 是内置自由摘要兜底（不走 unified 管线），
		// 二者并存、语义不同，不做别名。预览（原行为）降级为 /unified --preview。
		pi.registerCommand("unified", {
			description:
				"Run a real compaction through the unified pipeline (skeleton summary + live tab board land in context). Use --preview to only render the card without touching context.",
			handler: async (args, ctx) => {
				// stale 纪律：ctx 读取收敛到 await 前，出口全部兜底。
				const preview = args.trim().split(/\s+/).includes("--preview");
				if (!preview) {
					try {
						requestUnified();
						// 真压缩：结果（骨架摘要+活看板卡）经压缩事件落盘。compact 的异步失败
						//（如「Already compacted / Nothing to compact (session too small)）
						// 不会同步抛，必须经 onError 接住，否则用户只见"已发起"却无压缩
						//（fire-and-forget 静默吞错，@95 诊断 2026-11-08）。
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
						notifyQuiet(ctx, "已发起 unified 压缩：完成后上下文 = 骨架摘要 + 活看板卡（/board 可随时看现势）。", "info");
					} catch {
						unifiedNextCompactAt = 0; // 发起失败：撤销拦截标志，不劫持原生压缩
						notifyQuiet(ctx, "unified 压缩发起失败（ctx 可能已失效）", "error");
					}
					return;
				}
				// --preview：旧 notify 预览，不改上下文
				deps.setLastSessionId(ctx.sessionManager.getSessionId());
				const entries = ctx.sessionManager.getEntries();
				const model = ctx.model;
				const registry = ctx.modelRegistry;
				const ui = ctx.ui;
				const boardText = deps.buildBoardText(entries, deps.getLastSessionId() ?? "unknown");
				let skeleton = "";
				if (model) {
					try {
						const auth = await registry.getApiKeyAndHeaders(model);
						const apiKey = auth && typeof auth === "object" && "ok" in auth && auth.ok ? auth.apiKey : undefined;
						const messages = entries
							.map((e) => (e as { type?: string }).type === "message" ? (e as unknown as { message: unknown }).message : null)
							.filter((m): m is NonNullable<typeof m> => Boolean(m));
						const { text } = await generateSummaryWithUsage(
							convertToLlm(messages as never[]),
							model,
							4096,
							apiKey,
							undefined,
							undefined,
							skeletonInstructions(),
						);
						skeleton = text;
					} catch {
						skeleton = ""; // LLM 失败：纯看板兑底
					}
				}
				const card = buildUnifiedCard(skeleton, boardText);
				notifyQuiet(ui, card);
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
