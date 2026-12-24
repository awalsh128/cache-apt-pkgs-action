/**
 * The dpkg file triggers and similar setup a restore runs itself, because extracting files never does.
 *
 * To add one, add a row to {@link TRIGGERS}. Its name becomes an `unsafe_skip` name.
 */
import { promises as fs } from "node:fs";
import * as path from "node:path";
import type * as winston from "winston";
import type { CommandRunner } from "ts-apt";
import { createPathCanonicalizer, MULTIARCH_NAMES } from "./packages.js";

/** Disables the command runner's default timeout for long-running trigger commands. */
const NO_TIMEOUT_MS = -1;

/** A program's absolute path, followed by its arguments. */
export type TriggerCommand = readonly [program: string, ...args: string[]];

/** One step `apt install` would have run after putting files under a watched directory. */
export interface Trigger {
  /** Name in the `unsafe_skip` input and the job log. */
  readonly name: string;
  /**
   * @param multiarch Debian multiarch directory name of the runner, such as `x86_64-linux-gnu`.
   * @returns Absolute directories. A restored file anywhere under one needs the step, as with dpkg.
   */
  readonly watchedDirs: (multiarch: string) => readonly string[];
  /**
   * @param multiarch Debian multiarch directory name of the runner.
   * @param files The restored files under the watched directories, root-relative. Not empty.
   * @returns Commands to run as root, in order. One whose program the runner doesn't have is left out.
   */
  readonly commands: (multiarch: string, files: readonly string[]) => readonly TriggerCommand[];
  /** What goes wrong without the step, as a sentence for the log. */
  readonly consequence: string;
  /** Absolute path the runner must have for the step to work. Without it the step is left out. */
  readonly requires?: string;
}

/** Directory `systemd-binfmt` reads QEMU's handlers from since Ubuntu 24.04. */
const BINFMT_CONF_DIR = "/usr/lib/binfmt.d";
/** Directory `update-binfmts` reads handlers from. */
const BINFMT_SUPPORT_DIR = "/usr/share/binfmts";

/**
 * Registers only the restored handlers with the kernel. Restarting either binfmt service would register them
 * too, but `systemd-binfmt` first removes every handler, including ones other steps added.
 */
function binfmtCommands(files: readonly string[]): TriggerCommand[] {
  const restored = files.map((file) => path.posix.parse(`/${file}`));
  // By name, so that a file in /etc/binfmt.d still overrides or masks the packaged one.
  const confNames = restored
    .filter(({ dir, ext }) => dir === BINFMT_CONF_DIR && ext === ".conf")
    .map(({ base }) => base);
  const imports = restored
    .filter(({ dir }) => dir === BINFMT_SUPPORT_DIR)
    .map(({ base }): TriggerCommand => ["/usr/sbin/update-binfmts", "--import", base]);
  if (confNames.length === 0) {
    return imports;
  }

  return [["/usr/lib/systemd/systemd-binfmt", ...confNames], ...imports];
}

/**
 * Where TeX packages list their font maps, formats and hyphenation patterns. dpkg watches no files there: the
 * packages' `postinst` scripts fire named triggers instead, so their presence stands in for those scripts.
 */
const TEX_CONFIG_DIR = "var/lib/tex-common";

/**
 * Writes `language.dat` and the other hyphenation tables the format builds read.
 *
 * `update-language` does nothing unless dpkg lists `texlive-base` as installed, which a restore never does, so
 * it gets a throwaway status file that does. Packages don't ship the output directory's empty parents.
 */
const UPDATE_TEX_LANGUAGE_SCRIPT = `set -eu
[ -x /usr/sbin/update-language ] || exit 0
admindir=$(mktemp -d)
trap 'rm -rf "$admindir"' EXIT
printf '%s\\n' 'Package: texlive-base' 'Status: install ok installed' 'Architecture: all' 'Version: 1' \\
  'Maintainer: none <none@localhost>' 'Description: none' > "$admindir/status"
mkdir -p /var/lib/texmf/tex/generic/config
DPKG_ADMINDIR="$admindir" /usr/sbin/update-language --quiet`;

/**
 * What `tex-common` runs for the restored files: always the file lists, plus the font maps and the formats when
 * a package that has them was restored.
 *
 * @param files Restored files under the TeX directories, root-relative.
 */
