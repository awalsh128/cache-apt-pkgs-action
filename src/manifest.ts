import fs from "node:fs";
import type { ActionOutputs } from "./action.js";
import type { ActionInputs } from "./inputs.js";
import { CacheKey } from "./cache.js";
import { packageNameFromJSON, type Alternative, type PackageName } from "ts-apt";

/** Parsed JSON form of a {@link ManifestEntry}. */
interface ManifestEntryJson {
  readonly packageName: Parameters<typeof packageNameFromJSON>[0];
  readonly filepaths: string[];
  /** Missing in caches saved before alternatives were recorded. */
  readonly alternatives?: Alternative[];
}

/** Parsed JSON form of a {@link Manifest}. */
interface ManifestJson {
  readonly created: string | number;
  readonly entries: readonly ManifestEntryJson[];
  readonly cacheKey: string;
  readonly inputs: ActionInputs;
  readonly outputs: ActionOutputs;
}

/** One installed package and the files archived for it in the cache. */
export class ManifestEntry {
  /** Installed package, with the version and arch apt resolved. */
  readonly packageName: PackageName;
  /**
   * Files, links and empty directories installed by the package, relative to `/` (no leading slash) so
   * they can be passed straight to tar. Sorted for stable output. Empty for packages without files (e.g.
   * metapackages), which get no archive. Caches saved before issue #367 was fixed list no directories.
   */
  readonly filepaths: string[];
  /**
   * Alternatives (`update-alternatives`) the package registered, whose links `dpkg -L` does not list.
   * Restore registers them again after extracting the archives. Empty when the package has none, or
   * for a cache saved before they were recorded.
   */
  readonly alternatives: Alternative[];

  /**
   * @param packageName Installed package.
   * @param filepaths Root-relative paths of the files, links and empty directories; copied and sorted.
   * @param alternatives Alternatives the package registered; copied.
   */
  constructor(packageName: PackageName, filepaths: string[], alternatives: readonly Alternative[] = []) {
    this.packageName = packageName;
    this.filepaths = [...filepaths].sort((a, b) => a.localeCompare(b));
    this.alternatives = [...alternatives];
  }

  /**
   * Creates an entry from its parsed JSON form.
   *
   * @param json Parsed JSON object as written by {@link Manifest.writeToFile}.
   * @returns The deserialized entry.
   */
  static fromJSON(json: ManifestEntryJson): ManifestEntry {
    return new ManifestEntry(packageNameFromJSON(json.packageName), json.filepaths, json.alternatives ?? []);
  }
}

/**
 * Record of the packages stored in a cache, written alongside the archives.
 *
 * Restore reads it to find each package's archive and to report outputs.
 */
export class Manifest {
  /**
   * @param created When the manifest was created.
   * @param entries Packages in the order apt installed them. Restore relies on
   *   this order because install scripts can depend on earlier packages
   *   (see issue #196).
   * @param cacheKey Key the cache was saved under.
   * @param inputs Inputs of the run that saved the cache. Restore doesn't use them; they are for
   *   debugging a cache whose contents don't match what was expected.
   * @param outputs Outputs of the run that saved the cache, for the same reason.
   */
  constructor(
    /** When the manifest was created. */
    public readonly created: Date,
    /** Packages in the order apt installed them. */
    public readonly entries: ManifestEntry[],
    /** Key the cache was saved under. */
    public readonly cacheKey: CacheKey,
    /** Inputs of the run that saved the cache. */
    public readonly inputs: ActionInputs,
    /** Outputs of the run that saved the cache. */
    public readonly outputs: ActionOutputs
  ) {}

  /**
   * Creates a manifest from its parsed JSON form.
   *
   * @param json Parsed JSON object as written by {@link Manifest.writeToFile}.
   *   Its `cacheKey` is the serialized string from {@link CacheKey.toJSON}.
   * @returns The deserialized manifest.
   */
  static fromJSON(json: ManifestJson): Manifest {
    return new Manifest(
      new Date(json.created),
      json.entries.map((entry) => ManifestEntry.fromJSON(entry)),
      CacheKey.fromJSON(json.cacheKey),
      json.inputs,
      json.outputs
    );
  }

  /**
   * Reads and parses a manifest file.
   *
   * @param filePath Path to a manifest JSON file.
   * @returns The parsed manifest.
   * @throws Error when the file can't be read or isn't a valid manifest.
   */
  static async readFromFile(filePath: string): Promise<Manifest> {
    const content = await fs.promises.readFile(filePath, "utf-8");
    return Manifest.fromJSON(JSON.parse(content));
  }

  /**
   * Writes the manifest as pretty-printed JSON, replacing any existing file.
   *
   * @param filePath Destination path.
   */
  async writeToFile(filePath: string): Promise<void> {
    await fs.promises.writeFile(filePath, JSON.stringify(this, null, 2), "utf8");
  }
}
