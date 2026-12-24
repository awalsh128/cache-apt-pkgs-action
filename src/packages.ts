import * as fs from "fs";
import path from "path";
import { createPackageName, type Alternative, type PackageName, type PackageManager } from "ts-apt";

/** Debian multiarch directory name for each Node.js architecture a runner can have. */
export const MULTIARCH_NAMES: Partial<Record<NodeJS.Architecture, string>> = {
  arm: "arm-linux-gnueabihf",
  arm64: "aarch64-linux-gnu",
  x64: "x86_64-linux-gnu",
};

/**
 * Collects the paths to archive for a package: its files and links, the directories it ships empty, and its
 * lifecycle scripts.
 *
 * A directory is included only when none of the package's other paths is inside it, because extracting
 * those paths already creates it. Such a directory can still hold files the package doesn't list (e.g. ones
 * its `postinst` wrote), so it has to be archived without its contents.
 *
 * @param packageName Package descriptor.
 * @param packageManager ts-apt package manager instance.
 * @param root Root filesystem path used to find the lifecycle scripts.
 * @returns Sorted unique root-relative path list suitable for tar archiving.
 */
export async function buildFileList(
  packageName: PackageName,
  packageManager: PackageManager,
  root: string = "/"
): Promise<string[]> {
  // Converts absolute paths to tar-relative paths.
  const tarRelativePath = (filePath: string) => (filePath.startsWith("/") ? filePath.slice(1) : filePath);

  // dpkg lists the root as "/.", which normalizes to "/".
  const installedPaths = (await packageManager.listInstalledFiles(packageName))
    .map((listedPath) => path.posix.normalize(listedPath))
    .filter((installedPath) => fs.existsSync(installedPath));
  const parentDirs = new Set(installedPaths.map((installedPath) => path.posix.dirname(installedPath)));
  const files = installedPaths
    .filter((installedPath) => {
      const stat = fs.lstatSync(installedPath);
      if (stat.isDirectory()) {
        // The root is its own parent, so this leaves it out too.
        return !parentDirs.has(installedPath);
      }

      return stat.isFile() || stat.isSymbolicLink();
    })
    .map((filePath) => tarRelativePath(filePath));

  const preinst = await findInstallScript(packageName, "preinst", root);
  const postinst = await findInstallScript(packageName, "postinst", root);

  if (preinst) {
    files.push(tarRelativePath(preinst));
  }

  if (postinst) {
    files.push(tarRelativePath(postinst));
  }

  return [...new Set(files)].sort((a, b) => a.localeCompare(b));
}

/**
 * Creates a function that resolves the directory symlinks in a path, so `/bin/nano` and `/usr/bin/nano`
 * compare equal on a merged-/usr system, where `/bin` is a link to `usr/bin`.
 *
 * Only the directory is resolved. The file itself can be a symlink and the path should name it, not its
 * target. Each directory is resolved once, since a package's files share a few directories.
 *
 * @param root Root filesystem path the paths are relative to.
 * @returns A function from an absolute or root-relative path to a root-relative path with no leading slash.
 *   A directory that doesn't exist is left as given.
 * @throws Error from the filesystem other than a missing directory (e.g. permission denied), so an
 *   unreadable path isn't treated as unowned.
 */
export function createPathCanonicalizer(root: string): (filePath: string) => string {
  const resolvedDirs = new Map<string, string>();

  const resolveDir = (dir: string): string => {
    try {
      const realRoot = fs.realpathSync(root);
      const realDir = fs.realpathSync(path.join(root, dir));
      return path.relative(realRoot, realDir).split(path.sep).join("/");
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        return dir;
      }

      throw error;
    }
  };

  return (filePath) => {
    const relative = filePath.replace(/^\//, "");
    const dir = path.dirname(relative);
    let resolvedDir = resolvedDirs.get(dir);
    if (resolvedDir === undefined) {
      resolvedDir = resolveDir(dir);
      resolvedDirs.set(dir, resolvedDir);
    }

    return path.posix.join(resolvedDir, path.basename(relative));
  };
}

/**
 * Picks the alternatives a package registered.
 *
 * `dpkg -L` doesn't list the links `update-alternatives` creates, but it does list the file each
 * alternative points to, so an alternative belongs to the package that owns its `path`. Paths are compared
 * after resolving directory symlinks, because a package can list `/usr/bin/nano` while its `postinst`
 * registers `/bin/nano`.
 *
 * @param files Root-relative file paths of the package, as returned by {@link buildFileList}.
 * @param alternatives Every alternative registered on the system.
 * @param root Root filesystem path used to resolve directory symlinks.
 * @returns The alternatives whose path is one of the package's files.
 * @throws Error when a directory can't be resolved for a reason other than not existing.
 */
export function ownedAlternatives(
  files: readonly string[],
  alternatives: readonly Alternative[],
  root: string = "/"
): Alternative[] {
  // Most packages register nothing, so skip resolving thousands of file paths for them.
  if (alternatives.length === 0) {
    return [];
  }

  const canonicalize = createPathCanonicalizer(root);
  const owned = new Set(files.map(canonicalize));
  return alternatives.filter((alternative) => owned.has(canonicalize(alternative.path)));
}

/**
 * Finds package lifecycle install scripts in dpkg metadata when present.
 *
 * @param packageName Package name to resolve scripts for.
 * @param extension Script extension to resolve.
 * @param root Root filesystem path used to resolve dpkg metadata.
 * @returns Absolute script path when found.
 */
