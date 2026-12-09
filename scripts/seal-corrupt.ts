/**
 * seal-corrupt — one-time diagnostic/ops script for corrupt delivery chains
 * (ruling 2026-12-09: formal seal exit for chains with a missing birth).
 *
 * Default: READ-ONLY — lists all corrupt chains with their replayed state.
 * --apply: writes a terminal seal (QUEUED -> REVOKED, by "agent:seal", with
 * a reason) for every corrupt chain that is not yet terminal, via the
 * production writer sealCorruptDelivery. Event files stay append-only; this
 * never edits or deletes existing lines.
 *
 * State root: PI_TAB_ORCHESTRA_STATE_ROOT (or the default fixed root).
 */
import { deriveDeliverySnapshot, sealCorruptDelivery } from "../domain/delivery/ledger.ts";
import { isTerminalDeliveryState } from "../domain/delivery/state-machine.ts";

const apply = process.argv.includes("--apply");
// Optional positional ids: seal/list only those chains (e.g. avoid touching a
// chain that is still live).
const onlyIds = new Set(process.argv.slice(2).filter((a) => !a.startsWith("--")));
const reason = "seal: corrupt chain (missing birth event), delivery already consumed";

const snapshot = deriveDeliverySnapshot();
const corrupt = [...snapshot.values()]
	.filter((r) => r.corrupt)
	.filter((r) => onlyIds.size === 0 || onlyIds.has(r.id));

console.log(`state: ${apply ? "APPLY (writing seals)" : "read-only (pass --apply to seal)"}`);
console.log(`corrupt chains: ${corrupt.length}`);

for (const r of corrupt.sort((a, b) => a.id.localeCompare(b.id))) {
	const terminal = isTerminalDeliveryState(r.state);
	if (terminal) {
		console.log(`  ${r.id}  state=${r.state} corrupt=true  [already terminal, skip]`);
		continue;
	}
	if (!apply) {
		console.log(`  ${r.id}  state=${r.state} corrupt=true  [WOULD seal -> REVOKED]`);
		continue;
	}
	const res = sealCorruptDelivery(r.id, reason, "scripts/seal-corrupt.ts --apply");
	console.log(`  ${r.id}  ${res.ok ? "SEALED -> REVOKED" : `REFUSED: ${(res as { error: string }).error}`}`);
}
