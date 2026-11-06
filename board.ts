/**
 * board — 工程看板扩展入口（接线；纯逻辑在 board-core.ts）。
 *
 * 三条路径共用同一看板渲染器：
 * - unified 压缩（DESIGN 压缩骨架节·拍板更新）：session_before_compact 返回
 *   自定义摘要（内置自由摘要整体跳过）——骨架四段（挂账/决定/偏好/线索，
 *   累积式继承上一张卡）由受控 LLM 调用填槽（generateSummaryWithUsage，
 *   usage 计入会话总账），tab 明细段由 board 渲染器零 LLM 供给，拼为
 *   单一 [压缩看板] 卡作为唯一压缩摘要；LLM 失败降级为纯看板卡；
 * - 压缩兑底：/compact（内置自由摘要）照常工作，成功后补 tab-board 卡片
 *   （fromExtension 时不重复注入）；
 * - 手动查看：/board 即时提取 + 渲染；/unified 对当前会话跑一次 unified
 *   管线并展示（不写入上下文）。
 *
 * 台账持久化在 STATE_ROOT/board/<sessionId>.json（TTL 清理防堆积），跨
 * 压缩、跨重启仍可查。
 *
 * 可行性依据（pi 文档/类型）：
 * - docs/compaction.md「Custom Summarization via Extensions」：
 *   session_before_compact / session_compact 等压缩钩子是扩展公开事件；
 * - dist/core/extensions/types.d.ts：SessionCompactEvent 在压缩成功后触发，
 *   ExtensionAPI.sendMessage 支持 triggerTurn:false 的自定义消息。
 */

import { Box, Text } from "@earendil-works/pi-tui";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { convertToLlm, generateSummaryWithUsage } from "@earendil-works/pi-coding-agent";
import {
	UNIFIED_MARKER,
	buildUnifiedCard,
	extractTabRecords,
	mergeIntoLedger,
	mergeSnapshots,
	previousSkeleton,
	pruneLedger,
	renderBoard,
	skeletonInstructions,
	emptyLedger,
	type BoardLedger,
	type TabRecord,
} from "./board-core.ts";
import { STATE_ROOT, listSnapshotSessionIds, readSnapshotFile } from "./snapshot.ts";

/** 自定义消息类型（registerMessageRenderer 共用）。 */
export const MSG_BOARD = "tab-board";

/** 台账目录覆盖（集成测试/场地隔离用）。 */
export const BOARD_DIR_ENV_VAR = "PI_PROJECT_SWITCHER_BOARD_DIR";
/** 台账 TTL（毫秒）：环境变量可覆盖，默认 14 天。 */
export const BOARD_TTL_ENV_VAR = "PI_PROJECT_SWITCHER_BOARD_TTL_MS";
const DEFAULT_TTL_MS = 14 * 24 * 3600 * 1000;

function ttlMs(): number {
	const raw = process.env[BOARD_TTL_ENV_VAR];
	if (!raw) return DEFAULT_TTL_MS;
	const n = Number(raw);
	return Number.isFinite(n) && n > 0 ? n : DEFAULT_TTL_MS;
}

function ledgerDir(): string {
	const override = process.env[BOARD_DIR_ENV_VAR];
	return override ? override : join(STATE_ROOT, "board");
}

function ledgerPath(sessionId: string): string {
	return join(ledgerDir(), `${sessionId.replace(/[^A-Za-z0-9._-]+/g, "_")}.json`);
}

function loadLedger(sessionId: string): BoardLedger {
	try {
		const parsed = JSON.parse(readFileSync(ledgerPath(sessionId), "utf8")) as BoardLedger;
		if (parsed?.v === 1 && parsed.tabs && typeof parsed.tabs === "object") return parsed;
	} catch {
		/* 无台账/坏文件：从空开始 */
	}
	return emptyLedger(new Date().toISOString());
}

function saveLedger(sessionId: string, ledger: BoardLedger): void {
	try {
		mkdirSync(ledgerDir(), { recursive: true });
		writeFileSync(ledgerPath(sessionId), JSON.stringify(ledger, null, "\t"));
	} catch {
		/* 台账写不进去不致命：会话内提取照常工作 */
	}
}

/** 本机全部状态快照压成看板需要的最小形状。 */
function currentSnapshots(): { label: string; project: string; phase: string; lastEventAt?: string }[] {
	const out: { label: string; project: string; phase: string; lastEventAt?: string }[] = [];
	try {
		for (const id of listSnapshotSessionIds(STATE_ROOT)) {
			const s = readSnapshotFile(STATE_ROOT, id);
			if (s) out.push({ label: s.label, project: basename(s.project || "") || s.project, phase: s.phase, lastEventAt: s.lastEventAt });
		}
	} catch {
		/* 快照读不到就只靠台账 */
	}
	return out;
}

/** 命令出口：逐行 notify；ctx 在等待期间失效（stale）时静默放弃，不抛错。 */
function notifyQuiet(ui: ExtensionContext["ui"], text: string): void {
	for (const line of text.split("\n")) {
		try {
			ui.notify?.(line, "info");
		} catch {
			return; // ctx stale after session replacement/reload：放弃剩余输出
		}
	}
}

