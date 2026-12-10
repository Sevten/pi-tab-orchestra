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
