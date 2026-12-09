/**
 * watchdog 调度器（watchdog.ts）集成单测：临时 STATE_ROOT 上跑 runWatchdogTick
 * 全链（扫台账/快照 → 判定 → 冷却 → 投递 [watchdog] 邮件 → events 落盘），
 * 以及 resolveWatchdogConfig 的文件/env/默认三级解析。
 */

import "./setup-guard.ts";
import { selfStartTicks, writeProcDeclare } from "../domain/proc-liveness.ts";
import { seedLiveSessionFull, fakeProcRoot } from "./u1-fixture.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	annotateByIdsOnDisk,
	annotateEventOnDisk,
	annotatePendingByKindOnDisk,
	loadEvents,
	resolveWatchdogConfig,
	runWatchdogTick,
	WD_ENABLED_ENV_VAR,
} from "../watchdog/watchdog.ts";
import { listMailFor } from "../delivery/mailbox.ts";
import { presentedAnomaly } from "../domain/board/board-render.ts";

function tempDir(): string {
	return mkdtempSync(join(tmpdir(), "pps-wd-"));
}

/** 空闲判据造数（2026-11-11 异常推送纪律）：origin 会话文件 mtime = NOW - 1h。 */
function seedOriginIdle(sessionsRoot: string, originSessionId: string): void {
	const sub = join(sessionsRoot, "2026-11-01");
	mkdirSync(sub, { recursive: true });
	const f = join(sub, `2026-11-01T00-00-00Z_${originSessionId}.jsonl`);
	writeFileSync(f, "");
	utimesSync(f, new Date(NOW - 3600 * 1000), new Date(NOW - 3600 * 1000));
}

const NOW = Date.parse("2026-11-08T12:00:00Z");

/** 催办测试辅助：注册「已呈现异常指纹」（board 注入后 watchdog 催办的前置状态）。 */
const seedPresented = (fp: string, presentedAt: number): void => {
	presentedAnomaly.set(fp, new Date(presentedAt).toISOString());
};
const clearPresented = (): void => {
	presentedAnomaly.clear();
};
const min = (n: number) => new Date(NOW - n * 60000).toISOString();

/** 2026-11-11 v2·S6：watchdog 直接推异常信息本身（[watchdog·异常]），催办另计
 *  （[watchdog·催办]）。诊断断言按内容分类，不按邮件总数。 */
const mailsWith = (mailbox: string, origin: string, marker: string) =>
	listMailFor(mailbox, origin).filter((m) => (m.delivery?.text ?? "").includes(marker));

function seedLedger(root: string, origin: string, tabs: unknown): void {
	const dir = join(root, "board");
	mkdirSync(dir, { recursive: true });
	writeFileSync(
		join(dir, `${origin}.json`),
		JSON.stringify({ v: 1, updatedAt: min(1), tabs }),
	);
}

function seedSnapshot(root: string, sessionId: string, over: Record<string, unknown>): void {
	const dir = join(root, "ctl");
	mkdirSync(dir, { recursive: true });
	// U1: liveness = pid check; each seeded tab gets its own synthetic live pid
	// (one process holds one current session - per-session declarations need
	// distinct pids, even inside one test fixture).
	seedLiveSessionFull(root, sessionId, {
			label: `tab-${sessionId}`,
			project: "demo",
			dispatched: true,
			phase: "idle",
			lastEventAt: min(60),
			failStreak: 0,
			...over,
	});
}

/** registry 种子：身份过滤后只有「registry 内派遣中」tab 进扫描集。 */
function seedRegistry(root: string, tabs: unknown[]): void {
	writeFileSync(join(root, "tabs.json"), JSON.stringify({ tabs }));
}

/** 假 sessions 根：给快照信号补 origin 面包屑（旧路径；registry 供地址后仅考古）。 */
function seedSessionsRoot(root: string, tabSessionId: string, originSessionId: string): string {
	const sr = join(root, "sessions", "proj--demo");
	mkdirSync(sr, { recursive: true });
	const entries = [
		JSON.stringify({ type: "message", message: { role: "user", content: "hi" } }),
		JSON.stringify({
			type: "custom",
			customType: "project-switch-enter",
			data: { from: { sessionId: originSessionId }, at: min(120) },
		}),
	];
	writeFileSync(join(sr, `proj--demo_${tabSessionId}.jsonl`), entries.join("\n") + "\n");
	return join(root, "sessions");
}

