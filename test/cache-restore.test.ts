import fs from "node:fs";
import path from "node:path";
import * as ghcache from "@actions/cache";
import {
  createPackageName,
  type Alternative,
  type CommandOptions,
  type PackageManager,
  type PackageName,
} from "ts-apt";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import winston from "winston";

import { Cache, CacheKey, CACHE_DEFAULT_DIRNAME, MANIFEST_FILENAME } from "../src/cache.js";
import { findLinkerCacheRebuildReason } from "../src/linker-cache.js";
import { Manifest, ManifestEntry } from "../src/manifest.js";
import { ActionPackageNames, findInstallScript } from "../src/packages.js";
import { SKIPPABLE_STEPS } from "../src/steps.js";
import { MANIFEST_INPUTS, MANIFEST_OUTPUTS } from "./manifest-fixtures.js";

// Cache resolves its directory from os.homedir(), so point it at a temp dir.
const { HOME_DIR } = await vi.hoisted(async () => {
  const nodeFs = await import("node:fs");
  const nodeOs = await import("node:os");
  const nodePath = await import("node:path");
  return {
    HOME_DIR: nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), "cache-restore-test-")),
  };
});

vi.mock("node:os", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:os")>();
  return { ...actual, homedir: () => HOME_DIR };
});
// Restore looks for install scripts under the real "/", so stub the lookup.
vi.mock("../src/packages.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/packages.js")>();
  return { ...actual, findInstallScript: vi.fn() };
});
// The decision reads the machine's /etc/ld.so.conf, so stub it. linker-cache.test.ts covers it.
vi.mock("../src/linker-cache.js", () => ({ findLinkerCacheRebuildReason: vi.fn() }));
vi.mock("@actions/cache", () => ({
  restoreCache: vi.fn(),
  saveCache: vi.fn(),
  isFeatureAvailable: vi.fn(),
}));

const CACHE_DIR = path.join(HOME_DIR, CACHE_DEFAULT_DIRNAME);
const CACHE_ID = 42;
const REQUESTED_PACKAGE = createPackageName("app", "1.0");
// Install order from apt, deliberately not alphabetical.
const INSTALL_ORDER = [
  createPackageName("zlib1g", "1.2"),
  createPackageName("libfoo", "2.0"),
  REQUESTED_PACKAGE,
];
// Packages without files (e.g. metapackages) get no archive.
const METAPACKAGE = createPackageName("meta", "1.0");
const REBUILD_REASON = "a restored library needs it";
const KEY = new CacheKey("v1", "1", "x86_64", ActionPackageNames.fromInput(REQUESTED_PACKAGE.serialize()));

const archivePath = (packageName: PackageName) => path.join(CACHE_DIR, packageName.serialize() + ".tar");
const filesOf = (packageName: PackageName) => [`usr/lib/${packageName.name}.so`];
const entryOf = (packageName: PackageName) => new ManifestEntry(packageName, filesOf(packageName));
const MANIFEST = new Manifest(
  new Date(0),
  [...INSTALL_ORDER.map(entryOf), new ManifestEntry(METAPACKAGE, [])],
  KEY,
  MANIFEST_INPUTS,
  MANIFEST_OUTPUTS,
);

/** Manifest of the requested packages only, which caches saved before the single manifest also hold. */
const LEGACY_MAIN_MANIFEST_FILENAME = "manifest_main.json";

async function writeCache(archivedPackages = INSTALL_ORDER): Promise<void> {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  await MANIFEST.writeToFile(path.join(CACHE_DIR, MANIFEST_FILENAME));
  archivedPackages.forEach((pkg) => fs.writeFileSync(archivePath(pkg), ""));
}

async function writeLegacyCache(): Promise<void> {
  await writeCache();
  await new Manifest(
    MANIFEST.created,
    [entryOf(REQUESTED_PACKAGE)],
    KEY,
    MANIFEST_INPUTS,
    MANIFEST_OUTPUTS,
  ).writeToFile(path.join(CACHE_DIR, LEGACY_MAIN_MANIFEST_FILENAME));
}

