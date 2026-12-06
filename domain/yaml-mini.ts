/**
 * yaml-mini — minimal parser for the pi-project AGENTS.md front-matter block
 * (project-manifest leg 1). Supports exactly the declared subset:
 *
 *   pi-project:
 *     members:
 *       - code/
 *       - worktrees/*
 *
 * and the flow form `members: ["code/", "worktrees/*"]`. Anything outside
 * this subset -> undefined (fail-closed, never guess, never throw).
 */

type Node = string | Record<string, unknown> | string[];

/**
 * Parse a front-matter block into a nested object. Returns undefined on any
 * structural surprise (bad indentation, unknown shape, empty).
 */
export function parse(text: string): Record<string, unknown> | undefined {
	const lines = text.split("\n");
	let i = 0;

	/** Parse one block at the given indentation; returns undefined on junk. */
	function parseBlock(indent: number): Record<string, unknown> | undefined {
		const out: Record<string, unknown> = {};
		let sawAny = false;
		while (i < lines.length) {
			const line = lines[i];
			const trimmed = line.trim();
			if (trimmed === "") {
				i++;
				continue;
			}
			const lineIndent = line.length - line.trimStart().length;
			if (lineIndent < indent) break; // dedent: parent handles it
			if (lineIndent > indent) return undefined; // unexpected deeper line
			if (trimmed.startsWith("- ")) {
				// Sequence item at mapping level: only valid as a key's value,
				// handled by parseValue; bare here -> malformed.
				return undefined;
			}
			const colon = trimmed.indexOf(":");
			if (colon <= 0) return undefined; // junk line
			const key = trimmed.slice(0, colon).trim();
			if (!/^[A-Za-z0-9_.-]+$/.test(key)) return undefined;
			const rest = trimmed.slice(colon + 1).trim();
			i++;
			sawAny = true;
			if (rest === "") {
				// Block value: nested mapping or sequence, whichever comes next.
				const value = parseBlockValue(indent);
				if (value === undefined) return undefined;
				out[key] = value;
			} else if (rest.startsWith("[") && rest.endsWith("]")) {
				// Flow sequence: ["a", "b"] or []
				const inner = rest.slice(1, -1).trim();
				out[key] = inner === "" ? [] : inner.split(",").map((s) => s.trim().replace(/^["']|["']$/g, ""));
				if ((out[key] as string[]).some((s) => s === "")) return undefined;
			} else {
				out[key] = rest.replace(/^["']|["']$/g, "");
			}
		}
		return sawAny ? out : undefined;
	}

	/**
	 * After `key:` with nothing on the line: the next non-empty line is either
	 * a sequence (`- item`, deeper indent) or a nested mapping.
	 */
	function parseBlockValue(parentIndent: number): Node | undefined {
		// Look ahead to the first non-empty line.
		let j = i;
		while (j < lines.length && lines[j].trim() === "") j++;
		if (j >= lines.length) return undefined;
		const line = lines[j];
		const lineIndent = line.length - line.trimStart().length;
		if (lineIndent <= parentIndent) return undefined; // key with empty value: malformed here
		const trimmed = line.trim();
		if (trimmed.startsWith("- ")) {
			const items: string[] = [];
			while (i < lines.length) {
				const l = lines[i];
				const t = l.trim();
				if (t === "") {
					i++;
					continue;
				}
				const li = l.length - l.trimStart().length;
				if (li <= parentIndent) break;
				if (li !== lineIndent || !t.startsWith("- ")) return undefined;
				const item = t.slice(2).trim().replace(/^["']|["']$/g, "");
				if (item === "") return undefined;
				items.push(item);
				i++;
			}
			return items.length > 0 ? items : undefined;
		}
		// Nested mapping.
		return parseBlock(lineIndent);
	}

	const result = parseBlock(0);
	if (result === undefined) return undefined;
	// No trailing junk beyond the parsed block.
	if (i < lines.length && lines.slice(i).some((l) => l.trim() !== "")) return undefined;
	return result;
}
