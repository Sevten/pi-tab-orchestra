/**
 * history-resolve — tab_history 的 tmux 无关定位层（补录二十二①③）。
 *
 * 问题：tab_history 原实现把 tmux 当硬门禁——非 tmux origin（pi-web 接续等）
 * 直接报错，但目标会话 jsonl 就在磁盘上，纯只读即可拉取。本模块提供不依赖
 * tmux/对方进程的会话文件定位：
 * - sessionId 直查：扫 ~/.pi/agent/sessions/<编码项目>/<ts>_<sessionId>.jsonl；
 * - label 解析：读事件日志（events/<slug>/events.jsonl，append-only 明文），label→
 *   最近一条带 sessionId 的事件，映射到会话文件；自退/已回执 tab 同样可查。
 *
 * 只读红线：本模块绝不写任何目标文件；解析失败显式报错，不静默空结果。
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { RegistryRowPhysicalKey } from "./registry.ts";
import { resolveShortSessionId } from "./short-id.ts";

export interface HistoryTarget {
	label?: string;
	sessionId?: string;
}

export interface ResolvedTarget {
	sessionFile: string;
	label?: string;
	sessionId?: string;
	/** 定位路径（诊断用）：registry-window / session-id / events-label */
	via: "registry-window" | "session-id" | "events-label";
}

export interface RegistryLikeTab {
	/** Physical key re-exported from the Layer-1 door (gate 2 scan 2). */
	windowId: RegistryRowPhysicalKey;
	label?: string;
	sessionFile?: string;
	sessionId?: string;
	/** registry 行 T 号（拒绝文案真身份；窗 id 不进文案）。 */
	tabId?: string;
}

export function defaultSessionsRoot(): string {
	return join(homedir(), ".pi", "agent", "sessions");
}

export function defaultStateRoot(): string {
	return join(homedir(), ".pi", "agent", "pi-tab-orchestra");
}

/** 全部事件根目录（stateRoot/events/<slug>，存在者）。 */
export function allEventsRoots(stateRoot = defaultStateRoot()): string[] {
	const dir = join(stateRoot, "events");
	if (!existsSync(dir)) return [];
	return readdirSync(dir, { withFileTypes: true })
		.filter((d) => d.isDirectory())
		.map((d) => join(dir, d.name));
}

/**
 * 按 sessionId 扫会话根，返回所有 `<anything>_<sessionId>.jsonl` 候选。
 * pi 会话文件名形如 2026-11-08T04-21-38-899Z_<uuid>.jsonl，按后缀匹配。
 */
export function sessionFileCandidates(sessionsRoot: string, sessionId: string): string[] {
	if (!existsSync(sessionsRoot)) return [];
	const out: string[] = [];
	const suffix = `_${sessionId}.jsonl`;
	for (const d of readdirSync(sessionsRoot, { withFileTypes: true })) {
		if (!d.isDirectory()) continue;
		const projDir = join(sessionsRoot, d.name);
		for (const f of readdirSync(projDir, { withFileTypes: true })) {
			if (f.isFile() && f.name.endsWith(suffix)) out.push(join(projDir, f.name));
		}
	}
	return out;
}

export interface LabelLookupHit {
	label: string;
	sessionId?: string;
	project?: string;
	lastAt: string;
}

/**
 * 从事件日志建 label→sessionId 映射（最近一条带 sessionId 的事件为准）。
 * 单个事件文件损坏行按读侧惯例跳过；文件缺失返回空映射。
 */
export function labelsFromEventsRoots(roots: string[]): Map<string, LabelLookupHit> {
	const map = new Map<string, LabelLookupHit>();
	for (const root of roots) {
		const file = join(root, "events.jsonl");
		if (!existsSync(file)) continue;
		const raw = readFileSync(file, "utf8");
		for (const line of raw.split("\n")) {
			if (!line.trim()) continue;
			let ev: { tab?: unknown; sessionId?: unknown; project?: unknown; at?: unknown };
			try {
				ev = JSON.parse(line);
			} catch {
				continue; // 坏行跳过（append-only 写路径不应出现）
			}
			if (typeof ev.tab !== "string" || !ev.tab) continue;
			const hit: LabelLookupHit = {
				label: ev.tab,
				lastAt: typeof ev.at === "string" ? ev.at : "",
				...(typeof ev.sessionId === "string" && ev.sessionId ? { sessionId: ev.sessionId } : {}),
				...(typeof ev.project === "string" && ev.project ? { project: ev.project } : {}),
			};
			// 单 6：**合并**而非覆盖——最新的那条事件可能是 void/reconcile 之类不带
			// sessionId 的记账事件，直接覆盖会把已知归属丢掉，已退 tab 于是无法定位、
			// 也无法拉取销读（现场：label has no sessionId in the event log）。
			const prev = map.get(ev.tab);
			if (!prev) {
				map.set(ev.tab, hit);
				continue;
			}
			const newer = hit.lastAt >= prev.lastAt;
			map.set(ev.tab, {
				label: hit.label,
				lastAt: newer ? hit.lastAt : prev.lastAt,
				...(hit.sessionId ?? prev.sessionId ? { sessionId: hit.sessionId ?? prev.sessionId } : {}),
				...(hit.project ?? prev.project ? { project: hit.project ?? prev.project } : {}),
			});
		}
	}
	return map;
}

