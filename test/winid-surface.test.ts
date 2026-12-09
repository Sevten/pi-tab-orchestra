/**
 * winid-surface — 结构闸门（winid-residue 单 2026-12-04）。
 *
 * 目的：窗 id 退役单（2026-12-01）只改了输入寻址面，输出面（回执/清单/注入文案）
 * 残留 99 处 windowId 插值。本单清理后，用源级扫描断言「白名单外不得把 windowId
 * 插值进字符串」——未来任何新增泄漏直接报红，这是「一次性彻底」的机制保证。
 *
 * 判据：正则扫 `${...windowId...}`（含 myTmuxWindowId 变体）插值形态。按本单
 * 闭集枚举（docs/WINID-SURFACE-AUDIT.md），残留点只允许落在白名单内：
 *
 * 白名单逐项理由：
 * - A 回显类（域层错误文案）：用户/调用方传了窗 id → 报错原样回显保留诊断价值；
 *   不回显反而丢失「用户到底传了什么」这一事实。
 * - 内部诊断 debugLog（PI_PPS_DEBUG 门控，默认静默）：不进用户窗口/模型上下文。
 * - tmux 层原始数据（infra/tabs）：SpawnResult.message 是内部协议回执，调用方
 *   不直接示人。
 * - domain/tab-id.ts:217 兼容别名 Note：正向教学文案（教人「别用 @N，用 T 号」），
 *   规格正本明示保留措辞。
 * - 事件/registry 内部键（`windowId: xxx` 赋值形态）：不在本闸门判据内（只拦
 *   字符串插值）。
 * - renderers.ts:54 / questions/questions.ts:122 的 `@${d.n}`：提问卡序号（@1/@2），
 *   与窗 id 无关——误报勿改（任务书明示）。
 */
import "./setup-guard.ts";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const ROOT = new URL("..", import.meta.url).pathname;

/** 白名单：文件（或文件:精确行内容特征）级豁免。每项理由见头注。 */
const WHITELIST_FILES = new Set([
	// A 回显类核心域（用户传入窗 id → 原样回显 + 真身份追加）
	"infra/attach.ts",
	"infra/manage-scope.ts",
	"infra/adopt-ticker.ts", // 内部 debugLog（PI_PPS_DEBUG 门控，默认静默）
	"infra/tmux-adapter.ts", // raw tmux protocol receipt ("spawned @N"; never shown to callers) — after leg 2 A the executor core and protocol receipt share this file
	"infra/tabs.ts", // pure-function residue: window disappeared reason (waitForPiReady)
	"domain/role.ts", // A 回显（setTabRole 三条：not-managed/excluded/vanished）
	"context.ts", // A 回显（resolveManagedSocket / assertDownlinkTargetAnchored /
	// factCheckTargetSession）+ label??windowId fallback
	"domain/tab-id.ts", // 兼容别名 Note（正向教学文案，规格明示保留）
	"commands.ts", // 混合：A 回显 + /attach|/detach 输入侧提示（输入面不退役）
	"handlers.ts", // debugLog（PI_PPS_DEBUG 门控）+ 窗名降级协议形态（<窗id>·未纳管·<sid> 是
	// tmux 窗名协议，非回执文案）
	"domain/role-identity-backfill.ts", // A 回显（targetWindowId 入参；命令层经 translateWindowIdsInMessage 收敛）
]);

/** 行级插值判据（简单版）：${...windowId...}。 */
const simpleHit = (s: string) => /\$\{[^{}]*[wW]indow[iI]d[^{}]*\}/.test(s);
/** 全行判据：简单版 ‖ windowId 出现在模板串内的宽匹配（嵌套插值行）。 */
const INTERP_RE = /\$\{(?:(?!\$\{)[^}])*[wW]indow[iI]d(?:(?!\$\{)[^}])*\}|\$\{[^}]*\}\s*\+\s*[a-zA-Z_.]*[wW]indow[iI]d|[wW]indow[iI]d[a-zA-Z_.]*\s*\+\s*[^+]*\+|`[^`]*\$\{[^}]*[wW]indow[iI]d/;

function* walkTs(dir: string): Generator<string> {
	for (const name of readdirSync(dir)) {
		if (name === "node_modules" || name === "worktrees" || name === ".git" || name === "scripts") continue;
		const p = join(dir, name);
		const st = statSync(p);
		if (st.isDirectory()) yield* walkTs(p);
		else if (name.endsWith(".ts") && !p.includes("/test/")) yield p;
	}
}

