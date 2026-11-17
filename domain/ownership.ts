/**
 * Tab ownership registry (DESIGN-v2.md §6).
 *
 * tmux is the source of truth for liveness; this registry is bookkeeping:
 * which windows we spawned, and which session file each holds. One session
 * file may be held by at most one live tab — two pi processes writing the
 * same file is the one hard corruption risk of multi-process tabs.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { WindowInfo } from "../core/tab-env.ts";

export interface TabRecord {
	windowId: string;
	/** Display label at spawn time (user may have renamed the window since). */
	label: string;
	/** Project directory the tab works in. */
	project: string;
	/** Session file the tab opened, if any. */
	sessionFile?: string;
	/** True when the tab was opened by the user (manual), not dispatched. */
	manual?: boolean;
	/** Session id of the dispatching origin, for report routing. */
	originSessionId?: string;
	/** 护栏 20：同仓并发时的显式 branch/worktree 隔离声明（可选，向后兼容）。 */
	branch?: string;
	/** 持有释放（护栏 20 相位修正 2026-11-08）：回执（return_project）或自退
	 *  （tombstone）到达即置——存活但已交付的 tab 不再阻挡同仓新派遣。 */
	releasedAt?: string;
	/** P10 /attach 纳管（2026-11-08）：用户显式授权控制的手开窗口。只建立
	 *  控制关系（steer/abort/history），不改变 ownership 语义（无 originSessionId）。 */
	type?: "attached";
	/** attached 记录的会话 id（认窗探测所得；sessionFile 尽力定位，可能缺）。
	 *  steer/abort 的 ctl socket 路径由此派生，不依赖 sessionFile。 */
	sessionId?: string;
	createdAt: string;
	/** 席位标记（SEAT-SINGLE-PM 拍板①③，2026-11-16）：pm=项目管家席位
	 *  （route 自动供给等无任务书供给）；worker=任务工人（带任务书派遣）。
	 *  向后兼容硬约束：老记录无此字段 → 视为普通会话，读路径不得报错。 */
	seat?: "pm" | "worker";
}

const REGISTRY_PATH = join(
	homedir(),
	".pi",
	"agent",
	"pi-project-switcher",
	"tabs.json",
);

/**
 * 台账路径：默认生产路径；`PI_PROJECT_SWITCHER_REGISTRY` 可覆盖（测试隔离用——
 * 与 STATE_ROOT 同思路：测试绝不写真实 tabs.json）。
 */
export function registryPath(): string {
	const override = process.env["PI_PROJECT_SWITCHER_REGISTRY"];
	return override ? override : REGISTRY_PATH;
}

/* ------------------------------------------------------------------ */
/* Load / save (atomic)                                                */
/* ------------------------------------------------------------------ */

function loadFrom(path: string): TabRecord[] {
	try {
		if (!existsSync(path)) return [];
		const parsed = JSON.parse(readFileSync(path, "utf8")) as { tabs?: TabRecord[] };
		return Array.isArray(parsed.tabs) ? parsed.tabs.filter((t) => t && typeof t.windowId === "string") : [];
	} catch {
		return []; // corrupt file: start fresh rather than block tab features
	}
}

function saveTo(path: string, tabs: TabRecord[]): void {
	const dir = join(path, "..");
	if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
	const tmp = `${path}.${process.pid}.tmp`;
	writeFileSync(tmp, JSON.stringify({ tabs }, null, "\t"));
	renameSync(tmp, path);
}