export type ResolveResult = ResolvedTarget | { error: string };

function fileForSessionId(sessionId: string, sessionsRoot: string): ResolveResult {
	const cands = sessionFileCandidates(sessionsRoot, sessionId);
	if (cands.length === 0) {
		// F1: the passed value may be a unique prefix (≥8 chars) of a full id —
		// collect full ids from the sessions root and resolve against them.
		const pool = allSessionIds(sessionsRoot);
		const resolved = resolveShortSessionId(sessionId, pool);
		if (resolved.ok) {
			const expanded = sessionFileCandidates(sessionsRoot, resolved.fullId);
			if (expanded.length === 1) return { sessionFile: expanded[0]!, sessionId: resolved.fullId, via: "session-id" };
		}
		return {
			error:
				`no session file for sessionId ${sessionId} under ${sessionsRoot}. ` +
				"Get the id from list_sessions (target project) or tab_history label resolution.",
			};
	}
	if (cands.length > 1)
		return {
			error: `sessionId ${sessionId} is ambiguous: ${cands.length} candidate files (${cands.join(", ")}).`,
		};
	return { sessionFile: cands[0], sessionId, via: "session-id" };
}

/** Every session id present in the sessions root (full ids, from file names). */
function allSessionIds(sessionsRoot: string): string[] {
	const out: string[] = [];
	try {
		for (const d of readdirSync(sessionsRoot, { withFileTypes: true })) {
			if (!d.isDirectory()) continue;
			for (const f of readdirSync(join(sessionsRoot, d.name), { withFileTypes: true })) {
				const m = /_([0-9a-f-]{36})\.jsonl$/.exec(f.name);
				if (m) out.push(m[1]!);
			}
		}
	} catch {
		/* sessions root unreadable */
	}
	return out;
}

/**
 * 统一解析：windowId（registry 直查，tmux 无关）→ sessionId（registry 命中
 * sessionFile，否则扫会话根）→ label（registry 精确/前缀，退事件日志）。
 * 找不到/歧义一律显式 error，不静默。
 */
export function resolveHistoryTarget(
	target: HistoryTarget,
	opts: { registryTabs?: RegistryLikeTab[]; sessionsRoot?: string; eventsRoots?: string[] } = {},
): ResolveResult {
	const sessionsRoot = opts.sessionsRoot ?? defaultSessionsRoot();
	const registry = opts.registryTabs ?? [];

	if (target.sessionId) {
		const reg = registry.find((t) => t.sessionId === target.sessionId || t.sessionFile?.endsWith(`_${target.sessionId}.jsonl`));
		if (reg?.sessionFile)
			return {
				sessionFile: reg.sessionFile,
				...(reg.label ? { label: reg.label } : {}),
				sessionId: target.sessionId,
				via: "session-id",
			};
		return fileForSessionId(target.sessionId, sessionsRoot);
	}

	if (target.label) {
		// 先 registry：精确 → 前缀
		const exact = registry.filter((t) => t.label === target.label && t.sessionFile);
		const prefixed = registry.filter((t) => t.label?.startsWith(target.label!) && t.sessionFile);
		if (exact.length === 1)
			return {
				sessionFile: exact[0].sessionFile!,
				label: exact[0].label,
				...(exact[0].sessionId ? { sessionId: exact[0].sessionId } : {}),
				via: "registry-window",
			};
		if (prefixed.length === 1)
			return {
				sessionFile: prefixed[0].sessionFile!,
				label: prefixed[0].label,
				...(prefixed[0].sessionId ? { sessionId: prefixed[0].sessionId } : {}),
				via: "registry-window",
			};
		if (prefixed.length > 1)
			return {
				error: `label "${target.label}" is ambiguous (${prefixed.length} tabs: ${prefixed.map((t) => t.label).join(", ")}); use a longer prefix or sessionId.`,
			};
		// 事件日志：精确 → 前缀（覆盖已自退/已回执 tab——registry 已被 reconcile 清掉）
		const evMap = labelsFromEventsRoots(opts.eventsRoots ?? allEventsRoots());
		const evExact = [...evMap.values()].filter((h) => h.label === target.label);
		const evPrefixed = [...evMap.values()].filter((h) => h.label.startsWith(target.label!));
		const pick = evExact.length === 1 ? evExact : evPrefixed;
		if (pick.length === 1) {
			const hit = pick[0];
			if (!hit.sessionId)
				return { error: `label "${hit.label}" has no sessionId in the event log; cannot locate its session file.` };
			const file = fileForSessionId(hit.sessionId, sessionsRoot);
			if ("error" in file) return file;
			return { ...file, label: hit.label, via: "events-label" };
		}
		if (pick.length > 1)
			return {
				error: `label "${target.label}" is ambiguous in the event log (${pick.map((h) => h.label).join(", ")}); use a longer prefix.`,
			};
		return { error: `no tab matches label "${target.label}" (registry + event log).` };
	}

	return { error: "provide one of windowId / sessionId / label to identify the tab." };
}
