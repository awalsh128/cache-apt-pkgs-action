import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { validateModifiedActionRefs } from "../../scripts/ops/pr_checks.mts";

const BASE_REF = "staging-2";
const FORK_ONLY_BRANCH = "patch-1";
const WORKFLOW = ".github/workflows/new.yml";
const PINNED_USE = "example/action@0123456789abcdef0123456789abcdef01234567";
const UNPINNED_USE = "example/action@v1";
const IDENTITY = {
  GIT_AUTHOR_NAME: "test",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "test",
  GIT_COMMITTER_EMAIL: "test@example.com",
};

describe("validateModifiedActionRefs", () => {
  let root: string;
  let origin: string;
  let checkout: string;

  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, {
      cwd,
      env: { ...process.env, ...IDENTITY },
      encoding: "utf8",
      stdio: "pipe",
    }).trim();

  /** Adds a fork's pull request the way GitHub stores it: under refs/pull, on no branch. */
  const forkPullRequest = (use: string): string => {
    git(origin, "checkout", "-q", "--detach", BASE_REF);
    fs.mkdirSync(path.dirname(path.join(origin, WORKFLOW)), { recursive: true });
    fs.writeFileSync(path.join(origin, WORKFLOW), `steps:\n  - name: Example\n    uses: ${use}\n`);
    git(origin, "add", WORKFLOW);
    git(origin, "commit", "-q", "-m", "ci: add workflow");
    git(origin, "update-ref", "refs/pull/1/head", "HEAD");
    const headSha = git(origin, "rev-parse", "HEAD");
    git(origin, "checkout", "-q", BASE_REF);
    return headSha;
  };

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "pr-checks-"));
    origin = path.join(root, "origin");
    checkout = path.join(root, "checkout");
    git(root, "init", "-q", "-b", BASE_REF, origin);
    git(origin, "commit", "-q", "--allow-empty", "-m", "feat: first");
    git(root, "clone", "-q", origin, checkout);
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("validateModifiedActionRefs fork head SHA with a pinned action returns no problems", () => {
    const headSha = forkPullRequest(PINNED_USE);

    const problems = validateModifiedActionRefs(
      { baseRef: BASE_REF, headRef: FORK_ONLY_BRANCH, headSha },
      checkout
    );

    expect(problems).toEqual([]);
  });

  it.each([
    ["only in the fork", FORK_ONLY_BRANCH],
    ["with the name of our base branch", BASE_REF],
  ])(
    "validateModifiedActionRefs fork branch %s with an unpinned action returns a pin problem",
    (_case, headRef) => {
      const headSha = forkPullRequest(UNPINNED_USE);

      const problems = validateModifiedActionRefs({ baseRef: BASE_REF, headRef, headSha }, checkout);

      expect(problems).toEqual([expect.stringContaining(`'${UNPINNED_USE}' must use a full 40-character`)]);
    }
  );

  it("validateModifiedActionRefs no head SHA reads the head branch from origin", () => {
    const headSha = forkPullRequest(UNPINNED_USE);
    git(origin, "branch", "feature", headSha);

    const problems = validateModifiedActionRefs(
      { baseRef: BASE_REF, headRef: "feature", headSha: "" },
      checkout
    );

    expect(problems).toEqual([expect.stringContaining("must use a full 40-character")]);
  });
});
