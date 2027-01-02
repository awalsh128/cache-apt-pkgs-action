# Contributing

This document contains maintainer-oriented notes that are intentionally separated from the user-facing README.

## Development Environment

Run `npm ci` after cloning; it installs the husky hooks through the `prepare` script. The pre-commit hook
formats and lints the staged files and checks that `package-lock.json` matches `package.json`; the pre-push
hook runs `npm run check:deps-pin`. The Node.js version is pinned in [.node_ver](.node_ver) (used by the
workflows through `node-version-file`) and `engines` in [package.json](package.json). Shared VS Code settings
and recommended extensions are committed in [.vscode](.vscode) (`npm run check:configs` validates them).
[.editorconfig](.editorconfig) sets the 110-column line width that Prettier and the editor share; the other
Prettier options are under `prettier` in [package.json](package.json). There is no devcontainer.

To authenticate with GitHub (and set up git to use those credentials) run `npm run gh:auth`.

Run the local checks before pushing; CI runs the same ones:

```sh
npm run lint
npm run format:check
npm run typecheck
npm run check:docs
npm test
npm run build
```

`npm test` runs what is under `test/`. The `gh-sync.mts` tests run separately, with
`node --test scripts/repo-settings/gh-sync.test.mts`; CI doesn't run them.

## Workflow Concerns

### Quality and Security

Primary CI is defined in [.github/workflows/ci.yml](.github/workflows/ci.yml).

- Triggers: `push` to `staging-2` and `main-2`, `pull_request`, nightly `schedule`, `workflow_dispatch`, and
  `repository_dispatch`.
- This workflow is the merge gate for PRs; it does not publish releases.
- Job groups by concern:
  - Setup and build artifact reuse via [.github/actions/setup/action.yml](.github/actions/setup/action.yml).
  - Static quality gates: lint and typecheck.
  - Test quality gates: test suite and type coverage threshold.
  - Security gates: CodeQL analysis and dependency audit (`npm audit --audit-level=high --omit=dev`).
  - Coverage: Codecov upload from `coverage/lcov.info`.

### Branches and Release Flow

`master` holds v1, which takes only maintenance changes through its own pull requests; v2 branches are never
merged into it. v2 uses two protected branches (rulesets in [.github/rulesets](.github/rulesets)):

- `staging-2`: pull requests target it. Squash merge only, with a Conventional Commit title. Requires the
  `ci-passed` and `check-branch` status checks; [ci-status.yml](.github/workflows/ci-status.yml) posts
  `ci-passed` from the result of the whole CI run.
- `main-2`: nobody pushes to it. Only the Octo STS app (via `promote.yml`) fast-forwards it, so it is always
  an ancestor of `staging-2`.

Flow:

1. Open a PR to `staging-2`. [pr.yml](.github/workflows/pr.yml) and
   [scripts/ops/pr_checks.mts](scripts/ops/pr_checks.mts) enforce branch policy and action pinning. Pull
   requests from forks run the same checks on their own head commit, with a read-only token.
2. After the squash merge, [ci.yml](.github/workflows/ci.yml) runs on `staging-2`, and again on `main-2` after
   each promotion. When CI passes, [release-candidate.yml](.github/workflows/release-candidate.yml) starts
   `release.yml`, which tags a release candidate (`vX.Y.Z-rc.N`) if the commits since the last release call
   for one (`feat`, `fix` or breaking; `docs`, `ci`, `chore` and `test` release nothing). Official versions
   only change at promotion.
3. Run [promote.yml](.github/workflows/promote.yml) (workflow dispatch on `staging-2`). It requires CI success
   for the `staging-2` head, fast-forwards `main-2`, and starts the official release.
4. `release.yml` on `main-2` computes one version from all the commits since the last release, tags `vX.Y.Z`,
   creates the GitHub Release, and attests the bundle. It then moves the floating `v2` tag to that release
   (stable releases only, never a candidate). `v2` is the only mutable tag: the rulesets in
   [.github/rulesets](.github/rulesets) make every exact `v2.*` tag immutable, and only the release app can
   create or move `v2`.
5. To start a candidate yourself, run [release.yml](.github/workflows/release.yml) by hand on `staging-2`
   (`dry-run` previews without tagging).

Releases never commit to a branch. `dist/` is gitignored, so semantic-release tags a detached commit (released
source plus built `dist/`, see [release.config.ts](release.config.ts)). That commit is what
`uses: awalsh128/cache-apt-pkgs-action@v2.1.0` runs.

No secrets are stored. Tags and the `main-2` update use Octo STS tokens issued under
[.github/chainguard](.github/chainguard). Use `scripts/dev/setup_github_release.sh -n` to preview the one-time
GitHub setup (branches, `release` environment, rulesets).

The first release from `main-2` must include a breaking change (`feat!:` title or a `BREAKING CHANGE:`
footer). Otherwise semantic-release computes `v1.5.4` from the last reachable v1 tag, which already exists on
`master`.

## Conventional Commits

