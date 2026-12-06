/**
 * spawn 侧扩展版本校验（补录五十，2026-11-18）——目标窗进程加载的是不是当前代码？
 *
 * ## 为什么
 *
 * 补录四十二实锤「用户级软链被删 → 派出去的 tab 加载不到扩展」；补录四十/四十五做的是
 * **收方视角**的陈旧进程检测（下行落地时比发方声明版 / 本进程加载版 / 磁盘版）。这里补的是
 * **发方视角**：派遣（tab_spawn / tab_reopen / /open）之后，主动问一次目标窗进程
 * 「你加载的代码是什么版本」——pi 进程的 ESM 模块缓存不随仓库更新失效，正在跑的窗完全可能
 * 按旧代码跑（sessiond 长期宿主同理），而 origin 侧此前无从得知。
 *
 * ## 出口（现成，不另立协议）
 *
 * ctl 白名单 `getState` 的响应带 `version` 字段（`infra/ctl-socket.ts` 的 `withCodeVersion`
 * 兜底注入，与 `core/version.ts` 的 `LOADED_CODE_VERSION` 同源）。
 *
 * ## 怎么找到「目标窗的那个进程」（paneId 归属，不猜）
 *
 * `ctlSocketPath(sessionId)` 是按 prepare 阶段派生的 id 命名的，而 tab 侧 socket 实际按该进程
 * 真实 sessionId 命名（`--session` 指向既有文件时两者不同）——直接拨派生路径常常拨空。
 * 现行做法与 `/attach` 认窗同源：**发现** ctl/ 下全部 socket → 每个拨一次 `getState` →
 * 只认**自报 paneId == 新窗 paneId** 的那一个（tmux 的 paneId 在窗口生命周期内唯一，所以
 * 「住在这个窗里的 pi」机械可定）。旧版扩展不自报 paneId → `undecidable`，保守跳过。
 *
 * ## 判定（三方比对）
 *
 * - 目标 version = 本进程 version → 一致 → 静默（debug log）；
 * - 目标 version ≠ 本进程 version 且 ≠ 磁盘 version → **旧代码**，如实告警（每窗每 spawn 一次）；
 * - 目标 = 磁盘 ≠ 本进程：本进程自己落后（别的 tab 刚提交）→ 目标无误，静默；
 * - 目标 version = `unknown` / 归属不明 / ctl 不通 → **不误报**，保守跳过，debug log。
 *
 * ## 硬纪律（补录四十五事故条，同样适用）
 *
 *  ① **不阻塞主路径**：调用方在 spawn 已经返回给用户**之后**才 `startSpawnVersionCheck`，
 *     本模块内部全靠 Promise + 超时，从不被 await。
 *  ② **绝不抛出**：全 `try/catch`，失败只留 debug 日志。
 *  ③ **每窗每 spawn 只报一次**：进程内以 windowId 为键，重复校验不再告警。
 */

import { readdirSync } from "node:fs";
import { debugLog } from "./debug.ts";
import { callCtl, type CtlResponse } from "../infra/ctl-socket.ts";
import { resolveCtlByPane, type CtlCandidate, type PaneMatch } from "../infra/tabs.ts";
import { computeCodeVersion, LOADED_CODE_VERSION, versionsDiffer } from "./version.ts";
import { ctlDir, ctlSocketPath } from "../domain/snapshot.ts";
import { eventPhysicalKeyOf, windowKeyOf } from "../core/tab-env.ts";
import type { RegistryRowPhysicalKey } from "../domain/registry.ts";

/**
 * 生产用发现器：枚举 ctl/ 下全部 `*.sock`（与 `/attach` 认窗同一套枚举口径，
 * 含场地重定位：root 由调用方给出的 `resolveStateRoot()` 现取，不走模块常量）。
 * 读不到目录 = 空集（本会话没有可问的控制面）。
 */
export function discoverCtlSockets(root: string): { sessionId: string; socketPath: string }[] {
	try {
		return readdirSync(ctlDir(root))
			.filter((f) => f.endsWith(".sock"))
			.map((f) => f.replace(/\.sock$/, ""))
			.map((id) => ({ sessionId: id, socketPath: ctlSocketPath(id, root) }));
	} catch {
		return [];
	}
}

