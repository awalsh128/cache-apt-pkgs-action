import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CommandRunner } from "ts-apt";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import winston from "winston";

import { Triggers } from "../src/triggers.js";

const MULTIARCH_DIR = "/usr/lib/x86_64-linux-gnu";
const SCHEMAS_DIR = "/usr/share/glib-2.0/schemas";
const GIO_MODULES_DIR = `${MULTIARCH_DIR}/gio/modules`;
const SCHEMAS_PROGRAM = `${MULTIARCH_DIR}/glib-2.0/glib-compile-schemas`;
const PIXBUF_PROGRAM = `${MULTIARCH_DIR}/gdk-pixbuf-2.0/gdk-pixbuf-query-loaders`;
const GIO_PROGRAM = `${MULTIARCH_DIR}/glib-2.0/gio-querymodules`;

const SYSTEMD_BINFMT = "/usr/lib/systemd/systemd-binfmt";
const UPDATE_BINFMTS = "/usr/sbin/update-binfmts";
const BINFMT_REGISTER = "/proc/sys/fs/binfmt_misc/register";
const BINFMT_CONF = "/usr/lib/binfmt.d/qemu-aarch64.conf";

const SCHEMAS_COMMAND = [SCHEMAS_PROGRAM, SCHEMAS_DIR];
const PIXBUF_COMMAND = [PIXBUF_PROGRAM, "--update-cache"];
const GIO_COMMAND = [GIO_PROGRAM, GIO_MODULES_DIR];

const SCHEMA_FILE = `${SCHEMAS_DIR}/org.example.gschema.xml`;

const TEX_STYLE_FILE = "/usr/share/texlive/texmf-dist/tex/latex/a/a.sty";
const TEX_FONT_MAP_FILE = "/var/lib/tex-common/fontmap-cfg/texlive/a.cfg";
const TEX_FORMAT_FILE = "/var/lib/tex-common/fmtutil-cnf/texlive/a.cnf";
const TEX_HYPHEN_FILE = "/var/lib/tex-common/hyphen-cfg/a.cnf";

const UPDATE_TEXMF = ["/usr/sbin/update-texmf"];
const UPDATE_UPDMAP = ["/usr/sbin/update-updmap", "--quiet"];
const UPDATE_FMTUTIL = ["/usr/sbin/update-fmtutil", "--quiet"];
const UPDATE_LANGUAGE = ["/bin/sh", "-c", expect.stringContaining("update-language")];
const MKTEXLSR = ["/usr/bin/mktexlsr"];
const UPDMAP = ["/usr/bin/updmap-sys", "--nohash"];
const FMTUTIL = expect.arrayContaining(["/usr/bin/fmtutil-sys", "--all"]);

const FONT_MAP_COMMANDS = [UPDATE_TEXMF, UPDATE_UPDMAP, MKTEXLSR, UPDMAP, MKTEXLSR];
const FORMAT_COMMANDS = [UPDATE_TEXMF, UPDATE_FMTUTIL, UPDATE_LANGUAGE, MKTEXLSR, FMTUTIL];

