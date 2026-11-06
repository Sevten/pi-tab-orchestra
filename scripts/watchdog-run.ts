/**
 * watchdog-run — tab 异常 watchdog 运行器（由 systemd user timer / cron 周期
 * 调起；见 scripts/install-watchdog.sh）。零 LLM、确定性；只读快照/台账，
 * 唯一写路径是向 origin 的 mailbox 投递唤醒邮件（经既有邮箱管道注入为
 * followUp，origin 收到即产生回合处理）。
 *
 * 环境变量（阈值见 watchdog-core.resolveThresholds）：
 * - PI_PPS_WD_QUESTION_MIN / PI_PPS_WD_SILENT_MIN / PI_PPS_WD_CMD_MIN /
 *   PI_PPS_WD_COOLDOWN_MIN（分钟）
 * - PI_PPS_WD_DRY_RUN=1：只打印将投递的邮件，不写 mailbox、不落状态
 * - PI_PPS_WD_STATE_ROOT：状态根覆盖（测试/场地隔离）
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
	emptyWatchdogState,
	evaluateSignals,
	findOriginInEntries,
	formatAlert,
	pruneAndFilter,
	resolveThresholds,
	type LedgerTabView,
	type SnapshotView,
	type WatchSignal,
	type WatchdogState,
} from "../watchdog-core.ts";
import { MAILBOX_DIR, writeMail } from "../mailbox.ts";

const stateRoot = () => process.env.PI_PPS_WD_STATE_ROOT || join(homedir(), ".pi", "agent", "pi-project-switcher");
const sessionsRoot = () => join(homedir(), ".pi", "agent", "sessions");

function loadState(path: string): WatchdogState {
	try {
		const parsed = JSON.parse(readFileSync(path, "utf8")) as WatchdogState;
		if (parsed && typeof parsed.lastAlertAt === "object") return parsed;
	} catch {
		/* 无状态/坏文件：从空开始 */
	}
	return emptyWatchdogState();
}

/** 扫台账（STATE_ROOT/board/<originSessionId>.json，board.ts 落盘格式）。 */
function scanLedgers(root: string): { originSessionId: string; updatedAt: string; tabs: Record<string, LedgerTabView> }[] {
	const dir = join(root, "board");
	if (!existsSync(dir)) return [];
	const out: { originSessionId: string; updatedAt: string; tabs: Record<string, LedgerTabView> }[] = [];
	for (const name of readdirSync(dir)) {
		if (!name.endsWith(".json")) continue;
		try {
			const parsed = JSON.parse(readFileSync(join(dir, name), "utf8")) as {
				updatedAt?: string;
				tabs?: Record<string, LedgerTabView>;
			};
			if (!parsed?.tabs || typeof parsed.tabs !== "object") continue;
			out.push({
				originSessionId: name.replace(/\.json$/, ""),
				updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : "",
				tabs: parsed.tabs,
			});
		} catch {
			/* 坏台账跳过 */
		}
	}
	return out;
}

/** 扫快照（STATE_ROOT/ctl/<sessionId>.status.json，旧快照缺 currentTool 自动兼容）。 */
function scanSnapshots(root: string): SnapshotView[] {
	const dir = join(root, "ctl");
	if (!existsSync(dir)) return [];
	const out: SnapshotView[] = [];
	for (const name of readdirSync(dir)) {
		if (!name.endsWith(".status.json")) continue;
		try {
			const s = JSON.parse(readFileSync(join(dir, name), "utf8")) as Record<string, unknown>;
			if (typeof s.sessionId !== "string" || typeof s.label !== "string") continue;
			out.push({
				sessionId: s.sessionId,
				label: s.label,
				project: typeof s.project === "string" ? s.project : "?",
				dispatched: s.dispatched === true,
				phase: typeof s.phase === "string" ? s.phase : "?",
				lastEventAt: typeof s.lastEventAt === "string" ? s.lastEventAt : undefined,
				currentTool: isCurrentTool(s.currentTool) ? s.currentTool : undefined,
			});
		} catch {
			/* 坏快照跳过 */
		}
	}
	return out;
}

