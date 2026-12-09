/**
 * guard-unify 腿 A 步骤③ — 可见性回归锁（设计正本 §6 六场景表驱动闭集）。
 *
 * 锁定切表后的两门行为：board-visible（可见）× wake-worthy（唤醒），
 * 六场景逐格断言。此表即验收判据（taskbook 步骤③新回归锁接管两处现行 bug 面）。
 *
 * | 场景 | board-visible | wake-worthy |
 * | 枢纽根 PM ↔ code/ 工人行 | ✓ | ✓ |
 * | 枢纽根 PM ↔ 他项目工人行（label 撞其 PM） | ✗ | ✗ |
 * | 枢纽根 PM ↔ 他项目管家行 | ✓ | ✗ |
 * | auto-adopted 管家（/role pm）↔ 本域工人 | ✓ | ✓ |
 * | steward ↔ 任意 | ✓ | 既有口径（非 PM 域全量） |
 * | 无 sessionId 行（auto-adopted 未认到会话） | 仅 sameRepo 判 OWN_PROJECT，不得判 PM | 同左 |
 * | 他项目 code/ 子目录工人（slug 撞调用者仓目录名） | ✗ | ✗ |
 *
 * 纯函数注入，零进程副作用。
 */
import "./setup-guard.ts";
import assert from "node:assert/strict";
import { test, describe } from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { filterBoardRowsByScope, filterWakeRowsByScope, type BoardScope } from "../domain/scope.ts";
import { repoSignature } from "../domain/repo-identity.ts";

const HUB = "/opt/workspace/projects/pi-tab-orchestra";
const CODE = HUB + "/code";
const OTHER = "/opt/workspace/projects/ada" + "ptixc2";

const PM_SID = "pm-session-id";
const PM_SCOPE: BoardScope = { kind: "pm", project: HUB };