/** 单次探询超时（tab 刚起 pi，ctl 可能还没开听——靠重试等，不靠长超时）。 */
export const DEFAULT_PROBE_TIMEOUT_MS = 150;
/** 发现轮询 + 探测重试的间隔（窗口一生只跑一次，几轮即可收敛）。 */
export const DEFAULT_RETRY_DELAYS_MS = [2000, 4000, 8000];

const seenWarned = new Set<string>();

/** 测试隔离：清空「已告警」标记。 */
export function resetSpawnVersionCheckOnce(): void {
	seenWarned.clear();
}

export type SpawnVersionVerdict =
	| { kind: "match"; target: string; loaded: string; onDisk: string; detail: string }
	| { kind: "stale"; target: string; loaded: string; onDisk: string; detail: string }
	| { kind: "unknown"; detail: string };

/**
 * 纯函数：目标进程自报版本 vs 本进程加载版 vs 磁盘版。
 *
 * `target === undefined` = 拿不到目标版本（ctl 不通 / 归属不明）；`"unknown"` = 拿到了回答但
 * 对方测不出自己的版本。两者都走 `unknown`、都不告警——**测不出 ≠ 不一致**（version.ts 既有口径）。
 */
export function classifySpawnVersion(
	target: string | undefined,
	loaded: string,
	onDisk: string,
): SpawnVersionVerdict {
	if (!target || target === "unknown") {
		return {
			kind: "unknown",
			detail: target
				? `目标进程自报版本 unknown（测不出 ≠ 不一致），保守跳过`
				: `目标进程版本不可得（ctl 无应答 / 归属不明），保守跳过`,
		};
	}
	if (!versionsDiffer(target, loaded)) {
		return { kind: "match", target, loaded, onDisk, detail: `目标进程加载 ${target}，与本进程一致` };
	}
	if (onDisk && onDisk !== "unknown" && !versionsDiffer(target, onDisk)) {
		return {
			kind: "match",
			target,
			loaded,
			onDisk,
			detail: `目标进程加载 ${target} = 磁盘版；本进程 ${loaded} 落后（不影响目标）`,
		};
	}
	const parts = [`目标窗进程加载 ${target}`, `本进程 ${loaded}`];
	if (onDisk && onDisk !== "unknown") parts.push(`磁盘 ${onDisk}`);
	return {
		kind: "stale",
		target,
		loaded,
		onDisk,
		detail:
			`[扩展版本不一致] ${parts.join(" · ")}；目标窗进程加载旧代码` +
			`（ESM 缓存不随仓库更新失效，该窗行为可能与本仓文档/看板口径不符）——在该窗 /reload 或重启其进程`,
	};
}

/** 一次发现（ctl/ 目录扫描）的结果。 */
export interface Discovery {
	candidates: CtlCandidate[];
	/** 本轮探过 getState 的候选（旧版扩展「能连但不答」的不在内）。 */
	probes: CtlCandidate[];
	/** 本轮取来的 getState 原文（供调用方/测试核对字段）。 */
	raw: CtlResponse[];
}

/**
 * 轮询探测：发现 → 按 pane 归属挑出作证进程，直到命中或用完重试预算（纯异步，不抛）。
 * 拆出来是为了让调用路径（生产接线 / 单测）共用同一份归属判据，不各写一遍。
 */
export async function probeSpawnedTab(
	deps: SpawnVersionDeps,
	info: { /** physical tmux key (adapter-resolved); internal to this probe */ tmuxWindowId: string },
): Promise<{ match: PaneMatch; discovery: Discovery }> {
	const delays = deps.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
	let match: PaneMatch = { kind: "no-candidates" };
	let discovery: Discovery = { candidates: [], probes: [], raw: [] };
	for (let i = 0; i <= delays.length; i++) {
		if (!(await deps.alive(info.tmuxWindowId))) return { match: { kind: "no-candidates" }, discovery };
		const paneId = await deps.paneOf(info.tmuxWindowId);
		const sockets = await deps.discover();
		discovery = deps.probe ? await deps.probe(sockets) : await probeAll(deps, sockets);
		match = resolveCtlByPane(discovery.candidates, paneId, discovery.probes);
		if (match.kind === "probe") break;
		const wait = delays[i];
		if (wait === undefined) break;
		await sleep(wait);
	}
	return { match, discovery };
}