describe("winid-surface 结构闸门：白名单外不得把 windowId 插值进字符串", () => {
	it("全量扫描非测试源码（负向自检见 negative-self-check 测试）", () => {
		const violations: string[] = [];
		for (const file of walkTs(ROOT)) {
			const rel = file.slice(ROOT.length).replace(/\\/g, "/");
			if (WHITELIST_FILES.has(rel)) continue;
			const lines = readFileSync(file, "utf8").split("\n");
			lines.forEach((line, i) => {
				if (INTERP_RE.test(line)) violations.push(`${rel}:${i + 1}: ${line.trim().slice(0, 120)}`);
			});
		}
		assert.deepEqual(
			violations,
			[],
			`发现白名单外 windowId 插值泄漏（修文案或申请加入白名单并写明理由）:\n${violations.join("\n")}`,
		);
	});

	it("白名单文件仍受行级审计约束（枚举表逐条有归属）", () => {
		// 白名单不是放养：每个白名单文件的残留插值数必须与枚举表记载数一致。
		// 枚举表 docs/WINID-SURFACE-AUDIT.md 是验收正本；这里只锁「白名单文件
		// 确实存在残留、且残留被枚举表覆盖」这一事实。
		const known: Record<string, number> = {
			"infra/attach.ts": 5,
			"infra/manage-scope.ts": 12,
			"infra/adopt-ticker.ts": 2,
			"infra/tmux-adapter.ts": 1,
			"infra/tabs.ts": 1,
		// guard-unify 腿 B 补漏（拒绝文案窗 id 残留）：history-resolve / history-lineage /
		// dead-tab-lookup / convocation-action / liveness / context 六文件插值已清零——
		// 拒绝文案真身份 = T 号 + label，窗 id 不进文案（枚举表变更见 audit 文档变更行）。
		"domain/role.ts": 3,
		"context.ts": 0,
		"domain/tab-id.ts": 1,
		"commands.ts": 10,
		"handlers.ts": 9,
		"domain/role-identity-backfill.ts": 2,
		"tools/board.ts": 0,
		};
		for (const [rel, expected] of Object.entries(known)) {
			const lines = readFileSync(join(ROOT, rel), "utf8").split("\n");
			const n = lines.filter((l) => INTERP_RE.test(l)).length;
			assert.equal(
				n,
				expected,
				`${rel} 插值数变化（${n} ≠ 枚举表记载 ${expected}）——先更新 docs/WINID-SURFACE-AUDIT.md 再改代码`,
			);
		}
	});
});

describe("winid-surface 负向自检：闸门必须真的能报红", () => {
	it("对合成泄漏字符串命中判据", () => {
		assert.ok(INTERP_RE.test("tab ${record.windowId} dispatched"), "插值形态必须命中");
		assert.ok(simpleHit("row ${s.myTmuxWindowId} demoted"), "myTmuxWindowId 变体必须命中");
		// 非泄漏形态不命中
		assert.ok(!simpleHit("tab id ${row.tabId}"), "tabId 不是泄漏");
		assert.ok(!simpleHit("@${d.n} 序号卡"), "提问卡序号不命中");
		assert.ok(!simpleHit("plain text no interpolation"), "无插值不命中");
	});
});

describe("行为锁（回归锁 §5）：关键输出面不含 @N 窗 id 形态", () => {
	it("dispatch 成功回执不含 @<digits> 窗 id", async () => {
		const { dispatchToTab } = await import("../dispatch/dispatch.ts");
		const seen: { message?: string }[] = [];
		// Test isolation (2026-12-09): the dispatch face writes a birth event and
		// a mailbox file - both must land in the tmp state root, never production.
		process.env["PI_TAB_ORCHESTRA_STATE_ROOT"] = mkdtempSync(join(tmpdir(), "pps-winid-"));
		process.env["PI_TAB_ORCHESTRA_MAILBOX"] = join(process.env["PI_TAB_ORCHESTRA_STATE_ROOT"], "mailbox");
		const rec = {
			windowId: "@9", label: "proj-fix", project: "/proj/fix", createdAt: "t",
			sessionFile: "/tmp/s-1.jsonl", tabId: "T7",
		};
		const outcome = await dispatchToTab(
			{
				tabs: [],
				maxTabs: 5,
				origin: { cwd: "/proj/origin", file: undefined, sessionId: undefined },
				registry: {
					upsert: () => {},
					load: () => [{ ...rec, tabId: "T7" }],
					remove: () => {},
					patch: () => rec,
					reconcile: () => [],
				} as never,
				tmux: {
					spawnTab: async () => ({ ok: true, windowId: "@9", paneId: "%9", message: "" }),
					renameWindow: async () => ({ ok: true }),
				} as never,
				onKickoff: () => {},
			} as never,
			{ mode: "clean", targetCwd: "/proj/fix", briefing: "do the thing" } as never,
		);
		assert.ok(outcome.ok);
		seen.push(outcome);
		const msg = outcome.message ?? "";
		assert.match(msg, /T7/, "回执身份段必须含 T 号");
		assert.doesNotMatch(msg, /@\d+/, "回执不得含窗 id 形态（winid-residue 单）");
	});

	it("kickoff 告警文案不含 @<digits>（tabId 供给时）", async () => {
		const mails: string[] = [];
		const { watchKickoff } = await import("../dispatch/kickoff.ts");
		await watchKickoff({
			windowId: "@3",
			label: "proj-fix",
			tabId: "T9",
			nonce: "n1",
			mailboxDir: "/tmp",
			message: "brief",
			pending: () => true,
			discard: () => {},
			windowAlive: async () => false, // 走 died() 分支
			probeScreen: async () => "gone",
			paste: async () => true,
			notify: (text) => mails.push(text),
			timeoutMs: 1,
			intervalMs: 1,
		});
		assert.equal(mails.length, 1);
		assert.match(mails[0]!, /T9/);
		assert.doesNotMatch(mails[0]!, /@\d+/, "kickoff 告警不得含窗 id（进入 origin 上下文）");
	});
});
