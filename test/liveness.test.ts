/**
 * ownership-facts-reprojection 单（2026-11-29 用户拍板）：
 * 存活反投影 + session 互斥 + downlink 寻的事实化 + /role pm 幂等 + 标签同源化。
 *
 * 断言映射：
 * A 幽灵行不出现（进程不在 → 行无效）→ buildLivenessView / collectRecords 反投影
 * B 双进程 claim 同 session 第二个报错（fail-closed）→ claimSessionLock
 * C reload 合法接管成功（旧锁持有进程已死 → stealable）→ sessionLockStealable
 * D downlink 投递寻的命中存活进程（registry 失真也不误投）→ resolveLiveTargetByLabel
 * E 已是 PM 执行 /role pm 幂等成功 → rolePmIdempotentCheck
 * F 看板活窗区==tmux 存活窗口集 → assertLiveZoneConsistency
 * G 活窗行标签逐字符等于 tmux window_name；history 区不重写 → collectRecords 标签同源化
 *
 * 真实 tmux/进程形状：WindowInfo 全字段（windowId/paneId/index/name/dead/
 * active/currentCommand/currentPath），不造 mock 假形状。
 */
import "./setup-guard.ts";
import assert from "node:assert/strict";
import { describe, it, test } from "node:test";
import { join } from "node:path";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { statSync, writeFileSync as writeFileFlag } from "node:fs";
import {
	buildLivenessView,
	windowProcessAlive,
	sessionConflictMessage,
	resolveLiveTargetByLabel,
	rolePmIdempotentCheck,
	checkWindowIdIdentity,
	identityReceiptLine,
	assertLiveZoneConsistency,
	type LivenessRegistryRow,
} from "../domain/liveness.ts";
import type { WindowInfo } from "../core/tab-env.ts";
import { claimSessionLock, releaseSessionLock, sessionLockStealable, sessionLockHolderPid } from "../domain/proc-liveness.ts";

/** 真实 tmux 形状构造器（全字段）。 */
function win(overrides: Partial<WindowInfo> & { windowId: string; name: string }): WindowInfo {
	return {
		paneId: `%${overrides.windowId.slice(1)}p`,
		index: 0,
		dead: false,
		active: false,
		currentCommand: "pi",
		currentPath: "/tmp",
		...overrides,
	} as WindowInfo;
}

const rows = (over: Partial<LivenessRegistryRow> & { windowId: string; label: string }): LivenessRegistryRow[] => [{ ...over } as LivenessRegistryRow];

/** pid 探针注入：pidAlive 集（模拟 kill(0) 行为）。 */
const pidProbe = (alivePids: Set<number>) => (paneId: string): number | undefined => {
	const m = paneId.match(/%(\d+)p/);
	return m ? Number(m[1]) : undefined;
};

