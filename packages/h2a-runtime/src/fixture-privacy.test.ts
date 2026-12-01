/**
 * Privacy guard for the runtime tests and fixtures.
 *
 * This repository is public: no real workstation data may enter it. The guard
 * walks EVERY `src/**\/*.test.ts` and every file under `src/fixtures/` and
 * fails when one of them carries:
 * - the owner home path;
 * - a real project, workspace, conductor or client name of the owner dataset;
 * - a conversation id found in the owner registry.
 * Names and ids are checked by digest only (`fixtures/privacy-denylist.json`):
 * neither the names nor the ids are written in this repository. Public product
 * names and generic words listed in `publicNames` stay allowed in clear.
 */
import { createHash, randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const SRC = dirname(fileURLToPath(import.meta.url));
const OWNER_HOME = ["", "home", ["antoine", "fa"].join("")].join("/");
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

/**
 * Sealed contract fixture inherited from main: its MANIFEST.sha256 binds the
 * bytes, and the owner path is a documentation reference inside it. Only the
 * owner-home check skips it; names and ids are still checked.
 */
const SEALED_OWNER_PATH_REFERENCE = "fixtures/session-content/v3/policy-proof/remote-session-contract-manifest.v1.json";

type Denylist = {
  readonly names: ReadonlySet<string>;
  readonly convIds: ReadonlySet<string>;
  readonly publicNames: ReadonlySet<string>;
};
type Finding = { file: string; kind: "owner-home" | "real-name" | "real-conv-id"; sample: string };

const digest = (value: string): string => createHash("sha256").update(value).digest("hex").slice(0, 16);

function loadDenylist(): Denylist {
  const raw = JSON.parse(readFileSync(join(SRC, "fixtures", "privacy-denylist.json"), "utf8")) as {
    algorithm: string;
    publicNames: { names: string[] };
    nameDigests: string[];
    convIdDigests: string[];
  };
  expect(raw.algorithm).toBe("sha256-hex16");
  return {
    names: new Set(raw.nameDigests),
    convIds: new Set(raw.convIdDigests),
    publicNames: new Set(raw.publicNames.names),
  };
}

/**
 * Normalized lower-case words of a text: camelCase and snake_case are split,
 * and every contiguous run of a hyphenated word is a candidate (`h2a-x-y`
 * yields `h2a`, `x`, `y`, `h2a-x`, `x-y`, `h2a-x-y`), as are its dotted parts.
 */
export function candidateWords(text: string): Set<string> {
  const normalized = text
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/_/g, " ")
    .toLowerCase();
  const words = new Set<string>();
  for (const match of normalized.matchAll(/[a-z0-9à-ÿ]+(?:[-.][a-z0-9à-ÿ]+)*/g)) {
    const parts = match[0].split("-");
    for (let i = 0; i < parts.length; i += 1) {
      for (let j = i + 1; j <= parts.length; j += 1) {
        const word = parts.slice(i, j).join("-");
        words.add(word);
        for (const dotted of word.split(".")) words.add(dotted);
      }
    }
  }
  return words;
}

export function findPrivacyLeaks(
  file: string,
  text: string,
  denylist: Denylist,
  options: { readonly checkOwnerHome?: boolean } = {},
): Finding[] {
  const findings: Finding[] = [];
  if (options.checkOwnerHome !== false && text.includes(OWNER_HOME)) {
    findings.push({ file, kind: "owner-home", sample: "<owner home>" });
  }
  for (const word of candidateWords(text)) {
    if (!denylist.publicNames.has(word) && denylist.names.has(digest(word))) {
      findings.push({ file, kind: "real-name", sample: `sha256:${digest(word)}` });
    }
  }
  for (const match of text.matchAll(UUID_RE)) {
    if (denylist.convIds.has(digest(match[0].toLowerCase()))) {
      findings.push({ file, kind: "real-conv-id", sample: `sha256:${digest(match[0].toLowerCase())}` });
    }
  }
  return findings;
}

function listFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? listFiles(join(dir, entry.name)) : [join(dir, entry.name)],
  );
}

describe("privacy guard (public repository): runtime tests and fixtures", () => {
  const denylist = loadDenylist();

  it("detects an owner home path, a denylisted name and a denylisted conversation id built at run time", () => {
    // Fabricated at run time: a random name and a random id, denylisted by digest.
    const name = `n${randomBytes(4).toString("hex")}`;
    const convId = `f0000000-0000-4000-8000-${randomBytes(6).toString("hex")}`;
    const probe: Denylist = {
      names: new Set([...denylist.names, digest(name)]),
      convIds: new Set([...denylist.convIds, digest(convId)]),
      publicNames: denylist.publicNames,
    };
    const sample = `cwd: "${OWNER_HOME}/src/x", label: "h2a-${name}-worker", const ${name.toUpperCase()}_CONV = "${convId}"`;
    expect(new Set(findPrivacyLeaks("sample", sample, probe).map((f) => f.kind))).toEqual(
      new Set(["owner-home", "real-name", "real-conv-id"]),
    );
    expect(findPrivacyLeaks("clean", `label: "h2a-p06-a", convId: "${convId}"`, denylist)).toEqual([]);
  });

  it("finds no real workstation data in any src/**/*.test.ts or src/fixtures/** file", () => {
    const all = listFiles(SRC);
    const files = all.filter(
      (path) => path.endsWith(".test.ts") || relative(SRC, path).startsWith(`fixtures/`),
    );
    expect(files.length).toBeGreaterThan(200);
    const findings = files.flatMap((path) => {
      const rel = relative(SRC, path);
      return findPrivacyLeaks(rel, readFileSync(path, "utf8"), denylist, {
        checkOwnerHome: rel !== SEALED_OWNER_PATH_REFERENCE,
      });
    });
    expect(findings).toEqual([]);
  });
});
