#!/usr/bin/env -S node --experimental-strip-types
/**
 * Fails when AGENTS.md, CONTRIBUTING.md or README.md no longer matches the repo:
 *   1. every `npm run <script>` names a script in package.json,
 *   2. every relative link resolves,
 *   3. the README input and output tables list exactly what action.yml declares,
 *   4. the CONTRIBUTING.md "Triggers:" line names exactly the events of ci.yml.
 *
 * A pass does not prove the prose is accurate; it only covers the facts above.
 *
 * Usage: check_doc_drift.mts
 */

import fs from "node:fs";
import path from "node:path";
import { parse } from "yaml";
import { fail, logSuccess, ROOT_DIR, runMain } from "../lib/devopslib.mts";

const DOCS = ["AGENTS.md", "CONTRIBUTING.md", "README.md"];
const NPM_RUN_PATTERN = /npm run (?:-s )?([\w:-]+)/g;
/** Targets of Markdown links and HTML href/src attributes. */
const LINK_PATTERN = /(?:\]\(|(?:href|src)=")([^)"\s]+)/g;
const URL_OR_ANCHOR_PATTERN = /^(?:[a-z][a-z+.-]*:|#)/i;

/** The first capture group of every match of `pattern` in `text`. */
function captures(text: string, pattern: RegExp): string[] {
  return [...text.matchAll(pattern)].flatMap((match) => match[1] ?? []);
}

function missingScripts(doc: string, text: string, scripts: string[]): string[] {
  return captures(text, NPM_RUN_PATTERN)
    .filter((name) => !scripts.includes(name))
    .map((name) => `${doc}: no package.json script "${name}"`);
}

function brokenLinks(doc: string, text: string, rootDir: string): string[] {
  return captures(text, LINK_PATTERN)
    .filter((target) => !URL_OR_ANCHOR_PATTERN.test(target))
    .filter((target) => !fs.existsSync(path.join(rootDir, target.replace(/#.*$/, ""))))
    .map((target) => `${doc}: broken link "${target}"`);
}

/** The backticked names in the first column of the table under `heading`. */
function tableNames(text: string, heading: string): string[] {
  const section = text.split(`\n### ${heading}\n`)[1]?.split("\n#")[0] ?? "";
  return captures(section, /^\| `([^`]+)`/gm);
}

function mismatch(label: string, documented: string[], actual: string[]): string[] {
  const expected = actual.toSorted().join(", ");
  const found = documented.toSorted().join(", ");
  return expected === found ? [] : [`${label}: documents [${found}], repo has [${expected}]`];
}

/** Returns one message per place the docs under `rootDir` disagree with the repo. */
export function findDocDrift(rootDir: string): string[] {
  const read = (file: string): string => fs.readFileSync(path.join(rootDir, file), "utf8");
  const scripts = Object.keys((JSON.parse(read("package.json")) as { scripts: object }).scripts);
  const action = parse(read("action.yml")) as { inputs: object; outputs: object };
  const ci = parse(read(".github/workflows/ci.yml")) as { on: object };
  const readme = read("README.md");
  // The bullet may wrap onto indented lines.
  const triggers = read("CONTRIBUTING.md").match(/^- Triggers: .*(?:\n {2}.*)*/m)?.[0] ?? "";

  return [
    ...DOCS.flatMap((doc) => {
      const text = read(doc);
      return [...missingScripts(doc, text, scripts), ...brokenLinks(doc, text, rootDir)];
    }),
    ...mismatch("README.md Inputs", tableNames(readme, "Inputs"), Object.keys(action.inputs)),
    ...mismatch("README.md Outputs", tableNames(readme, "Outputs"), Object.keys(action.outputs)),
    ...mismatch("CONTRIBUTING.md Triggers", captures(triggers, /`([a-z_]+)`/g), Object.keys(ci.on)),
  ];
}

function main(): void {
  const drift = findDocDrift(ROOT_DIR);
  if (drift.length > 0) {
    fail(`Documentation drift:\n${drift.join("\n")}`);
  }

  logSuccess("Documentation matches the repo.");
}

// Run only as a script, so tests can import findDocDrift.
if (import.meta.main) {
  await runMain(main, 1);
}
