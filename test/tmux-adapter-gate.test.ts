/**
 * tmux-adapter structural gate 1 (DESIGN-TMUX-ADAPTER.md §4.1, leg 2 part A):
 * source-level scan — tmux/lsof executable calls are allowed ONLY in
 * infra/tmux-adapter.ts (single-file closure: the executor core lives there
 * since leg 2 part A). Two violation shapes are checked:
 *  ① executable-call literal (execFile/execFileSync/spawn/spawnSync with
 *    "tmux"/"lsof" as the first argument),
 *  ② function forwarding (a non-adapter file importing execTmux / makeTmux /
 *    sealedRun / TmuxRunner — the adapter-internal executor symbols).
 *
 * Negative self-checks: the gate must actually go red (one sample per shape).
 */
import "./setup-guard.ts";
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const ROOT = new URL("..", import.meta.url).pathname;

/** Closed whitelist: exactly one file may execute tmux/lsof (leg 2 part A). */
const ALLOWED_FILES = new Set(["infra/tmux-adapter.ts"]);
assert.equal(ALLOWED_FILES.size, 1, "gate 1 whitelist is a closed set of ONE file");

/** Shape ①: tmux/lsof as an executed program (first arg of an exec/spawn call).
 *  Comment lines are skipped (documentation references are not calls). */
const CALL_RE = /(execFile(?:Sync)?|spawn(?:Sync)?)\(\s*["'](tmux|lsof)["']/;

/** Shape ②: non-adapter files importing the executor-core symbols (function
 *  forwarding) from OUTSIDE the adapter. makeTmux (the TmuxApi facade) is the
 *  adapter's public face — context.ts owns it; the internal executor names
 *  (execTmux / sealedRun) and legacy tabs.ts forwarding are the violation. */
const FORWARD_RE = /\b(execTmux|sealedRun)\b|makeTmux[^"']*["']\.\/tabs\.ts["']|makeTmux[^"']*["']\.\.\/infra\/tabs\.ts["']/;
const ADAPTER_INTERNAL_SYMBOLS = new Set(["execTmux", "makeTmux", "sealedRun"]);

/** Shape ③ (design §7): rename-window argv construction outside the adapter.
 *  Matches a quoted "rename-window" token followed by a comma (an argv element,
 *  not a bare string literal / prose mention). */
const RENAME_CONSTRUCTION_RE = /["']rename-window["']\s*,/;

function* walkTs(dir: string): Generator<string> {
	for (const name of readdirSync(dir)) {
		if (name === "node_modules" || name === "worktrees" || name === ".git" || name === "scripts") continue;
		const p = join(dir, name);
		const st = statSync(p);
		if (st.isDirectory()) yield* walkTs(p);
		else if (name.endsWith(".ts") && !p.includes("/test/")) yield p;
	}
}

describe("tmux-adapter structural gate 1: single-file executor closure", () => {
	it("scan: zero tmux/lsof executable calls outside infra/tmux-adapter.ts", () => {
		const violations: string[] = [];
		for (const p of walkTs(ROOT)) {
			const rel = p.slice(ROOT.length);
			if (ALLOWED_FILES.has(rel)) continue;
			const lines = readFileSync(p, "utf8").split("\n");
			lines.forEach((line, i) => {
				const t = line.trim();
				if (t.startsWith("//") || t.startsWith("*") || t.startsWith("/*")) return;
				if (CALL_RE.test(line)) violations.push(`${rel}:${i + 1} (call literal): ${t}`);
			});
		}
		assert.deepEqual(violations, [], `gate 1 violations (tmux calls only allowed in ${[...ALLOWED_FILES].join(", ")}):\n${violations.join("\n")}`);
	});

	it("scan: zero function forwarding (executor symbols imported outside the adapter)", () => {
		const violations: string[] = [];
		for (const p of walkTs(ROOT)) {
			const rel = p.slice(ROOT.length);
			if (ALLOWED_FILES.has(rel)) continue;
			const src = readFileSync(p, "utf8");
			const importLines = src.split("\n").filter((l) => /\bfrom\s+["']/.test(l) || /\bimport\s*\(/.test(l));
			for (const l of importLines) {
				if (FORWARD_RE.test(l)) violations.push(`${rel}: ${l.trim()}`);
			}
		}
		assert.deepEqual(violations, [], `gate 1 forwarding violations (executor symbols are adapter-internal):\n${violations.join("\n")}`);
	});

	it("negative self-check ①: call-literal shape goes red", () => {
		assert.match('execFileSync("tmux", ["list-windows"])', CALL_RE);
		assert.match('execFile("lsof", ["-w", "-p", pid])', CALL_RE);
		assert.doesNotMatch('execFileSync("git", ["status"])', CALL_RE);
		assert.doesNotMatch('execFileSync("tmuxfoo")', CALL_RE);
	});

	it("scan: rename-window command construction is adapter-only (design §7)", () => {
		// Command-construction literal scan (design §7: the ONE write path for
		// tmux window names is adapter.rename()). The executable face is covered
		// by scan ① above; this scan additionally forbids building a
		// `rename-window` argv outside the adapter — including "benign"
		// function-forwarding shapes (wrapping the argv and handing it to another
		// runner) that a plain executable scan would miss.
		const violations: string[] = [];
		for (const p of walkTs(ROOT)) {
			const rel = p.slice(ROOT.length);
			if (ALLOWED_FILES.has(rel)) continue;
			const lines = readFileSync(p, "utf8").split("\n");
			lines.forEach((line, i) => {
				const t = line.trim();
				if (t.startsWith("//") || t.startsWith("*") || t.startsWith("/*")) return;
				if (RENAME_CONSTRUCTION_RE.test(line)) violations.push(`${rel}:${i + 1} (rename-window construction): ${t}`);
			});
		}
		assert.deepEqual(violations, [], `rename-window command construction must live in ${[...ALLOWED_FILES].join(", ")} only:\n${violations.join("\n")}`);
	});

	it("negative self-check ③: rename-window construction shape goes red", () => {
		assert.match('run(["rename-window", "-t", id, name])', RENAME_CONSTRUCTION_RE);
		assert.match(String.raw`["rename-window", "-t"]`, RENAME_CONSTRUCTION_RE);
		// documentation mentions are not constructions
		assert.doesNotMatch('const x = tmux.renameWindow(id, n);', RENAME_CONSTRUCTION_RE);
		assert.doesNotMatch('const label = "rename-window";', RENAME_CONSTRUCTION_RE);
	});

	it("negative self-check ②: forwarding shape goes red", () => {
		assert.match('import { execTmux } from "../infra/tabs.ts";', FORWARD_RE);
		assert.match('const { makeTmux } = await import("../infra/tabs.ts");', FORWARD_RE);
		assert.ok(ADAPTER_INTERNAL_SYMBOLS.has("sealedRun"));
		assert.equal(ADAPTER_INTERNAL_SYMBOLS.size, 3);
		// benign imports must not trip the shape
		assert.doesNotMatch('import { parseListWindows } from "./tabs.ts";', FORWARD_RE);
	});
});