export interface SpawnVersionDeps {
	/** ctl/ 下的候选 socket（sessionId → 路径）；通常 = 目录里所有 *.sock。 */
	discover(): Promise<{ sessionId: string; socketPath: string }[]>;
	/** 探一轮（默认 = 逐个 `callCtl getState`；单测可注入，归属判定仍在产品代码里）。 */
	probe?(sockets: { sessionId: string; socketPath: string }[]): Promise<Discovery>;
	/** 新窗的 paneId（不认识 pane 归属时传 undefined → 保守跳过）。 */
	paneOf(tmuxWindowId: string): Promise<string | undefined>;
	/** 窗口是否还在（消失了就别再报了）。 */
	alive(tmuxWindowId: string): Promise<boolean>;
	notify?: (msg: string) => void;
	log?: (msg: string) => void;
	probeTimeoutMs?: number;
	retryDelaysMs?: number[];
	loaded?: string;
	onDisk: () => string;
}

/** 拨一轮：每个候选 socket 一次 getState，抽出 paneId/windowId/version。 */
async function probeAll(
	deps: SpawnVersionDeps,
	sockets: { sessionId: string; socketPath: string }[],
): Promise<Discovery> {
	const timeout = deps.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
	const raw: CtlResponse[] = [];
	const probes: CtlCandidate[] = [];
	await Promise.all(
		sockets.map(async (s) => {
			let resp: CtlResponse;
			try {
				resp = await callCtl(s.socketPath, { type: "getState" }, timeout);
			} catch {
				return; // 无人应答（陈旧 socket / 竞态）：不是错误，只是没有候选
			}
			if (!resp.success || !resp.data) return;
			raw.push(resp);
			const d = resp.data;
			probes.push({
				sessionId: s.sessionId,
				live: true,
				// Self-reported physical key into the candidate record via the
				// controlled exit (gate 2 scan 3).
				...(eventPhysicalKeyOf(d) ? { windowId: eventPhysicalKeyOf(d) } : {}),
				...(typeof d.paneId === "string" ? { paneId: d.paneId } : {}),
				...(typeof d.version === "string" ? { version: d.version } : {}),
			});
		}),
	);
	const candidates = sockets.map((s) => probes.find((p) => p.sessionId === s.sessionId) ?? { sessionId: s.sessionId, live: false });
	return { candidates, probes, raw };
}

function sleep(ms: number): Promise<void> {
	return new Promise((r) => setTimeout(r, ms));
}

/**
 * spawn 后的版本校验（调用方 `startSpawnVersionCheck` 异步起跑，**不 await**）。
 *
 * 只读、可复现：发现 → 按 pane 归属挑出作证进程 → 三方比对 → 旧代码才 notify 一次。
 */
