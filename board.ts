/**
 * board — 工程看板扩展入口（接线；纯逻辑在 board-core.ts）。
 *
 * 两条路径共用同一渲染器：
 * - 压缩注入：pi.on("session_compact") 在压缩条目落盘**之后**补一条
 *   tab-board 自定义卡片（triggerTurn:false，零 token 卡片、不触发回合、
 *   零 LLM）——落在 compaction 条目之后，必然存在于压缩后的上下文里，
 *   被清掉的历史中 tab 生命周期部分由这张看板替代；
 * - 手动查看：/board 命令即时提取 + 渲染。
 *
 * 两条路径都会把提取结果合并进持久台账（STATE_ROOT/board/<sessionId>.json，
 * TTL 清理防堆积），因此跨压缩、跨重启仍可查。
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
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	extractTabRecords,
	mergeIntoLedger,
	mergeSnapshots,
	pruneLedger,
	renderBoard,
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
function currentSnapshots(): { label: string; project: string; phase: string }[] {
	const out: { label: string; project: string; phase: string }[] = [];
	try {
		for (const id of listSnapshotSessionIds(STATE_ROOT)) {
			const s = readSnapshotFile(STATE_ROOT, id);
			if (s) out.push({ label: s.label, project: basename(s.project || "") || s.project, phase: s.phase });
		}
	} catch {
		/* 快照读不到就只靠台账 */
	}
	return out;
}

export default function boardExtension(pi: ExtensionAPI) {
	/** 提取 + 台账合并（TTL 清理）+ 渲染；两条路径的公共管线。 */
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
	pi.on("session_compact", (_event, ctx) => {
		lastSessionId = ctx.sessionManager.getSessionId();
		const text = buildBoard(ctx.sessionManager.getEntries());
		pi.sendMessage(
			{ customType: MSG_BOARD, content: text, display: true, details: { at: new Date().toISOString() } },
			{ triggerTurn: false },
		);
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
			const text = buildBoard(ctx.sessionManager.getEntries());
			for (const line of text.split("\n")) ctx.ui.notify?.(line, "info");
		},
	});
}
