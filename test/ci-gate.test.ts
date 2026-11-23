import { describe, expect, it } from "vitest";
import { findJobsMissingFromGate } from "../scripts/ops/opslib.mts";

const GATE = "gate";

const workflowOf = (gateNeeds: string): string => `
jobs:
  build:
    runs-on: ubuntu-24.04
  test:
    runs-on: ubuntu-24.04
  ${GATE}:
    needs: ${gateNeeds}
    runs-on: ubuntu-24.04
`;

describe("findJobsMissingFromGate", () => {
  it("findJobsMissingFromGate gate lists every job returns empty", () => {
    expect(findJobsMissingFromGate(workflowOf("[build, test]"), GATE)).toEqual([]);
  });

  it("findJobsMissingFromGate gate omits a job returns that job", () => {
    expect(findJobsMissingFromGate(workflowOf("[build]"), GATE)).toEqual(["test"]);
  });

  it("findJobsMissingFromGate gate needs is a single string returns the other jobs", () => {
    expect(findJobsMissingFromGate(workflowOf("build"), GATE)).toEqual(["test"]);
  });

  it("findJobsMissingFromGate gate has no needs returns every other job", () => {
    const yaml = `jobs:\n  build: {}\n  ${GATE}: {}\n`;
    expect(findJobsMissingFromGate(yaml, GATE)).toEqual(["build"]);
  });

  it("findJobsMissingFromGate gate job absent throws", () => {
    expect(() => findJobsMissingFromGate("jobs:\n  build: {}\n", GATE)).toThrow(/'gate' was not found/);
  });
});
