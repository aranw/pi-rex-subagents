#!/usr/bin/env bash
# Fetch the source project and merge upstream/main into the current fork branch.
set -euo pipefail

UPSTREAM_URL="https://github.com/nicobailon/pi-subagents.git"

usage() {
  cat <<'EOF'
Usage: scripts/sync-upstream.sh [--check] [--push]

Fetch nicobailon/pi-subagents (upstream) and merge upstream/main into the
current fork branch.

  --check, --dry-run  Show incoming commits and diffstat; change nothing.
  --push              Push the current branch to origin after a clean merge.
  -h, --help          Show this help.

If the merge has conflicts, the merge is left in progress so you can resolve
them normally (git add ... && git commit), or abort it with git merge --abort.
EOF
}

check_only=0
push=0
for arg in "$@"; do
  case "$arg" in
    --check|--dry-run) check_only=1 ;;
    --push) push=1 ;;
    -h|--help) usage; exit 0 ;;
    *)
      echo "Unknown option: $arg" >&2
      usage >&2
      exit 2
      ;;
  esac
done

repo_root="$(git rev-parse --show-toplevel 2>/dev/null)" || {
  echo "Not inside a git repository." >&2
  exit 1
}
cd "$repo_root"

if ! branch="$(git symbolic-ref --quiet --short HEAD)"; then
  echo "HEAD is detached; checkout a branch (for example: git checkout main)." >&2
  exit 1
fi

if git rev-parse -q --verify MERGE_HEAD >/dev/null 2>&1; then
  echo "A merge is already in progress. Finish or abort it first: git merge --abort" >&2
  exit 1
fi

if [ -n "$(git status --porcelain)" ]; then
  echo "Working tree must be clean before syncing." >&2
  git status --short >&2
  exit 1
fi

if ! git remote get-url upstream >/dev/null 2>&1; then
  echo "Adding upstream remote: $UPSTREAM_URL"
  git remote add upstream "$UPSTREAM_URL"
fi

echo "Fetching upstream main from $(git remote get-url upstream)..."
git fetch --no-tags upstream main:refs/remotes/upstream/main

upstream_ref="upstream/main"
if ! git rev-parse --verify --quiet "$upstream_ref" >/dev/null; then
  echo "Could not find $upstream_ref after fetching upstream." >&2
  exit 1
fi

if git merge-base --is-ancestor "$upstream_ref" HEAD; then
  echo "$branch already contains $upstream_ref ($(git rev-parse --short "$upstream_ref"))."
  exit 0
fi

total="$(git rev-list --count HEAD.."$upstream_ref")"
echo
echo "Incoming from $upstream_ref: $total commit(s)"
git log --oneline -25 HEAD.."$upstream_ref"
if [ "$total" -gt 25 ]; then
  echo "... and $((total - 25)) more"
fi
echo
git diff --stat HEAD..."$upstream_ref"
echo

if [ "$check_only" -eq 1 ]; then
  echo "Dry run only; no merge performed."
  exit 0
fi

if git merge --no-edit "$upstream_ref"; then
  echo
  echo "Merged $upstream_ref into $branch."
  if [ "$push" -eq 1 ]; then
    git push origin "$branch"
  else
    echo "Push when ready: git push origin $branch"
  fi
else
  echo >&2
  echo "Merge stopped with conflicts. Conflicted files:" >&2
  git diff --name-only --diff-filter=U >&2 || true
  echo >&2
  echo "Resolve them, then:" >&2
  echo "  git add <resolved-files> && git commit --no-edit" >&2
  echo "  git push origin $branch" >&2
  echo "Or abort the merge with: git merge --abort" >&2
  exit 1
fi