export async function findInstallScript(
  packageName: PackageName,
  extension: "preinst" | "postinst",
  root: string
): Promise<string | undefined> {
  const scriptsDir = path.join(root, "var", "lib", "dpkg", "info");
  if (!fs.existsSync(scriptsDir)) {
    return undefined;
  }

  // Match on plain strings since package names can hold regex metacharacters
  // (e.g. g++, libstdc++6). Scripts are named <name>[:<arch>].<extension>.
  const suffix = `.${extension}`;
  const isMatch = (entry: string) =>
    entry === `${packageName.name}${suffix}` ||
    (entry.startsWith(`${packageName.name}:`) && entry.endsWith(suffix));
  const matches = fs
    .readdirSync(scriptsDir)
    .filter(isMatch)
    .sort((a, b) => a.localeCompare(b));
  const candidate = matches[0];
  if (!candidate) {
    return undefined;
  }

  return path.join(scriptsDir, candidate);
}

/**
 * Debian architectures a package can be requested for: the release and ports architectures of Debian and
 * Ubuntu, plus `all`. `dpkg-architecture -L` lists many more, but no archive publishes packages for them.
 */
const DEBIAN_ARCHITECTURES: ReadonlySet<string> = new Set([
  "all",
  "alpha",
  "amd64",
  "arm64",
  "armel",
  "armhf",
  "hppa",
  "hurd-amd64",
  "hurd-i386",
  "i386",
  "ia64",
  "loong64",
  "m68k",
  "mips64el",
  "mipsel",
  "powerpc",
  "ppc64",
  "ppc64el",
  "riscv64",
  "s390x",
  "sh4",
  "sparc64",
  "x32",
]);

/** Parsed JSON form of one requested package. */
interface PackageNameJson {
  readonly name: string;
  readonly version?: string;
  readonly arch?: string;
}

export class ActionPackageNames {
  private readonly items: PackageName[];

  private constructor(items: PackageName[]) {
    this.items = items.sort((a, b) => a.compareTo(b));
  }

  /**
   * Parses the `packages` input, a list separated by spaces, commas or newlines.
   *
   * Each entry is `name[:arch][=version]`. An architecture can also follow a pinned version as its own
   * entry (e.g. `curl=8.5.0 amd64`). Entries that can't be read are skipped.
   *
   * @param serializedPackageNames Raw value of the input.
   * @returns The requested packages, sorted.
   */
  static fromInput(serializedPackageNames: string): ActionPackageNames {
    const tokens = serializedPackageNames
      .replace(/[,\\\n]/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .split(" ")
      .map((part) => part.trim())
      .filter((part) => part.length > 0);

    const names: PackageName[] = [];

    for (let index = 0; index < tokens.length;) {
      const current = tokens[index]!;
      const next = tokens[index + 1];

      const splitNameArch = (namePart: string) => {
        const [name = "", arch] = namePart.split(":", 2);
        return { name, arch };
      };

      try {
        if (current.includes("=")) {
          const [namePart, ...versionParts] = current.split("=");
          const version = versionParts.join("=").trim();
          if (namePart === undefined || namePart.trim() === "") {
            index += 1;
            continue;
          }

          const split = splitNameArch(namePart.trim());
          let arch = split.arch;

          // Any other entry after a pinned version is the next package.
          if (arch === undefined && next !== undefined && DEBIAN_ARCHITECTURES.has(next)) {
            arch = next;
            index += 1;
          }

          names.push(createPackageName(split.name, version === "" ? undefined : version, arch));
          index += 1;
          continue;
        }

        const split = splitNameArch(current);
        names.push(createPackageName(split.name, undefined, split.arch));
      } catch {
        // Ignore invalid package tokens.
      }

      index += 1;
    }

    return new ActionPackageNames(names);
  }

  static fromJSON(json: PackageNameJson[] | { items?: PackageNameJson[] }): ActionPackageNames {
    const sourceItems = Array.isArray(json) ? json : Array.isArray(json.items) ? json.items : [];

    const items = sourceItems.map((item) => createPackageName(item.name, item.version, item.arch));
    return new ActionPackageNames(items);
  }

  get length(): number {
    return this.items.length;
  }

  toArray(): readonly PackageName[] {
    return this.items;
  }

  /**
   * Checks whether an installed package was one of the requested packages.
   *
   * Matches on name, and on arch only when both sides specify one. Version is
   * ignored because requests usually omit it and apt resolves the installed one.
   *
   * @param installed Package name as reported by apt after install.
   * @returns True when the package was requested.
   */
  includes(installed: PackageName): boolean {
    return this.items.some((requested) => isRequestedPackage(requested, installed));
  }

  /**
   * Lists the requested packages that none of the given packages satisfies, using the match of
   * {@link ActionPackageNames.includes}.
   *
   * @param reported Packages to look through, e.g. the ones apt reported installing.
   * @returns The requested packages with no match in `reported`.
   */
  missingFrom(reported: readonly PackageName[]): PackageName[] {
    return this.items.filter((requested) => !reported.some((name) => isRequestedPackage(requested, name)));
  }
}

/**
 * Checks whether an installed package satisfies a requested one.
 *
 * Matches on name, and on arch only when both sides specify one. Version is ignored because requests
 * usually omit it and apt resolves the installed one.
 */
function isRequestedPackage(requested: PackageName, installed: PackageName): boolean {
  return (
    requested.name === installed.name &&
    (requested.arch === undefined || installed.arch === undefined || requested.arch === installed.arch)
  );
}