export default function boardExtension(pi: ExtensionAPI) {
	/** 提取 + 台账合并（TTL 清理）+ 渲染；三条路径的公共管线。 */
	const buildBoard = (entries: unknown[]): string => {
		const now = new Date();
		const records: TabRecord[] = extractTabRecords(entries);
		let ledger = loadLedger(lastSessionId ?? "unknown");
		ledger = pruneLedger(ledger, ttlMs(), now.getTime());
		mergeIntoLedger(ledger, records, now.toISOString());
		const merged = mergeSnapshots(Object.values(ledger.tabs), currentSnapshots());
		saveLedger(lastSessionId ?? "unknown", ledger);
		return renderBoard(merged, { now: now.toISOString() });
	};

	let lastSessionId: string | undefined;

	pi.on("session_start", (_event, ctx) => {
		lastSessionId = ctx.sessionManager.getSessionId();
	});

	// 压缩成功后补看板卡片：此时 compaction 条目已落盘，看板必然在压缩后的
	// 上下文里。零 LLM：纯字符串拼接，不发起也不打断任何回合。
	// fromExtension（unified 卡已含看板段）时跳过，避免重复。
	pi.on("session_compact", (event, ctx) => {
		if (event?.fromExtension === true) return;
		lastSessionId = ctx.sessionManager.getSessionId();
		const text = buildBoard(ctx.sessionManager.getEntries());
		try {
			pi.sendMessage(
				{ customType: MSG_BOARD, content: text, display: true, details: { at: new Date().toISOString() } },
				{ triggerTurn: false },
			);
		} catch {
			// 会话替换/重载后本运行时已失效：静默放弃注入（新运行时自行接管）
		}
	});

	/* ------------------------------------------------------------ */
	/* unified 压缩看板（DESIGN 压缩骨架节·拍板更新）                  */
	/* ------------------------------------------------------------ */


	/**
	 * unified 管线：骨架四段由受控 LLM 调用填槽（累积式，继承上一张卡），
	 * tab 明细段由 board 渲染器零 LLM 供给；拼接为单一文本作为唯一压缩摘要
	 * （内置自由摘要整体跳过）。LLM 失败时降级为纯看板卡（零 LLM 兑底）。
	 */
	// 结构化事件类型（与新旧版 pi 的 SessionBeforeCompactEvent 均兼容；本仓
	// node_modules 是 0.85.1 旧类型，不导出该事件类型，故本地声明 + 注册处收窄）
	type CompactEvent = {
		preparation: {
			messagesToSummarize: unknown[];
			firstKeptEntryId: string;
			tokensBefore: number;
			previousSummary?: string;
			settings: { reserveTokens: number };
		};
		branchEntries: unknown[];
		signal?: AbortSignal;
	};

	const buildUnified = async (
		event: CompactEvent,
		ctx: ExtensionContext,
	): Promise<{ summary: string; usage?: unknown }> => {
		const boardText = buildBoard(event.branchEntries);
		const model = ctx.model;
		if (!model) return { summary: buildUnifiedCard("", boardText) }; // 无模型：纯看板兑底
		try {
			const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
			const apiKey = auth && typeof auth === "object" && "ok" in auth && auth.ok ? auth.apiKey : undefined;
			const headers = auth && typeof auth === "object" && "ok" in auth && auth.ok ? auth.headers : undefined;
			const { text, usage } = await generateSummaryWithUsage(
				convertToLlm(event.preparation.messagesToSummarize as never[]),
				model,
				event.preparation.settings.reserveTokens,
				apiKey,
				headers as Record<string, string> | undefined,
				event.signal,
				skeletonInstructions(previousSkeleton(event.preparation.previousSummary)),
				undefined,
				ctx.thinkingLevel,
				undefined,
				undefined,
				undefined,
				undefined,
				ctx.sessionManager.getSessionId(),
			);
			return { summary: buildUnifiedCard(text, boardText), usage };
		} catch {
			// LLM 不可用/失败：降级为纯看板卡（零 LLM 兑底），压缩照常完成
			return { summary: buildUnifiedCard("", boardText) };
		}
	};

	(pi.on as unknown as (
		event: "session_before_compact",
		handler: (e: CompactEvent, ctx: ExtensionContext) => Promise<{ compaction: Record<string, unknown> }>,
	) => void)("session_before_compact", async (event, ctx) => {
		lastSessionId = ctx.sessionManager.getSessionId();
		const { summary, usage } = await buildUnified(event, ctx);
		return {
			compaction: {
				summary,
				firstKeptEntryId: event.preparation.firstKeptEntryId,
				tokensBefore: event.preparation.tokensBefore,
				...(usage ? { usage } : {}),
				details: { unified: true, at: new Date().toISOString() },
			},
		};
	});

	// 手动独立命令：对当前会话跑一次 unified 管线并展示（不写入上下文）；
	// /compact 保留为内置自由摘要兑底。
	pi.registerCommand("unified", {
		description: "Render the unified compaction card (LLM-filled skeleton sections + deterministic tab board) for the current conversation",
		handler: async (_args, ctx) => {
			// stale 修复（回归：await 后访问 ctx 抛 "ctx is stale after session
			// replacement or reload"）：所有 ctx 读取收敛到首个 await 之前；
			// await 之后只做纯计算，唯一 UI 出口经 notifyQuiet 兜 stale。
			lastSessionId = ctx.sessionManager.getSessionId();
			const entries = ctx.sessionManager.getEntries();
			const model = ctx.model;
			const registry = ctx.modelRegistry;
			const ui = ctx.ui;
			const boardText = buildBoard(entries);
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

	pi.registerMessageRenderer<{ at?: string }>(MSG_BOARD, (message, { outputPad }, theme) => {
		const raw = typeof message.content === "string" ? message.content : "";
		const box = new Box(outputPad, 1, (t: string) => theme.bg("customMessageBg", t));
		box.addChild(new Text(raw, 0, 0));
		return box;
	});

	pi.registerCommand("board", {
		description: "Render the deterministic tab lifecycle board (dispatch/receipt/self-exit)",
		handler: async (_args, ctx) => {
			lastSessionId = ctx.sessionManager.getSessionId();
			const ui = ctx.ui;
			const text = buildBoard(ctx.sessionManager.getEntries());
			notifyQuiet(ui, text);
		},
	});
}
