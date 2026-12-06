/**
 * project-manifest — project identity by DECLARATION, not inference
 * (DESIGN-PROJECT-MANIFEST.md §4, leg 1).
 *
 * A project is declared by a pi-project front-matter block in the hub root's
 * AGENTS.md:
 *
 *   ---
 *   pi-project:
 *     members:
 *       - code/
 *       - worktrees/*
 *   ---
 *
 * projectOf(path) answers "which project does this path belong to" with ONE
 * operation only: walk ancestors; if an ancestor has a declaration and the
 * declared member globs match the path relative to that ancestor, that
 * ancestor is the project. No git, no basename, no prefix comparison, no
 * cwd reads. No declaration / unparseable declaration -> undefined
 * (fail-closed, never guess).
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { parse as parseToml } from "./yaml-mini.ts";

export interface ProjectManifest {
	/** Member glob patterns, relative to the hub root. */
	members: string[];
}

/**
 * Strip an optional `--- ... ---` YAML-ish front-matter block from a document
 * and return the inner block, or undefined when absent/malformed.
 */
function frontMatter(text: string): string | undefined {
	if (!text.startsWith("---")) return undefined;
	const end = text.indexOf("\n---", 3);
	if (end === -1) return undefined;
	const after = text.slice(end + 4);
	// The closing fence must be followed by end-of-line (or EOF).
	if (after !== "" && !after.startsWith("\n")) return undefined;
	return text.slice(text.indexOf("\n", 1) === -1 ? end : 3, end);
}

/**
 * Parse a hub root's AGENTS.md into a ProjectManifest. Returns undefined when
 * there is no declaration, no front-matter, or a malformed one (fail-closed,
 * never throws, never guesses).
 */
export function parseManifest(dir: string): ProjectManifest | undefined {
	const file = join(dir, "AGENTS.md");
	let text: string;
	try {
		text = readFileSync(file, "utf8");
	} catch {
		return undefined;
	}
	const fm = frontMatter(text);
	if (fm === undefined) return undefined;
	const parsed = parseToml(fm);
	if (parsed === undefined) return undefined;
	const project = parsed["pi-project"];
	if (typeof project !== "object" || project === null) return undefined;
	const rawMembers = (project as Record<string, unknown>)["members"];
	if (!Array.isArray(rawMembers)) return undefined;
	const members: string[] = [];
	for (const m of rawMembers) {
		if (typeof m !== "string" || m.length === 0) return undefined;
		members.push(m);
	}
	if (members.length === 0) return undefined;
	return { members };
}

/**
 * Glob match: `code/` matches the directory itself and anything under it;
 * `worktrees/*` matches one segment (any path under worktrees/ via trailing
 * `/*` semantics per DESIGN: member globs are relative to the hub root, each
 * `*` matches within one segment). Plain names match exactly.
 */
export function memberMatches(pattern: string, rel: string): boolean {
	const p = pattern.replace(/[\\/]+$/, "");
	const r = rel.replace(/[\\/]+$/, "");
	if (p === "") return true; // `code/`-style empty-after-strip means "everything under"
	if (p === r) return true; // the member dir itself
	if (p.endsWith("/*")) {
		// `dir/*`: matches dir/x, dir/x/y, ... (anything under dir, one+ levels)
		return r.startsWith(p.slice(0, -1)) && r.length > p.length - 1;
	}
	// bare directory member matches anything under it
	return r.startsWith(p + "/");
}

/** Candidate dirs already resolved in this process (mtime-invalidated). */
const cache = new Map<string, { mtimeMs: number; manifest: ProjectManifest | undefined }>();

function readManifestCached(dir: string): ProjectManifest | undefined {
	const file = join(dir, "AGENTS.md");
	let mtimeMs = -1;
	try {
		mtimeMs = statSync(file).mtimeMs;
	} catch {
		// no AGENTS.md -> no declaration; cache the negative with mtime -1
	}
	const hit = cache.get(dir);
	if (hit && hit.mtimeMs === mtimeMs) return hit.manifest;
	const manifest = mtimeMs === -1 ? undefined : parseManifest(dir);
	cache.set(dir, { mtimeMs, manifest });
	return manifest;
}

function isDirectory(p: string): boolean {
	try {
		return statSync(p).isDirectory();
	} catch {
		return false;
	}
}

/**
 * Which project does `path` belong to? Returns the hub root (absolute,
 * trailing slashes stripped) or undefined when no ancestor declares it a
 * member. Files resolve via their parent directory; nonexistent paths return
 * undefined (FOREIGN, fail-closed).
 *
 * Zero inference: no git, no basename, no prefix comparison against cwd —
 * only declaration matching. (Enforced by the negative self-check in the
 * gate-2 matrix test.)
 */
export function projectOf(path: string): string | undefined {
	// Trailing slashes stripped; empty -> undefined.
	let p = path.replace(/[\\/]+$/, "");
	if (p === "") return undefined;
	if (isDirectory(p) === false && existsSync(p)) {
		// File target -> its directory (same rule for every path shape).
		p = dirname(p);
	}
	if (!isDirectory(p)) return undefined; // nonexistent -> FOREIGN
	// Walk ancestors, nearest declaration wins.
	let current = p;
	const relParts: string[] = [];
	for (;;) {
		const manifest = readManifestCached(current);
		if (manifest) {
			// Relative path of the original p under this ancestor; the
			// ancestor itself matches with an empty relative path.
			const rel = relParts.slice().reverse().join(sep);
			if (rel === "" || manifest.members.some((m) => memberMatches(m, rel))) {
				return current;
			}
		}
		const parent = dirname(current);
		if (parent === current) return undefined; // reached the root
		relParts.push(current.split(sep).pop() ?? "");
		current = parent;
	}
}

/**
 * Enumerate hub candidates for the gate-2 matrix: every direct child of
 * `projectsRoot` that declares a manifest. Test-side traversal logic — new
 * hubs enter the matrix automatically, no test edits needed.
 */
export function declaredHubs(projectsRoot: string): string[] {
	const hubs: string[] = [];
	let entries: string[];
	try {
		entries = readdirSync(projectsRoot, { withFileTypes: true })
			.filter((e) => e.isDirectory())
			.map((e) => e.name);
	} catch {
		return hubs;
	}
	for (const name of entries) {
		const dir = join(projectsRoot, name);
		if (readManifestCached(dir) !== undefined) hubs.push(dir);
	}
	return hubs;
}
