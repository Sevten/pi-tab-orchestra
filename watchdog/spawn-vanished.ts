/**
 * spawn-vanished — 第六信号：worker 出生即失踪检测（spawn-vanished-signal 单，
 * 2026-11-28 用户拍板，源于 watchdog-attribution 排查实证（见 docs/DESIGN-final 对应拍板）：worker spawn 后在
 * 扩展 session_start 完成前秒死——快照未建、任务书未消费 → 五信号全无数据源，
 * 异常体系结构性不可见）。
 *
 * **判定（①拍板）**：spawn 事件落账（tab_spawn 的 downlink 派遣事件）后
 * `PI_PPS_WD_SPAWN_VANISHED_SEC`（默认 60）秒**单点判定**（setTimeout 一次，
 * 不轮询——存在性检查无中途采样需求，多次复核是伪需求）：查
 *   a. ctl 快照文件（<sid>.status.json）存在
 *   b. downlink consumed 事件落账（events/<slug>/events.jsonl 有 consume 且
 *      messageId = 该下行 id）
 * 两者任一出现即正常（OR），皆无 → spawn-vanished。判定依据是文件/事件存在性
 * 这类持久事实，单点结论与多次采样相同。
 *
 * **通知（②拍板）**：watchdog 邮件直达 PM（收件人 = 派遣方 PM，归心规则沿用
 * 补录四十 resolveRecipientOnDisk），**不进看板异常面**（E2_KINDS 不收录）——
 * 死窗无活窗行，幽灵行/历史区标记违反补录四十一防陈旧假告警设计；邮件面是
 * 唯一干净出口。
 *
 * **边界（③拍板）**：观察期内正常启动（快照/消费任一出现）→ 静默撤销观察
 * （判定函数 return，无任何留痕——不产生噪音事件）；tab_spawn 失败本身
 * （机械层拦截/拒绝）不进观察——没 spawn 成功就没有 vanished 可言（接线层只在
 * dispatchToTab ok 后起观察）。
 *
 * **落账（④拍板）**：触发时写 watchdog 事件（watchdog/events.json，kind
 * spawn-vanished，detail 含 label / 下行 id / 已等时长），watchdog_events 可
 * 标注 real/false-alarm（与既有事件标注机制同源 appendEvents/annotateEventsByIds）。
 *
 * **呈现面（⑤拍板）**：附加信号——code/README 五信号节历史口径不动，另立
 * 「附加信号」小节；不进 SignalKind 收缩拍板面（本模块自带 kind 常量）。
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readEvents, resolveEventsRoot } from "../core/events.ts";
import { snapshotPath } from "../domain/snapshot.ts";
import type { WatchRecipient, WatchdogEvent } from "../domain/watchdog-core.ts";

/** 观察窗（秒）。env 可配；测试注入短窗——不真等 60s。 */
export const SPAWN_VANISHED_SEC_ENV_VAR = "PI_PPS_WD_SPAWN_VANISHED_SEC";
export const DEFAULT_SPAWN_VANISHED_SEC = 60;

export function resolveSpawnVanishedSec(env: Record<string, string | undefined> = process.env): number {
	const n = Number(env[SPAWN_VANISHED_SEC_ENV_VAR]);
	return Number.isFinite(n) && n > 0 ? n : DEFAULT_SPAWN_VANISHED_SEC;
}

/** 信号 kind（附加信号，不进 SignalKind 五信号收缩面）。 */
export const SPAWN_VANISHED_KIND = "spawn-vanished";

/** 观察目标（派遣成功即建）：dispatchToTab 成功返回后由接线层组装。 */
export interface SpawnObservation {
	/** tab 会话 id（snapshotPath / consume 配对的键）。 */
	tabSessionId: string;
	/** tab 展示标签（registry prepared.label）。 */
	tabLabel: string;
	/** tab 项目路径。 */
	tabProject: string;
	/** 派遣方（PM）origin 会话 id = 收件人地址候选。 */
	originSessionId: string;
	/** 任务书下行 id（downlink 派遣事件 + consume 配对键；无任务书的派遣 = 空）。 */
	downlinkId?: string;
	/** 派遣时刻（ISO；观察窗起点）。 */
	spawnedAt: string;
}

/** spawn-vanished 事件（watchdog-events.json 既有形态的特化）。 */
export interface SpawnVanishedEvent extends WatchdogEvent {
	kind: typeof SPAWN_VANISHED_KIND;
	/** 观察窗起点（ISO）。 */
	spawnedAt?: string;
}

/* ------------------------------------------------------------------ */
/* 纯判定（零 IO 依赖注入，单测直喂）                                    */
/* ------------------------------------------------------------------ */

