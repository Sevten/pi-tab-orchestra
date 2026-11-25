/**
 * ui-util — 扩展出口小工具（纯搬移自 board.ts / index.ts，2026-11-13 重构单 A）。
 *
 * textResult：工具结果统一形状（文本 content + 必需的空 details）。
 * notifyQuiet：命令/事件出口逐段 notify；ctx 在等待期间失效（stale）时
 * 静默放弃，不抛错。
 */

/** 工具结果统一形状：文本 content + 必需的空 details。 */
export function textResult(text: string): { content: { type: "text"; text: string }[]; details: undefined } {
	return { content: [{ type: "text", text }], details: undefined };
}

/**
 * 命令出口：逐段 notify；ctx 在等待期间失效（stale）时静默放弃，不抛错。
 * 两处旧实现（board.ts:293 / index.ts:1322）的并集语义：入参可以是 ctx
 * 也可以是裸 ui；level 缺省 "info"（board 侧旧默认；index 侧全部调用点
 * 都显式传 level，默认值不影响其行为）。
 */
export function notifyQuiet(uiOrCtx: unknown, text: string, level = "info"): void {
	const ui =
		(uiOrCtx as { ui?: ExtensionUi } | undefined)?.ui ?? (uiOrCtx as ExtensionUi | undefined);
	try {
		// 必须整段一次 notify：pi TUI 的 showStatus 对连续 notify 是原地替换
		// 同一行（lastStatusText 复用），逐行输出最终只剩最后一行可见。
		(ui?.notify as ((text: string, level?: string) => void) | undefined)?.(text, level);
	} catch {
		// ctx stale after session replacement/reload：放弃输出
	}
}

/** pi 扩展 ui 面的结构子集（避免整包 import ExtensionContext 类型）。 */
interface ExtensionUi {
	notify?: (text: string, level?: string) => void;
}

/** Safe display label: [A-Za-z0-9._-]，其余折叠为 "-"（原 board/tabs.ts，依赖图审计上收）。 */
export function sanitizeLabel(label: string): string {
	const cleaned = label.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
	return cleaned || "tab";
}
/** 时长人性化（原 domain/board/board-render.ts，依赖图审计上收 core 供信封/问答共用）。 */
export function fmtDuration(ms: number): string {
	if (!Number.isFinite(ms) || ms < 0) return "?";
	const m = ms / 60000;
	if (m < 60) return `${Math.max(1, Math.round(m))}m`;
	const h = m / 60;
	if (h < 48) return `${h.toFixed(1)}h`;
	return `${Math.round(h / 24)}d`;
}
