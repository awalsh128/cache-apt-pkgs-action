import { promises as fs } from "node:fs";
import * as path from "node:path";

/** Config file that lists the directories `ldconfig` indexes, besides the system ones. */
const LINKER_CONFIG_PATH = "/etc/ld.so.conf";
/** Directory whose `*.conf` files Debian's `ld.so.conf` includes. */
const LINKER_CONFIG_DIR = "/etc/ld.so.conf.d";

/** Matches shared library filenames, such as `libfoo.so` and `libfoo.so.1.2`. */
const SHARED_LIBRARY_PATTERN = /\.so(\.\d.*)?$/;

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
function systemLibraryDirs(arch: NodeJS.Architecture): Set<string> {
  const multiarch = MULTIARCH_NAMES[arch];
  return new Set(["/lib", "/usr/lib", ...(multiarch ? [`/lib/${multiarch}`, `/usr/lib/${multiarch}`] : [])]);
}

/**
 * Collects the directories a linker config file lists, following its `include` lines.
 *
 * @param configPath Absolute path of the config file.
 * @param visited Config files already read, so that files including each other don't loop.
 * @returns Absolute paths of the listed directories.
 * @throws Error when a config file can't be read.
 */
async function readConfiguredDirs(configPath: string, visited = new Set<string>()): Promise<string[]> {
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
      const absolutePatterns = patterns.map((pattern) => path.resolve(path.dirname(configPath), pattern));
      for await (const includedPath of fs.glob(absolutePatterns)) {
        directories.push(...(await readConfiguredDirs(includedPath, visited)));
      }
    } else if (line.startsWith("/")) {
      directories.push(path.resolve(line));
    }
  }
  return directories;
}

/** Describes the files that need a rebuild by the first one and how many more there are. */
function describeFiles(files: readonly string[]): string {
  const others = files.length - 1;
  return others > 0 ? `${files[0]} and ${others} more` : `${files[0]}`;
}

/**
 * Decides whether restored files need the linker cache (`/etc/ld.so.cache`) rebuilt with `ldconfig`.
 *
 * The loader finds a library in a system directory without the cache. It finds one in a directory listed in
 * the linker config only through the cache. Call this after extracting, so the config includes restored files.
 *
 * Two cases that a rebuild would fix are not detected:
 * - The cache already maps a restored library's soname to another path, which then wins.
 * - The package doesn't ship the soname link of a library (e.g. `libfoo.so.1`) and relied on `ldconfig` to
 *   create it. Debian policy requires packages to ship it.
 *
 * @param restoredPaths Absolute paths of the restored files and links.
 * @param configPath Linker config file to read.
 * @param arch Architecture of the runner.
 * @returns Why a rebuild is needed, or `undefined` when it isn't.
 */
export async function findLinkerCacheRebuildReason(
  restoredPaths: readonly string[],
  configPath: string = LINKER_CONFIG_PATH,
  arch: NodeJS.Architecture = process.arch,
): Promise<string | undefined> {
  const configFiles = restoredPaths.filter(
    (file) => file === LINKER_CONFIG_PATH || path.dirname(file) === LINKER_CONFIG_DIR,
  );
  if (configFiles.length > 0) {
    return `the restore added linker config ${describeFiles(configFiles)}`;
  }

  const systemDirs = systemLibraryDirs(arch);
  const libraries = restoredPaths.filter(
    (file) => SHARED_LIBRARY_PATTERN.test(file) && !systemDirs.has(path.dirname(file)),
  );
  if (libraries.length === 0) {
    return undefined;
  }

  let configuredDirs: Set<string>;
  try {
    configuredDirs = new Set(await readConfiguredDirs(configPath));
  } catch (error) {
    // Without the config there is no telling whether a library needs the cache, so rebuild to be safe.
    const message = error instanceof Error ? error.message : String(error);
    return `the linker config could not be read (${message})`;
  }
  const indexedLibraries = libraries.filter((file) => configuredDirs.has(path.dirname(file)));
  if (indexedLibraries.length === 0) {
    return undefined;
  }
  return `the loader only finds ${describeFiles(indexedLibraries)} through it`;
}
