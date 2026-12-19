import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { findDocDrift } from "../../scripts/ops/check_doc_drift.mts";

const MATCHING_REPO = {
  "package.json": JSON.stringify({ scripts: { lint: "eslint" } }),
  "action.yml": "inputs:\n  packages: {}\noutputs:\n  cache-hit: {}\n",
  ".github/workflows/ci.yml": "on:\n  push:\n  pull_request:\n",
  "AGENTS.md": "Run `npm run lint`.\n",
  "CONTRIBUTING.md": "- Triggers: `push` and `pull_request`.\n[ci](.github/workflows/ci.yml)\n",
  "README.md": "\n### Inputs\n\n| `packages` |\n\n### Outputs\n\n| `cache-hit` |\n",
};

function repoWith(overrides: Partial<typeof MATCHING_REPO>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "check-doc-drift-"));
  for (const [file, content] of Object.entries({ ...MATCHING_REPO, ...overrides })) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), content);
  }

  return root;
}

describe("findDocDrift", () => {
  it("returns nothing when the docs match the repo", () => {
    const root = repoWith({});

    const drift = findDocDrift(root);

    expect(drift).toEqual([]);
  });

  it("reads every event when the triggers bullet wraps", () => {
    const root = repoWith({
      "CONTRIBUTING.md": "- Triggers: `push` and\n  `pull_request`.\n",
    });

    const drift = findDocDrift(root);

    expect(drift).toEqual([]);
  });

  it.each([
    { name: "an unknown npm script", overrides: { "AGENTS.md": "`npm run gone`" }, expected: '"gone"' },
    {
      name: "a broken relative link",
      overrides: { "AGENTS.md": "[x](docs/gone.md)" },
      expected: "docs/gone.md",
    },
    {
      name: "an undocumented input",
      overrides: { "action.yml": "inputs:\n  packages: {}\n  debug: {}\noutputs:\n  cache-hit: {}\n" },
      expected: "README.md Inputs",
    },
    {
      name: "an undocumented output",
      overrides: { "action.yml": "inputs:\n  packages: {}\noutputs: {}\n" },
      expected: "README.md Outputs",
    },
    {
      name: "an unlisted CI trigger",
      overrides: { ".github/workflows/ci.yml": "on:\n  push:\n  pull_request:\n  schedule:\n" },
      expected: "CONTRIBUTING.md Triggers",
    },
  ])("reports $name", ({ overrides, expected }) => {
    const root = repoWith(overrides);

    const drift = findDocDrift(root);

    expect(drift).toEqual([expect.stringContaining(expected)]);
  });
});
