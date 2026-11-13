/**
 * gc-blobs — blob 仓引用计数 GC（BOARD-EVENTS-UNIFY §2-4/§12 P3a）。
 *
 * §2 清理分级拍板：生命周期事件（含台账/投递记录）永不删；**正文 blob 可按
 * 引用计数清**——bodyRef 在全部项目事件日志中出现次数为零且超保留期（默认
 * 30 天，env PI_PPS_BLOB_GC_MAX_AGE_DAYS 可覆）即可删。默认 dry-run 只列清单
 * +理由，--confirm 才 unlink；幂等（删后引用计数仍为零，重跑零候选）。
 *
 * 入口：/tab-board --gc-blobs [--confirm]（与 --gc-snapshots/--void-stale 同款）。
 * 红线边界：只动 blobs/ 下的内容寻址文件；events.jsonl / 台账 / 投递记录一个字节不碰。
 */

import { readdirSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { resolveStateRoot } from "../domain/dispositions.ts";

export const BLOB_GC_MAX_AGE_DAYS_ENV_VAR = "PI_PPS_BLOB_GC_MAX_AGE_DAYS";
export const BLOB_GC_MAX_AGE_DAYS_DEFAULT = 30;

export function resolveBlobMaxAgeMs(env: NodeJS.ProcessEnv = process.env): number {
	const raw = env[BLOB_GC_MAX_AGE_DAYS_ENV_VAR];
	if (raw !== undefined) {
		const n = Number(raw);
		if (Number.isFinite(n) && n >= 0) return n * 24 * 3600 * 1000;
	}
	return BLOB_GC_MAX_AGE_DAYS_DEFAULT * 24 * 3600 * 1000;
}

export interface BlobGcCandidate {
	/** blob 文件名（sha256）。 */
	bodyRef: string;
	/** 文件大小（字节）。 */
	size: number;
	/** 距今天数（人读理由用）。 */
	ageDays: number;
	reason: string;
}

export interface BlobGcSkip {
	bodyRef: string;
	reason: string;
}

export interface BlobGcResult {
	candidates: BlobGcCandidate[];
	skipped: BlobGcSkip[];
	/** confirm 后实际删除数（幂等重跑 = 0）。 */
	deleted: number;
	/** blobs 目录不存在/不可读 → 整轮跳过（true 时其余字段为空）。 */
	skippedRound?: string;
}

/** 引用扫描：全项目事件日志中 bodyRef 出现次数（纯函数便于单测）。 */
export function refCountsBySlug(lines: string[]): Map<string, number> {
	const counts = new Map<string, number>();
	for (const line of lines) {
		let ev: Record<string, unknown> | undefined;
		try {
			ev = JSON.parse(line) as Record<string, unknown>;
		} catch {
			continue; // 半行/坏行跳过（崩溃截断兼容）
		}
		const ref = ev["bodyRef"];
		if (typeof ref === "string" && ref) counts.set(ref, (counts.get(ref) ?? 0) + 1);
	}
	return counts;
}

/** 对一份引用计数 + 目录清单跑 GC 判定（纯函数）。 */
export function selectBlobCandidates(
	counts: Map<string, number>,
	blobNames: string[],
	statByName: Map<string, { size: number; mtimeMs: number }>,
	now: number,
	maxAgeMs: number,
): { candidates: BlobGcCandidate[]; skipped: BlobGcSkip[] } {
	const candidates: BlobGcCandidate[] = [];
	const skipped: BlobGcSkip[] = [];
	for (const name of blobNames) {
		const refs = counts.get(name) ?? 0;
		if (refs > 0) {
			skipped.push({ bodyRef: name, reason: `被 ${refs} 条事件引用` });
			continue;
		}
		const st = statByName.get(name);
		if (!st) continue;
		const ageMs = now - st.mtimeMs;
		if (ageMs <= maxAgeMs) {
			skipped.push({ bodyRef: name, reason: `引用为零但未超保留期（${(ageMs / 24 / 3600 / 1000).toFixed(1)} 天 < 保留期）` });
			continue;
		}
		candidates.push({
			bodyRef: name,
			size: st.size,
			ageDays: Math.floor(ageMs / 24 / 3600 / 1000),
			reason: `引用计数为 0 且已 ${Math.floor(ageMs / 24 / 3600 / 1000)} 天未 touched`,
		});
	}
	return { candidates, skipped };
}

/** 全量入口：扫全部项目事件日志，列/删零引用且超保留期的 blob。 */
export function gcBlobs(opts: { confirm: boolean; now?: number; root?: string; log?: (m: string) => void }): BlobGcResult {
	const root = opts.root ?? resolveStateRoot();
	const now = opts.now ?? Date.now();
	const maxAgeMs = resolveBlobMaxAgeMs();
	const eventsRoot = join(root, "events");
	const counts = new Map<string, number>();
	let slugs: string[] = [];
	try {
		slugs = readdirSync(eventsRoot, { withFileTypes: true }).filter((d) => d.isDirectory() && !d.name.startsWith(".")).map((d) => d.name);
	} catch (e) {
		return { candidates: [], skipped: [], deleted: 0, skippedRound: `events 目录不可读：${e instanceof Error ? e.message : String(e)}` };
	}
	for (const slug of slugs) {
		let lines: string[] = [];
		try {
			lines = readFileSync(join(eventsRoot, slug, "events.jsonl"), "utf8").split("\n");
		} catch {
			continue; /* 无日志/不可读：该项目无引用 */
		}
		for (const [ref, n] of refCountsBySlug(lines)) counts.set(ref, (counts.get(ref) ?? 0) + n);
	}
	// blobs 目录布局 = 每个 slug 一份（§4 按项目隔离）：events/<slug>/blobs/<sha>
	const candidates: BlobGcCandidate[] = [];
	const skipped: BlobGcSkip[] = [];
	let deleted = 0;
	for (const slug of slugs) {
		const dir = join(eventsRoot, slug, "blobs");
		let names: string[] = [];
		try {
			names = readdirSync(dir).filter((n) => !n.startsWith("."));
		} catch {
			continue; /* 该项目无 blobs 目录 */
		}
		const statByName = new Map<string, { size: number; mtimeMs: number }>();
		for (const name of names) {
			try {
				const st = statSync(join(dir, name));
				statByName.set(name, { size: st.size, mtimeMs: st.mtimeMs });
			} catch {
				continue;
			}
		}
		const res = selectBlobCandidates(counts, names, statByName, now, maxAgeMs);
		candidates.push(...res.candidates);
		skipped.push(...res.skipped);
		if (!opts.confirm) continue;
		for (const c of res.candidates) {
			try {
				unlinkSync(join(dir, c.bodyRef));
				deleted++;
				opts.log?.(`gc-blobs: deleted ${slug}/blobs/${c.bodyRef} (${c.size}B, ${c.reason})`);
			} catch {
				/* 删失败不致命：下轮重扫 */
			}
		}
	}
	return { candidates, skipped, deleted };
}
