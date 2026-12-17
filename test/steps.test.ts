import { describe, expect, it } from "vitest";

import { parseUnsafePerformanceSkips, SKIPPABLE_STEPS } from "../src/steps.js";

describe("parseUnsafePerformanceSkips", () => {
  it.each([
    ["empty", "", []],
    ["only separators", " ,\n", []],
    ["one name", "ldconfig", ["ldconfig"]],
    ["mixed separators", "ldconfig, \n alternatives\n", ["alternatives", "ldconfig"]],
    ["a repeated name", "ldconfig ldconfig", ["ldconfig"]],
    ["all", "all", SKIPPABLE_STEPS],
    ["all and a name", "all,ldconfig", SKIPPABLE_STEPS],
  ])("%s returns the steps to skip", (_case, value, expected) => {
    const steps = parseUnsafePerformanceSkips(value);

    expect(steps).toEqual(expected);
  });

  it("unknown names throws an error with them and every valid name", () => {
    expect(() => parseUnsafePerformanceSkips("ldconfig typo all other")).toThrow(
      "unknown names: typo, other. Valid names are: all, alternatives, ldconfig.",
    );
  });
});