/** Archive and install script operations observed through the command runner. */
interface TarCalls {
  created: [archive: string, files: string[]][];
  extracted: string[];
  /** Number of commands run that extracted archives. */
  extractCommands?: number;
  /** Extractions, script runs and alternatives registrations, in the order they ran. */
  events?: string[];
  /** Alternatives registered through the package manager. */
  registered?: Alternative[];
  /** Options `mkdir` ran with. */
  mkdirFlags?: string[];
  /** Directories created. */
  directories?: string[];
  /** Environment assignments each install script ran with. */
  scriptEnvs?: string[][];
}

const argValue = (args: string[], flag: string) =>
  args.find((arg) => arg.startsWith(`${flag}=`))?.slice(flag.length + 1);

/** Records sudo tar and script calls, including the file list piped to tar create. */
function recordTar(calls: TarCalls) {
  return vi.fn(async (_command: string, args: string[] = [], options: CommandOptions = {}) => {
    const archive = argValue(args, "--file") ?? "";
    if (args.includes("--create")) {
      calls.created.push([archive, String(options.input ?? "").split("\0")]);
    }
    // Extraction runs as `sh -c <script> sh <archive>...`.
    if (args[0] === "sh" && args[1] === "-c") {
      calls.extracted.push(...args.slice(4));
      calls.extractCommands = (calls.extractCommands ?? 0) + 1;
      calls.events?.push(...args.slice(4).map((archive) => `extract ${path.basename(archive)}`));
    }
    if (args[0] === "mkdir") {
      calls.mkdirFlags?.push(...args.slice(1, args.indexOf("--")));
      calls.directories?.push(...args.slice(args.indexOf("--") + 1));
      calls.events?.push("mkdir");
    }
    if (args[0] === "ldconfig") {
      calls.events?.push("ldconfig");
    }
    // Install scripts run as `env <VAR=value>... sh -x <script> <action>`.
    if (args[0] === "env") {
      const sh = args.indexOf("sh");
      calls.scriptEnvs?.push(args.slice(1, sh));
      calls.events?.push(`script ${path.basename(args[sh + 2] ?? "")} ${args[sh + 3]}`);
    }
    return { cmdLine: "", stdout: "", stderr: "", exitCode: 0 };
  });
}

/** Package manager whose alternatives registration is recorded in `calls`. */
function packageManager(calls?: TarCalls): PackageManager {
  return {
    installAlternatives: vi.fn(async (alternatives: readonly Alternative[]) => {
      calls?.registered?.push(...alternatives);
      calls?.events?.push("alternatives");
    }),
  } as never;
}

function createCache(
  calls: TarCalls = { created: [], extracted: [] },
  logger = winston.createLogger({ silent: true }),
): Cache {
  return new Cache({ run: recordTar(calls) } as never, logger, CACHE_DEFAULT_DIRNAME);
}

