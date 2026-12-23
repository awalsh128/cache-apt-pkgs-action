# Agent instructions

A TypeScript GitHub Action that caches APT packages between workflow runs. These rules are the ones specific
to this repo. General conventions live in the skills below; where one disagrees with this file, this file
wins.

## Skills

Invoke the skill before the work it covers. They come from the
[awalsh128/skills](https://github.com/awalsh128/skills) plugin; without the plugin, read the skill's
`SKILL.md` there.

| Before you                                            | Invoke                                                      |
| ----------------------------------------------------- | ----------------------------------------------------------- |
| Write, change or review code                          | `awalsh128:code-design`, plus `awalsh128:typescript`        |
| Change `src/`, `action.yml`, an input or an output    | `awalsh128:github-ts-action`                                |
| Write or change tests                                 | `awalsh128:unit-tests`                                      |
| Change anything under `.github/`                      | `awalsh128:github-cicd`                                     |
| Change editor, Prettier, EditorConfig or husky config | `awalsh128:project-setup`                                   |
| Edit `README.md`                                      | `awalsh128:create-readme`                                   |
| Fix an `npm audit` finding                            | `awalsh128:npm-audit`                                       |
| Title or merge a pull request                         | `awalsh128:check-pr-release-type`, then `awalsh128:land-pr` |

Bash scripts here don't use bash-commons: keep them `shellcheck`-clean with `set -euo pipefail`.

## Branches

- Branch from an up-to-date `origin/staging-2`, and target `staging-2` with every pull request.
- In a linked worktree, stay on the branch it has checked out. In the main checkout, start on `staging-2`.
- NEVER commit to `staging-2` or `main-2` directly.
- `master` is v1 and frozen. ASK FIRST before any change to it, and only for a security or critical bug fix
  the user calls a v1 update.

## Releases

[CONTRIBUTING.md](CONTRIBUTING.md#branches-and-release-flow) describes the flow. What catches agents out:

- A `feat:` or `fix:` title starts a release candidate as soon as it merges and passes CI.
- ASK FIRST before running `promote.yml` or `release.yml`; they publish.
- NEVER move, delete or recreate an exact `v2.*` tag. `release.yml` moves `v2`, and nothing else does.
- Releases never commit to a branch. `dist/` is gitignored and exists only on the tagged commit.
- Add one `Fixes #N` line to the pull request body for every issue the change resolves, secondary ones
  included. See [Linking Issues](CONTRIBUTING.md#linking-issues) for partial fixes.
- Title a dependency update that fixes a user issue `fix:`, or it won't be released.

## ts-apt boundary

ts-apt owns every APT and dpkg call. This repo owns cache keys, manifests, archives, inputs and outputs.

- NEVER call an APT or dpkg binary from `src/`. The same goes for parsing their output or changing how
  `PackageName` behaves: add a tested `PackageManager` method in ts-apt and call it.
- ts-apt is a sibling clone, `../ts-apt` from the main checkout. Follow its own `AGENTS.md` when you edit it.
- Test against a local ts-apt with `npm run dev:tsapt:link`, then run `npm run dev:tsapt:unlink`. In a linked
  worktree `../ts-apt` doesn't resolve, so run `npm link <path to ts-apt> --no-save` instead.
- Release the ts-apt change to npm first, then bump the exact version in `package.json` in the change that
  uses it. For a pushed but unreleased ts-apt change, a full commit SHA pin is allowed until the release.
- `npm run check:deps-pin` enforces this in CI and on push. When it blocks a push, unlink ts-apt; NEVER use
  `--no-verify`.

Read [docs/agents/dependency-chain.md](docs/agents/dependency-chain.md) before a dependency bump (`ts-apt`
included), a breaking change, a major release, or a Node, `@actions/core` or `winston` upgrade.

## Restores

- A restore extracts files, so dpkg triggers never run, and `preinst` and `postinst` scripts run only with
  `execute_install_scripts`. What they would have done has to be a restore step. To add one, follow
  [Adding A Restore Trigger](CONTRIBUTING.md#adding-a-restore-trigger).
- Each step runs only when the restored files need it, and `unsafe_skip` can turn it off.
- Caches saved by earlier releases must still restore. A new manifest field is optional when read.
- Changing `FORCE_UPDATE_INCREMENT` or the shape of `CacheKey` makes every user's cache miss once. ASK FIRST.

## Documentation

- Update `README.md` and `CONTRIBUTING.md` in the same pull request as a change to inputs, outputs, behaviour,
  scripts, workflows, branch rules or the release flow.
- `npm run check:docs` covers only script names, links, the input and output tables and the CI triggers.
  Reread the affected prose yourself.

## Commands

Run `npm ci` once in a new clone or worktree.

```bash
npx vitest run test/cache.test.ts   # One test file; use this while working
npm run lint
npm run format:check
npm run typecheck
npm run check:docs
npm test                            # Everything under test/, with coverage
npm run build                       # Writes dist/action/index.js
node --test scripts/repo-settings/gh-sync.test.mts   # Not part of npm test or CI
```

`npm run check:pr -- --base-ref staging-2 --head-ref <branch>` checks that changed workflow actions are
pinned. It compares branches on the remote, so push first.