semantic-release determines version bump level from commit messages.

Examples:

```bash
git commit -m "fix(parser): handle empty package output"
git commit -m "feat(manager): add availability check"
git commit -m "feat!: remove deprecated API"
```

### Linking Issues

Only closing-keyword links make semantic-release comment on an issue and label it `released` (or
`released on @next` for a release candidate).

- Add one `Fixes #N` line to the PR body for every issue the change resolves, including secondary ones.
- `Refs #N` neither closes nor labels. If you use it for a partial fix, add the label by hand when you close
  the issue.
- `Fixes` also closes the issue as soon as the PR merges into `staging-2`. Reopen it if you want the reporter
  to confirm the fix.
- Commit a dependency update that fixes a user issue as `fix:` so it cuts a release; `build(deps):` does not.

## Repository Scripts

Repository scripts are grouped under [scripts/dev](scripts/dev), [scripts/ops](scripts/ops) and
[scripts/repo-settings](scripts/repo-settings).

- [create_testcase_logs.mts](scripts/dev/create_testcase_logs.mts): regenerates command execution logs used by
  integration/parser fixtures.
- [hotfix_pr.mts](scripts/dev/hotfix_pr.mts): automates hotfix branch creation and PR creation/update flow.
- [gh-sync.mts](scripts/repo-settings/gh-sync.mts): synchronizes repository settings, rulesets, variables, and
  tags JSON. **These are not for source control** since they leak information.

Code shared between scripts lives in [scripts/lib](scripts/lib). The TypeScript scripts import
[devopslib.mts](scripts/lib/devopslib.mts) (logging, running commands, the CLI wrapper) and
[opslib.mts](scripts/lib/opslib.mts) (action versions and refs).

The Bash scripts source shared helpers (console output, command checks, dry runs, git and gh lookups) from
[scripts/lib/scripts-common](scripts/lib/scripts-common), a vendored copy of
[scripts-common](https://github.com/awalsh128/scripts-common) pinned in its `VERSION` file. Don't edit it by
hand: run `scripts/lib/scripts-common/update.sh` (optionally `--ref <tag or commit>`) and commit the result.
To see whether an update is available without installing it, add `--check`: it exits 0 when the copy is
current and 3 when it is behind. The copy is excluded from Prettier and the VS Code ShellCheck extension.

### Run CI locally

With Docker and [act](https://github.com/nektos/act) installed, run
[`scripts/dev/act_ci.sh quick`](scripts/dev/act_ci.sh) for the quality checks or
`scripts/dev/act_ci.sh integration` for cache misses, restores, package order and alternatives links. Both
commands build the local Ubuntu 24.04 image mapped in [`.actrc`](.actrc). Keep `--bind` and `--reuse` off so
workflow checkouts stay out of your working tree.

After changing a job ID or runner label, run `npx vitest run test/ops/act-ci.test.ts` to check both presets
against the workflow without Docker or act.

## Integration Test Notes

The integration jobs in [ci.yml](.github/workflows/ci.yml) run the built bundle as the action (`uses: ./`)
with real APT packages. APT and dpkg behaviour is tested in ts-apt.

Start a new integration job with the `*checkout_actions` step and
[integration-setup](.github/actions/integration-setup/action.yml), which downloads the bundle and points apt
at archive.ubuntu.com instead of the Azure mirror.

Use a YAML anchor in ci.yml only when it makes the file shorter. Jobs that must share a cache entry, such as
an install and restore pair, alias one `with:` block so their inputs can't drift.

## Adding A Restore Trigger

A restore extracts files, so dpkg's file triggers never fire. To run one, add a row to `TRIGGERS` in
[src/triggers.ts](src/triggers.ts): its `unsafe_skip` name, the watched directories from
`/var/lib/dpkg/triggers/File`, the commands, and what breaks without it. Then add the name to the
`unsafe_skip` description in [action.yml](action.yml) and the README table, with the time it takes in CI, and
add a package that needs it to the trigger jobs in ci.yml.

## Operational Concerns

- Node.js baseline is managed in [package.json](package.json) engines.
- Keep `package-lock.json` committed and synchronized with dependency changes.
- Workflow action SHAs are kept current by Dependabot (`github-actions` ecosystem in
  [.github/dependabot.yml](.github/dependabot.yml)); review those PRs with care and validate in CI.
- Prefer full commit SHA pinning for all third-party GitHub Actions.
- Repository settings, rulesets, variables, and tags are synchronized via `scripts/repo-settings/gh-sync.mts`.
- Download writes to `.github/repo-<target>.json` and upload applies it: `npm run repo:settings:upload`,
  `repo:rulesets:upload`, `repo:vars:upload` and `repo:tags:upload`. These files are gitignored.
- Use `npm run repo:all:download` and `npm run repo:all:upload` to synchronize every GitHub metadata target in
  one pass.
- Prefer explicit status checks and branch protections over informal merge discipline.
- Keep release automation branch-based and semantic-release driven.