describe("Triggers", () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "triggers-test-"));
    fs.mkdirSync(path.join(root, "usr/lib"), { recursive: true });
    fs.symlinkSync("usr/lib", path.join(root, "lib"));
    // A restore has extracted the watched directories by the time the triggers run.
    fs.mkdirSync(path.join(root, GIO_MODULES_DIR), { recursive: true });
    fs.mkdirSync(path.join(root, path.dirname(BINFMT_CONF)), { recursive: true });
    [SCHEMAS_PROGRAM, PIXBUF_PROGRAM, GIO_PROGRAM, SYSTEMD_BINFMT, UPDATE_BINFMTS].forEach(writeProgram);
    [
      UPDATE_TEXMF,
      UPDATE_UPDMAP,
      UPDATE_FMTUTIL,
      ["/bin/sh"],
      MKTEXLSR,
      UPDMAP,
      ["/usr/bin/fmtutil-sys"],
    ].forEach(([program]) => writeProgram(program!));
    fs.mkdirSync(path.join(root, path.dirname(BINFMT_REGISTER)), { recursive: true });
    fs.writeFileSync(path.join(root, BINFMT_REGISTER), "");
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function writeProgram(programPath: string): void {
    fs.mkdirSync(path.join(root, path.dirname(programPath)), { recursive: true });
    fs.writeFileSync(path.join(root, programPath), "", { mode: 0o755 });
  }

  /** Runs the triggers and returns the commands and timeouts used under sudo, and the info log. */
  async function runTriggers(
    restoredPaths: string[],
    skipNames: string[] = [],
    arch: NodeJS.Architecture = "x64"
  ) {
    const commands: string[][] = [];
    const timeouts: Array<number | undefined> = [];
    const commandRunner: CommandRunner = {
      run: async (_command, args = [], options) => {
        commands.push([...args]);
        timeouts.push(options?.timeoutMs);
        return { cmdLine: "", stdout: "", stderr: "", exitCode: 0 };
      },
    };
    const logger = winston.createLogger({ silent: true });
    const info = vi.spyOn(logger, "info");
    await new Triggers(commandRunner, logger, root, arch).runAfterRestore(restoredPaths, skipNames);
    return { commands, timeouts, info };
  }

  it.each([
    ["a schema", SCHEMA_FILE, SCHEMAS_COMMAND],
    [
      "a pixbuf loader",
      `${MULTIARCH_DIR}/gdk-pixbuf-2.0/2.10.0/loaders/libpixbufloader-webp.so`,
      PIXBUF_COMMAND,
    ],
    [
      "a pixbuf loader outside the multiarch directory",
      "/usr/lib/gdk-pixbuf-2.0/2.10.0/loaders/a.so",
      PIXBUF_COMMAND,
    ],
    ["a GIO module", `${GIO_MODULES_DIR}/libgvfsdbus.so`, GIO_COMMAND],
    ["a GIO module named through /lib", "/lib/x86_64-linux-gnu/gio/modules/libgvfsdbus.so", GIO_COMMAND],
  ])("runAfterRestore with %s runs its command", async (_case, restoredPath, command) => {
    // Manifest paths have no leading slash.
    const { commands } = await runTriggers([restoredPath.slice(1)]);

    expect(commands).toEqual([command]);
  });

  it.each([
    ["no files", []],
    ["a file outside every watched directory", ["/usr/bin/app"]],
    ["a directory beside a watched one", [`${SCHEMAS_DIR}-old/a.xml`]],
    ["a library beside the loaders directory", [`${MULTIARCH_DIR}/gdk-pixbuf-2.0/2.10.0/other.so`]],
    ["a module for another architecture", ["/usr/lib/i386-linux-gnu/gio/modules/a.so"]],
  ])("runAfterRestore with %s runs nothing", async (_case, restoredPaths) => {
    const { commands } = await runTriggers(restoredPaths);

    expect(commands).toEqual([]);
  });

  it.each([
    ["only a TeX file", [TEX_STYLE_FILE], [UPDATE_TEXMF, MKTEXLSR]],
    ["a TeX font map list", [TEX_FONT_MAP_FILE], FONT_MAP_COMMANDS],
    ["a TeX format list", [TEX_FORMAT_FILE], FORMAT_COMMANDS],
    ["a TeX hyphenation list", [TEX_HYPHEN_FILE], FORMAT_COMMANDS],
    [
      "TeX font map and format lists",
      [TEX_FONT_MAP_FILE, TEX_FORMAT_FILE],
      [UPDATE_TEXMF, UPDATE_UPDMAP, UPDATE_FMTUTIL, UPDATE_LANGUAGE, MKTEXLSR, UPDMAP, MKTEXLSR, FMTUTIL],
    ],
  ])("runAfterRestore with %s runs the TeX commands it needs", async (_case, restoredPaths, expected) => {
    const { commands } = await runTriggers(restoredPaths);

    expect(commands).toEqual(expected);
  });

  it("runAfterRestore disables the command timeout for trigger commands", async () => {
    // Regression: #368
    const { timeouts } = await runTriggers([TEX_FORMAT_FILE]);

    expect(timeouts).toEqual(FORMAT_COMMANDS.map(() => -1));
  });

  it.each([
    [
      "systemd handlers",
      [BINFMT_CONF, "/lib/binfmt.d/qemu-arm.conf"],
      [[SYSTEMD_BINFMT, "qemu-aarch64.conf", "qemu-arm.conf"]],
    ],
    [
      "binfmt-support handlers",
      ["/usr/share/binfmts/qemu-aarch64", "/usr/share/binfmts/qemu-arm"],
      [
        [UPDATE_BINFMTS, "--import", "qemu-aarch64"],
        [UPDATE_BINFMTS, "--import", "qemu-arm"],
      ],
    ],
    ["a file systemd-binfmt ignores", ["/usr/lib/binfmt.d/README"], []],
  ])("runAfterRestore with %s registers only those", async (_case, restoredPaths, expected) => {
    const { commands } = await runTriggers(restoredPaths);

    expect(commands).toEqual(expected);
  });

  it("runAfterRestore where the kernel takes no binfmt handlers registers nothing", async () => {
    fs.rmSync(path.join(root, BINFMT_REGISTER));

    const { commands, info } = await runTriggers([BINFMT_CONF]);

    expect(commands).toEqual([]);
    expect(info).not.toHaveBeenCalled();
  });

  it("runAfterRestore with several watched files runs each needed command once", async () => {
    const { commands } = await runTriggers([
      `${GIO_MODULES_DIR}/a.so`,
      SCHEMA_FILE,
      `${SCHEMAS_DIR}/other.gschema.xml`,
    ]);

    expect(commands).toEqual([SCHEMAS_COMMAND, GIO_COMMAND]);
  });

  it("runAfterRestore without the program on the runner runs nothing", async () => {
    fs.rmSync(path.join(root, SCHEMAS_PROGRAM));

    const { commands } = await runTriggers([SCHEMA_FILE]);

    expect(commands).toEqual([]);
  });

  it("runAfterRestore on an architecture without a multiarch name runs nothing", async () => {
    const { commands } = await runTriggers([SCHEMA_FILE], [], "riscv64");

    expect(commands).toEqual([]);
  });

  it("runAfterRestore running a trigger logs why in a notice", async () => {
    const { info } = await runTriggers([SCHEMA_FILE, `${SCHEMAS_DIR}/other.gschema.xml`]);

    expect(info).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(`${SCHEMA_FILE} and 1 more`), {
      notice: true,
    });
  });

  it("runAfterRestore with a needed trigger skipped runs nothing and logs a notice", async () => {
    const { commands, info } = await runTriggers([SCHEMA_FILE], ["glib-compile-schemas"]);

    expect(commands).toEqual([]);
    expect(info).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("unsafe_skip"), { notice: true });
  });

  it("runAfterRestore with an unneeded trigger skipped logs nothing", async () => {
    const { info } = await runTriggers(["/usr/bin/app"], ["glib-compile-schemas"]);

    expect(info).not.toHaveBeenCalled();
  });
});
