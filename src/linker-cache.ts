import { promises as fs } from "node:fs";
import * as path from "node:path";
import type * as winston from "winston";
import type { CommandRunner } from "ts-apt";
import { createPathCanonicalizer } from "./packages.js";

/** Config file that lists the directories `ldconfig` indexes, besides the system ones. */
const LINKER_CONFIG_PATH = "/etc/ld.so.conf";
/** Directory whose `*.conf` files Debian's `ld.so.conf` includes. */
const LINKER_CONFIG_DIR = "/etc/ld.so.conf.d";

/** Absolute, because `/sbin` isn't on every user's PATH. */
const LDCONFIG_PATH = "/sbin/ldconfig";

/** Matches shared library filenames, such as `libfoo.so` and `libfoo.so.1.2`. */
const SHARED_LIBRARY_PATTERN = /\.so(\.\d.*)?$/;
/** Matches library filenames with a version, such as `libfoo.so.1`. */
const VERSIONED_LIBRARY_PATTERN = /\.so\.\d/;
/** Matches library filenames with more than a major version, which programs ask for by a shorter name. */
const FULL_VERSION_LIBRARY_PATTERN = /\.so\.\d+\.\d/;

/**
 * Debian multiarch directory name for each Node.js architecture a runner can have.
 *
 * On any other architecture only `/lib` and `/usr/lib` count as system directories, so the linker cache is
 * rebuilt more often than needed, never less.
 */
const MULTIARCH_NAMES: Partial<Record<NodeJS.Architecture, string>> = {
  arm: "arm-linux-gnueabihf",
  arm64: "aarch64-linux-gnu",
  x64: "x86_64-linux-gnu",
};

/** Directories the loader searches for a library that the linker cache doesn't list. */
function systemLibraryDirs(arch: NodeJS.Architecture): string[] {
  const multiarch = MULTIARCH_NAMES[arch];
  return ["/lib", "/usr/lib", ...(multiarch ? [`/lib/${multiarch}`, `/usr/lib/${multiarch}`] : [])];
}

/**
 * Collects the directories a linker config file lists, following its `include` lines.
 *
 * @param configPath Absolute path of the config file, under `root`.
 * @param root Root filesystem path the config's own absolute paths are relative to.
 * @param visited Config files already read, so that files including each other don't loop.
 * @returns Absolute paths of the listed directories.
 * @throws Error when a config file can't be read.
 */
