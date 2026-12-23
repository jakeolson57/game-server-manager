# Game Server Manager: notes for Claude

- **Work on a branch and open a PR.** Never push directly to `main`.
- **Before pushing:** `bash scripts/check_all.sh` must end `ALL CHECKS PASSED`.
- **Merge the PR yourself** once every check has passed on its latest commit
  and it has no conflicts. If it needs a manual step from the maintainer
  first, say so in the PR and leave the merge to them. Only merge PRs opened
  from a branch in this repo, never one from a fork.
- **This repo is public.** Never commit secrets or personal setup details.
