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
import "./setup-guard.ts";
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

	it("scan ②: zero windowId field DECLARATIONS in consumption types", () => {
		// Structural criterion (annotation-free): a consumption module may not
		// DECLARE a `windowId` field in a type position — type members, inline
		// param/return types, and tool parameter schemas. Value-position
		// constructions (row/event building with `windowId: <expression>`) are
		// the Layer-1 seam's write side and are shape ③'s domain, not this scan.
		// Types that must carry the physical key are declared in the allowed
		// Layer-1 files (core/tab-env.ts) and referenced by name.
		const violations: string[] = [];
		for (const { rel, src } of consumptionFiles()) {
			const lines = src.split("\n");
			lines.forEach((line, i) => {
				const t = line.trim();
				if (t.startsWith("//") || t.startsWith("*") || t.startsWith("/*")) return;
				// Type position: `windowId?: string` (or other bare primitive) or a
				// tool-schema entry (`windowId: Type.…`).
				if (/\bwindowId\??\s*:\s*(?:string|number|boolean|undefined|unknown|null)\b/.test(line) ||
					/\bwindowId\??\s*:\s*Type\./.test(line))
					violations.push(`${rel}:${i + 1} (signature): ${t.slice(0, 120)}`);
			});
		}
		assert.deepEqual(violations, [], `gate 2 signature violations (windowId must not be declared in consumption types):\n${violations.join("\n")}`);
	});

	it("scan ③: zero .windowId joins in consumption modules", () => {
		// Comment-exemption form removed (leg 3): a `/** @internal */` comment
		// is NOT a waiver — the criterion is purely structural. Multi-property
		// reads of the sanctioned `windowIdByLabel` map are narrowed with the
		// `windowIdByLabel` word-boundary lookahead (they are reads of a
		// label-keyed map, not physical-key joins).
		const JOIN_RE = /(?<!ByLabel)\.windowId\b/;
		const violations: string[] = [];
		for (const { rel, src } of consumptionFiles()) {
			src.split("\n").forEach((line, i) => {
				const t = line.trim();
				if (t.startsWith("//") || t.startsWith("*") || t.startsWith("/*")) return;
				if (JOIN_RE.test(line)) violations.push(`${rel}:${i + 1} (join): ${t.slice(0, 120)}`);
			});
		}
		assert.deepEqual(violations, [], `gate 2 join violations (windowId reads are adapter-only):\n${violations.join("\n")}`);
	});

	it("negative self-check: every detector goes red on its sample", () => {
		assert.match('const t = "@7"', LITERAL_RE);
		assert.match('windowId?: string;', /\bwindowId\??\s*:\s*string\b/);
		assert.match('windowId: Type.String()', /\bwindowId\??\s*:\s*Type\./);
		assert.doesNotMatch('windowId: physicalKeyOf(row)', /\bwindowId\??\s*:\s*(?:string|number|boolean|undefined|unknown|null)\b/);
		assert.doesNotMatch('windowId: s.myTmuxWindowId', /\bwindowId\??\s*:\s*(?:string|number|boolean|undefined|unknown|null)\b/);
		assert.match('rows.find((r) => r.windowId === id)', /(?<!ByLabel)\.windowId\b/);
		assert.doesNotMatch('ownership.windowIdByLabel.set(t.label, key)', /(?<!ByLabel)\.windowId\b/);
		assert.doesNotMatch('const t = "@abc"', LITERAL_RE);
		assert.doesNotMatch('windowIds.length', /\bwindowId\??\s*:/);
	});
});