const withRegistry = (tabs: Record<string, unknown>[]): { reg: string; cleanup: () => void } => {
	const dir = mkdtempSync(join(tmpdir(), "pps-gu-scene-"));
	const reg = join(dir, "tabs.json");
	writeFileSync(reg, JSON.stringify({ tabs }));
	return { reg, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
};

const wakeRow = (over: Record<string, unknown>) =>
	({ tab: "", phase: "running", deliverCount: 0, ...over }) as {
		tab: string; phase: string; deliverCount: number; sessionId?: string; project?: string; role?: string;
	};

/** 六场景表驱动：每场景一行 [registry 行集, 看板行, 期望可见, 期望唤醒]。 */
const SCENES: {
	name: string;
	registry: Record<string, unknown>[];
	boardRow: Record<string, unknown>;
	wakeRow: Record<string, unknown>;
	visible: boolean;
	awake: boolean;
}[] = [
	{
		name: "① 枢纽根 PM ↔ code/ 工人行",
		registry: [{ windowId: "@2", label: "own-code-w", project: CODE, sessionId: "w-sess", createdAt: "t" }],
		boardRow: { label: "own-code-w", project: "code", sessionId: "w-sess" },
		wakeRow: { tab: "own-code-w", sessionId: "w-sess", project: "code" },
		visible: true,
		awake: true,
	},
	{
		name: "② 枢纽根 PM ↔ 他项目工人行（label 撞其 PM）",
		registry: [
			{ windowId: "@3", label: "pi", project: OTHER, sessionId: "foreign-pm-sess", role: "pm", createdAt: "t" },
			{ windowId: "@4", label: "pi", project: OTHER, sessionId: "foreign-w-sess", createdAt: "t" },
		],
		boardRow: { label: "pi", project: "adaptixc2", sessionId: "foreign-w-sess" },
		wakeRow: { tab: "pi", sessionId: "foreign-w-sess", project: "adaptixc2" },
		visible: false,
		awake: false,
	},
	{
		name: "③ 枢纽根 PM ↔ 他项目管家行",
		registry: [{ windowId: "@3", label: "pi", project: OTHER, sessionId: "foreign-pm-sess", role: "pm", createdAt: "t" }],
		boardRow: { label: "pi", project: "adaptixc2", sessionId: "foreign-pm-sess" },
		wakeRow: { tab: "pi", sessionId: "foreign-pm-sess", project: "adaptixc2", role: "pm" },
		visible: true,
		awake: false, // 可见≠可打扰
	},
	{
		name: "④ auto-adopted 管家（/role pm）↔ 本域工人（症状④）",
		registry: [
			{ windowId: "@1", label: "adopted-pm", project: HUB, sessionId: PM_SID, role: "pm", type: "auto-adopted", createdAt: "t" },
			{ windowId: "@2", label: "hub-worker", project: CODE, sessionId: "w-sess", createdAt: "t" },
		],
		boardRow: { label: "hub-worker", project: "code", sessionId: "w-sess" },
		wakeRow: { tab: "hub-worker", sessionId: "w-sess", project: "code" },
		visible: true,
		awake: true,
	},
	{
		name: "⑤ steward ↔ 任意（非 PM 域全量，既有口径）",
		registry: [],
		boardRow: { label: "any", project: "anywhere" },
		wakeRow: { tab: "any", project: "anywhere" },
		visible: true,
		awake: true,
	},
	{
		name: "⑥ 无 sessionId 行：仅 sameRepo 判 OWN_PROJECT，不得判 PM",
		registry: [
			{ windowId: "@3", label: "pi", project: OTHER, sessionId: "foreign-pm-sess", role: "pm", createdAt: "t" },
			{ windowId: "@4", label: "pi", project: OTHER, createdAt: "t" }, // 同 label 工人记录（撞名面）
		],
		boardRow: { label: "pi", project: "adaptixc2" }, // 无 sessionId（auto-adopted 未认到会话）
		wakeRow: { tab: "pi", project: "adaptixc2" },
		visible: false, // 他项目 + 无 sid + 不得判 PM → fail-closed
		awake: false,
	},
	{
		name: "⑦ 他项目 code/ 子目录工人行（slug 撞调用者仓目录名，slug-collision 回归锁）",
		registry: [
			{ windowId: "@3", label: "r27-33-retest", project: OTHER + "/code", sessionId: "adaptix-code-w-sess", createdAt: "t" },
		],
		boardRow: { label: "r27-33-retest", project: "code", sessionId: "adaptix-code-w-sess" }, // 快照 basename 口径：slug "code" 与调用者仓 code/ 目录撞名
		wakeRow: { tab: "r27-33-retest", sessionId: "adaptix-code-w-sess", project: "code" },
		visible: false, // registry 回填真路径 /adaptixc2/code ≠ 本域；撞目录名不构成归属证据
		awake: false,
	},
];

describe("guard-unify §6 场景回归锁（表驱动闭集）", () => {
	for (const [i, s] of SCENES.entries()) {
		test(`${s.name} — board-visible=${s.visible ? "✓" : "✗"} wake-worthy=${s.awake ? "✓" : "✗"}`, () => {
			const { reg, cleanup } = withRegistry(s.registry);
			try {
				if (i === 4) {
					// steward 场景：非 PM 域 → 两门全量（不注入 scope）
					assert.equal(filterBoardRowsByScope([s.boardRow as never], { scope: { kind: "steward" } }).rows.length, 1, "steward 全量可见");
					assert.equal(filterWakeRowsByScope([s.wakeRow as never], { scope: { kind: "steward" }, ownSessionId: PM_SID }).length, 1, "steward 全量指纹");
					return;
				}
				const vis = filterBoardRowsByScope([s.boardRow as never], { scope: PM_SCOPE, callerSessionId: PM_SID, registryPath: reg });
				const gotVisible = vis.rows.length > 0;
				assert.equal(gotVisible, s.visible, `${s.name}: board-visible ${s.visible ? "应可见" : "应滤除"}（got ${JSON.stringify(vis.rows.map((r) => (r as { label: string }).label))}）`);
				const awake = filterWakeRowsByScope(
					[s.wakeRow as never],
					{ scope: PM_SCOPE, ownSessionId: PM_SID, registryPath: reg },
				);
				assert.equal(awake.length > 0, s.awake, `${s.name}: wake-worthy ${s.awake ? "应进指纹" : "应剔除"}`);
			} finally {
				cleanup();
			}
		});
	}

	test("SELF 剔除为既有口径：本会话自身行不进 wake 指纹（可见无关，行总在场）", () => {
		const awake = filterWakeRowsByScope(
			[wakeRow({ tab: "self-row", sessionId: PM_SID, project: HUB })],
			{ scope: PM_SCOPE, ownSessionId: PM_SID },
		);
		assert.deepEqual(awake, [], "SELF 行剔除（自产 deliver 不算有事发生）");
	});

	test("basename slug 行（快照/事件口径）经接线归一命中本域（@103 口径接替形态）", () => {
		const { reg, cleanup } = withRegistry([{ windowId: "@2", label: "w", project: HUB, sessionId: "w-sess", createdAt: "t" }]);
		try {
			const res = filterBoardRowsByScope([{ label: "w", project: "pi-tab-orchestra", sessionId: "w-sess" } as never], {
				scope: PM_SCOPE,
				callerSessionId: PM_SID,
				registryPath: reg,
			});
			assert.deepEqual(res.rows.map((r) => (r as { label: string }).label), ["w"], "basename 行可见");
		} finally {
			cleanup();
		}
	});

	test("stderr 不漏：不存在目录的仓签名判定零 git fatal 直漏（repoSignature 吃 stderr）", () => {
		// 现象 2 回归锁：git 对不存在目录的 `fatal: cannot change to …` 曾 stderr
		// 直通父进程漏到 /tab-board 下方。defaultGit 现 stdio ignore stderr；
		// 本断言机械验证：捕获进程 stderr 后调 repoSignature 对不存在目录，
		// 输出不得含 fatal。同步进程内 stderr 替换即可拦截（execFileSync 直通
		// 即写入同一 fd，若直通则被捕获）。
		const chunks: string[] = [];
		const orig = process.stderr.write.bind(process.stderr);
		process.stderr.write = ((s: unknown) => { chunks.push(String(s)); return true; }) as typeof process.stderr.write;
		try {
			const sig = repoSignature("/opt/workspace/projects/definitely-not-a-repo-xyz");
			assert.ok(sig.every((s) => s.startsWith("dir:")), "不存在目录 → 目录级回退签名（git 失败）");
		} finally {
			process.stderr.write = orig;
		}
		assert.ok(!chunks.some((c) => c.includes("fatal")), `stderr 不得漏 git fatal（got ${JSON.stringify(chunks)}）`);
	});
});
