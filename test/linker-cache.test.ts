import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { findLinkerCacheRebuildReason } from "../src/linker-cache.js";

const LISTED_DIR = "/opt/listed/lib";
const SYSTEM_DIR = "/usr/lib/x86_64-linux-gnu";

describe("findLinkerCacheRebuildReason", () => {
  let configRoot: string;
  let configPath: string;

  beforeEach(() => {
    configRoot = fs.mkdtempSync(path.join(os.tmpdir(), "linker-cache-test-"));
    configPath = path.join(configRoot, "ld.so.conf");
    // Same layout as Debian: the main file only includes the directory's files.
    fs.mkdirSync(path.join(configRoot, "ld.so.conf.d"));
    fs.writeFileSync(configPath, `include ${configRoot}/ld.so.conf.d/*.conf\n`);
    writeIncludedConfig(`# Multiarch support\n${SYSTEM_DIR}\n${LISTED_DIR}/ # trailing comment\n`);
  });

  afterEach(() => {
    fs.rmSync(configRoot, { recursive: true, force: true });
  });

  function writeIncludedConfig(content: string): void {
    fs.writeFileSync(path.join(configRoot, "ld.so.conf.d", "test.conf"), content);
  }

  it.each([
    ["no files", []],
    ["no libraries", ["/usr/bin/app", `${LISTED_DIR}/README`, `${LISTED_DIR}/app.so.conf`]],
    ["a library in a listed system directory", [`${SYSTEM_DIR}/libfoo.so.1`]],
    ["a library in /usr/lib", ["/usr/lib/libfoo.so"]],
    ["a library in an unlisted directory", ["/usr/lib/app/plugin.so"]],
    ["a library below a listed directory", [`${LISTED_DIR}/plugins/plugin.so`]],
  ])("%s returns undefined", async (_case, restoredPaths) => {
    const reason = await findLinkerCacheRebuildReason(restoredPaths, configPath, "x64");

    expect(reason).toBeUndefined();
  });

  it.each([
    ["linker config file", "/etc/ld.so.conf"],
    ["included linker config file", "/etc/ld.so.conf.d/foo.conf"],
    ["unversioned library in a listed directory", `${LISTED_DIR}/libfoo.so`],
    ["versioned library in a listed directory", `${LISTED_DIR}/libfoo.so.1.2.3`],
  ])("%s returns a reason naming it", async (_case, restoredPath) => {
    const reason = await findLinkerCacheRebuildReason(["/usr/bin/app", restoredPath], configPath, "x64");

    expect(reason).toContain(restoredPath);
    expect(reason).not.toContain("more");
  });

  it("several libraries in a listed directory returns the first and the count of the others", async () => {
    const libraries = ["liba.so", "libb.so", "libc.so"].map((name) => `${LISTED_DIR}/${name}`);

    const reason = await findLinkerCacheRebuildReason(libraries, configPath, "x64");

    expect(reason).toContain(`${libraries[0]} and 2 more`);
  });

  it.each([
    ["arm64", undefined],
    ["x64", expect.stringContaining("libfoo.so.1")],
  ] as const)(
    "library in the arm64 multiarch directory on %s follows the runner's system directories",
    async (arch, expected) => {
      const arm64Dir = "/usr/lib/aarch64-linux-gnu";
      writeIncludedConfig(arm64Dir);

      const reason = await findLinkerCacheRebuildReason([`${arm64Dir}/libfoo.so.1`], configPath, arch);

      expect(reason).toEqual(expected);
    },
  );

  it("relative include that includes its parent returns the reason without looping", async () => {
    fs.writeFileSync(configPath, "include ld.so.conf.d/*.conf\n");
    writeIncludedConfig(`include ../ld.so.conf\n${LISTED_DIR}\n`);

    const reason = await findLinkerCacheRebuildReason([`${LISTED_DIR}/libfoo.so`], configPath, "x64");

    expect(reason).toContain("libfoo.so");
  });

  it("unreadable config returns that as the reason", async () => {
    fs.rmSync(configPath);

    const reason = await findLinkerCacheRebuildReason([`${LISTED_DIR}/libfoo.so`], configPath, "x64");

    expect(reason).toContain("could not be read");
  });
});
