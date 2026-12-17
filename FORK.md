# pi-rex-subagents (personal fork)

This repository is a personal fork of
[nicobailon/pi-subagents](https://github.com/nicobailon/pi-subagents) by
[@aranw](https://github.com/aranw). It is maintained as a Rex-focused version
that can move without waiting for upstream npm releases, while still pulling in
upstream fixes from `main`.

Upstream is MIT licensed; see [LICENSE](LICENSE).

## Purpose

- Track upstream `main`, so unreleased fixes are available immediately.
- Remove upstream integrations this fork does not use (Herdr placement, the
  Herdr inspector/status bridge, Herdr Core placement, and Herdr project panes).
- Provide tighter Rex integration for Pi sessions.

## Fork changes

- Herdr integration has been removed. Machine placement is Rex-only.
- When Pi runs inside Rex, compatible native Pi subagents open in new background
  Rex tabs in the parent's session automatically. Launches that use features
  the pane bridge cannot represent (external runners, worktrees, fork context,
  Fast, permissions, tool budgets, structured output, MCP direct tools,
  extension paths/bindings, nested delegation, launchers) keep their normal
  in-process/background path.
- Agent names in subagent tool results, the compact Fleet status widget, and
  the Fleet inspector are OSC 8 links to the child's Rex pane
  (`rex://session/<session>?window_id=<window>&block_id=<block>`), so
  control-clicking a name in Rex opens that pane.
- Explicit `machine: "local"` and user-settings Rex hosts (`rex.ssh`) continue
  to place native Pi children in Rex panes.

## Install

```bash
pi install git:github.com/aranw/pi-rex-subagents
```

Pin to a commit or tag if you need a fixed version:

```bash
pi install git:github.com/aranw/pi-rex-subagents@<ref>
```

## Branch layout

- `main` is the fork's product branch and is what Pi installs. It starts from
  upstream `main` and carries the Rex integration and fork-specific changes.
- `origin` points to this fork (`aranw/pi-rex-subagents`).
- `upstream` points to the source project (`nicobailon/pi-subagents`).

At fork creation, `main` matched upstream `main` at `f20348e` (2026-12-17), so
unreleased upstream fixes on `main` are included.

## Syncing upstream changes

The fork merges `upstream/main` into `main` rather than rebasing, which keeps
published commit hashes stable and works with GitHub's fork relationship. Use
the helper script:

```bash
# Preview incoming upstream commits without changing anything
scripts/sync-upstream.sh --check

# Fetch upstream/main and merge it into the current branch
scripts/sync-upstream.sh

# Merge, then push the result to origin
scripts/sync-upstream.sh --push
```

The script:

1. Ensures the working tree is clean.
2. Fetches `upstream` (adding the remote if it is missing).
3. Prints the incoming commits and diffstat.
4. Merges `upstream/main` into the current branch with a merge commit.
5. On conflicts, leaves the merge in progress and prints the conflicted files
   so you can resolve them normally (`git add ... && git commit`, or
   `git merge --abort`).
6. With `--push`, pushes the branch to `origin` after a clean merge.

To update the fork from a fresh clone without the script:

```bash
git remote add upstream https://github.com/nicobailon/pi-subagents.git
git fetch upstream
git merge upstream/main
git push origin main
```

## Upstream sync notes

- Keep fork-only edits small and localized so upstream merges stay easy.
- Fork-only maintenance files live in `FORK.md` and
  `scripts/sync-upstream.sh`; avoid editing upstream docs unless needed.