export interface SpawnVanishedDeps {
	/** ctl 快照文件是否存在（注入 existsSync(snapshotPath) 结果——持久事实）。 */
	snapshotExists(): boolean;
	/** 任务书下行是否已被消费（consume 事件落账；无任务书的派遣恒 false——
	 *  无消费事件可等， vanished 判定只看快照）。 */
	consumed(): boolean;
	/** 已等时长（毫秒）：now - spawnedAt，判定时现算。 */
	waitedMs(): number;
}

/** 判定（纯函数）：任一存在事实出现 → 静默（null）；皆无 → vanished 事实包。 */
export function judgeSpawnVanished(deps: SpawnVanishedDeps): { vanished: true; waitedMs: number } | { vanished: false } {
	if (deps.snapshotExists() || deps.consumed()) return { vanished: false };
	return { vanished: true, waitedMs: deps.waitedMs() };
}

/* ------------------------------------------------------------------ */
/* consume 事件存在性（事件流持久事实；投影不读——观察期只有 60s，直读足矣） */
/* ------------------------------------------------------------------ */

/**
 * 事件日志里是否已有该下行的 consume 落账。扫描 root 下全部项目日志（派遣方
 * 写 downlink、tab 侧写 consume——两侧 slug 可能不同，全扫最保守且量级可忽略）。
 * 读失败 = false（宁报勿漏：spawn-vanished 是「皆无」判定，读不出来按无）。
 */
export function downlinkConsumedInEvents(stateRoot: string, downlinkId: string): boolean {
	if (!downlinkId) return false;
	try {
		const root = join(resolveEventsRoot(undefined, stateRoot), "..");
		if (!existsSync(root)) return false;
		for (const slug of listEventSlugs(root)) {
			const file = join(root, slug, "events.jsonl");
			if (!existsSync(file)) continue;
			try {
				for (const e of readEvents(join(root, slug))) {
					if (e.type === "consume" && (e["messageId"] as string) === downlinkId) return true;
				}
			} catch {
				/* 单项目日志读失败：继续扫其余 */
			}
		}
	} catch {
		return false;
	}
	return false;
}

/**
 * 列出状态根下全部项目 slug（events/<slug>/events.jsonl 逐个判 consume）。
 * 读失败 = 空集（宁报勿漏口径由调用方兜底）。
 */
function listEventSlugs(root: string): string[] {
	try {
		return readdirSync(root, { withFileTypes: true })
			.filter((d) => d.isDirectory() && !d.name.startsWith("."))
			.map((d) => d.name);
	} catch {
		return [];
	}
}

/* ------------------------------------------------------------------ */
/* 事件落账（watchdog/events.json 既有形态）                             */
/* ------------------------------------------------------------------ */

const wdEventsPath = (root: string) => join(root, "watchdog", "events.json");

export function loadWdEvents(root: string): WatchdogEvent[] {
	try {
		const parsed = JSON.parse(readFileSync(wdEventsPath(root), "utf8")) as unknown;
		if (Array.isArray(parsed)) return parsed.filter((e) => e && typeof (e as WatchdogEvent).id === "string");
	} catch {
		/* 无记录：空 */
	}
	return [];
}

export function saveWdEvents(root: string, events: WatchdogEvent[]): void {
	mkdirSync(join(root, "watchdog"), { recursive: true });
	writeFileSync(wdEventsPath(root), JSON.stringify(events, null, "\t"));
}

/**
 * spawn-vanished 事件落账（④）：appendEvents 同形态（kind=spawn-vanished，
 * detail 含 label / 下行 id / 已等时长；收件人链随事件持久化）。
 * 返回新建事件（供邮件行引用 event id）；写盘失败抛给调用方（触发路径自兜）。
 */
export function recordSpawnVanished(
	root: string,
	obs: SpawnObservation,
	waitedMs: number,
	recipient: WatchRecipient | undefined,
	mkId: string,
	now = new Date().toISOString(),
	maxEvents = 200,
): SpawnVanishedEvent {
	const waited = waitedMs < 60000 ? `${Math.round(waitedMs / 1000)}s` : `${Math.round(waitedMs / 60000)}m`;
	const detail =
		`${obs.tabLabel} (${obs.tabProject}) spawn 后 ${waited} 内既无 ctl 快照也无任务书消费` +
		(obs.downlinkId ? `（下行 ${obs.downlinkId}）` : "（无任务书面板，仅按快照判定）") +
		`——疑似出生即死（扩展 session_start 未完成即退场，五信号无数据源）；处置：tab_spawn 重派或人工 /tabs 查看`;
	const ev: SpawnVanishedEvent = {
		id: mkId,
		kind: SPAWN_VANISHED_KIND,
		originSessionId: obs.originSessionId,
		tabSessionId: obs.tabSessionId,
		tabLabel: obs.tabLabel,
		tabProject: obs.tabProject,
		...(obs.downlinkId ? { deliveryId: obs.downlinkId } : {}),
		detail,
		at: now,
		...(obs.spawnedAt ? { spawnedAt: obs.spawnedAt } : {}),
		...(recipient ? { recipient } : {}),
	};
	const events = loadWdEvents(root);
	saveWdEvents(root, [...events, ev].slice(-maxEvents));
	return ev;
}

