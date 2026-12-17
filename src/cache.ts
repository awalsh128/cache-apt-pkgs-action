import * as ghcache from "@actions/cache";
import * as winston from "winston";
import * as crypto from "node:crypto";
import { promises as fs } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ActionPackageNames, findInstallScript } from "./packages.js";
import { findLinkerCacheRebuildReason } from "./linker-cache.js";
import { Manifest, ManifestEntry } from "./manifest.js";
import type { SkippableStep } from "./steps.js";
import { Alternative, CommandRunner, PackageManager, PackageName } from "ts-apt";

export const CACHE_DEFAULT_DIRNAME = "cache-apt-pkgs";
export const CACHE_KEY_FILENAME = "cache_key.md5";

/**
 * Resolves the absolute cache directory path for a cache directory name.
 *
 * @param cacheDir Directory name under the user's home directory.
 * @returns Absolute path to the cache directory.
 */
export function resolveCacheDir(cacheDir: string): string {
  return path.join(os.homedir(), cacheDir);
}

/**
 * Disables the command runner's default timeout for long-running commands.
 *
 * Archiving large packages (e.g. linux-headers) and some maintainer scripts
 * (e.g. ca-certificates-java postinst) can take longer than the default.
 */
const NO_TIMEOUT_MS = -1;

/**
 * Shell script that extracts each archive given as an argument onto `/`.
 *
 * Paths are passed as positional arguments, not interpolated, so they are
 * never parsed by the shell.
 */
const EXTRACT_ARCHIVES_SCRIPT =
  'for archive do tar --extract --file="$archive" --directory=/ --keep-directory-symlink || exit 1; done';

/** Maintainer scripts run on restore when install scripts are enabled. */
type InstallScriptType = "preinst" | "postinst";

/** Order dpkg runs maintainer scripts in during install. */
const INSTALL_SCRIPT_ORDER: readonly InstallScriptType[] = ["preinst", "postinst"];

/** Action argument dpkg passes to each maintainer script on a fresh install. */
const INSTALL_SCRIPT_ACTIONS: Readonly<Record<InstallScriptType, string>> = {
  preinst: "install",
  postinst: "configure",
};

/**
 * Builds the environment dpkg gives a maintainer script on a fresh install.
 *
 * Helpers such as `dpkg-maintscript-helper` abort with "couldn't identify the package" without it.
 *
 * @param packageName Package the script belongs to.
 * @param scriptType Maintainer script being run.
 * @returns `NAME=value` assignments for `env`.
 */
function maintscriptEnv(packageName: PackageName, scriptType: InstallScriptType): string[] {
  return [
    `DPKG_MAINTSCRIPT_PACKAGE=${packageName.name}`,
    `DPKG_MAINTSCRIPT_NAME=${scriptType}`,
    // Omitted when unknown: this repo must not call dpkg to look it up.
    ...(packageName.arch ? [`DPKG_MAINTSCRIPT_ARCH=${packageName.arch}`] : []),
    "DPKG_MAINTSCRIPT_PACKAGE_REFCOUNT=1",
    "DPKG_ADMINDIR=/var/lib/dpkg",
    // Empty means no version of the package was previously installed.
    "DPKG_RUNNING_VERSION=",
  ];
}

/** Returns the absolute path of every link the alternatives create, slaves included. */
function alternativeLinks(alternatives: readonly Alternative[]): string[] {
  return alternatives.flatMap((alternative) => [alternative, ...alternative.slaves]).map(({ link }) => link);
}

/**
 * File holding the manifest of every installed package, dependencies included.
 *
 * Caches saved before the single-manifest change also hold a `manifest_main.json` (the requested
 * packages only). It is derivable from this file and the cache key, so restore ignores it and new
 * caches no longer write it. The name is kept so existing caches still restore.
 */
export const MANIFEST_FILENAME = "manifest_all.json";

/**
 * Structured representation of cache key components for the GitHub Actions cache service.
 */
