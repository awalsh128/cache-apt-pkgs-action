import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import YAML from "yaml";

const workflow = YAML.parseDocument(fs.readFileSync(".github/workflows/ci.yml", "utf8"));
const actrc = fs.readFileSync(".actrc", "utf8");

// Exercise the real dispatch from outside the checkout without starting Docker.
function runPreset(preset: string): string[] {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), "act ci "));
  try {
    fs.writeFileSync(path.join(bin, "docker"), '#!/bin/sh\n[ "$1" = build ]\n', { mode: 0o755 });
    fs.writeFileSync(
      path.join(bin, "act"),
      '#!/bin/sh\n[ -f .actrc ] && [ "$1" = push ] && [ "$2" = --job ] || exit 1\necho "$3" >> "$JOBS"\n',
      { mode: 0o755 }
    );
    const jobs = path.join(bin, "jobs");
    const script = path.join(bin, "act_ci.sh");
    fs.symlinkSync(path.resolve("scripts/dev/act_ci.sh"), script);

    execFileSync("bash", [script, preset], {
      cwd: bin,
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, JOBS: jobs },
    });

    return fs.readFileSync(jobs, "utf8").trim().split("\n");
  } finally {
    fs.rmSync(bin, { recursive: true, force: true });
  }
}

describe.skipIf(process.platform !== "linux")("act_ci.sh", () => {
  // Regression: the integration preset kept four regression_84 jobs after CI removed them.
  it.each(["quick", "integration"])("%s runs jobs defined in ci.yml on the local image", (preset) => {
    const jobs = runPreset(preset);

    expect(workflow.errors).toEqual([]);
    expect(jobs.filter((job) => !workflow.hasIn(["jobs", job]))).toEqual([]);
    for (const job of jobs) {
      const runner = workflow.getIn(["jobs", job, "runs-on"]);
      expect(actrc.split("\n"), job).toContain(`-P ${runner}=cache-apt-pkgs-action-ci:local`);
    }
  });
});