describe("① 存活反投影（buildLivenessView）", () => {
	it("A 幽灵行不出现：registry 行窗口不在 tmux 清单 → 行无效", () => {
		const view = buildLivenessView({
			windows: [win({ windowId: "@1", name: "@1·pto·w·real-tab" })],
			registryRows: [
				{ windowId: "@1", label: "real-tab" },
				{ windowId: "@99", label: "ghost-tab" },
			],
		});
		const ghost = view.rows.find((r) => r.label === "ghost-tab");
		const real = view.rows.find((r) => r.label === "real-tab");
		assert.equal(ghost?.live, false, "幽灵行：窗口不在事实存活集 → 无效");
		assert.ok(ghost?.reason, "无效行带理由（对账留痕）");
		assert.equal(real?.live, true);
		assert.deepEqual(view.invalidatedLabels, ["ghost-tab"]);
	});

	it("A' dead 窗（remain-on-exit 残壳）且 pid 已死 → 行无效；窗非 dead 探针不可得 → 保守存活", () => {
		const view = buildLivenessView({
			windows: [
				win({ windowId: "@2", name: "shell", dead: true }),
				win({ windowId: "@3", name: "probe-less" }),
			],
			registryRows: [
				{ windowId: "@2", label: "dead-win", sessionId: "s-dead" },
				{ windowId: "@3", label: "probe-less", sessionId: "s-probe" },
			],
		});
		assert.equal(view.rows.find((r) => r.label === "dead-win")?.live, false, "dead 残壳 → 无效");
		assert.equal(view.rows.find((r) => r.label === "probe-less")?.live, true, "窗非 dead 即证（探针不可得不猜）");
	});

	it("F 窗名映射与存活窗集：windowNameByWindowId 逐窗收录", () => {
		const view = buildLivenessView({
			windows: [win({ windowId: "@0", name: "@0·pto·pm·pi-tab-orchestra" }), win({ windowId: "@91", name: "@91·c·w·ownership-facts-reprojec" })],
			registryRows: [],
		});
		assert.equal(view.liveFacts.length, 2);
		assert.equal(view.windowNameByWindowId.get("@0"), "@0·pto·pm·pi-tab-orchestra");
	});

	it("tmux 清单为空 + registry 有行 → 保守不清账（不据空事实反投影）", () => {
		const view = buildLivenessView({ windows: [], registryRows: rows({ windowId: "@1", label: "x" }) });
		assert.equal(view.rows[0]?.live, true, "空清单 = 不可信清账依据：保守存活");
	});

	it("released 行仍无效（历史释放标记照旧有效）", () => {
		const view = buildLivenessView({
			windows: [win({ windowId: "@1", name: "w" })],
			registryRows: rows({ windowId: "@1", label: "x", releasedAt: "2026-11-29T00:00:00Z" }),
		});
		assert.equal(view.rows[0]?.live, false);
	});
});

describe("② session 互斥（claimSessionLock，U1 pid 原语版）", () => {
	function io(root: string) {
		return {
			mkdirRecursive: (dir: string) => mkdirSync(dir, { recursive: true }),
			readFile: (p: string): string | undefined => (existsSync(p) ? readFileSync(p, "utf8") : undefined),
			statMtimeMs: (p: string): number | undefined => {
				try { return statSync(p).mtimeMs; } catch { return undefined; }
			},
			writeExclusive: (p: string, content: string): boolean => {
				try {
					writeFileFlag(p, content, { flag: "wx" });
					return true;
				} catch { return false; }
			},
			unlink: (p: string) => { try { rmSync(p); } catch { /* already gone */ } },
		};
	}
	let root = "";
	const newRoot = (): string => (root = mkdtempSync(join(tmpdir(), "liveness-lock-")));

	it("B 双进程 claim 同 session：第二个明确拒绝（fail-closed，给 holder pid）", () => {
		newRoot();
		const first = claimSessionLock("sess-A", root, io(root));
		assert.equal(first.ok, true);
		const second = claimSessionLock("sess-A", root, io(root), { nowMs: Date.now() });
		assert.equal(second.ok, false, "第二个进程被拒");
		assert.ok(second.holder?.pid, "拒绝回执带持有者 pid（明确报错非静默并行）");
		assert.match(sessionConflictMessage("sess-A", second.holder), /already held by another live pi process/);
	});

	it("C reload 合法接管：持有进程已死 → 立即可偷", () => {
		newRoot();
		assert.equal(claimSessionLock("sess-C", root, io(root)).ok, true);
		// 手改锁文件 pid 段为不存在的进程（模拟持有者崩殂）
		writeFileSync(join(root, "session-locks", "sess-C.lock"), "999999999 2026-11-29T00:00:00.000Z\n");
		const takeover = claimSessionLock("sess-C", root, io(root));
		assert.equal(takeover.ok, true, "旧锁持有进程已死 → 合法接管成功");
	});

	it("C' 存活持有者锁不可偷（mtime 陈旧性退役，U1：pid 说话）；死持有者可偷", () => {
		newRoot();
		assert.equal(claimSessionLock("sess-C2", root, io(root)).ok, true);
		// This process recorded its own pid in the lock: alive -> not stealable.
		const stale = sessionLockStealable(`${process.pid}`, Date.now() - 20 * 60 * 1000, Date.now(), 15 * 60 * 1000);
		assert.equal(stale, false, "mtime staleness is retired: a live holder keeps its lock (U1)");
		const dead = sessionLockStealable("999999999", Date.now(), Date.now(), 15 * 60 * 1000);
		assert.equal(dead, true, "a dead holder is immediately stealable");
		releaseSessionLock("sess-C2", root, io(root));
		assert.equal(claimSessionLock("sess-C2", root, io(root)).ok, true, "释放后重 claim 成功");
		assert.equal(sessionLockHolderPid("sess-C2", root), process.pid, "锁内 pid 段可读（读侧对账用）");
	});

	it("B' 竞态写失败且持有者活 → 拒绝", () => {
		newRoot();
		assert.equal(claimSessionLock("sess-race", root, io(root)).ok, true, "先正常持锁");
		const failing = { ...io(root), writeExclusive: () => false };
		const r = claimSessionLock("sess-race", root, failing);
		assert.equal(r.ok, false, "写失败且锁在（持有者活）→ 拒绝");
		assert.ok(r.holder?.pid, "回执带持有者 pid");
	});
});