export class CacheKey {
  /** Version set by user to create a miss, re-install and cache from scratch. */
  readonly version: string;
  /** Global force update increment for cases of cache bugs introduced by action development. */
  readonly forceUpdateIncrement: string;
  /** System architecture for which the cache is valid. Prevent cross architecture cache hits. */
  readonly arch: string;
  /** Normalized package names included in the cache so future unordered list comparisons are consistent. */
  readonly packageNames: ActionPackageNames;
  /** MD5 hash of the serialized cache key. Not considered sensitive in the GitHub Cache action. */
  readonly hash: string;

  constructor(version: string, forceUpdateIncrement: string, arch: string, packageNames: ActionPackageNames) {
    this.version = version;
    this.forceUpdateIncrement = forceUpdateIncrement;
    this.arch = arch;
    this.packageNames = packageNames;
    this.hash = crypto.createHash("md5").update(this.toJSON(false)).digest("hex");
  }

  /**
   * Parses a serialized cache key into a strongly typed CacheKey.
   *
   * @param serialized Serialized cache key string.
   * @returns Parsed cache key object.
   * @throws Error when serialized value does not contain all expected fields.
   */
  static fromJSON(json: string): CacheKey {
    const obj = JSON.parse(json);
    return new CacheKey(
      obj.version!,
      obj.forceUpdateIncrement!,
      obj.arch!,
      ActionPackageNames.fromJSON(obj.packageNames!),
    );
  }

  /**
   * Serializes cache key fields to a stable, human-readable format.
   *
   * NOTE: Object is always stable JSON stringification for consistent hashing.
   *
   * @param readable Whether to pretty-print the JSON output.
   * @returns Serialized cache key components.
   */
  toJSON(readable: boolean): string {
    // Helper to sort keys recursively
    const sortObj = (o: unknown): unknown => {
      if (o === null || typeof o !== "object") return o;
      if (Array.isArray(o)) return o.map(sortObj);
      const record = o as Record<string, unknown>;
      return Object.fromEntries(
        Object.keys(record)
          .sort()
          .map((key) => [key, sortObj(record[key])]),
      );
    };
    return JSON.stringify(sortObj(this), null, readable ? 2 : 0);
  }

  toString(): string {
    return `${this.hash} (key input: ${this.toJSON(true)})`;
  }
}

/**
 * Computes action cache path and cache keys for package sets.
 */
export class Cache {
  /** Absolute path to the local cache directory. */
  readonly path: string;

  private readonly logger: winston.Logger;
  private readonly commandRunner: CommandRunner;

  constructor(commandRunner: CommandRunner, logger: winston.Logger, cacheDir: string) {
    this.path = resolveCacheDir(cacheDir);
    this.commandRunner = commandRunner;
    this.logger = logger;
  }

  /**
   * Runs a package's maintainer scripts in the order dpkg runs them on install.
   *
   * @param packageName Package whose scripts to run.
   */
  private async runInstallScripts(packageName: PackageName): Promise<void> {
    for (const scriptType of INSTALL_SCRIPT_ORDER) {
      await this.runInstallScript(packageName, scriptType);
    }
  }

  /**
   * Runs one maintainer script, if the package has it, with the action dpkg passes.
   *
   * @param packageName Package whose script to run.
   * @param scriptType Maintainer script to run.
   */
  private async runInstallScript(packageName: PackageName, scriptType: InstallScriptType): Promise<void> {
    const scriptPath = await findInstallScript(packageName, scriptType, "/");
    if (!scriptPath) {
      this.logger.debug(`No ${scriptType} script found for package ${packageName.serialize()}, skipping`);
      return;
    }
    this.logger.info(
      `Running ${scriptType} script '${path.basename(scriptPath)}' for package ${packageName.serialize()}...`,
    );
    // sudo resets the environment, so the variables are set inside it with env.
    await this.commandRunner.run(
      "sudo",
      [
        "env",
        ...maintscriptEnv(packageName, scriptType),
        "sh",
        "-x",
        scriptPath,
        INSTALL_SCRIPT_ACTIONS[scriptType],
      ],
      { timeoutMs: NO_TIMEOUT_MS },
    );
    this.logger.info(`Ran ${scriptType} script for ${packageName.name}`);
  }