/* ------------------------------------------------------------------ */
/* 邮件正文                                                            */
/* ------------------------------------------------------------------ */

/** 邮件行（直达 PM；正文事实面与 detail 同源，event id 供 watchdog_events 标注）。 */
export function formatSpawnVanishedMailLine(ev: SpawnVanishedEvent, recipient: WatchRecipient | undefined): string {
	const r = recipient
		? recipient.resolved
			? `收件人 ${recipient.label}（PM解析命中）`
			: `收件人 收件人未解析（保守回退：按原地址投递，请人工确认归属）`
		: `收件人 收件人未解析（保守回退：按现行为投递）`;
	return (
		`- [${SPAWN_VANISHED_KIND}] {event ${ev.id}} ${ev.detail}\n` +
		`  tab=${ev.tabLabel} · project=${ev.tabProject}${ev.deliveryId ? ` · delivery=${ev.deliveryId}` : ""}${ev.tabSessionId ? ` · session=${ev.tabSessionId}` : ""}\n` +
		`  ${r}`
	);
}

/* ------------------------------------------------------------------ */
/* 观察接线（生产形态；测试注入 sleep 不真等）                           */
/* ------------------------------------------------------------------ */

export interface SpawnWatcherDeps {
	obs: SpawnObservation;
	/** 状态根（events 判 consume、watchdog/events.json 落账、ctl 快照判存在）。 */
	stateRoot: string;
	/** 观察窗（秒）。 */
	sec?: number;
	/** 睡眠注入（测试短窗 / 假钟；缺省真 setTimeout）。 */
	sleep?: (ms: number) => Promise<void>;
	now?: () => number;
	/** 收件人解析（补录四十归心：watchdog.resolveRecipientOnDisk；解析不到如实标注保守回退）。 */
	resolveRecipient(): WatchRecipient;
	/** watchdog 邮件投递（writeWatchdogMail 同形态；收件地址由回调装配）。 */
	mail(text: string, targetSessionId: string): boolean;
	/** 事件 id（测试注入；缺省时间戳形态，与 wd- 前缀同族）。 */
	mkId?: string;
}

/** 进程内事件 id 去重计数（同毫秒多次触发不撞 id；触发是罕见路径，量级可忽略）。 */
let evCounter = 0;

/**
 * 观察一次 spawn（setTimeout 一次，不轮询——用户拍板：存在性检查无中途采样需求）：
 *   - 判定时快照/消费任一已出现 → 静默撤销（③：无任何留痕，零事件零邮件）；
 *   - 皆无 → spawn-vanished：事件落账（④）+ watchdog 邮件直达 PM（②：收件人归心
 *     解析，解析不到保守回退按派遣方本址投递并如实标注）。
 * 返回是否触发（测试断言面）。本函数从不抛：spawn-vanished 是附加信号，任何失败
 * 都不许影响派遣主流程（吞异常返回 false）。
 */
export async function watchSpawn(deps: SpawnWatcherDeps): Promise<boolean> {
	try {
		const sec = deps.sec ?? resolveSpawnVanishedSec();
		const now = deps.now ?? Date.now;
		const start = now();
		const sleep = deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
		await sleep(sec * 1000);
		const waitedMs = now() - start;
		const verdict = judgeSpawnVanished({
			snapshotExists: () => existsSync(snapshotPath(deps.obs.tabSessionId, deps.stateRoot)),
			consumed: () => downlinkConsumedInEvents(deps.stateRoot, deps.obs.downlinkId ?? ""),
			waitedMs: () => waitedMs,
		});
		if (!verdict.vanished) return false; // ③ 静默撤销：零留痕
		const recipient = deps.resolveRecipient();
		evCounter += 1;
		const ev = recordSpawnVanished(
			deps.stateRoot,
			deps.obs,
			verdict.waitedMs,
			recipient,
			deps.mkId ?? `wd-spawn-${new Date(start).toISOString().replace(/[^0-9]/g, "")}-${evCounter}`,
		);
		const target = recipient.resolved ? recipient.originSessionId : deps.obs.originSessionId;
		deps.mail(formatSpawnVanishedMailLine(ev, recipient), target);
		return true;
	} catch {
		return false; // 附加信号永不影响派遣主流程
	}
}
