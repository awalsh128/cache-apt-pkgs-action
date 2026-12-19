import { describe, expect, it } from "vitest";

import { parseEmptyPackagesBehavior, parseSkipSteps, SKIPPABLE_STEPS } from "../src/inputs.js";

describe("parseSkipSteps", () => {
  it.each([
    ["empty", "", []],
    ["only separators", " ,\n", []],
    ["one name", "ldconfig", ["ldconfig"]],
    ["mixed separators", "ldconfig, \n alternatives\n", ["alternatives", "ldconfig"]],
    ["a repeated name", "ldconfig ldconfig", ["ldconfig"]],
    ["all", "all", SKIPPABLE_STEPS],
    ["all and a name", "all,ldconfig", SKIPPABLE_STEPS],
  ])("%s returns the steps to skip", (_case, value, expected) => {
    const steps = parseSkipSteps(value);

    expect(steps).toEqual(expected);
  });

  it("unknown names throws an error with them and every valid name", () => {
    expect(() => parseSkipSteps("ldconfig typo all other")).toThrow(
      "unknown names: typo, other. Valid names are: all, alternatives, ldconfig, glib-compile-schemas, gdk-pixbuf-query-loaders, gio-querymodules, tex, binfmt.",
    );
  });
});

describe("parseEmptyPackagesBehavior", () => {
  it.each(["error", "warn", "ignore"])("%s returns it", (value) => {
    const behavior = parseEmptyPackagesBehavior(value);

    expect(behavior).toBe(value);
  });

  it("empty returns error", () => {
    const behavior = parseEmptyPackagesBehavior("");

    expect(behavior).toBe("error");
  });

  it.each(["fail", "Error", " warn"])("%j throws an error with it and every valid value", (value) => {
    expect(() => parseEmptyPackagesBehavior(value)).toThrow(
      `empty_packages_behavior value '${value}' must be one of: error, warn, ignore.`,
    );
  });
});