  /**
   * Restores the cached packages, if there is a cache for the key.
   *
   * @param key Cache key to look up.
   * @param executeInstallScripts Whether to run each package's maintainer scripts after extracting it.
   * @param packageManager Registers the packages' alternatives.
   * @param unsafePerformanceSkips Steps to leave out even when they are needed.
   * @returns The manifest of the restored cache, or `undefined` on a miss or an incomplete cache.
   * @throws Error when a restore command fails.
   */
  async loadAndRestore(
    key: CacheKey,
    executeInstallScripts: boolean,
    packageManager: PackageManager,
    unsafePerformanceSkips: readonly SkippableStep[] = [],
  ): Promise<Manifest | undefined> {
    const cacheHit = await ghcache.restoreCache([this.path], key.hash);

    if (!cacheHit) {
      this.logger.info(`Cache miss for key ${key.hash}, skipping cache restore.`);
      return undefined;
    }

    const logFileError = async (prefixMessage: string) => {
      const contents = await fs
        .readdir(this.path)
        .then((entries) => entries.join("\n"))
        .catch((reason: unknown) => `Unable to read cache directory contents: ${reason}`);
      this.logger.error(
        `${prefixMessage}, skipping cache restore.\n` +
          `This may indicate a cache corruption or an unexpected cache hit for a different package set.\n` +
          `Cache directory contents:\n${contents}`,
      );
    };

    this.logger.info(`Cache hit for key ${key.hash}, restoring...`);
    const manifestPath = path.join(this.path, MANIFEST_FILENAME);
    const manifest = await Manifest.readFromFile(manifestPath).catch(() => undefined);
    if (!manifest || manifest.entries.length === 0) {
      await logFileError(`Manifest not found or empty at ${manifestPath}`);
      return undefined;
    }

    // Restore in the order apt installed the packages (i.e. the order of the
    // manifest entries) and not by archive filename. Install scripts can depend
    // on files from packages installed before them (see issue #196).
    // Packages without files (e.g. metapackages) have no archive to restore.
    const archivePaths = manifest.entries
      .filter((entry) => entry.filepaths.length > 0)
      .map((entry) => ({
        packageName: entry.packageName,
        archivePath: path.join(this.path, entry.packageName.serialize() + ".tar"),
      }));
    for (const { archivePath } of archivePaths) {
      if (
        !(await fs
          .access(archivePath, fs.constants.R_OK)
          .then(() => true)
          .catch(() => false))
      ) {
        await logFileError(`Archive file not found at ${archivePath}`);
        return undefined;
      }
    }

    if (executeInstallScripts) {
      // Each package's scripts must run before the next package is extracted.
      for (const { packageName, archivePath } of archivePaths) {
        await this.extractArchives([archivePath]);
        await this.runInstallScripts(packageName);
      }
    } else {
      // One process for all archives avoids a sudo and tar spawn per package.
      await this.extractArchives(archivePaths.map((item) => item.archivePath));
    }

    await this.finishRestore(manifest, archivePaths.length > 0, packageManager, unsafePerformanceSkips);

    // Return every installed package so outputs can report dependencies too.
    return manifest;
  }

  /**
   * Creates the directories the alternatives' links go in.
   *
   * `update-alternatives` fails when one is missing. A package can leave such a directory out of its files
   * and create it in `postinst` (e.g. `timgm6mb-soundfont` and `/usr/share/sounds/sf3`, see issue #336),
   * so extracting the archives doesn't bring it back.
   *
   * @param alternatives Alternatives about to be registered.
   */
  private async createLinkDirectories(alternatives: readonly Alternative[]): Promise<void> {
    const directories = new Set(alternativeLinks(alternatives).map((link) => path.posix.dirname(link)));
    await this.commandRunner.run("sudo", ["mkdir", "-p", "--", ...directories], { logLevel: "debug" });
  }