function texCommands(files: readonly string[]): TriggerCommand[] {
  const maps = files.some((file) => file.startsWith(`${TEX_CONFIG_DIR}/fontmap-cfg/`));
  const formats = files.some(
    (file) =>
      file.startsWith(`${TEX_CONFIG_DIR}/fmtutil-cnf/`) || file.startsWith(`${TEX_CONFIG_DIR}/hyphen-cfg/`)
  );
  const listFiles: TriggerCommand = ["/usr/bin/mktexlsr"];
  return [
    ["/usr/sbin/update-texmf"],
    ...(maps ? [["/usr/sbin/update-updmap", "--quiet"] as const] : []),
    ...(formats
      ? [
          ["/usr/sbin/update-fmtutil", "--quiet"] as const,
          ["/bin/sh", "-c", UPDATE_TEX_LANGUAGE_SCRIPT] as const,
        ]
      : []),
    listFiles,
    // updmap writes new files, which have to be listed before the formats look for them.
    ...(maps ? [["/usr/bin/updmap-sys", "--nohash"] as const, listFiles] : []),
    ...(formats
      ? [
          [
            "/usr/bin/fmtutil-sys",
            "--all",
            "--strict",
            // Not built on every architecture.
            "--no-error-if-no-engine=luajittex,mfluajit,luajithbtex",
          ] as const,
        ]
      : []),
  ];
}

/** Every trigger a restore knows, in the order it runs them. */
export const TRIGGERS = [
  {
    name: "glib-compile-schemas",
    watchedDirs: () => ["/usr/share/glib-2.0/schemas"],
    commands: (multiarch) => [
      [`/usr/lib/${multiarch}/glib-2.0/glib-compile-schemas`, "/usr/share/glib-2.0/schemas"],
    ],
    consequence: 'Programs may abort with "No such schema".',
  },
  {
    name: "gdk-pixbuf-query-loaders",
    watchedDirs: (multiarch) => [
      `/usr/lib/${multiarch}/gdk-pixbuf-2.0/2.10.0/loaders`,
      "/usr/lib/gdk-pixbuf-2.0/2.10.0/loaders",
    ],
    commands: (multiarch) => [
      [`/usr/lib/${multiarch}/gdk-pixbuf-2.0/gdk-pixbuf-query-loaders`, "--update-cache"],
    ],
    consequence: "Programs may fail to load images in a restored format.",
  },
  {
    name: "gio-querymodules",
    watchedDirs: (multiarch) => [`/usr/lib/${multiarch}/gio/modules`],
    commands: (multiarch) => [
      [`/usr/lib/${multiarch}/glib-2.0/gio-querymodules`, `/usr/lib/${multiarch}/gio/modules`],
    ],
    // GLib still loads a module its cache doesn't list, only sooner than it has to.
    consequence: "Programs still load restored GIO modules, but may start more slowly.",
  },
  {
    name: "tex",
    watchedDirs: () => ["/usr/share/texmf", "/usr/share/texlive/texmf-dist", `/${TEX_CONFIG_DIR}`],
    commands: (_multiarch, files) => texCommands(files),
    consequence: 'TeX may not find restored files, or fail with "I can\'t find the format file".',
  },
  // Packages register these from `postinst`, not from a dpkg trigger.
  {
    name: "binfmt",
    watchedDirs: () => [BINFMT_CONF_DIR, BINFMT_SUPPORT_DIR],
    commands: (_multiarch, files) => binfmtCommands(files),
    consequence: 'Programs for another architecture fail with "exec format error".',
    // A container can't register handlers unless binfmt_misc is mounted in it.
    requires: "/proc/sys/fs/binfmt_misc/register",
  },
] as const satisfies readonly Trigger[];

/** Name of a trigger in {@link TRIGGERS}. */
export type TriggerName = (typeof TRIGGERS)[number]["name"];

/** A trigger the restored files call for. */
interface NeededTrigger {
  readonly trigger: Trigger;
  readonly commands: readonly TriggerCommand[];
  /** Why it's needed, for the log. */
  readonly reason: string;
}