/** Registry bound to a file path; default is the user-level path. */
export function openRegistry(path = registryPath()) {
	return {
		load(): TabRecord[] {
			return loadFrom(path);
		},
		save(tabs: TabRecord[]): void {
			saveTo(path, tabs);
		},
		/**
		 * Drop records whose window no longer exists on the tmux server and
		 * persist. Returns the reconciled list. Callers pass the authoritative
		 * list-windows output.
		 */
		reconcile(alive: WindowInfo[]): TabRecord[] {
			const aliveIds = new Set(alive.map((w) => w.windowId));
			const stale = loadFrom(path).filter((t) => aliveIds.has(t.windowId));
			// Only write when something actually changed (poll-friendly).
			const current = loadFrom(path);
			if (current.length !== stale.length) saveTo(path, stale);
			return stale;
		},
		upsert(record: TabRecord): TabRecord[] {
			const tabs = loadFrom(path).filter((t) => t.windowId !== record.windowId);
			tabs.push(record);
			saveTo(path, tabs);
			return tabs;
		},
		remove(windowId: string): TabRecord[] {
			const tabs = loadFrom(path).filter((t) => t.windowId !== windowId);
			saveTo(path, tabs);
			return tabs;
		},
	};
}

export type TabRegistry = ReturnType<typeof openRegistry>;

/* ------------------------------------------------------------------ */
/* Conflict detection (pure)                                           */
/* ------------------------------------------------------------------ */

/**
 * Which live tab holds this session file, if any. A dispatch targeting an
 * already-held session must be refused (single-writer rule).
 */
export function holderOfSessionFile(
	tabs: TabRecord[],
	sessionFile: string | undefined,
): TabRecord | undefined {
	if (!sessionFile) return undefined;
	return tabs.find((t) => t.sessionFile === sessionFile);
}

export type PinnedSeat = "pm" | "worker";

/**
 * 读点：会话钉死的席位（补录三十·方案 2 拍板 2026-11-17）。按 sessionId 匹配
 * registry 记录（sessionFile 文件名内含 uuid 段，或 attached 记录的 sessionId）。
 * 无匹配或老记录无 seat 字段 → undefined（调用方保守回退 env+来件判定）。
 */
export function pinnedSeatOf(
	records: TabRecord[],
	sessionId: string | undefined,
): PinnedSeat | undefined {
	if (!sessionId) return undefined;
	const rec = records.find(
		(t) => t.sessionId === sessionId || (t.sessionFile?.includes(sessionId) ?? false),
	);
	return rec?.seat;
}

/**
 * 写点：钉死席位 set-if-absent（幂等）。同一会话文件在首次供给时定席，后续
 * 再供给（任务书 / route adopt）不得翻转——已钉 pm 的会话再接任务书仍是 pm，
 * 已钉 worker 的会话再被 adopt 仍是 worker。无钉 → 写入本次供给形态。
 */
export function pinSeat(
	records: TabRecord[],
	sessionFile: string,
	incoming: PinnedSeat,
): PinnedSeat {
	const rec = records.find((t) => t.sessionFile === sessionFile);
	return rec?.seat ?? incoming;
}

/**
 * 副席标注（SEAT-SINGLE-PM 拍板①）：同项目（路径归一）存在活正席（seat=pm 且
 * 未 released）时，该项目其余记录是「副席」。纯函数，零 LLM；渲染层消费。
 * 无 pm 席的项目不产生副席标注（手动窗不拦，只是不当正席）。
 */
export function deputyLabels(tabs: TabRecord[]): Set<string> {
	const byProject = new Map<string, TabRecord[]>();
	for (const t of tabs) {
		if (t.releasedAt) continue;
		const key = t.project.replace(/\/+$/, "") || "/";
		const list = byProject.get(key) ?? [];
		list.push(t);
		byProject.set(key, list);
	}
	const out = new Set<string>();
	for (const list of byProject.values()) {
		const pmIds = new Set(list.filter((t) => t.seat === "pm").map((t) => t.windowId));
		if (pmIds.size === 0) continue;
		for (const t of list) if (!pmIds.has(t.windowId)) out.add(t.label);
	}
	return out;
}

/** Records for windows that no longer appear in `alive`. Pure helper. */
export function deadRecords(tabs: TabRecord[], alive: WindowInfo[]): TabRecord[] {
	const aliveIds = new Set(alive.map((w) => w.windowId));
	return tabs.filter((t) => !aliveIds.has(t.windowId));
}
