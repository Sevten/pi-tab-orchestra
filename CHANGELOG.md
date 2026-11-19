# Changelog

## Unreleased

### Changed
- Board ticker idle injection now passes a foreground gate: scheduled/variation injections fire only when this process's tmux window is the active window of an attached session (probe via `tmux list-windows -a`). Background windows, detached sessions, non-tmux processes and probe failures all stay silent (baseline not advanced, so the change is delivered on return to foreground). Escape hatch: `PI_PPS_FOREGROUND_GATE=off`. S1 input piggyback and watchdog alert lines are unaffected. Truth table + tick integration: `test/foreground-gate.test.ts`; live probe script: `scripts/fg-live-check.ts`.
- Steward board ledger: route edges are now listed only when they involve a currently open window (registry live set); with no open windows, stale edges collapse into a single count line (full history stays in the append-only audit events).