/** Runs the {@link TRIGGERS} that restored files call for. */
export class Triggers {
  private readonly commandRunner: CommandRunner;
  private readonly logger: winston.Logger;
  private readonly root: string;
  private readonly arch: NodeJS.Architecture;

  /**
   * @param commandRunner Runs the trigger commands.
   * @param logger Receives the outcome of each needed trigger.
   * @param root Root filesystem path.
   * @param arch Architecture of the runner.
   */
  constructor(
    commandRunner: CommandRunner,
    logger: winston.Logger,
    root: string = "/",
    arch: NodeJS.Architecture = process.arch
  ) {
    this.commandRunner = commandRunner;
    this.logger = logger;
    this.root = root;
    this.arch = arch;
  }

  /**
   * Runs each trigger whose watched directories a restored file is under. Call this after extracting and
   * after the linker cache is up to date, since a trigger's program may load a restored library.
   *
   * @param restoredPaths Paths of the restored files and links, absolute or root-relative.
   * @param skipNames `unsafe_skip` names. A needed trigger named here is only reported.
   * @throws Error when a command fails.
   */
  async runAfterRestore(restoredPaths: readonly string[], skipNames: readonly string[]): Promise<void> {
    for (const needed of await this.findNeeded(restoredPaths)) {
      await this.run(needed, skipNames.includes(needed.trigger.name));
    }
  }

  private async findNeeded(restoredPaths: readonly string[]): Promise<NeededTrigger[]> {
    const multiarch = MULTIARCH_NAMES[this.arch];
    // GitHub has no runner without a multiarch name, so nothing runs on one.
    if (!multiarch) {
      return [];
    }

    // The same directory can be named through /lib and /usr/lib, so compare without directory symlinks.
    const canonicalize = createPathCanonicalizer(this.root);
    const restoredFiles = restoredPaths.map(canonicalize);
    const needed: NeededTrigger[] = [];
    const triggers: readonly Trigger[] = TRIGGERS;
    for (const trigger of triggers) {
      const dirPrefixes = trigger
        .watchedDirs(multiarch)
        .map((dir) => `${path.posix.dirname(canonicalize(path.posix.join(dir, "file")))}/`);
      const files = restoredFiles.filter((file) => dirPrefixes.some((prefix) => file.startsWith(prefix)));
      if (files.length === 0) {
        continue;
      }

      if (trigger.requires && !(await this.exists(trigger.requires))) {
        this.logger.debug(`Skipped ${trigger.name}: the runner doesn't have ${trigger.requires}.`);
        continue;
      }

      const commands = await this.findRunnable(trigger.commands(multiarch, files));
      if (commands.length === 0) {
        this.logger.debug(`Skipped ${trigger.name}: the runner doesn't have its program.`);
        continue;
      }

      const others = files.length > 1 ? ` and ${files.length - 1} more` : "";
      needed.push({ trigger, commands, reason: `the restore added /${files[0]}${others}` });
    }

    return needed;
  }

  private async exists(absolutePath: string): Promise<boolean> {
    try {
      await fs.access(path.join(this.root, absolutePath));
      return true;
    } catch {
      return false;
    }
  }

  private async findRunnable(commands: readonly TriggerCommand[]): Promise<TriggerCommand[]> {
    const runnable: TriggerCommand[] = [];
    for (const command of commands) {
      const [program] = command;
      try {
        await fs.access(path.join(this.root, program), fs.constants.X_OK);
        runnable.push(command);
      } catch {
        this.logger.debug(`Not found: ${program}`);
      }
    }

    return runnable;
  }

  private async run({ trigger, commands, reason }: NeededTrigger, skip: boolean): Promise<void> {
    if (skip) {
      this.logger.info(
        `Skipped ${trigger.name} because of unsafe_skip, but it was needed: ${reason}. ${trigger.consequence}`,
        { notice: true }
      );
      return;
    }

    const start = performance.now();
    for (const command of commands) {
      await this.commandRunner.run("sudo", [...command], { timeoutMs: NO_TIMEOUT_MS });
    }

    const seconds = ((performance.now() - start) / 1000).toFixed(1);
    this.logger.info(`Running ${trigger.name} added ${seconds}s to this restore, because ${reason}.`, {
      notice: true,
    });
  }
}