export async function checkSpawnedTabVersion(
	deps: SpawnVersionDeps,
	info: { /** physical tmux key (adapter-resolved) */ tmuxWindowId: string; label?: string },
): Promise<void> {
	const delays = deps.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
	const log = deps.log ?? (() => {});
	// winid-residue 单：tag = label（窗 id 只进内部 debugLog 主键，不进通知文案）。
	const tag = info.label ?? info.tmuxWindowId;
	const loaded = deps.loaded ?? LOADED_CODE_VERSION;
	try {
		if (!(await deps.alive(info.tmuxWindowId))) {
			log(`spawn-version ${tag}: 窗口已消失，跳过`);
			return;
		}
		const { match } = await probeSpawnedTab(deps, { tmuxWindowId: info.tmuxWindowId });
		if (match.kind !== "probe") {
			log(
				`spawn-version ${tag}: ${
					match.kind === "no-candidates"
						? "ctl/ 下无应答的候选进程"
						: match.kind === "not-yours"
							? `有 ${match.foreign.length} 个活进程但无一自报本窗 paneId`
							: `有 ${match.tried} 个候选但均不自报 paneId（旧版扩展）`
				} → 保守跳过（测不出 ≠ 不一致）`,
			);
			return;
		}
		const verdict = classifySpawnVersion(match.candidate.version, loaded, deps.onDisk());
		if (verdict.kind !== "stale") {
			log(`spawn-version ${tag}: ${verdict.detail}`);
			return;
		}
		if (seenWarned.has(info.tmuxWindowId)) {
			log(`spawn-version ${tag}: ${verdict.detail}（本窗已告警过，不重复）`);
			return;
		}
		seenWarned.add(info.tmuxWindowId);
		log(`spawn-version ${tag}: ${verdict.detail}`);
		deps.notify?.(`[spawn] tab ${tag}：${verdict.detail}`);
	} catch (err) {
		/* ② 绝不抛出：诊断失败只留日志，永不影响派遣/摆窗/主路径 */
		log(`spawn-version ${tag} check failed: ${err instanceof Error ? err.message : String(err)}`);
	}
}

/**
 * fire-and-forget 包装：把校验从 spawn 主路径上摘下来（`setImmediate` + 吞错）。
 * 调用方调用即返回——**本函数从不等待、从不抛出**。
 */
export function startSpawnVersionCheck(
	deps: SpawnVersionDeps,
	info: { tmuxWindowId: string; label?: string },
): void {
	setImmediate(() => {
		void checkSpawnedTabVersion(deps, info).catch((err: unknown) => {
			(deps.log ?? (() => {}))(`spawn-version dispatch failed: ${err instanceof Error ? err.message : String(err)}`);
		});
	});
}

/** 生产接线：debug 输出走统一出口（默认静默，`PI_PPS_DEBUG=1` 才可见）。 */
export function spawnVersionLogger(tag: string): (msg: string) => void {
	return (msg) => debugLog(tag, msg);
}

/**
 * 生产接线（spawn 侧唯一入口）：三个派遣/摆窗调用点共用一份装配，避免各自悄悄漏接。
 * - 发现器走 `discoverCtlSockets(root)`（root 现取 `resolveStateRoot()`：场地重定位有效）；
 * - 归属走 tmux paneId（`paneOf`），存活走 `listWindows`；
 * - 告警面 = notifyQuiet（用户可见，warning 级）；diagnostic 走统一 debug 出口。
 */
export function makeSpawnVersionDeps(opts: {
	tmux: {
		listWindows(): Promise<{ windowId: RegistryRowPhysicalKey; paneId?: string }[]>;
	};
	root: string;
	notify?: (msg: string) => void;
	log?: (msg: string) => void;
	loaded?: string;
	onDisk?: () => string;
	probeTimeoutMs?: number;
	retryDelaysMs?: number[];
}): SpawnVersionDeps {
	return {
		discover: async () => discoverCtlSockets(opts.root),
		paneOf: async (windowId) => {
			// Physical key match via the controlled exit (gate 2 scan 3).
			const win = (await opts.tmux.listWindows()).find((w) => windowKeyOf(w) === windowId);
			return win?.paneId;
		},
		alive: async (windowId) => (await opts.tmux.listWindows()).some((w) => windowKeyOf(w) === windowId),
		...(opts.notify ? { notify: opts.notify } : {}),
		log: opts.log ?? spawnVersionLogger("[pi-tab-orchestra spawn-version]"),
		...(opts.loaded ? { loaded: opts.loaded } : {}),
		onDisk: opts.onDisk ?? (() => computeCodeVersion()),
		...(opts.probeTimeoutMs !== undefined ? { probeTimeoutMs: opts.probeTimeoutMs } : {}),
		...(opts.retryDelaysMs ? { retryDelaysMs: opts.retryDelaysMs } : {}),
	};
}
