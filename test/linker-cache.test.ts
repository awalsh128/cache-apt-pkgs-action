import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CommandRunner } from "ts-apt";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import winston from "winston";

import { LinkerCache } from "../src/linker-cache.js";

const LISTED_DIR = "/opt/listed/lib";
const SYSTEM_DIR = "/usr/lib/x86_64-linux-gnu";
/** Name of {@link SYSTEM_DIR} through the merged-/usr link, which is how `ldconfig -p` prints it. */
const SYSTEM_DIR_ALIAS = "/lib/x86_64-linux-gnu";
const CONFIG_FILE = "/etc/ld.so.conf.d/test.conf";

describe("LinkerCache", () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "linker-cache-test-"));
    fs.mkdirSync(path.join(root, SYSTEM_DIR), { recursive: true });
    fs.symlinkSync("usr/lib", path.join(root, "lib"));
    // Same layout as Debian: the main file only includes the directory's files.
    writeFile("/etc/ld.so.conf", "include /etc/ld.so.conf.d/*.conf\n");
    writeFile(CONFIG_FILE, `# Multiarch support\n${SYSTEM_DIR}\n${LISTED_DIR}/ # trailing comment\n`);
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function writeFile(filePath: string, content = ""): void {
    fs.mkdirSync(path.join(root, path.dirname(filePath)), { recursive: true });
    fs.writeFileSync(path.join(root, filePath), content);
  }

  function writeLink(linkPath: string, target: string): void {
    fs.symlinkSync(target, path.join(root, linkPath));
  }

  /** Runs the check against a linker cache with the given `[library name, path]` entries. */
  function findReason(
    restoredPaths: string[],
    cached: [name: string, path: string][] = [],
    arch: NodeJS.Architecture = "x64",
  ) {
    const lines = cached.map(([name, libraryPath]) => `\t${name} (libc6,x86-64) => ${libraryPath}`);
    const stdout = [`${lines.length} libs found in cache \`/etc/ld.so.cache'`, ...lines, ""].join("\n");
    const commandRunner: CommandRunner = {
      run: async () => ({ cmdLine: "", stdout, stderr: "", exitCode: 0 }),
    };
    const linkerCache = new LinkerCache(commandRunner, winston.createLogger({ silent: true }), root, arch);
    return linkerCache.findRebuildReason(restoredPaths);
  }

  it.each([
    ["no files", []],
    ["no libraries", ["/usr/bin/app", `${LISTED_DIR}/README`, `${LISTED_DIR}/app.so.conf`]],
    ["a library in a listed system directory", [`${SYSTEM_DIR}/libfoo.so.1`]],
    ["a library in /usr/lib", ["/usr/lib/libfoo.so"]],
    ["a library in an unlisted directory", ["/usr/lib/app/plugin.so"]],
    ["a library below a listed directory", [`${LISTED_DIR}/plugins/plugin.so`]],
  ])("%s returns undefined", async (_case, restoredPaths) => {
    const reason = await findReason(restoredPaths);

    expect(reason).toBeUndefined();
  });

  it.each([
    ["linker config file", "/etc/ld.so.conf"],
    ["included linker config file", "/etc/ld.so.conf.d/foo.conf"],
    ["unversioned library in a listed directory", `${LISTED_DIR}/libfoo.so`],
    ["versioned library in a listed directory", `${LISTED_DIR}/libfoo.so.1.2.3`],
  ])("%s returns a reason naming it", async (_case, restoredPath) => {
    // Manifest paths have no leading slash.
    const reason = await findReason(["usr/bin/app", restoredPath.slice(1)]);

    expect(reason).toContain(restoredPath);
    expect(reason).not.toContain("more");
  });

  it("several libraries in a listed directory returns the first and the count of the others", async () => {
    const libraries = ["liba.so", "libb.so", "libc.so"].map((name) => `${LISTED_DIR}/${name}`);

    const reason = await findReason(libraries);

    expect(reason).toContain(`${libraries[0]} and 2 more`);
  });

  it.each([
    ["arm64", undefined],
    ["x64", expect.stringContaining("libfoo.so.1")],
  ] as const)(
    "library in the arm64 multiarch directory on %s follows the runner's system directories",
    async (arch, expected) => {
      const arm64Dir = "/usr/lib/aarch64-linux-gnu";
      writeFile(CONFIG_FILE, arm64Dir);

      const reason = await findReason([`${arm64Dir}/libfoo.so.1`], [], arch);

      expect(reason).toEqual(expected);
    },
  );

  it("relative include that includes its parent returns the reason without looping", async () => {
    writeFile("/etc/ld.so.conf", "include ld.so.conf.d/*.conf\n");
    writeFile(CONFIG_FILE, `include ../ld.so.conf\n${LISTED_DIR}\n`);

    const reason = await findReason([`${LISTED_DIR}/libfoo.so`]);

    expect(reason).toContain("libfoo.so");
  });

  describe("short-name link", () => {
    const LIBRARY = `${SYSTEM_DIR}/libfoo.so.1.2.3`;

    beforeEach(() => writeFile(LIBRARY));

    it("library without a restored link returns a reason naming it", async () => {
      const reason = await findReason([LIBRARY]);

      expect(reason).toContain(LIBRARY);
    });

    it.each([
      ["direct link", "libfoo.so.1.2.3"],
      ["link through the merged-/usr name", `../../../lib/x86_64-linux-gnu/libfoo.so.1.2.3`],
    ])("library with a restored %s returns undefined", async (_case, target) => {
      const link = `${SYSTEM_DIR}/libfoo.so.1`;
      writeLink(link, target);

      const reason = await findReason([LIBRARY, link]);

      expect(reason).toBeUndefined();
    });

    it("library with only the unversioned development link returns a reason naming it", async () => {
      const link = `${SYSTEM_DIR}/libfoo.so`;
      writeLink(link, "libfoo.so.1.2.3");

      const reason = await findReason([LIBRARY, link]);

      expect(reason).toContain(LIBRARY);
    });

    it("library with only a major version returns undefined", async () => {
      const library = `${SYSTEM_DIR}/libbar.so.1`;
      writeFile(library);

      const reason = await findReason([library]);

      expect(reason).toBeUndefined();
    });
  });

  describe("library name already in the linker cache", () => {
    const NAME = "libfoo.so.1";
    const LIBRARY = `${SYSTEM_DIR}/${NAME}`;

    it("listed at another path only returns a reason naming the restored library", async () => {
      const reason = await findReason([LIBRARY], [[NAME, `/usr/local/lib/${NAME}`]]);

      expect(reason).toContain(LIBRARY);
    });

    it.each([
      ["at the same path", [[NAME, LIBRARY]]],
      ["at the same path through the merged-/usr link", [[NAME, `${SYSTEM_DIR_ALIAS}/${NAME}`]]],
      [
        "at the same path and for another architecture",
        [
          [NAME, `/lib32/${NAME}`],
          [NAME, LIBRARY],
        ],
      ],
      ["under another name", [["libother.so.1", "/usr/local/lib/libother.so.1"]]],
    ] as [string, [string, string][]][])("listed %s returns undefined", async (_case, cached) => {
      const reason = await findReason([LIBRARY], cached);

      expect(reason).toBeUndefined();
    });

    it("listed for a library no rebuild would index returns undefined", async () => {
      const reason = await findReason([`/opt/app/${NAME}`], [[NAME, LIBRARY]]);

      expect(reason).toBeUndefined();
    });
  });

  it("unreadable config returns that as the reason", async () => {
    fs.rmSync(path.join(root, "etc/ld.so.conf"));

    const reason = await findReason([`${SYSTEM_DIR}/libfoo.so.1`]);

    expect(reason).toContain("could not be checked");
  });

  it("linker cache query fails returns that as the reason", async () => {
    const commandRunner: CommandRunner = { run: () => Promise.reject(new Error("ldconfig not found")) };
    const linkerCache = new LinkerCache(commandRunner, winston.createLogger({ silent: true }), root, "x64");

    const reason = await linkerCache.findRebuildReason([`${SYSTEM_DIR}/libfoo.so.1`]);

    expect(reason).toContain("could not be checked (ldconfig not found)");
  });

  describe("updateAfterRestore", () => {
    /** A restored library the loader only finds through the linker cache, so it needs a rebuild. */
    const CACHE_ONLY_LIBRARY = `${LISTED_DIR}/libfoo.so`;
    /** A restored file that is no library, so it needs no rebuild. */
    const PROGRAM = "/usr/bin/app";
    const REBUILD_COMMAND = ["sudo", ["ldconfig"]];

    /** Linker cache whose commands and log lines the test can read back. */
    function createLinkerCache() {
      const run = vi.fn<CommandRunner["run"]>(async () => ({
        cmdLine: "",
        stdout: "",
        stderr: "",
        exitCode: 0,
      }));
      const logger = winston.createLogger({ silent: true });
      const infoSpy = vi.spyOn(logger, "info");
      return { linkerCache: new LinkerCache({ run }, logger, root, "x64"), run, infoSpy };
    }

    it("rebuild needed runs ldconfig and logs the reason and duration as a notice", async () => {
      const { linkerCache, run, infoSpy } = createLinkerCache();

      await linkerCache.updateAfterRestore([CACHE_ONLY_LIBRARY], false);

      expect(run).toHaveBeenCalledWith(...REBUILD_COMMAND);
      expect(infoSpy).toHaveBeenCalledWith(
        expect.stringMatching(
          new RegExp(
            `^Rebuilding the shared library cache \\(ldconfig\\) added \\d+\\.\\ds to this restore, ` +
              `because the loader only finds ${CACHE_ONLY_LIBRARY} through it\\.$`,
          ),
        ),
        { notice: true },
      );
    });

    it.each([false, true])(
      "rebuild not needed with skip %s does not run ldconfig and logs it without a notice",
      async (skip) => {
        const { linkerCache, run, infoSpy } = createLinkerCache();

        await linkerCache.updateAfterRestore([PROGRAM], skip);

        expect(run).not.toHaveBeenCalled();
        expect(infoSpy.mock.calls).toEqual([
          ["Skipped ldconfig to save time: no restored library needs the shared library cache rebuilt."],
        ]);
      },
    );

    it("rebuild needed but skipped does not run ldconfig and logs the reason as a notice", async () => {
      const { linkerCache, run, infoSpy } = createLinkerCache();

      await linkerCache.updateAfterRestore([CACHE_ONLY_LIBRARY], true);

      expect(run).not.toHaveBeenCalled();
      expect(infoSpy).toHaveBeenCalledWith(
        "Skipped ldconfig because of unsafe_skip, but the shared library cache needs a rebuild: " +
          `the loader only finds ${CACHE_ONLY_LIBRARY} through it. ` +
          "Programs may fail to load a restored library.",
        { notice: true },
      );
    });

    it("ldconfig fails throws its error", async () => {
      const { linkerCache, run } = createLinkerCache();
      run.mockRejectedValue(new Error("sudo: a password is required"));

      await expect(linkerCache.updateAfterRestore([CACHE_ONLY_LIBRARY], false)).rejects.toThrow(
        "sudo: a password is required",
      );
    });
  });
});