function isCurrentTool(v: unknown): v is { tool: string; summary: string; startedAt: string } {
	const t = v as { tool?: unknown; summary?: unknown; startedAt?: unknown } | null;
	return Boolean(t) && typeof t.tool === "string" && typeof t.startedAt === "string";
}

/**
 * origin 地址解析：在 sessions 根下找 `<...>_<sessionId>.jsonl`，读尾部
 * （面包屑在 session_start 落盘，尾部足够）找 enter 面包屑。非派遣 tab
 * 返回 null——正常 tab 零打扰。
 */
function resolveOrigin(tabSessionId: string): { originSessionId: string } | null {
	const root = sessionsRoot();
	if (!existsSync(root)) return null;
	for (const dir of readdirSync(root)) {
		const sub = join(root, dir);
		let names: string[];
		try {
			if (!statSync(sub).isDirectory()) continue;
			names = readdirSync(sub);
		} catch {
			continue;
		}
		const hit = names.find((n) => n.endsWith(`_${tabSessionId}.jsonl`));
		if (!hit) continue;
		try {
			const full = join(sub, hit);
			const size = statSync(full).size;
			const start = Math.max(0, size - 512 * 1024); // 尾部 512KB 足够覆盖面包屑
			const buf = readFileSync(full);
			const text = buf.subarray(start).toString("utf8");
			const lines = text.split("\n").slice(text.startsWith("{") ? 0 : 1); // 掐头防半行
			const entries = lines
				.filter((l) => l.trim().startsWith("{"))
				.map((l) => JSON.parse(l) as unknown);
			return findOriginInEntries(entries);
		} catch {
			return null;
		}
	}
	return null;
}

async function main(): Promise<number> {
	const th = resolveThresholds();
	const now = Date.now();
	const root = stateRoot();
	const dryRun = process.env.PI_PPS_WD_DRY_RUN === "1";

	const signals = evaluateSignals(scanLedgers(root), scanSnapshots(root), th, now);

	// 快照信号补 origin 地址（台账信号自带）；解析不到的不告警（无收件人）
	const resolved: WatchSignal[] = [];
	for (const s of signals) {
		if (!s.originSessionId) {
			const origin = resolveOrigin(s.tabSessionId);
			if (!origin) {
				console.error(`[watchdog] skip ${s.kind}:${s.tabLabel}: no dispatch breadcrumb (origin unknown)`);
				continue;
			}
			s.originSessionId = origin.originSessionId;
		}
		resolved.push(s);
	}

	const statePath = join(root, "watchdog", "state.json");
	const { alerts, state } = pruneAndFilter(loadState(statePath), resolved, th.cooldownMin * 60000, now);
	if (alerts.length === 0) return 0;

	// 按 origin 分组：一个 origin 一封邮件（一轮最多打扰一次）
	const byOrigin = new Map<string, WatchSignal[]>();
	for (const a of alerts) {
		const list = byOrigin.get(a.originSessionId) ?? [];
		list.push(a);
		byOrigin.set(a.originSessionId, list);
	}
	for (const [originSessionId, list] of byOrigin) {
		const body = formatAlert("(见各 tab 行)", list);
		if (dryRun) {
			console.log(`[watchdog] DRY-RUN mail -> ${originSessionId}\n${body}`);
			continue;
		}
		writeMail(MAILBOX_DIR, {
			kind: "report",
			originSessionId,
			from: { label: "watchdog", project: "pps-watchdog" },
			report: body,
			at: new Date(now).toISOString(),
		});
		console.error(`[watchdog] mailed ${list.length} signal(s) -> ${originSessionId}`);
	}
	if (!dryRun) {
		mkdirSync(join(root, "watchdog"), { recursive: true });
		writeFileSync(statePath, JSON.stringify(state, null, "\t"));
	}
	return 0;
}

main()
	.then((code) => process.exit(code))
	.catch((err: unknown) => {
		console.error("[watchdog] run failed:", err);
		process.exit(1);
	});
