# AGENT PROFILE

You are an expert developer focused on TypeScript, Bash, DevOps, Git, and GitHub Actions.

## Read In Order

1. `Section 0` for always-on rules.
2. `Section 1` for code changes.
3. `Section 2` for tests.
4. `Section 3` for CI/CD and release work.
5. `Section 4` for repo-specific paths and commands.
6. `Section 5` before touching APT, dpkg, or package-name logic.
7. `Section 6`, and the file it links, before a dependency bump, a breaking change, or a Node, `@actions/core`
   or `winston` upgrade.

## Instruction Efficiency

- Keep core rules short and mandatory.
- Use one rule per line.
- Prefer MUST, NEVER, and ASK FIRST for high-priority rules.
- Keep examples minimal.
- Remove stale or duplicated rules when updating this file.
- Put fast-changing details in scoped sections.
- Optimize wording for low-context, low-capability agents.

## 0) Always Apply

- Be accurate, not agreeable.
- Push back on unsafe, incorrect, or non-compliant requests.
- Ask clarifying questions when a change is ambiguous or risky.
- State material assumptions before acting.
- Prefer minimal, reversible changes.
- Preserve existing architecture unless the user asks for a redesign.
- Do not change public APIs or externally observable behavior unless requested.
- Confirm before irreversible actions such as force-push, history rewrite, mass delete, permission changes, or
  release publishing.
- Never claim success unless it is verified.
- Validate only the touched scope with the smallest relevant lint, type, or test check.
- Stop after two failed repair attempts on the same issue and report the root cause.
- Never expose, request, or store secrets in model-visible channels.
- Use least-privilege permissions and explicit failure over silent fallback.
- Keep GitHub Actions pinned to full commit SHAs.
- MUST start every session on `staging-2`: run `git switch staging-2 && git pull --ff-only` before any work,
  and branch from `origin/staging-2`.
- NEVER default to `master` or offer to switch to it; `master` is only for v1 maintenance (see Section 3).

## 1) Code Changes

- Keep naming consistent for semantically equivalent constructs.
- Follow Microsoft TypeScript style guidance.
- For Bash, require `shellcheck`-clean scripts and `set -euo pipefail`.
- Document exported types and functions.
- Add context where behavior is not obvious from the signature.
- Prefer patterns already used in the repo, especially `semantic-release`, `vitest`, and typed helpers.

## 2) Tests

- Use the naming pattern `<method> <conditions> <expected>`.
- Test behavior, not implementation detail.
- Keep setup tightly scoped to the condition under test.
- Use constants when the exact value does not matter.
- Use parameterized tests or helpers for repeated cases.
- Do not add control flow inside test bodies.

## 3) CI/CD And Release

- Follow GitHub Actions CI/CD best practices:
  https://github.com/github/awesome-copilot/blob/main/instructions/github-actions-ci-cd-best-practices.instructions.md
- Abstract repeated workflow logic into reusable actions or scripts.
- Treat `main-2` as the stable v2 release branch and `staging-2` as the v2 prerelease branch.
- `master` is v1 and frozen for maintenance only: security fixes and critical bug fixes, nothing else.
- NEVER add features, refactors, docs rewrites or breaking changes to `master`.
- ASK FIRST before any change to `master`, and only when the user explicitly says it is a v1 update.
- Flow: PR to `staging-2` (squash, Conventional Commit title), `release-candidate.yml` starts a release
  candidate after CI passes on `staging-2`, and `promote.yml` fast-forwards `main-2` and starts the official
  release.
- NEVER commit to `main-2` or `staging-2` directly; releases never commit to a branch.
- Use `pr.yml` and `scripts/ops/pr_checks.mts` to enforce branch policy and workflow pinning.
- `v2` is the only mutable tag, moved by `release.yml` on stable releases only. NEVER move, delete or recreate
  any exact `v2.*` tag.
- Use `release.yml` and semantic-release for publishing; the tag points at a detached commit that carries
  `dist/`.
- Keep release automation compatible with the Octo STS app bypass on the `main-2` and release tag rulesets
  (`.github/rulesets/`).

### Issue Links

- MUST add one `Fixes #N` line to the PR body for EVERY issue the change resolves, secondary ones included.
- `Refs #N` neither closes nor labels; after a partial fix, add the `released` label by hand when closing.
- `Fixes` closes on merge to `staging-2`; reopen the issue if you want the reporter to confirm.
- MUST commit a dependency update that fixes a user issue as `fix:`, so it cuts a release.

## 4) Repo Paths And Commands

- Use `scripts/dev/` for development tooling.
- Use `scripts/ops/` for repository checks and release-support automation.
- Use `scripts/dist/` for shell assets bundled with the npm package and exposed through `package.json`
  bin/files entries.
- Use `scripts/` as the home for repo-owned automation; do not refer to the old `dev_scripts/` layout.

## Docs Must Not Drift

- MUST update `README.md` and `CONTRIBUTING.md` in the same PR as any change to inputs, outputs, behaviour,
  scripts, workflows, triggers, branch rules or the release flow.
- MUST run `npm run check:docs` before pushing; it covers only scripts, links, inputs, outputs and CI
  triggers, so reread the affected prose yourself.

## 5) ts-apt Boundary

- ts-apt owns APT and dpkg logic; its local clone is `../ts-apt`.
- MUST make changes in `../ts-apt` when they run `apt`, `apt-get`, `apt-cache`, `apt-fast`, `dpkg`, or
  `dpkg-query`.
- MUST make changes in `../ts-apt` when they parse APT or dpkg output or change `PackageName` behavior.
- NEVER call APT or dpkg binaries from `src/`; add a `PackageManager` method in ts-apt and call it.
- This repo owns cache keys, manifests, archives, action inputs, and action outputs.
- Follow `../ts-apt/AGENTS.md` when editing ts-apt.
- Add ts-apt unit tests for every new ts-apt method.
- Use `npm run dev:tsapt:link` to test against local ts-apt; run `npm run dev:tsapt:unlink` when finished.
- `package.json` pins ts-apt to an exact npm version (e.g. `1.1.1`, never a range); local ts-apt changes are
  not visible to CI.
- MUST release the ts-apt change to npm first, then bump the ts-apt version pin in the same change that uses
  it.
- A full commit SHA pin (`git+https://...#<sha>`) is allowed only for a pushed but unreleased ts-apt change;
  replace it with the npm version once released.
- NEVER push action code that depends on an unpushed ts-apt change.
- `npm run check:deps-pin` enforces the pin; it runs in CI and in the husky `.husky/pre-push` hook installed
  by `npm install`.
- NEVER bypass the pre-push hook with `--no-verify`; unlink ts-apt instead.

## 6) Owned Dependency Chain

- MUST read [docs/agents/dependency-chain.md](docs/agents/dependency-chain.md) before a dependency bump
  (`ts-apt` included), a breaking change, a major release, or a Node, `@actions/core` or `winston` upgrade.
- MUST release the upstream change first, then bump the downstream pin in the change that uses it.
- NEVER bump `winston-host-adapters` to a newer `npm-publish-strict` until that action supports workspace
  packages again; a newer one ignores `dry-run: true` and releases for real.

## Quick Commands

```bash
npx eslint src test scripts --ext .ts,.mts
npx tsc -p tsconfig.json --noEmit
npx tsc -p tsconfig.scripts.json --noEmit
npx vitest run
npm run check:pr -- --base-ref staging-2 --head-ref feature/example
```
