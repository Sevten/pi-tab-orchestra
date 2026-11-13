/**
 * Tab model selection (DESIGN-final.md 「tab 模型选择」).
 *
 * Mechanism: `pi --model <spec>` CLI argument on the spawned tab process.
 * Rationale: the tab is a fresh pi process and dispatch env only carries
 * breadcrumb/kickoff/policy markers; `PI_MODEL` is informational only (it is
 * what pi *exports to* subprocesses about the current selection, not an
 * input), so the CLI flag is the only supported way to pin the model.
 *
 * Default: `PI_PROJECT_SWITCHER_MODEL` env (set for the origin pi process)
 * applies to every dispatch that does not pass an explicit `model`.
 *
 * Invalid model names are REJECTED before spawning: pi exits at startup with
 * "Model not found" (verified 2026-11-08), which would leave a dead window
 * and an unclaimed kickoff mail. Fail-fast beats silent degradation.
 */

export const MODEL_ENV_VAR = "PI_PROJECT_SWITCHER_MODEL";

/** Explicit param wins over the env default; empty/blank means unset. */
export function effectiveModel(
	explicit: string | undefined,
	envDefault: string | undefined,
): string | undefined {
	const e = explicit?.trim();
	if (e) return e;
	const d = envDefault?.trim();
	if (d) return d;
	return undefined;
}

/**
 * Strip the optional `:<thinking>` suffix ("sonnet:high" → "sonnet") before
 * a catalog search — the catalog only knows model ids, not thinking levels.
 * `provider/id` has no colon and passes through unchanged.
 */
export function modelSearchSpec(spec: string): string {
	const i = spec.lastIndexOf(":");
	if (i > 0) return spec.slice(0, i);
	return spec;
}

export type ModelListRunner = (
	spec: string,
) => Promise<{ ok: boolean; stdout: string; stderr: string }>;

/**
 * Pre-flight validation: `pi --list-models <base-spec>` must find at least
 * one match. This mirrors pi's own fuzzy/glob resolution closely enough —
 * if the catalog search finds nothing, `--model` would abort at startup.
 */
export async function validateModelSpec(
	run: ModelListRunner,
	spec: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
	let r: { ok: boolean; stdout: string; stderr: string };
	try {
		r = await run(modelSearchSpec(spec));
	} catch (e) {
		return { ok: false, error: `model catalog check failed: ${String(e)}` };
	}
	if (!r.ok) {
		return { ok: false, error: `model catalog check failed: ${(r.stderr || r.stdout).trim()}` };
	}
	const out = r.stdout.trim();
	if (!out || /^no models matching/i.test(out)) {
		return {
			ok: false,
			error: `model "${spec}" not found in the model catalog (pi --list-models); dispatch rejected`,
		};
	}
	return { ok: true };
}

/** Real runner: `pi --list-models <spec>`. */
export const execListModel: ModelListRunner = (spec) =>
	new Promise((resolve) => {
		import("node:child_process").then(({ execFile }) => {
			execFile(
				"pi",
				["--list-models", spec],
				{ timeout: 30_000, maxBuffer: 4 * 1024 * 1024 },
				(err, stdout, stderr) => {
					resolve({
						ok: !err,
						stdout: String(stdout ?? ""),
						stderr: String(stderr ?? err?.message ?? ""),
					});
				},
			);
		});
	});