  /**
   * Runs what dpkg's triggers and `postinst` scripts would have done, which an extract alone doesn't.
   *
   * Alternatives go first so a rebuild of the linker cache sees their links (see issue #260).
   *
   * @param manifest Manifest of the restored cache.
   * @param extracted Whether any archive was extracted.
   * @param packageManager Registers the alternatives.
   * @param unsafePerformanceSkips Steps to leave out even when they are needed.
   */
  private async finishRestore(
    manifest: Manifest,
    extracted: boolean,
    packageManager: PackageManager,
    unsafePerformanceSkips: readonly SkippableStep[],
  ): Promise<void> {
    const alternatives = manifest.entries.flatMap((entry) => entry.alternatives);
    const skipAlternatives = unsafePerformanceSkips.includes("alternatives");
    if (alternatives.length > 0) {
      await this.registerAlternatives(alternatives, packageManager, skipAlternatives);
    }

    if (extracted) {
      const restoredPaths = [
        ...manifest.entries.flatMap((entry) => entry.filepaths),
        ...(skipAlternatives ? [] : alternativeLinks(alternatives)),
      ];
      await this.updateLinkerCache(restoredPaths, unsafePerformanceSkips.includes("ldconfig"));
    }
  }

  /**
   * Registers the alternatives each package created (e.g. /etc/alternatives/libblas.so.3-x86_64-linux-gnu),
   * because restore never runs `postinst` unless asked to.
   *
   * Registering again is safe when a `postinst` already did it.
   *
   * @param alternatives Alternatives to register; not empty.
   * @param packageManager Registers the alternatives.
   * @param skip Only report what is left out.
   */
  private async registerAlternatives(
    alternatives: readonly Alternative[],
    packageManager: PackageManager,
    skip: boolean,
  ): Promise<void> {
    if (skip) {
      this.logger.info(
        `Skipped alternatives because of unsafe_performance_skips, so ${alternatives.length} restored without their links ` +
          `(e.g. ${alternatives[0]?.link}). Commands or libraries may be missing.`,
        { notice: true },
      );
      return;
    }
    this.logger.info(`Registering ${alternatives.length} alternatives...`);
    await this.createLinkDirectories(alternatives);
    await packageManager.installAlternatives(alternatives);
  }

  /**
   * Runs `ldconfig`, which restore has to do because it never fires dpkg triggers, if a restored file needs it.
   *
   * It takes seconds on a GitHub-hosted runner, more than the rest of a typical restore.
   *
   * @param restoredPaths Paths of the restored files and links.
   * @param skip Only report when it was needed.
   */
  private async updateLinkerCache(restoredPaths: readonly string[], skip: boolean): Promise<void> {
    const reason = await findLinkerCacheRebuildReason(restoredPaths, this.commandRunner);
    if (!reason) {
      this.logger.info(
        "Skipped ldconfig to save time: no restored library needs the shared library cache rebuilt.",
      );
      return;
    }
    if (skip) {
      this.logger.info(
        `Skipped ldconfig because of unsafe_performance_skips, but the shared library cache needs a rebuild: ${reason}. ` +
          "Programs may fail to load a restored library.",
        { notice: true },
      );
      return;
    }

    const start = performance.now();
    await this.commandRunner.run("sudo", ["ldconfig"]);
    const seconds = ((performance.now() - start) / 1000).toFixed(1);
    this.logger.info(
      `Rebuilding the shared library cache (ldconfig) added ${seconds}s to this restore, because ${reason}.`,
      { notice: true },
    );
  }

  /**
   * Extracts package archives, in order, onto the root filesystem.
   *
   * Runs system tar under sudo because package files live in root-owned
   * directories. All archives share one sudo shell so the process cost is paid
   * once. Stops at the first archive with any entry error.
   *
   * @param archivePaths Absolute paths to the package archives.
   */
  private async extractArchives(archivePaths: readonly string[]): Promise<void> {
    if (archivePaths.length === 0) {
      return;
    }
    await this.commandRunner.run("sudo", ["sh", "-c", EXTRACT_ARCHIVES_SCRIPT, "sh", ...archivePaths], {
      timeoutMs: NO_TIMEOUT_MS,
      // The command line names every archive.
      logLevel: "debug",
    });
  }

