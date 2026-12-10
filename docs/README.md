# docs/

Public documentation for the pi-tab-orchestra extension. Only documents the
user has declared public belong here (guides, user-facing references); today
this file is the only one.

**All design/decision/private documents live in the hub repo**
(`/opt/workspace/projects/pi-tab-orchestra/docs/`, yor private bare, never
published to GitHub): ARCHITECTURE.md (current-state snapshot), BACKLOG.md,
DESIGN-final.md (decision log), DESIGN-*.md per-design authorities, TASKBOOK-*.md,
FORENSIC-*.md, WINID-SURFACE-AUDIT.md, archive/**.

## Publication model

The `github` remote is a **filtered publish mirror**, not a second origin:
private doc paths are stripped by `scripts/publish-github.ts` before anything
reaches GitHub, so published SHAs differ from yor. Never push to `github`
directly (a local `pre-push` hook refuses it); publish only through the script,
from merged main, when the user says go.

**The publish set is explicit and closed** (2026-12-10 refset ruling; never
derived from the mirror clone, `refs/remotes/*` never published):

- `refs/heads/main`
- every tag
- branches named in `PI_PPS_PUBLISH_BRANCHES` (comma-separated, default empty
  — only branches the user has explicitly declared public)

Deletion is the complement of the set: every GitHub branch outside it is
deleted, and the run refuses unless the resulting branch count is exactly
`|set|`. Default is dry-run (prints the full plan, writes nothing); `--execute`
performs the plan. `refs/pull/*` cannot be deleted over git — reported as
residual, no workarounds.

The private-path filter list has a **single source**: the `PRIVATE_PATHS`
export of `scripts/publish-github.ts` (this README intentionally does not
duplicate it — it points here instead).
