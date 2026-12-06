/**
 * tmux-adapter structural gate 2 (DESIGN-TMUX-ADAPTER §4.2, leg 2 part C):
 * window ids do not leak into the consumption layer.
 *
 * Scope: domain/, board/, tools/, handlers.ts (plus core/ for safety). Checked
 * shapes:
 *  ① raw window-id literals in addressing form (@N / %N) in non-test source
 *     outside the adapter,
 *  ② public API signatures / parameter objects carrying a windowId addressing
 *     parameter (interface members and object types named *Target/*Params/
 *     *Input/*Ref with `windowId`),
 *  ③ consumption modules joining on `.windowId` (reads outside registry/
 *     adapter internals).
 *
 * Negative self-checks: each shape's detector must go red on a sample.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

const ROOT = new URL("..", import.meta.url).pathname;
/** Files allowed to know window ids (adapter + physical layer internals). */
const ALLOWED = new Set([
	"infra/tmux-adapter.ts",
	"infra/tabs.ts",
	"domain/registry.ts",
	"domain/liveness.ts",
	"domain/window-ownership.ts",
	"core/tab-env.ts",
]);

function* walkTs(dir: string): Generator<string> {
	for (const name of readdirSync(dir)) {
		if (name === "node_modules" || name === "worktrees" || name === ".git" || name === "scripts") continue;
		const p = join(dir, name);
		const st = statSync(p);
		if (st.isDirectory()) yield* walkTs(p);
		else if (name.endsWith(".ts") && !p.includes("/test/")) yield p;
	}
}

function* consumptionFiles(): Generator<{ rel: string; src: string }> {
	for (const p of walkTs(ROOT)) {
		const rel = p.slice(ROOT.length);
		if (ALLOWED.has(rel)) continue;
		if (!(rel.startsWith("domain/") || rel.startsWith("board/") || rel.startsWith("tools/") || rel.startsWith("core/") || rel === "handlers.ts")) continue;
		yield { rel, src: readFileSync(p, "utf8") };
	}
}

const LITERAL_RE = /["'`]@\d+["'`]|["'`]%\d+["'`]/;

describe("tmux-adapter structural gate 2: windowId does not leak into the consumption layer", () => {
	it("scan ①: zero @N/%N window-id literals in consumption modules", () => {
		const violations: string[] = [];
		for (const { rel, src } of consumptionFiles()) {
			src.split("\n").forEach((line, i) => {
				const t = line.trim();
				if (t.startsWith("//") || t.startsWith("*") || t.startsWith("/*")) return;
				if (LITERAL_RE.test(line)) violations.push(`${rel}:${i + 1} (literal): ${t.slice(0, 120)}`);
			});
		}
		assert.deepEqual(violations, [], `gate 2 literal violations:\n${violations.join("\n")}`);
	});

	it("scan ②: zero windowId addressing parameters in public API shapes", () => {
		const violations: string[] = [];
		for (const { rel, src } of consumptionFiles()) {
			// interface / type members and parameter objects: `windowId` followed
			// by a colon (field declarations) — plain property READS (.windowId)
			// are shape ③, not signatures.
			const lines = src.split("\n");
			lines.forEach((line, i) => {
				const t = line.trim();
				if (t.startsWith("//") || t.startsWith("*") || t.startsWith("/*")) return;
				// @internal-annotated physical keys are allowed: the marker is the
				// structural declaration that this key is adapter-only.
				const prev = (lines[i - 1] ?? "").trim();
				const annotated =
					(/@internal/.test(prev) && /physical|adapter|self-reported/.test(prev)) ||
					(/@internal/.test(t) && /physical|adapter/.test(t)) ||
					/ event-layer record/.test(t);
				if (!annotated && /\bwindowId\??\s*:/.test(line)) violations.push(`${rel}:${i + 1} (signature): ${t.slice(0, 120)}`);
			});
		}
		assert.deepEqual(violations, [], `gate 2 signature violations (windowId must not be a public API parameter):\n${violations.join("\n")}`);
	});

	it("scan ③: zero .windowId joins in consumption modules", () => {
		const violations: string[] = [];
		for (const { rel, src } of consumptionFiles()) {
			src.split("\n").forEach((line, i) => {
				const t = line.trim();
				if (t.startsWith("//") || t.startsWith("*") || t.startsWith("/*")) return;
				if (/\.windowId\b/.test(line)) violations.push(`${rel}:${i + 1} (join): ${t.slice(0, 120)}`);
			});
		}
		assert.deepEqual(violations, [], `gate 2 join violations (windowId reads are adapter-only):\n${violations.join("\n")}`);
	});

	it("negative self-check: every detector goes red on its sample", () => {
		assert.match('const t = "@7"', LITERAL_RE);
		assert.match('windowId?: string;', /\bwindowId\??\s*:/);
		assert.match('rows.find((r) => r.windowId === id)', /\.windowId\b/);
		assert.doesNotMatch('const t = "@abc"', LITERAL_RE);
		assert.doesNotMatch('windowIds.length', /\bwindowId\??\s*:/);
	});
});