  private async createArchive(manifestEntry: ManifestEntry): Promise<void> {
    const archivePath = path.join(this.path, manifestEntry.packageName.serialize() + ".tar");
    if (
      await fs
        .access(archivePath)
        .then(() => true)
        .catch(() => false)
    ) {
      this.logger.warn(
        `Archive already exists for package ${manifestEntry.packageName.serialize()} at ${archivePath}, skipping creation.`,
      );
      return;
    }
    if (manifestEntry.filepaths.length === 0) {
      // tar can't create an empty archive, and restore skips these entries.
      this.logger.info(
        `No files to archive for package ${manifestEntry.packageName.serialize()}, skipping creation.`,
      );
      return;
    }
    this.logger.info(
      `Archiving package ${manifestEntry.packageName.serialize()} with ${manifestEntry.filepaths.length} files...`,
    );
    // Packages can install root-only files (e.g. /etc/default/cacerts from
    // ca-certificates-java), so system tar runs under sudo. The file list is
    // piped on stdin because large packages exceed the argument size limit,
    // and is NUL-separated so no path is parsed as a tar option.
    await this.commandRunner.run(
      "sudo",
      [
        "tar",
        "--create",
        `--file=${archivePath}`,
        "--directory=/",
        "--null",
        "--verbatim-files-from",
        "--files-from=-",
      ],
      // One of these per package, so only "Archiving package" above is worth the job log.
      { input: manifestEntry.filepaths.join("\0"), timeoutMs: NO_TIMEOUT_MS, logLevel: "debug" },
    );
    // Hand the archive back to the runner user so the cache save can manage it.
    await this.commandRunner.run(
      "sudo",
      ["chown", `${os.userInfo().uid}:${os.userInfo().gid}`, archivePath],
      {
        logLevel: "debug",
      },
    );
    this.logger.debug(
      `Archive created for package ${manifestEntry.packageName.serialize()} at ${archivePath}`,
    );
  }

  private async writeManifest(manifest: Manifest): Promise<void> {
    this.logger.info(
      `Writing manifest ${MANIFEST_FILENAME} with ${manifest.entries.length} entries to ${this.path}`,
    );
    await fs.mkdir(this.path, { recursive: true });
    await manifest.writeToFile(path.join(this.path, MANIFEST_FILENAME));
    this.logger.info(`Wrote manifest`);
  }

  /**
   * Writes the manifest and per-package archives, then saves the cache.
   *
   * @param manifest Installed packages, in install order, with their files.
   * @returns GitHub Actions cache ID.
   */
  async archiveAndSave(manifest: Manifest): Promise<number> {
    const key = manifest.cacheKey;
    if (!ghcache.isFeatureAvailable()) {
      throw new Error("GitHub Actions cache service is not available in this environment");
    }
    await fs.mkdir(this.path, { recursive: true });

    this.logger.info(`Writing cache key ${key.hash} to ${path.join(this.path, CACHE_KEY_FILENAME)}...`);
    // The key input names every package over several lines.
    this.logger.debug(`Cache key: ${key}`);
    await fs.writeFile(path.join(this.path, CACHE_KEY_FILENAME), key.hash, "utf8");
    this.logger.info(`Wrote cache key`);

    await this.writeManifest(manifest);
    for (const entry of manifest.entries) {
      await this.createArchive(entry);
    }

    this.logger.info(`Saving cache with key ${key} for ${manifest.entries.length} entries...`);

    try {
      const cacheId = await ghcache.saveCache([this.path], manifest.cacheKey.hash);
      if (cacheId === undefined) {
        throw new Error("Cache save failed: no cache action ID returned.");
      }
      this.logger.info(`Saved cache with cache action ID: ${cacheId}`);
      return cacheId;
    } catch (error) {
      throw new Error(
        error instanceof Error
          ? `Failed to save cache: ${error.message}`
          : `Failed to save cache: ${String(error)}`,
        { cause: error },
      );
    }
  }
}
