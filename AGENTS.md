# Game Server Manager: agent instructions

Canonical repository rules for coding agents working on this codebase.

- **Work on a branch and open a PR.** Never push directly to `main`.
- **Before pushing:** `bash scripts/check_all.sh` must end `ALL CHECKS PASSED`.
  (It checks JS and shell syntax, runs `scripts/guardrails.js`, and runs the
  full `npm test` suite.)
- **Merge the PR yourself** once `bash scripts/check_all.sh` and every required
  GitHub check have passed on the latest commit and the PR has no conflicts. If
  it needs a manual step from the maintainer first, say so in the PR and leave
  the merge to them. Only merge PRs opened from a branch in this repo, never
  one from a fork.
- **This repo is public.** Never commit secrets or personal setup details
  (passwords, tokens, webhook URLs, real private IP addresses, tailnets, or
  personal container/folder names). `scripts/guardrails.js` enforces this on
  every check and release.
- **Keep docs in sync.** When behavior, routes, or settings change, update
  `README.md`, `UNRAID.md`, `SPEC.md`, and `unraid/game-server-manager.xml` as
  needed, and ensure every mutating route starts with `requireAction(...)` and
  is covered in `test/auth.test.js`.