describe("③ downlink 寻的事实化（resolveLiveTargetByLabel）", () => {
	function viewWith(liveWindows: string[], reg: LivenessRegistryRow[]) {
		return buildLivenessView({
			windows: liveWindows.map((id, i) => win({ windowId: id, name: `win-${i}` })),
			registryRows: reg,
		});
	}

	it("D registry 失真（行在、进程不在）→ 明确拒绝，不投无进程会话", () => {
		const v = viewWith(["@1"], [{ windowId: "@1", label: "live-tab" }, { windowId: "@50", label: "ghost-tab" }]);
		const ok = resolveLiveTargetByLabel("live-tab", [{ windowId: "@1", label: "live-tab" }, { windowId: "@50", label: "ghost-tab" }], v);
		assert.equal(ok.ok, true);
		const bad = resolveLiveTargetByLabel("ghost-tab", [{ windowId: "@1", label: "live-tab" }, { windowId: "@50", label: "ghost-tab" }], v);
		assert.equal(bad.ok, false);
		if (!bad.ok) assert.match(bad.error, /backed by a live process/);
	});

	it("D' 零命中/歧义 → 明确报错", () => {
		const v = viewWith(["@1"], [{ windowId: "@1", label: "a" }]);
		const none = resolveLiveTargetByLabel("zzz", [{ windowId: "@1", label: "a" }], v);
		assert.equal(none.ok, false);
		if (!none.ok) assert.match(none.error, /no registry row matches/);
		const v2 = viewWith(["@1", "@2"], [{ windowId: "@1", label: "dup" }, { windowId: "@2", label: "dup" }]);
		const amb = resolveLiveTargetByLabel("dup", [{ windowId: "@1", label: "dup" }, { windowId: "@2", label: "dup" }], v2);
		assert.equal(amb.ok, false);
		if (!amb.ok) assert.match(amb.error, /ambiguous/);
	});

	it("D'' 前缀命中存活者 → 返回目标（windowId 在手）", () => {
		const reg = [{ windowId: "@91", label: "ownership-facts-reprojection" }];
		const v = viewWith(["@91"], reg);
		const r = resolveLiveTargetByLabel("ownership", reg, v);
		assert.equal(r.ok, true);
		if (r.ok) assert.equal(r.target.windowId, "@91");
	});
});

describe("④ /role pm 幂等（rolePmIdempotentCheck）", () => {
	it("E 已是 PM 且目标 pm → 幂等成功文案（不落 demote 分支）", () => {
		const r = rolePmIdempotentCheck("pm", "pm");
		assert.ok(r, "返回幂等文案");
		assert.match(r!, /已是 PM/);
	});
	it("worker 升 pm / 目标 worker → 非幂等（走正常写点）", () => {
		assert.equal(rolePmIdempotentCheck("pm", "worker"), null);
		assert.equal(rolePmIdempotentCheck("worker", "pm"), null);
		assert.equal(rolePmIdempotentCheck("worker", "worker"), null);
		assert.equal(rolePmIdempotentCheck("pm", undefined), null);
	});
});