async function readConfiguredDirs(
  configPath: string,
  root: string,
  visited = new Set<string>(),
): Promise<string[]> {
  if (visited.has(configPath)) {
    return [];
  }
  visited.add(configPath);

  const directories: string[] = [];
  const content = await fs.readFile(configPath, "utf8");
  for (const rawLine of content.split("\n")) {
    const line = rawLine.replace(/#.*/, "").trim();
    const [keyword, ...patterns] = line.split(/\s+/);
    if (keyword === "include") {
      // A relative pattern is relative to the file that has the include line.
      const absolutePatterns = patterns.map((pattern) =>
        path.join(path.isAbsolute(pattern) ? root : path.dirname(configPath), pattern),
      );
      for await (const includedPath of fs.glob(absolutePatterns)) {
        directories.push(...(await readConfiguredDirs(includedPath, root, visited)));
      }
    } else if (line.startsWith("/")) {
      directories.push(path.resolve(line));
    }
  }
  return directories;
}

/**
 * Finds restored libraries that may lack the short-name link (e.g. `libfoo.so.1`) programs ask for.
 *
 * Debian policy requires a package to ship the link, but `ldconfig` creates a missing one, so a third-party
 * package can get away without it. The exact link name is inside the library. Any restored versioned link to
 * the library counts as the link, and a library that only has a major version counts as its own link.
 *
 * @param libraries Canonical root-relative paths of the restored libraries.
 * @param root Root filesystem path the libraries are relative to.
 * @returns The libraries without a link, as given.
 */
async function findUnlinkedLibraries(libraries: readonly string[], root: string): Promise<string[]> {
  const realRoot = await fs.realpath(root);
  const unlinkedCandidates: string[] = [];
  const linkedLibraries = new Set<string>();
  for (const library of libraries.filter((file) => VERSIONED_LIBRARY_PATTERN.test(file))) {
    const target = await fs.realpath(path.join(root, library)).catch(() => undefined);
    // A dangling link has no library for a program to load, with or without a rebuild.
    if (target === undefined) {
      continue;
    }
    const relativeTarget = path.relative(realRoot, target);
    if (relativeTarget !== library) {
      linkedLibraries.add(relativeTarget);
    } else if (FULL_VERSION_LIBRARY_PATTERN.test(library)) {
      unlinkedCandidates.push(library);
    }
  }
  return unlinkedCandidates.filter((library) => !linkedLibraries.has(library));
}

/**
 * Reads which paths the current linker cache lists for each library name. It doesn't scan the disk.
 *
 * @param commandRunner Runs `ldconfig -p`.
 * @returns Absolute paths by library filename. A name can have several, e.g. one for each architecture.
 * @throws Error when `ldconfig -p` fails.
 */
async function readLinkerCache(commandRunner: CommandRunner): Promise<Map<string, string[]>> {
  const { stdout } = await commandRunner.run(LDCONFIG_PATH, ["-p"], { logLevel: "debug" });
  const pathsByName = new Map<string, string[]>();
  for (const line of stdout.split("\n")) {
    // For example: `	libz.so.1 (libc6,x86-64) => /lib/x86_64-linux-gnu/libz.so.1`
    const [entry = "", libraryPath] = line.trim().split(" => ");
    if (libraryPath === undefined) {
      continue;
    }
    const [name = ""] = entry.split(" (");
    pathsByName.set(name, [...(pathsByName.get(name) ?? []), libraryPath]);
  }
  return pathsByName;
}

/** Describes files, given as root-relative paths, by the first one and how many more there are. */
function describeFiles(files: readonly string[]): string {
  const others = files.length - 1;
  return others > 0 ? `/${files[0]} and ${others} more` : `/${files[0]}`;
}

/**
 * Looks for a restored file that needs the linker cache rebuilt, from the cheapest check to the dearest.
 *
 * @param restoredPaths Paths of the restored files and links, absolute or root-relative.
 * @param commandRunner Runs `ldconfig -p`.
 * @param root Root filesystem path.
 * @param arch Architecture of the runner.
 * @returns Why a rebuild is needed, or `undefined` when it isn't.
 * @throws Error when the linker config, linker cache or a directory can't be read.
 */
async function checkRestoredFiles(
  restoredPaths: readonly string[],
  commandRunner: CommandRunner,
  root: string,
  arch: NodeJS.Architecture,
): Promise<string | undefined> {
  // The same library can be named through /lib and /usr/lib, so compare paths without directory symlinks.
  const canonicalize = createPathCanonicalizer(root);
  const canonicalizeDir = (dir: string) => path.dirname(canonicalize(path.join(dir, "file")));
  const restoredFiles = restoredPaths.map(canonicalize);

  const configDir = canonicalizeDir(LINKER_CONFIG_DIR);
  const configFiles = restoredFiles.filter(
    (file) => file === canonicalize(LINKER_CONFIG_PATH) || path.dirname(file) === configDir,
  );
  if (configFiles.length > 0) {
    return `the restore added linker config ${describeFiles(configFiles)}`;
  }

  const libraries = restoredFiles.filter((file) => SHARED_LIBRARY_PATTERN.test(file));
  if (libraries.length === 0) {
    return undefined;
  }

  const systemDirs = new Set(systemLibraryDirs(arch).map(canonicalizeDir));
  const configuredDirs = new Set(
    (await readConfiguredDirs(path.join(root, LINKER_CONFIG_PATH), root)).map(canonicalizeDir),
  );
  const cacheOnlyLibraries = libraries.filter((file) => {
    const dir = path.dirname(file);
    return configuredDirs.has(dir) && !systemDirs.has(dir);
  });
  if (cacheOnlyLibraries.length > 0) {
    return `the loader only finds ${describeFiles(cacheOnlyLibraries)} through it`;
  }

  // A rebuild indexes no other directories, so it changes nothing for a library outside them.
  const systemLibraries = libraries.filter((file) => systemDirs.has(path.dirname(file)));
  if (systemLibraries.length === 0) {
    return undefined;
  }
  const unlinkedLibraries = await findUnlinkedLibraries(systemLibraries, root);
  if (unlinkedLibraries.length > 0) {
    return `no restored link with a shorter name points to ${describeFiles(unlinkedLibraries)}`;
  }

  // The loader trusts the cache before it searches the system directories.
  const cachedPaths = await readLinkerCache(commandRunner);
  const shadowedLibraries = systemLibraries.filter((file) => {
    const sameName = cachedPaths.get(path.basename(file));
    return sameName !== undefined && !sameName.some((cachedPath) => canonicalize(cachedPath) === file);
  });
  if (shadowedLibraries.length > 0) {
    return `it lists another path for ${describeFiles(shadowedLibraries)}`;
  }
  return undefined;
}

/**
 * The dynamic linker's cache (`/etc/ld.so.cache`), which a restore may leave out of date.
 *
 * The loader finds a library in a system directory without the cache, so most restores don't need a rebuild.
 */
export class LinkerCache {
  private readonly commandRunner: CommandRunner;
  private readonly logger: winston.Logger;
  private readonly root: string;
  private readonly arch: NodeJS.Architecture;

  /**
   * @param commandRunner Runs `ldconfig`.
   * @param logger Receives the outcome of each update.
   * @param root Root filesystem path.
   * @param arch Architecture of the runner.
   */
  constructor(
    commandRunner: CommandRunner,
    logger: winston.Logger,
    root: string = "/",
    arch: NodeJS.Architecture = process.arch,
  ) {
    this.commandRunner = commandRunner;
    this.logger = logger;
    this.root = root;
    this.arch = arch;
  }

  /**
   * Decides whether restored files need the linker cache rebuilt with `ldconfig`.
   *
   * Call this after extracting, so the linker config includes restored files.
   *
   * @param restoredPaths Paths of the restored files and links, absolute or root-relative.
   * @returns Why a rebuild is needed, or `undefined` when it isn't. A failed check is a reason too.
   */
  async findRebuildReason(restoredPaths: readonly string[]): Promise<string | undefined> {
    try {
      return await checkRestoredFiles(restoredPaths, this.commandRunner, this.root, this.arch);
    } catch (error) {
      // There is no telling whether a library needs the cache, so rebuild to be safe.
      const message = error instanceof Error ? error.message : String(error);
      return `the restored libraries could not be checked (${message})`;
    }
  }

  /**
   * Runs `ldconfig`, which restore has to do because it never fires dpkg triggers, if a restored file needs it.
   *
   * It takes seconds on a GitHub-hosted runner, more than the rest of a typical restore.
   *
   * @param restoredPaths Paths of the restored files and links, absolute or root-relative.
   * @param skip Only report when it was needed.
   * @throws Error when `ldconfig` fails.
   */
  async updateAfterRestore(restoredPaths: readonly string[], skip: boolean): Promise<void> {
    const reason = await this.findRebuildReason(restoredPaths);
    if (!reason) {
      this.logger.info(
        "Skipped ldconfig to save time: no restored library needs the shared library cache rebuilt.",
      );
      return;
    }
    if (skip) {
      this.logger.info(
        `Skipped ldconfig because of unsafe_skip, but the shared library cache needs a rebuild: ${reason}. ` +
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
}