test("催办兜底：异常已注入但超阈无处置 → 催办信封（带数据）；同事件终身一次", async () => {
	const root = tempDir();
	const mailbox = tempDir();
	try {
		seedSnapshot(root, "slow-1", { phase: "streaming", lastEventAt: min(45), turnCount: 9 }); // turn-hung（纯异常五信号之一）
		seedRegistry(root, [
			{ windowId: "@1", label: "tab-slow-1", project: "/demo", sessionFile: "/s/2026-11-07T00-00-00Z_slow-1.jsonl", dispatched: true },
			{ windowId: "@pm", label: "demo-pm", project: "/demo", sessionFile: "/s/2026-11-07T00-00-00Z_origin-1.jsonl", role: "pm" },
		]);
		const tick = () => {
			seedOriginIdle(join(root, "sessions"), "origin-1");
			return runWatchdogTick({
				stateRoot: root,
				procRoot: fakeProcRoot(root),
				mailboxDir: mailbox,
				sessionsRoot: join(root, "sessions"),
				now: () => NOW,
			});
		};
		// 投影欠账：slow-1 有一条未处置投递（否则空欠账被视作已处置，不催）
		mkdirSync(join(root, "events", "demo"), { recursive: true });
		writeFileSync(join(root, "events", "demo", "events.jsonl"), JSON.stringify({
			v: 1, id: "d1", at: new Date(NOW - 3600 * 1000).toISOString(), type: "deliver", tab: "tab-slow-1",
			deliveryId: "d1", kind: "结论", settledAt: new Date(NOW - 3600 * 1000).toISOString(),
		}) + "\n");
		// S6：未注入过（看板没报过）也由 watchdog **直接推异常信息本身**
		await tick();
		const anoms = mailsWith(mailbox, "origin-1", "[watchdog·异常]");
		assert.equal(anoms.length, 1, "首报异常（S6）：watchdog 直接推异常信息，不等看板");
		assert.match(anoms[0].delivery?.text ?? "", /turn-hung/, "异常类型");
		assert.match(anoms[0].delivery?.text ?? "", /tab-slow-1/, "哪个 tab");
		assert.match(anoms[0].delivery?.text ?? "", /45 分钟无任何事件/, "证据行（挂死时长）");
		assert.match(anoms[0].delivery?.text ?? "", /发现 \d\d:\d\d/, "发现时间");
		assert.equal(mailsWith(mailbox, "origin-1", "[watchdog·催办]").length, 0, "未超催办阈：不催办");
		// 看板已注入（40 分钟前）且仍无处置 → 催办（内容仍是异常+等待时长）
		seedPresented("anom:turn-hung:tab-slow-1", NOW - 40 * 60000);
		await tick();
		const urged = mailsWith(mailbox, "origin-1", "[watchdog·催办]");
		assert.equal(urged.length, 1);
		assert.equal(urged[0].kind, "delivery");
		assert.equal(urged[0].delivery?.kind, "系统通知");
		assert.equal(urged[0].delivery?.system?.type, "watchdog");
		// 单 1 必修 6：唤醒意图走结构化字段（收侧据此判「要不要醒」，不看正文子串）
		assert.equal(urged[0].delivery?.system?.subtype, "urge", "催办子类结构化标注");
		// 2026-11-12 紧急唤醒通道：自由布尔 wake 已删——催办不再声明唤醒意图，
		// 实际唤醒靠看板变化 + 空闲间接路径（wantsWake 只剩 urge 分支落留痕）。
		assert.equal("wake" in urged[0], false, "自由布尔 wake 已删（膨胀入口）");
		assert.match(urged[0].delivery?.text ?? "", /tab-slow-1/);
		assert.match(urged[0].delivery?.text ?? "", /40 分钟无处置/);
		assert.match(urged[0].delivery?.text ?? "", /\{event wd-/);
		assert.ok(readdirSync(join(root, "watchdog")).includes("state.json"));
		// 同事件终身一次：再 tick 零新异常/零新催办
		await tick();
		assert.equal(mailsWith(mailbox, "origin-1", "[watchdog·异常]").length, 1, "异常首报终身一次");
		assert.equal(mailsWith(mailbox, "origin-1", "[watchdog·催办]").length, 1, "催办终身一次");
	} finally {
		clearPresented();
		rmSync(root, { recursive: true, force: true });
		rmSync(mailbox, { recursive: true, force: true });
	}
});

test("催办解除（审计必修 4）：两笔欠账 + 异常注入 40min，ack 其一 → 不再催办（不解除则催）", async () => {
	const root = tempDir();
	const mailbox = tempDir();
	try {
		seedSnapshot(root, "slow-1", { phase: "streaming", lastEventAt: min(45), turnCount: 9 });
		seedRegistry(root, [
			{ windowId: "@1", label: "tab-slow-1", project: "/demo", sessionFile: "/s/2026-11-07T00-00-00Z_slow-1.jsonl", dispatched: true },
			{ windowId: "@pm", label: "demo-pm", project: "/demo", sessionFile: "/s/2026-11-07T00-00-00Z_origin-1.jsonl", role: "pm" },
		]);
		const d1 = new Date(NOW - 60 * 60000).toISOString();
		const evDir = join(root, "events", "demo");
		mkdirSync(evDir, { recursive: true });
		const mkEvent = (e: Record<string, unknown>): string => JSON.stringify({ v: 1, project: "demo", ...e }) + "\n";
		writeFileSync(join(evDir, "events.jsonl"), [
			mkEvent({ id: "d1", at: d1, type: "deliver", tab: "tab-slow-1", sessionId: "s-1", deliveryId: "d1", kind: "结论", settledAt: d1 }),
			mkEvent({ id: "d2", at: d1, type: "deliver", tab: "tab-slow-1", sessionId: "s-1", deliveryId: "d2", kind: "结论", settledAt: d1 }),
		].join(""));
		const tick = () => {
			seedOriginIdle(join(root, "s"), "origin-1");
			runWatchdogTick({ stateRoot: root, procRoot: fakeProcRoot(root), mailboxDir: mailbox, sessionsRoot: join(root, "s"), now: () => NOW });
		};
		seedPresented("anom:turn-hung:tab-slow-1", NOW - 40 * 60000);
		// 不解除：两笔欠账、无处置 → 催办
		await tick();
		assert.equal(mailsWith(mailbox, "origin-1", "[watchdog·催办]").length, 1, "欠账未处置 → 催办");
		// 重置终身一次标记，验证解除态（ack 其一：lastDispositionAt >= 注入时刻）
		rmSync(join(root, "watchdog"), { recursive: true, force: true });
		appendFileSync(join(evDir, "events.jsonl"), mkEvent({
			id: "ack-1", at: new Date(NOW - 5 * 60000).toISOString(), type: "ack", tab: "tab-slow-1", sessionId: "s-1",
			deliveryId: "d1", disposition: "已交付",
		}));
		rmSync(join(mailbox), { recursive: true, force: true });
		mkdirSync(mailbox, { recursive: true });
		await tick();
		assert.equal(mailsWith(mailbox, "origin-1", "[watchdog·催办]").length, 0, "ack 其一（晚于注入时刻）→ 解除催办（原实现恒 undefined 永假）");
		// steer/abort 干预同样解除
		rmSync(join(root, "watchdog"), { recursive: true, force: true });
		rmSync(join(evDir, "events.jsonl"));
		writeFileSync(join(evDir, "events.jsonl"), [
			mkEvent({ id: "d1", at: d1, type: "deliver", tab: "tab-slow-1", sessionId: "s-1", deliveryId: "d1", kind: "结论", settledAt: d1 }),
			mkEvent({ id: "d2", at: d1, type: "deliver", tab: "tab-slow-1", sessionId: "s-1", deliveryId: "d2", kind: "结论", settledAt: d1 }),
			mkEvent({ id: "int-1", at: new Date(NOW - 3 * 60000).toISOString(), type: "intervene", tab: "tab-slow-1", sessionId: "s-1", action: "steer" }),
		].join(""));
		rmSync(join(mailbox), { recursive: true, force: true });
		mkdirSync(mailbox, { recursive: true });
		await tick();
		assert.equal(mailsWith(mailbox, "origin-1", "[watchdog·催办]").length, 0, "steer 干预晚于注入 → 解除催办");
	} finally {
		clearPresented();
		rmSync(root, { recursive: true, force: true });
		rmSync(mailbox, { recursive: true, force: true });
	}
});

test("runWatchdogTick：快照信号 origin 由 registry 供；不在 registry（自发/已退）根本不进扫描集", async () => {
	const root = tempDir();
	const mailbox = tempDir();
	try {
		seedSessionsRoot(root, "tab-1", "origin-9");
		seedRegistry(root, [
			{ windowId: "@1", label: "tab-tab-1", project: "/demo", sessionFile: "/s/2026-11-07T00-00-00Z_tab-1.jsonl", dispatched: true },
			{ windowId: "@pm", label: "demo-pm", project: "/demo", sessionFile: "/s/2026-11-07T00-00-00Z_origin-9.jsonl", role: "pm" },
		]);
		seedSnapshot(root, "tab-1", { phase: "streaming", lastEventAt: min(45), turnCount: 9 }); // turn-hung（E2）
		seedSnapshot(root, "tab-2", { phase: "streaming", lastEventAt: min(45) }); // 不在 registry：自发/残留
		// 2026-11-11 拍板：watchdog 不再首报异常——扫描面直测（首报=看板注入）
		const { scanAnomalySignals } = await import("../watchdog/watchdog.ts");
		const sigs = scanAnomalySignals(
			{ stateRoot: root, mailboxDir: mailbox, procRoot: fakeProcRoot(root) },
			(await import("../domain/watchdog-core.ts")).resolveThresholds({}),
			NOW,
		);
		const hung = sigs.filter((x) => x.kind === "turn-hung");
		assert.equal(hung.length, 1);
		assert.equal(hung[0].originSessionId, "origin-9", "origin 地址 = 归属项目现行 PM（registry 现查）");
		assert.equal(sigs.filter((x) => x.tabLabel === "tab-tab-2").length, 0, "不在 registry 根本不进扫描集");
		runWatchdogTick({ stateRoot: root, procRoot: fakeProcRoot(root), mailboxDir: mailbox, sessionsRoot: join(root, "sessions"), now: () => NOW });
		const mail = listMailFor(mailbox, "origin-9");
		assert.equal(mail.length, 1, "S6：首报异常邮件（只发给 registry 内派遣会话）");
		assert.match(mail[0].delivery?.text ?? "", /\[watchdog·异常\] tab-tab-1/);
	} finally {
		rmSync(root, { recursive: true, force: true });
		rmSync(mailbox, { recursive: true, force: true });
	}
});

test("runWatchdogTick：config.enabled=false 零打扰；watchdog.json 即时生效", () => {
	const root = tempDir();
	const mailbox = tempDir();
	try {
		seedLedger(root, "origin-1", {
			"slow-1": { label: "slow-1", project: "demo", status: "running", lastAt: min(90) },
		});
		writeFileSync(join(root, "watchdog.json"), JSON.stringify({ enabled: false }));
		seedOriginIdle(join(root, "s"), "origin-1");
		runWatchdogTick({ stateRoot: root, procRoot: fakeProcRoot(root), mailboxDir: mailbox, sessionsRoot: join(root, "s"), now: () => NOW });
		assert.equal(readdirSync(mailbox).length, 0);
		assert.equal(loadEvents(root).length, 0);
	} finally {
		rmSync(root, { recursive: true, force: true });
		rmSync(mailbox, { recursive: true, force: true });
	}
});

test("runWatchdogTick：err-burst 阈值可由 watchdog.json 调高而压制", () => {
	const root = tempDir();
	const mailbox = tempDir();
	try {
		seedRegistry(root, [
			{ windowId: "@1", label: "tab-tab-1", project: "/demo", sessionFile: "/s/2026-11-07T00-00-00Z_tab-1.jsonl", dispatched: true },
			{ windowId: "@pm", label: "demo-pm", project: "/demo", sessionFile: "/s/2026-11-07T00-00-00Z_origin-1.jsonl", role: "pm" },
		]);
		seedSnapshot(root, "tab-1", { failStreak: 3, lastEventAt: min(1) });
		writeFileSync(join(root, "watchdog.json"), JSON.stringify({ errBurst: 5 }));
		seedOriginIdle(join(root, "s"), "origin-1");
		runWatchdogTick({ stateRoot: root, procRoot: fakeProcRoot(root), mailboxDir: mailbox, sessionsRoot: join(root, "s"), now: () => NOW });
		assert.equal(readdirSync(mailbox).length, 0); // 3 < 5：压制
	} finally {
		rmSync(root, { recursive: true, force: true });
		rmSync(mailbox, { recursive: true, force: true });
	}
});

test("resolveWatchdogConfig：默认启用；文件阈值；env 开关压倒文件", () => {
	// 默认（无文件无 env）
	let cfg = resolveWatchdogConfig({});
	assert.equal(cfg.enabled, true);
	assert.equal(cfg.thresholds.turnHungMin, 20);
	// 文件：一键关 + 阈值
	cfg = resolveWatchdogConfig({}, '{"enabled": false, "turnHungMin": 15}');
	assert.equal(cfg.enabled, false);
	assert.equal(cfg.thresholds.turnHungMin, 15);
	// env 覆盖文件
	cfg = resolveWatchdogConfig({ [WD_ENABLED_ENV_VAR]: "1" }, '{"enabled": false}');
	assert.equal(cfg.enabled, true);
	cfg = resolveWatchdogConfig({ PI_PPS_WD_TURN_HUNG_MIN: "25" }, '{"turnHungMin": 15}');
	assert.equal(cfg.thresholds.turnHungMin, 25);
	// 坏文件回退默认
	cfg = resolveWatchdogConfig({}, "{oops");
	assert.equal(cfg.enabled, true);
	assert.equal(cfg.thresholds.errBurst, 3);
});

test("runWatchdogTick：标注回路——annotateEventOnDisk 写回 events 文件", () => {
	const root = tempDir();
	const mailbox = tempDir();
	try {
		seedSnapshot(root, "slow-1", { phase: "streaming", lastEventAt: min(45), turnCount: 9 });
		seedRegistry(root, [
			{ windowId: "@1", label: "tab-slow-1", project: "/demo", sessionFile: "/s/2026-11-07T00-00-00Z_slow-1.jsonl", dispatched: true },
			{ windowId: "@pm", label: "demo-pm", project: "/demo", sessionFile: "/s/2026-11-07T00-00-00Z_origin-1.jsonl", role: "pm" },
		]);
		mkdirSync(join(root, "events", "demo"), { recursive: true });
		writeFileSync(join(root, "events", "demo", "events.jsonl"), JSON.stringify({
			v: 1, id: "d1", at: new Date(NOW - 3600 * 1000).toISOString(), type: "deliver", tab: "tab-slow-1",
			deliveryId: "d1", kind: "结论", settledAt: new Date(NOW - 3600 * 1000).toISOString(),
		}) + "\n");
		seedOriginIdle(join(root, "s"), "origin-1");
		seedPresented("anom:turn-hung:tab-slow-1", NOW - 40 * 60000);
		runWatchdogTick({ stateRoot: root, procRoot: fakeProcRoot(root), mailboxDir: mailbox, sessionsRoot: join(root, "s"), now: () => NOW });
		const [ev] = loadEvents(root);
		assert.ok(ev);
		assert.ok(annotateEventOnDisk(root, ev.id, "false-alarm"));
		const [marked] = loadEvents(root);
		assert.equal(marked.verdict, "false-alarm");
		// 幂等：重复标注不再写
		assert.ok(!annotateEventOnDisk(root, ev.id, "false-alarm"));
		// 未知 id 不写
		assert.ok(!annotateEventOnDisk(root, "wd-nope", "real"));
	} finally {
		rmSync(root, { recursive: true, force: true });
		rmSync(mailbox, { recursive: true, force: true });
	}
});

/** 单 1 必修 5：收件人候选只取「活的派遣 tab 的 origin」。 */
test("收件人白名单：派遣 tab 已释放(非活) → 即使有异常也不寄信", async () => {
	const root = tempDir();
	const mailbox = tempDir();
	try {
		seedSnapshot(root, "slow-2", { phase: "streaming", lastEventAt: min(45), turnCount: 9 });
		seedRegistry(root, [
			{
				windowId: "@2",
				label: "tab-slow-2",
				project: "/demo",
				sessionFile: "/s/2026-11-07T00-00-00Z_slow-2.jsonl",
				originSessionId: "origin-2",
				// 已交付释放：不再是活派遣 tab → 不在收件人白名单里
				releasedAt: min(5),
			},
		]);
		seedOriginIdle(join(root, "sessions"), "origin-2");
		await runWatchdogTick({
			stateRoot: root,
			procRoot: fakeProcRoot(root),
			mailboxDir: mailbox,
			sessionsRoot: join(root, "sessions"),
			now: () => NOW,
		});
		assert.equal(listMailFor(mailbox, "origin-2").length, 0, "非活派遣 origin 不寄信");
	} finally {
		rmSync(root, { recursive: true, force: true });
		rmSync(mailbox, { recursive: true, force: true });
	}
});

test("批量标注落盘：annotateByIdsOnDisk / annotatePendingByKindOnDisk 一次写盘，逐条幂等", () => {
	const root = tempDir();
	try {
		mkdirSync(join(root, "watchdog"), { recursive: true });
		const mk = (id: string, kind: string, verdict?: string) => ({
			id, kind, originSessionId: "o1", tabLabel: "a", tabProject: "p", detail: "d",
			at: new Date(NOW - 60000).toISOString(), ...(verdict ? { verdict, verdictAt: new Date(NOW).toISOString() } : {}),
		});
		writeFileSync(
			join(root, "watchdog", "events.json"),
			JSON.stringify([mk("wd-1", "err-burst"), mk("wd-2", "err-burst"), mk("wd-3", "err-burst", "real"), mk("wd-4", "turn-hung")], null, "\t"),
		);
		// 显式 id 列表：逐条状态回显
		const r1 = annotateByIdsOnDisk(root, ["wd-1", "wd-x"], "false-alarm");
		assert.deepEqual(r1, [
			{ id: "wd-1", status: "annotated" },
			{ id: "wd-x", status: "not-found" },
		]);
		const after1 = loadEvents(root);
		assert.equal(after1.find((e) => e.id === "wd-1")?.verdict, "false-alarm");
		// 幂等：重跑同列表 → already，不产生脏记录（verdictAt 不变）
		const r2 = annotateByIdsOnDisk(root, ["wd-1"], "false-alarm");
		assert.deepEqual(r2, [{ id: "wd-1", status: "already" }]);
		assert.equal(loadEvents(root).find((e) => e.id === "wd-1")?.verdictAt, after1.find((e) => e.id === "wd-1")?.verdictAt);
		// 按 kind 批量：只动 pending；已标注的 wd-1/wd-3 不被覆盖，turn-hung 不动
		const annotated = annotatePendingByKindOnDisk(root, "err-burst", "false-alarm");
		assert.deepEqual(annotated, ["wd-2"]); // wd-1 已是 false-alarm，wd-3 已是 real
		const after2 = loadEvents(root);
		assert.equal(after2.find((e) => e.id === "wd-3")?.verdict, "real");
		assert.equal(after2.find((e) => e.id === "wd-4")?.verdict, undefined);
		// 幂等：无 pending → 空数组
		assert.deepEqual(annotatePendingByKindOnDisk(root, "err-burst", "false-alarm"), []);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});
