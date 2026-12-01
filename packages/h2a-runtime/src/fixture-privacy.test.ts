/**
 * Privacy guard for the Portfolios pane fixtures and tests.
 *
 * This repository is public: no real workstation data may enter it. The pane
 * suites run on a synthetic dataset (`fixtures/l5-owner`, same structure as
 * the accepted owner dataset: 48 workspaces, 23 pins, 6 portfolios) and on
 * synthetic names in their tests. This guard fails when any of those files
 * carries an owner home path, a client name, or a conversation id found in
 * the owner's real registry (checked by digest, see
 * `fixtures/privacy-denylist.json`: the ids themselves are never stored).
 */
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const SRC = dirname(fileURLToPath(import.meta.url));

/** Files of the pane that carried owner data before anonymization. */
const PANE_FILES = [
  "config.test.ts",
  "index.test.ts",
  "l5-acceptance-fixtures.ts",
  "native-terminal/op.test.ts",
  "native-terminal/pane-bottom-zone.test.ts",
  "native-terminal/pane-inc2.test.ts",
  "native-terminal/pane-inc4.test.ts",
  "native-terminal/pane-inc5-4.test.ts",
  "native-terminal/pane-inc5-5.test.ts",
  "native-terminal/pane-inc5.test.ts",
  "native-terminal/panel-containment.test.ts",
  "native-terminal/panel-l4-left.test.ts",
  "native-terminal/right-panel-navigation.test.ts",
  "native-terminal/right-panel-snapshot.test.ts",
  "native-terminal/right-panel.functional.test.ts",
  "native-terminal/right-panel.test.ts",
  "native-terminal/right-panel.ts",
  "native-terminal/session-view.test.ts",
  "native-terminal/station.functional.test.ts",
  "native-terminal/station.test.ts",
  "p0-supervisor.test.ts",
  "portfolio-l5-migrate.test.ts",
  "portfolio-l5.test.ts",
  "portfolio-l5.ts",
  "portfolio-migrate.ts",
  "portfolio-pin-writer.test.ts",
  "registry.test.ts",
  "restore-pane-perf.test.ts",
  "restore-plan.test.ts",
  "restore.ts",
];

const OWNER_HOME = ["", "home", "antoinefa"].join("/");
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;

type Finding = { file: string; kind: "owner-home" | "client-name" | "real-conv-id"; sample: string };

function loadDenylist(): ReadonlySet<string> {
  const raw = JSON.parse(readFileSync(join(SRC, "fixtures", "privacy-denylist.json"), "utf8")) as {
    algorithm: string;
    digests: string[];
  };
  expect(raw.algorithm).toBe("sha256-hex16");
  return new Set(raw.digests);
}

const digest = (id: string): string => createHash("sha256").update(id.toLowerCase()).digest("hex").slice(0, 16);

export function findPrivacyLeaks(file: string, text: string, denylist: ReadonlySet<string>): Finding[] {
  const findings: Finding[] = [];
  if (text.includes(OWNER_HOME)) findings.push({ file, kind: "owner-home", sample: OWNER_HOME });
  const client = /airbus/i.exec(text);
  if (client) findings.push({ file, kind: "client-name", sample: client[0] });
  for (const match of text.matchAll(UUID_RE)) {
    if (denylist.has(digest(match[0]))) {
      findings.push({ file, kind: "real-conv-id", sample: `${match[0].slice(0, 8)}…` });
    }
  }
  return findings;
}

function listFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? listFiles(path) : [path];
  });
}

describe("fixture privacy guard (public repository)", () => {
  const denylist = loadDenylist();

  it("detects an owner home path, a client name and a denylisted conversation id", () => {
    const fake = "f0000000-0000-4000-8000-00000000abcd";
    const probe = new Set([...denylist, digest(fake)]);
    const sample = `cwd: "${OWNER_HOME}/src/x", title: "AIRBUS", convId: "${fake}"`;
    expect(findPrivacyLeaks("sample", sample, probe).map((f) => f.kind).sort()).toEqual([
      "client-name",
      "owner-home",
      "real-conv-id",
    ]);
    expect(findPrivacyLeaks("clean", 'title: "Client", convId: "f0000000-0000-4000-8000-000000000001"', denylist)).toEqual([]);
  });

  it("keeps the synthetic L5 dataset and the pane files free of real workstation data", () => {
    const files = [
      ...listFiles(join(SRC, "fixtures", "l5-owner")),
      ...PANE_FILES.map((file) => join(SRC, file)),
    ];
    expect(files.length).toBeGreaterThan(PANE_FILES.length);
    const findings = files.flatMap((path) =>
      findPrivacyLeaks(relative(SRC, path), readFileSync(path, "utf8"), denylist),
    );
    expect(findings).toEqual([]);
  });
});