describe("F 活窗区==存活窗集断言核（assertLiveZoneConsistency）", () => {
	it("一致 → mismatch=false 零留痕", () => {
		const r = assertLiveZoneConsistency(
			[{ label: "a", windowId: "@1" }, { label: "b", windowId: "@2" }],
			[{ windowId: "@1", name: "wa", paneId: "%1", evidence: "tmux-window" }, { windowId: "@2", name: "wb", paneId: "%2", evidence: "tmux-window" }],
		);
		assert.equal(r.mismatch, false);
	});
	it("幽灵行/缺失窗 → mismatch=true 双向留痕", () => {
		const r = assertLiveZoneConsistency(
			[{ label: "a", windowId: "@1" }, { label: "ghost", windowId: "@9" }],
			[{ windowId: "@1", name: "wa", paneId: "%1", evidence: "tmux-window" }, { windowId: "@2", name: "wb", paneId: "%2", evidence: "tmux-window" }],
		);
		assert.deepEqual(r.extraRows, ["ghost"]);
		assert.deepEqual(r.missingWindows, ["@2"]);
		assert.equal(r.mismatch, true);
	});
});

describe("追加② 目标身份 fail-closed 核验（2026-11-29 拍板；窗 id 退役单改口径）", () => {
		test("绑定不符必拒（错误含现行短 id 与「已更换」）", () => {
		const r = checkWindowIdIdentity(
			"@0",
			{ label: "pi-tab-orchestra", project: "/p", role: "pm", sessionId: "01a2063b-8141-77fd-8020-75fdca5314f5" },
			"01a99999-aaaa-bbbb-cccc-ddddeeeeffff",
		);
		assert.equal(r.ok, false);
		if (!r.ok) {
			assert.match(r.error, /01a99999/, "现行 session 短 id 在错误文案里");
			assert.match(r.error, /已更换/);
			assert.match(r.error, /01a2063b/, "登记旧短 id 也在场（对照可见）");
		}
	});
	test("窗内无现行 pi session → 未纳管拒绝", () => {
		const r = checkWindowIdIdentity("@5", { label: "x" }, undefined);
		assert.equal(r.ok, false);
		if (!r.ok) assert.match(r.error, /未纳管|no live pi session/);
	});
	test("无 registry 行 → 未纳管拒绝（窗 id 不绑定任何会话）", () => {
		const r = checkWindowIdIdentity("@9", undefined, "01aabbcc");
		assert.equal(r.ok, false);
		if (!r.ok) assert.match(r.error, /未纳管/);
	});
	test("一致 → 成功且回执带真身份（identityReceiptLine）", () => {
		const sid = "01a2063b-8141-77fd-8020-75fdca5314f5";
		const r = checkWindowIdIdentity("@0", { label: "pi-tab-orchestra", project: "/opt/workspace/projects/pi-tab-orchestra", role: "pm", sessionId: sid }, sid);
		assert.equal(r.ok, true);
		if (r.ok) assert.equal(r.shortId, "01a2063b");
		const line = identityReceiptLine("@0", { label: "pi-tab-orchestra", project: "/opt/workspace/projects/pi-tab-orchestra", role: "pm" }, sid);
		assert.match(line, /01a2063b/);
		assert.match(line, /pi-tab-orchestra/);
		assert.match(line, /pm/);
	});
});

describe("追加②(b) 看板行短 session id（renderBoard）", () => {
	it("running 行标签不含短 session id（标签列瘦身单 2026-12-01：短 id 呈现面退役，回落任务 slug）", async () => {
		const { renderBoard, countsLine } = await import("../domain/board/board-render.ts");
		const rec = (over: Record<string, unknown>) => ({
			label: "w1", project: "p", status: "running", lastAt: "",
			...over,
		}) as never;
		const text = renderBoard(
			[rec({ sessionId: "01a2063b-8141-77fd-8020-75fdca5314f5" }), rec({ label: "w2", sessionId: "01a226f0-48da-7659-8c51-308b32c7fd4f" }), rec({ label: "old-1", status: "exited", exitedAt: "2026-01-01T00:00:00Z", sessionId: "01addddd-dddd-dddd-dddd-dddddddddddd" })],
			{},
		);
		assert.match(text, /\| w1 +\|/, "running 行标签 = slug 原样");
		assert.match(text, /\| w2 +\|/);
		assert.doesNotMatch(text, /\(01a2063b\)/, "短 session id 不再附（呈现面退役）");
		assert.doesNotMatch(text, /\(01a226f0\)/);
		assert.doesNotMatch(text, /\(01addddd\)/);
	});
});
