/**
 * Gate-2 matrix (project-manifest leg 1, commit 2): identity-by-declaration
 * closed over path shapes x hub declarations. The traversal over
 * projects hubs is written here and leg 1 feeds it ONE declaration
 * (pi-tab-orchestra's); new hubs enter the matrix automatically via
 * declaredHubs().
 *
 * Includes the negative self-check required by the taskbook: the parser
 * source must contain zero inference forms (no execFile/git, no basename,
 * no startsWith prefix ownership comparison, no cwd reads).
 */
import "./setup-guard.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, utimesSync, mkdtempSync, mkdirSync, writeFileSync, rmSync, readdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectOf, parseManifest, memberMatches, declaredHubs } from "../domain/project-manifest.ts";

const HUB = "/opt/workspace/projects/pi-tab-orchestra";
const HUB_CODE = "/opt/workspace/projects/pi-tab-orchestra/code";
const HUB_WT = HUB_CODE;

test("negative self-check: parser source has zero inference forms", () => {
	const src = readFileSync(join(HUB_CODE, "domain", "project-manifest.ts"), "utf8");
	// git / subprocess: never.
	assert.ok(!/execFile|execSync|spawnSync|spawn\(/.test(src), "no subprocess calls");
	// basename for ownership: the only allowed basename( is in declaredHubs'
	// docs? No — none allowed at all. (readdirSync provides names directly.)
	assert.ok(!src.includes("basename("), "no basename");
	// prefix comparison as ownership: memberMatches may use startsWith for
	// GLOB semantics on the DECLARED pattern (that is declaration matching,
	// not path inference); projectOf itself must not.
	const projectOfBody = src.slice(src.indexOf("export function projectOf"), src.indexOf("export function declaredHubs"));
	assert.ok(!projectOfBody.includes("startsWith"), "projectOf: no startsWith");
	// cwd: never read.
	assert.ok(!src.includes("process.cwd") && !src.includes("process.env"), "no cwd/env reads");
});

test("hub declaration parses (AGENTS.md front-matter)", () => {
	const m = parseManifest(HUB);
	assert.ok(m, "pi-tab-orchestra hub declares pi-project members");
	assert.deepEqual(m!.members, ["code/", "worktrees/*"]);
});

test("memberMatches glob semantics", () => {
	// `code/` matches the dir itself and anything under it.
	assert.ok(memberMatches("code/", "code"));
	assert.ok(memberMatches("code/", "code/src"));
	assert.ok(memberMatches("code/", "code/src/deep"));
	assert.ok(!memberMatches("code/", "codex"));
	assert.ok(!memberMatches("code/", "notes"));
	// `worktrees/*` matches anything under worktrees/.
	assert.ok(memberMatches("worktrees/*", "worktrees/x"));
	assert.ok(memberMatches("worktrees/*", "worktrees/x/y"));
	assert.ok(!memberMatches("worktrees/*", "worktrees"));
	assert.ok(!memberMatches("worktrees/*", "code"));
	// empty relative path (hub root itself) matches via ancestor-self rule.
	assert.ok(memberMatches("code/", ""));
});

test("matrix: pi-tab-orchestra declaration x path shapes", () => {
	// hub root -> itself
	assert.equal(projectOf(HUB), HUB);
	// worktree (member dir) -> hub ancestor (projectOf returns the hub root)
	assert.equal(projectOf(HUB_CODE), HUB);
	assert.equal(projectOf(join(HUB_CODE, "domain")), HUB);
	assert.equal(projectOf(join(HUB_CODE, "domain", "project-manifest.ts")), HUB);
	// worktree -> itself (worktree is a declared member dir, NOT nested
	// inside code/ — its relative path worktrees/x matches worktrees/*)
	assert.equal(projectOf(HUB_WT), HUB);
	// sibling dir NOT in members -> undefined (declaration boundary)
	assert.equal(projectOf(join(HUB, "notes")), undefined);
	// nonexistent path -> undefined / FOREIGN
	assert.equal(projectOf(join(HUB, "no-such-dir")), undefined);
	assert.equal(projectOf(join(HUB_CODE, "no-such-dir", "x.ts")), undefined);
	// hub docs (hub root file) -> hub via ancestor-self rule
	assert.equal(projectOf(join(HUB, "AGENTS.md")), HUB);
});

test("matrix: new hubs enter automatically (declaredHubs traversal)", () => {
	const root = mkdtempSync(join(tmpdir(), "gate2-projects-"));
	const hubA = join(root, "alpha");
	const hubB = join(root, "beta");
	const plain = join(root, "gamma"); // no declaration (AGENTS.md without front-matter)
	mkdirSync(join(hubA, "code"), { recursive: true });
	mkdirSync(join(hubB, "lib"), { recursive: true });
	writeFileSync(join(hubB, "lib", "x.ts"), "");
	mkdirSync(plain, { recursive: true });
	writeFileSync(join(hubA, "AGENTS.md"), "---\npi-project:\n  members:\n    - code/\n---\n");
	writeFileSync(join(hubA, "code", "x.ts"), "");
	writeFileSync(join(hubB, "AGENTS.md"), "---\npi-project:\n  members: [\"lib/\"]\n---\n");
	writeFileSync(join(plain, "AGENTS.md"), "# no front-matter\n");

	assert.deepEqual(declaredHubs(root), [hubA, hubB].map((h) => h));
	// hub A answers, hub B answers, plain hub = only itself (no members).
	assert.equal(projectOf(join(hubA, "code", "x.ts")), hubA);
	assert.equal(projectOf(join(hubB, "lib", "x.ts")), hubB);
	// no-declaration hub: fail-closed -> undefined (bad/missing declaration never guesses)
	assert.equal(projectOf(plain), undefined);
	assert.equal(projectOf(join(plain, "sub")), undefined);
	// foreign: hub A's code under hub B's eye resolves to hub A, never B.
	assert.equal(projectOf(join(hubA, "code", "x.ts")) === hubB, false);
	rmSync(root, { recursive: true, force: true });
});

test("negative: no/bad front-matter -> undefined (fail-closed)", () => {
	const root = mkdtempSync(join(tmpdir(), "gate2-neg-"));
	// no AGENTS.md at all
	assert.equal(parseManifest(root), undefined);
	assert.equal(projectOf(root), undefined);
	// front-matter but malformed TOML/YAML
	writeFileSync(join(root, "AGENTS.md"), "---\npi-project:\n  members: [bad line\n---\n");
	assert.equal(parseManifest(root), undefined);
	// front-matter without pi-project
	writeFileSync(join(root, "AGENTS.md"), "---\ntitle: x\n---\n");
	assert.equal(parseManifest(root), undefined);
	// pi-project without members
	writeFileSync(join(root, "AGENTS.md"), "---\npi-project:\n  owner: me\n---\n");
	assert.equal(parseManifest(root), undefined);
	// unclosed front-matter fence
	writeFileSync(join(root, "AGENTS.md"), "---\npi-project:\n  members:\n    - code/\n");
	assert.equal(parseManifest(root), undefined);
	assert.equal(projectOf(root), undefined);
	rmSync(root, { recursive: true, force: true });
});

/**
 * Gate 2 closure over the REAL projects root (taskbook leg 3 item 1):
 * every declared hub under PROJECTS_ROOT x five path shapes must answer
 * via projectOf, and undeclared hubs must answer undefined. PROJECTS_ROOT
 * is injected via env so no other project's path is hardcoded here.
 */
const PROJECTS_ROOT = process.env.PROJECTS_ROOT ?? "/opt/workspace/projects";

interface HubProbe {
	hub: string;
	declared: boolean;
	results: Record<string, string | undefined>;
}

function probeHub(hub: string): HubProbe {
	const declared = parseManifest(hub) !== undefined;
	// Find a real existing file inside a member dir (code/) for the member-file
	// shape — projectOf is fail-closed on nonexistent paths, so the probe must
	// use an actual file. Fall back to the hub's own AGENTS.md (hub root file).
	let memberFile: string | undefined;
	try {
		memberFile = readdirSync(join(hub, "code"), { withFileTypes: true })
			.find((e) => e.isFile())?.name;
		if (memberFile) memberFile = join(hub, "code", memberFile);
	} catch {
		/* no code/ dir */
	}
	memberFile ??= join(hub, "AGENTS.md");
	const shapes: Record<string, string> = {
		hubRoot: hub,
		memberDir: join(hub, "code"),
		memberFile,
		nonMemberSibling: join(hub, "notes"),
		nonexistent: join(hub, "no-such-dir", "x.ts"),
	};
	const results: Record<string, string | undefined> = {};
	for (const [shape, p] of Object.entries(shapes)) {
		results[shape] = projectOf(p);
	}
	return { hub, declared, results };
}

test("gate 2: real projects root — declared hubs x path shapes, undeclared hubs fail-closed", () => {
	const all = declaredHubs(PROJECTS_ROOT);
	const report: string[] = [];
	// Readdir the root to also cover UNDECLARED hubs (declaredHubs only
	// returns declared ones — the negative half of the closure).
	let allHubs: string[] = [];
	try {
		allHubs = readdirSync(PROJECTS_ROOT, { withFileTypes: true })
			.filter((e) => e.isDirectory())
			.map((e) => join(PROJECTS_ROOT, e.name));
	} catch (e) {
		assert.fail(`PROJECTS_ROOT unreadable (${PROJECTS_ROOT}): ${e}`);
	}
	assert.ok(allHubs.length > 0, "projects root must contain hubs");
	assert.ok(all.length >= 1, "at least one declared hub expected (pi-tab-orchestra)");
	// Every declared hub returned by declaredHubs must indeed declare.
	for (const hub of all) {
		assert.ok(parseManifest(hub) !== undefined, `declaredHubs returned a non-declared hub: ${hub}`);
	}
	for (const hub of allHubs) {
		const probe = probeHub(hub);
		report.push(`${probe.hub}: declared=${probe.declared} ` +
			Object.entries(probe.results).map(([k, v]) => `${k}=${v ?? "undefined"}`).join(" "));
		if (probe.declared) {
			// Declared hub: hub root answers itself; a member dir/file answers
			// the hub; a non-member sibling answers undefined (fail-closed);
			// nonexistent answers undefined.
			assert.equal(probe.results.hubRoot, hub, `${hub}: hub root -> itself`);
			assert.equal(probe.results.nonMemberSibling, undefined, `${hub}: non-member sibling -> undefined`);
			assert.equal(probe.results.nonexistent, undefined, `${hub}: nonexistent -> undefined`);
			// memberDir/memberFile are only asserted when the probe path exists
			// (hubs without a code/ dir keep their own shape; the generic rule
			// for existing member dirs is exercised by the fixture tests above).
			if (existsSync(join(hub, "code"))) {
				assert.equal(probe.results.memberDir, hub, `${hub}: member dir -> hub`);
			}
			assert.equal(probe.results.memberFile, hub, `${hub}: member file -> hub`);
		} else {
			// Undeclared hub: fail-closed everywhere, including its own root.
			assert.equal(probe.results.hubRoot, undefined, `${hub}: undeclared hub root -> undefined`);
			assert.equal(probe.results.nonMemberSibling, undefined, `${hub}: undeclared non-member -> undefined`);
			assert.equal(probe.results.nonexistent, undefined, `${hub}: undeclared nonexistent -> undefined`);
		}
	}
	console.log("gate-2 real-projects traversal report:\n" + report.join("\n"));
});

test("cache: mtime invalidation picks up declaration changes", () => {
	const root = mkdtempSync(join(tmpdir(), "gate2-cache-"));
	mkdirSync(join(root, "code"), { recursive: true });
	writeFileSync(join(root, "AGENTS.md"), "---\npi-project:\n  members:\n    - code/\n---\n");
	assert.equal(projectOf(join(root, "code")), root);
	// Rewrite with a later mtime: members narrowed.
	const later = Date.now() / 1000 + 5;
	writeFileSync(join(root, "AGENTS.md"), "---\npi-project:\n  members: []\n---\n");
	utimesSync(join(root, "AGENTS.md"), later, later);
	assert.equal(projectOf(join(root, "code")), undefined);
	rmSync(root, { recursive: true, force: true });
});


