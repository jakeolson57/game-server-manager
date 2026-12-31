# Contributing

Thanks for taking an interest in Game Server Manager. This is a small, solo-maintained project with **zero npm dependencies** (Node.js 22+ built-ins only), so focused, well-tested changes are the easiest to review and merge.

## Local setup

Requirements: Node.js 22+ and Git. Docker is optional for local dashboard development and unit tests.

```sh
git clone https://github.com/jakeolson57/game-server-manager.git
cd game-server-manager
cp .env.example .env
DISCORD_DRY_RUN=1 node server.js
```

The app listens on `:8478` and prints the first-run setup code in the terminal.

## Verification before opening a PR

Run the full check suite locally before pushing:

```sh
bash scripts/check_all.sh
```

It must end with `ALL CHECKS PASSED`. It runs:

- JavaScript and shell syntax checks
- `node scripts/guardrails.js` (route auth checks, secret/personal-detail checks, and stale-doc checks)
- The full `npm test` (`node --test`) suite

## Workflow and expectations

- **Branch and PR:** Work on a feature or fix branch and open a pull request against `main`. Keep each PR focused on one change.
- **Tests for behavior changes:** Add or update unit/integration tests under `test/` whenever you change runtime behavior or fix a bug.
- **Route authentication:** Every mutating route in `server.js` must start with `requireAction(...)` and be covered in `test/auth.test.js`. `scripts/guardrails.js` enforces this on every PR.
- **Keep docs in sync:** When behavior, routes, or settings change, update `README.md`, `UNRAID.md`, `SPEC.md`, `CHANGELOG.md`, and `unraid/game-server-manager.xml` as needed.
- **Public repo hygiene:** Never commit secrets or personal setup details (passwords, tokens, webhook URLs, real private IP addresses, real tailnets, or personal container/folder names). Use the example values listed in `scripts/guardrails.js` (such as `192.168.1.50`, `<your-tailnet>.ts.net`, and `satisfactory-test`).

## AI-assisted contributions policy

- **AI-assisted contributions are welcome when disclosed** in the PR or issue description.
- **Human accountability:** The human submitter is accountable for correctness, licensing, security, and testing, and must be able to explain the change.
- **No low-effort or bulk submissions:** Do not submit autonomous, bulk, or low-effort AI-generated PRs or issues.
- **Verified bug reports:** AI-drafted bug reports must be based on verified behavior and include clear reproduction steps.
- **Security reports:** Security reports require a real reproduction and must be submitted through private vulnerability reporting ([`SECURITY.md`](SECURITY.md)), never a public issue.
