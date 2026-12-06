/**
 * tmux-adapter 结构闸门 1（DESIGN-TMUX-ADAPTER.md §4.1，腿 1）：
 * 源级扫描——tmux 可执行调用只允许出现在 infra/tmux-adapter.ts 与
 * infra/tabs.ts（执行器内核：execTmux/sealedRun/makeTmux，adapter 的生产底座）。
 * 「lsof」探针（pane_pid → ctl socket 链的进程侧）同口径收口 adapter。
 *
 * 负向自检：闸门必须真的能报红（注入违规样本即红）。
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const ROOT = new URL("..", import.meta.url).pathname;

/** 允许出现 tmux/lsof 可执行调用的文件（闭集）。 */
const ALLOWED_FILES = new Set(["infra/tmux-adapter.ts", "infra/tabs.ts"]);

/** 判据：tmux/lsof 作为可执行程序被调用（execFile/execFileSync/spawnSync 第一实参，
 *  或 CLI 字符串形态）。注释行跳过（文档引用不是调用）。 */
function* walkTs(dir: string): Generator<string> {
	for (const name of readdirSync(dir)) {
		if (name === "node_modules" || name === "worktrees" || name === ".git" || name === "scripts") continue;
		const p = join(dir, name);
		const st = statSync(p);
		if (st.isDirectory()) yield* walkTs(p);
		else if (name.endsWith(".ts") && !p.includes("/test/")) yield p;
	}
}

const CALL_RE = /(execFile(?:Sync)?|spawn(?:Sync)?)\(\s*"(tmux|lsof)"/;

describe("tmux-adapter 结构闸门 1：tmux/lsof 可执行调用只允许出现在 adapter 与执行器内核", () => {
	it("扫描：白名单外零 tmux/lsof 可执行调用", () => {
		const violations: string[] = [];
		for (const p of walkTs(ROOT)) {
			const rel = p.slice(ROOT.length);
			if (ALLOWED_FILES.has(rel)) continue;
			const lines = readFileSync(p, "utf8").split("\n");
			lines.forEach((line, i) => {
				const t = line.trim();
				if (t.startsWith("//") || t.startsWith("*") || t.startsWith("/*")) return;
				if (CALL_RE.test(line)) violations.push(`${rel}:${i + 1}: ${t.trim()}`);
			});
		}
		assert.deepEqual(violations, [], `闸门 1 违规（tmux 调用只许在 ${[...ALLOWED_FILES].join(", ")}）：\n${violations.join("\n")}`);
	});

	it("负向自检：闸门判据必须真的能报红（违规样本命中）", () => {
		assert.match('execFileSync("tmux", ["list-windows"])', CALL_RE);
		assert.match('execFile("lsof", ["-w", "-p", pid])', CALL_RE);
		assert.doesNotMatch('execFileSync("git", ["status"])', CALL_RE);
		assert.doesNotMatch('execFileSync("tmuxfoo")', CALL_RE);
	});
});

describe("tmux-adapter 结构闸门 1·补充：infra/tabs.ts 执行器内核形态保真", () => {
	it("tabs.ts 的 tmux 入口仍走 execFile（内核唯一入口，未扩大）", () => {
		const src = readFileSync(join(ROOT, "infra", "tabs.ts"), "utf8");
		assert.ok(/execFile\(\s*["']tmux["']/.test(src), "execFile tmux 唯一入口在位");
	});
});
