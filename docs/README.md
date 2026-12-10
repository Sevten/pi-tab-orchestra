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

The `github` remote is a plain second remote of this repo: `git push github main`
is an ordinary push. Private documents live in the hub repo and have never been
in this repo history. Commit SHAs are identical on both remotes — cite them freely.