describe("Cache", () => {
  beforeEach(() => {
    vi.mocked(ghcache.restoreCache).mockResolvedValue(KEY.hash);
    vi.mocked(ghcache.saveCache).mockResolvedValue(CACHE_ID);
    vi.mocked(ghcache.isFeatureAvailable).mockReturnValue(true);
    vi.mocked(findInstallScript).mockResolvedValue(undefined);
    vi.mocked(findLinkerCacheRebuildReason).mockResolvedValue(REBUILD_REASON);
  });

  afterEach(() => {
    fs.rmSync(CACHE_DIR, { recursive: true, force: true });
    vi.clearAllMocks();
  });

  it("loadAndRestore cache hit extracts archives in install order", async () => {
    await writeCache();

    const calls: TarCalls = { created: [], extracted: [] };

    const manifest = await createCache(calls).loadAndRestore(KEY, false, packageManager(calls));

    expect(manifest).toBeDefined();
    expect(calls.extracted).toEqual(INSTALL_ORDER.map(archivePath));
  });

  it("loadAndRestore without install scripts extracts all archives in one command", async () => {
    await writeCache();

    const calls: TarCalls = { created: [], extracted: [] };

    await createCache(calls).loadAndRestore(KEY, false, packageManager(calls));

    expect(calls.extractCommands).toBe(1);
  });

  it("loadAndRestore with install scripts extracts archives one at a time in install order", async () => {
    await writeCache();

    const calls: TarCalls = { created: [], extracted: [] };

    await createCache(calls).loadAndRestore(KEY, true, packageManager(calls));

    expect(calls.extracted).toEqual(INSTALL_ORDER.map(archivePath));
    expect(calls.extractCommands).toBe(INSTALL_ORDER.length);
  });

  it.each([false, true])(
    "loadAndRestore with install scripts %s runs ldconfig once after the last archive",
    async (executeInstallScripts) => {
      await writeCache();
      const calls: TarCalls = { created: [], extracted: [], events: [] };

      await createCache(calls).loadAndRestore(KEY, executeInstallScripts, packageManager(calls));

      expect(calls.events?.filter((event) => event === "ldconfig")).toHaveLength(1);
      expect(calls.events?.at(-1)).toBe("ldconfig");
    },
  );

  it("loadAndRestore linker cache rebuild needed logs the reason and duration as a notice", async () => {
    await writeCache();
    const logger = winston.createLogger({ silent: true });
    const infoSpy = vi.spyOn(logger, "info");

    await createCache(undefined, logger).loadAndRestore(KEY, false, packageManager());

    expect(infoSpy).toHaveBeenCalledWith(
      expect.stringMatching(new RegExp(`added \\d+\\.\\ds .*${REBUILD_REASON}`)),
      { notice: true },
    );
  });

  it("loadAndRestore linker cache rebuild not needed skips ldconfig and logs it without a notice", async () => {
    vi.mocked(findLinkerCacheRebuildReason).mockResolvedValue(undefined);
    await writeCache();
    const logger = winston.createLogger({ silent: true });
    const infoSpy = vi.spyOn(logger, "info");
    const calls: TarCalls = { created: [], extracted: [], events: [] };

    await createCache(calls, logger).loadAndRestore(KEY, false, packageManager(calls));

    expect(calls.events).not.toContain("ldconfig");
    expect(infoSpy).toHaveBeenCalledWith(expect.stringContaining("Skipped ldconfig"));
  });

  it("loadAndRestore ldconfig skipped but needed does not run it and logs the reason as a notice", async () => {
    await writeCache();
    const logger = winston.createLogger({ silent: true });
    const infoSpy = vi.spyOn(logger, "info");
    const calls: TarCalls = { created: [], extracted: [], events: [] };

    await createCache(calls, logger).loadAndRestore(KEY, false, packageManager(calls), ["ldconfig"]);

    expect(calls.events).not.toContain("ldconfig");
    expect(infoSpy).toHaveBeenCalledWith(expect.stringContaining(REBUILD_REASON), { notice: true });
  });

  it("loadAndRestore skipped steps not needed logs no notice", async () => {
    vi.mocked(findLinkerCacheRebuildReason).mockResolvedValue(undefined);
    await writeCache();
    const logger = winston.createLogger({ silent: true });
    const infoSpy = vi.spyOn(logger, "info");

    await createCache(undefined, logger).loadAndRestore(KEY, false, packageManager(), SKIPPABLE_STEPS);

    expect(infoSpy).not.toHaveBeenCalledWith(expect.anything(), { notice: true });
  });

  describe("alternatives", () => {
    const ALTERNATIVE: Alternative = {
      name: "libblas.so.3-x86_64-linux-gnu",
      link: "/usr/lib/x86_64-linux-gnu/libblas.so.3",
      path: "/usr/lib/x86_64-linux-gnu/blas/libblas.so.3",
      priority: 10,
      slaves: [],
    };

    async function writeCacheWithAlternatives(alternatives: Alternative[]): Promise<void> {
      fs.mkdirSync(CACHE_DIR, { recursive: true });
      const withAlternatives = new Manifest(
        MANIFEST.created,
        [new ManifestEntry(REQUESTED_PACKAGE, filesOf(REQUESTED_PACKAGE), alternatives)],
        KEY,
        MANIFEST_INPUTS,
        MANIFEST_OUTPUTS,
      );
      await withAlternatives.writeToFile(path.join(CACHE_DIR, MANIFEST_FILENAME));
      fs.writeFileSync(archivePath(REQUESTED_PACKAGE), "");
    }

    it.each([false, true])(
      "loadAndRestore with install scripts %s creates link directories, then registers the alternatives, after extracting and before ldconfig",
      async (executeInstallScripts) => {
        await writeCacheWithAlternatives([ALTERNATIVE]);
        const calls: TarCalls = { created: [], extracted: [], events: [], registered: [] };

        await createCache(calls).loadAndRestore(KEY, executeInstallScripts, packageManager(calls));

        expect(calls.registered).toEqual([ALTERNATIVE]);
        expect(calls.events).toEqual([
          `extract ${path.basename(archivePath(REQUESTED_PACKAGE))}`,
          "mkdir",
          "alternatives",
          "ldconfig",
        ]);
      },
    );

    it("loadAndRestore decides on the linker cache from the restored files and alternative links", async () => {
      const slave = { name: "slave.conf", link: "/etc/ld.so.conf.d/slave.conf", path: "/usr/lib/slave.conf" };
      await writeCacheWithAlternatives([{ ...ALTERNATIVE, slaves: [slave] }]);

      await createCache().loadAndRestore(KEY, false, packageManager());

      expect(findLinkerCacheRebuildReason).toHaveBeenCalledWith(
        [...filesOf(REQUESTED_PACKAGE), ALTERNATIVE.link, slave.link],
        expect.anything(),
      );
    });

    it("loadAndRestore alternatives skipped registers none and logs a notice naming the first link", async () => {
      await writeCacheWithAlternatives([ALTERNATIVE]);
      const logger = winston.createLogger({ silent: true });
      const infoSpy = vi.spyOn(logger, "info");
      const calls: TarCalls = { created: [], extracted: [], events: [], registered: [] };

      await createCache(calls, logger).loadAndRestore(KEY, false, packageManager(calls), ["alternatives"]);

      expect(calls.registered).toEqual([]);
      expect(calls.events).not.toContain("mkdir");
      expect(infoSpy).toHaveBeenCalledWith(expect.stringContaining(ALTERNATIVE.link), { notice: true });
    });

    it("loadAndRestore alternatives skipped decides on the linker cache without their links", async () => {
      await writeCacheWithAlternatives([ALTERNATIVE]);

      await createCache().loadAndRestore(KEY, false, packageManager(), ["alternatives"]);

      expect(findLinkerCacheRebuildReason).toHaveBeenCalledWith(
        filesOf(REQUESTED_PACKAGE),
        expect.anything(),
      );
    });

    // Regression: #336
    it("loadAndRestore alternatives with slaves creates each link directory once", async () => {
      await writeCacheWithAlternatives([
        {
          ...ALTERNATIVE,
          link: "/usr/share/sounds/sf3/default-GM.sf3",
          slaves: [
            { name: "slave.1", link: "/usr/share/man/man1/slave.1.gz", path: "/usr/share/slave.1.gz" },
            { name: "slave.sf3", link: "/usr/share/sounds/sf3/slave.sf3", path: "/usr/share/slave.sf3" },
          ],
        },
      ]);
      const calls: TarCalls = { created: [], extracted: [], mkdirFlags: [], directories: [] };

      await createCache(calls).loadAndRestore(KEY, false, packageManager(calls));

      expect(calls.mkdirFlags).toEqual(["-p"]);
      expect([...(calls.directories ?? [])].sort()).toEqual(["/usr/share/man/man1", "/usr/share/sounds/sf3"]);
    });

    it("loadAndRestore manifest without alternatives creates no directories and registers none", async () => {
      await writeCache();
      const calls: TarCalls = { created: [], extracted: [], events: [], registered: [] };

      await createCache(calls).loadAndRestore(KEY, false, packageManager(calls));

      expect(calls.events).not.toContain("alternatives");
      expect(calls.events).not.toContain("mkdir");
    });

    it("loadAndRestore registration fails throws without running ldconfig", async () => {
      await writeCacheWithAlternatives([ALTERNATIVE]);
      const calls: TarCalls = { created: [], extracted: [], events: [] };
      const failing = {
        installAlternatives: vi.fn().mockRejectedValue(new Error("alternative path missing")),
      } as never;

      await expect(createCache(calls).loadAndRestore(KEY, false, failing)).rejects.toThrow(
        "alternative path missing",
      );
      expect(calls.events).not.toContain("ldconfig");
    });
  });

  it("loadAndRestore archive missing returns undefined without running ldconfig", async () => {
    await writeCache(INSTALL_ORDER.slice(1));
    const calls: TarCalls = { created: [], extracted: [], events: [] };

    await createCache(calls).loadAndRestore(KEY, false, packageManager(calls));

    expect(calls.events).not.toContain("ldconfig");
  });

  it("loadAndRestore archive missing returns undefined without extracting", async () => {
    await writeCache(INSTALL_ORDER.slice(1));

    const calls: TarCalls = { created: [], extracted: [] };

    const manifest = await createCache(calls).loadAndRestore(KEY, false, packageManager(calls));

    expect(manifest).toBeUndefined();
    expect(calls.extracted).toEqual([]);
  });

  it("archiveAndSave packages with files creates archives of their files", async () => {
    const calls: TarCalls = { created: [], extracted: [] };

    const cacheId = await createCache(calls).archiveAndSave(MANIFEST);

    expect(cacheId).toBe(CACHE_ID);
    expect(calls.created).toEqual(INSTALL_ORDER.map((pkg) => [archivePath(pkg), filesOf(pkg)]));
  });

  // Regression: awalsh128/cache-apt-pkgs-action#334
  it("archiveAndSave packages with files runs the per-package commands at debug log level", async () => {
    const run = recordTar({ created: [], extracted: [] });
    const cache = new Cache({ run } as never, winston.createLogger({ silent: true }), CACHE_DEFAULT_DIRNAME);

    await cache.archiveAndSave(MANIFEST);

    expect(run.mock.calls.map(([, , options]) => options?.logLevel)).toEqual(
      run.mock.calls.map(() => "debug"),
    );
  });

  it("archiveAndSave manifest written records package files", async () => {
    await createCache().archiveAndSave(MANIFEST);

    const written = await Manifest.readFromFile(path.join(CACHE_DIR, MANIFEST_FILENAME));
    expect(written.entries.map((entry) => entry.filepaths)).toEqual(
      MANIFEST.entries.map((entry) => entry.filepaths),
    );
  });

  it("loadAndRestore cache hit returns all installed packages", async () => {
    await writeCache();

    const manifest = await createCache().loadAndRestore(KEY, false, packageManager());

    expect(manifest?.entries.map((entry) => entry.packageName.serialize())).toEqual(
      MANIFEST.entries.map((entry) => entry.packageName.serialize()),
    );
  });

  it("archiveAndSave writes a single manifest and no main manifest", async () => {
    await createCache().archiveAndSave(MANIFEST);

    expect(fs.existsSync(path.join(CACHE_DIR, MANIFEST_FILENAME))).toBe(true);
    expect(fs.existsSync(path.join(CACHE_DIR, LEGACY_MAIN_MANIFEST_FILENAME))).toBe(false);
  });

  it("loadAndRestore cache saved with a main manifest as well still restores in install order", async () => {
    await writeLegacyCache();
    const calls: TarCalls = { created: [], extracted: [] };

    const manifest = await createCache(calls).loadAndRestore(KEY, false, packageManager(calls));

    expect(manifest?.entries.map((entry) => entry.packageName.serialize())).toEqual(
      MANIFEST.entries.map((entry) => entry.packageName.serialize()),
    );
    expect(calls.extracted).toEqual(INSTALL_ORDER.map(archivePath));
  });

  it("loadAndRestore cache miss returns undefined without extracting", async () => {
    vi.mocked(ghcache.restoreCache).mockResolvedValue(undefined);
    const calls: TarCalls = { created: [], extracted: [] };

    const manifest = await createCache(calls).loadAndRestore(KEY, false, packageManager(calls));

    expect(manifest).toBeUndefined();
    expect(calls.extracted).toEqual([]);
  });

  it.each([
    ["all manifest missing", MANIFEST_FILENAME, undefined],
    [
      "all manifest empty",
      MANIFEST_FILENAME,
      new Manifest(MANIFEST.created, [], KEY, MANIFEST_INPUTS, MANIFEST_OUTPUTS),
    ],
  ])("loadAndRestore %s returns undefined without extracting", async (_case, filename, replacement) => {
    await writeCache();
    const filePath = path.join(CACHE_DIR, filename);
    fs.rmSync(filePath);
    await replacement?.writeToFile(filePath);
    const calls: TarCalls = { created: [], extracted: [] };

    const manifest = await createCache(calls).loadAndRestore(KEY, false, packageManager(calls));

    expect(manifest).toBeUndefined();
    expect(calls.extracted).toEqual([]);
  });

  it("loadAndRestore cache hit without cache directory logs it as unreadable and returns undefined", async () => {
    const logger = winston.createLogger({ silent: true });
    const errorSpy = vi.spyOn(logger, "error");
    const cache = new Cache({ run: vi.fn() } as never, logger, CACHE_DEFAULT_DIRNAME);

    const manifest = await cache.loadAndRestore(KEY, false, packageManager());

    expect(manifest).toBeUndefined();
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("Unable to read cache directory contents"));
  });

  it("loadAndRestore only packages without files runs no extract command", async () => {
    fs.mkdirSync(CACHE_DIR, { recursive: true });
    const metaOnly = new Manifest(
      MANIFEST.created,
      [new ManifestEntry(METAPACKAGE, [])],
      KEY,
      MANIFEST_INPUTS,
      MANIFEST_OUTPUTS,
    );
    await metaOnly.writeToFile(path.join(CACHE_DIR, MANIFEST_FILENAME));
    const calls: TarCalls = { created: [], extracted: [], events: [] };

    const manifest = await createCache(calls).loadAndRestore(KEY, false, packageManager(calls));

    expect(manifest?.entries).toHaveLength(1);
    expect(calls.extractCommands).toBeUndefined();
    expect(calls.events).not.toContain("ldconfig");
  });

  // Regression: #323, dpkg-maintscript-helper aborted because DPKG_MAINTSCRIPT_PACKAGE was unset.
  it.each([
    ["preinst", "DPKG_MAINTSCRIPT_NAME=preinst"],
    ["postinst", "DPKG_MAINTSCRIPT_NAME=postinst"],
  ])(
    "loadAndRestore with install scripts runs %s with the package and script name set",
    async (_, nameVar) => {
      await writeCache();
      const [first] = INSTALL_ORDER;
      vi.mocked(findInstallScript).mockImplementation(async (packageName, scriptType) =>
        packageName.name === first!.name ? `/var/lib/dpkg/info/${packageName.name}.${scriptType}` : undefined,
      );
      const calls: TarCalls = { created: [], extracted: [], scriptEnvs: [] };

      await createCache(calls).loadAndRestore(KEY, true, packageManager(calls));

      const scriptEnv = calls.scriptEnvs?.find((env) => env.includes(nameVar));
      expect(scriptEnv).toContain(`DPKG_MAINTSCRIPT_PACKAGE=${first!.name}`);
    },
  );

  it.each([
    ["has an arch", createPackageName("libfoo", "2.0", "amd64"), "DPKG_MAINTSCRIPT_ARCH=amd64"],
    ["has no arch", createPackageName("libfoo", "2.0"), undefined],
  ])(
    "loadAndRestore with install scripts package that %s sets the arch accordingly",
    async (_, pkg, archVar) => {
      fs.mkdirSync(CACHE_DIR, { recursive: true });
      await new Manifest(
        MANIFEST.created,
        [entryOf(pkg)],
        KEY,
        MANIFEST_INPUTS,
        MANIFEST_OUTPUTS,
      ).writeToFile(path.join(CACHE_DIR, MANIFEST_FILENAME));
      fs.writeFileSync(archivePath(pkg), "");
      vi.mocked(findInstallScript).mockImplementation(async (packageName, scriptType) =>
        scriptType === "preinst" ? `/var/lib/dpkg/info/${packageName.name}.${scriptType}` : undefined,
      );
      const calls: TarCalls = { created: [], extracted: [], scriptEnvs: [] };

      await createCache(calls).loadAndRestore(KEY, true, packageManager(calls));

      const archVars = calls.scriptEnvs?.[0]?.filter((entry) => entry.startsWith("DPKG_MAINTSCRIPT_ARCH="));
      expect(archVars).toEqual(archVar ? [archVar] : []);
    },
  );

  it("loadAndRestore with install scripts runs each found script after its archive with the dpkg action", async () => {
    await writeCache();
    const [first, second] = INSTALL_ORDER;
    vi.mocked(findInstallScript).mockImplementation(async (packageName, scriptType) =>
      packageName.name === first!.name ? `/var/lib/dpkg/info/${packageName.name}.${scriptType}` : undefined,
    );
    const calls: TarCalls = { created: [], extracted: [], events: [] };

    await createCache(calls).loadAndRestore(KEY, true, packageManager(calls));

    expect(calls.events?.slice(0, 4)).toEqual([
      `extract ${path.basename(archivePath(first!))}`,
      `script ${first!.name}.preinst install`,
      `script ${first!.name}.postinst configure`,
      `extract ${path.basename(archivePath(second!))}`,
    ]);
  });

  it("archiveAndSave cache service unavailable throws without archiving", async () => {
    vi.mocked(ghcache.isFeatureAvailable).mockReturnValue(false);
    const calls: TarCalls = { created: [], extracted: [] };

    await expect(createCache(calls).archiveAndSave(MANIFEST)).rejects.toThrow("not available");
    expect(calls.created).toEqual([]);
  });

  it("archiveAndSave archive already exists skips recreating it", async () => {
    const [existing, ...rest] = INSTALL_ORDER;
    fs.mkdirSync(CACHE_DIR, { recursive: true });
    fs.writeFileSync(archivePath(existing!), "");
    const calls: TarCalls = { created: [], extracted: [] };

    await createCache(calls).archiveAndSave(MANIFEST);

    expect(calls.created.map(([archive]) => archive)).toEqual(rest.map(archivePath));
  });

  it.each([
    ["no cache ID", () => Promise.resolve(undefined), "no cache action ID returned"],
    ["an Error", () => Promise.reject(new Error("upload failed")), "upload failed"],
    ["a non-Error", () => Promise.reject("upload failed"), "upload failed"],
  ])("archiveAndSave save returns %s throws a save error", async (_case, saveResult, message) => {
    vi.mocked(ghcache.saveCache).mockImplementation(saveResult as never);

    await expect(createCache().archiveAndSave(MANIFEST)).rejects.toThrow(
      new RegExp(`^Failed to save cache: .*${message}`),
    );
  });
});
