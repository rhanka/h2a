import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const dockerfile = readFileSync(new URL("../../../Dockerfile", import.meta.url), "utf8");
const dockerignore = readFileSync(new URL("../../../.dockerignore", import.meta.url), "utf8");

test("Docker builder copies the root build scripts before npm run build", () => {
  const scriptsCopy = /^COPY (.+) scripts\/$/m.exec(dockerfile);
  assert.ok(scriptsCopy, "Dockerfile must copy the root build scripts into scripts/");
  const copyIndex = dockerfile.indexOf(scriptsCopy[0]);
  const buildIndex = dockerfile.indexOf("RUN npm run build");
  assert.ok(copyIndex < buildIndex, "the build scripts must be copied before npm run build");

  for (const script of ["clean-workspace-dist.mjs", "copy-vendored-engram-live.mjs", "generate-mcp-descriptor.mjs"]) {
    assert.match(scriptsCopy[1], new RegExp(`scripts/${script.replaceAll(".", "\\.")}`), `npm run build needs scripts/${script}`);
    assert.match(
      dockerignore,
      new RegExp(`^!scripts/${script.replaceAll(".", "\\.")}$`, "m"),
      `.dockerignore must keep scripts/${script} in the Docker context`,
    );
  }
});

// --- hardened base images (owner decision 2026-11-07): ghcr.io/rhanka/base/* ---

/**
 * Every image reference must name the Node 26 track and be pinned by digest.
 * The digest is the only thing that selects the image, so a missing `@sha256:`
 * would silently follow a moving tag.
 */
const BASE_PIN = /^ghcr\.io\/rhanka\/base\/([a-z0-9][a-z0-9-]*):26@sha256:[0-9a-f]{64}$/;

/** Tokens that would reintroduce a Python interpreter, a compiler or a package manager. */
const FORBIDDEN = [
  [/\bpython[0-9.]*\b/, "Python interpreter"],
  [/\bmake\b/, "make"],
  [/g\+\+/, "g++"],
  [/\bapk\b/, "apk (package manager)"],
  [/\bapt(-get)?\b/, "apt (package manager)"],
  [/\bnode-gyp\b/, "node-gyp"],
];

/** Split a Dockerfile into logical instructions, dropping comments and continuations. */
function instructions(text) {
  const logical = [];
  let pending = "";
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    pending = pending === "" ? line : `${pending} ${line}`;
    if (pending.endsWith("\\")) {
      pending = pending.slice(0, -1).trimEnd();
      continue;
    }
    logical.push(pending);
    pending = "";
  }
  if (pending !== "") logical.push(pending);
  return logical;
}

function parseStages(text) {
  const stages = [];
  for (const instruction of instructions(text)) {
    const from = /^FROM\s+(\S+)(?:\s+AS\s+(\S+))?$/i.exec(instruction);
    if (from) {
      stages.push({ image: from[1], name: from[2] ?? `stage${stages.length}`, instructions: [] });
      continue;
    }
    assert.ok(stages.length > 0, `instruction before the first FROM: ${instruction}`);
    stages.at(-1).instructions.push(instruction);
  }
  return stages;
}

function stageByName(stages, name) {
  const stage = stages.find((candidate) => candidate.name === name);
  assert.ok(stage, `no stage named ${name}`);
  return stage;
}

const DOCKERFILES = [
  ["Dockerfile", dockerfile],
  ["apps/control-plane/Dockerfile", readFileSync(new URL("../../../apps/control-plane/Dockerfile", import.meta.url), "utf8")],
];

for (const [label, text] of DOCKERFILES) {
  test(`${label}: every FROM is a digest-pinned hardened base image on the Node 26 track`, () => {
    const stages = parseStages(text);
    assert.ok(stages.length >= 2, "a shell-less runtime needs at least one build stage");
    for (const stage of stages) {
      const pinned = BASE_PIN.exec(stage.image);
      assert.ok(
        pinned,
        `stage "${stage.name}" must be FROM ghcr.io/rhanka/base/<image>:26@sha256:<digest>, got ${stage.image}`,
      );
      assert.ok(
        ["node", "node-dev"].includes(pinned[1]),
        `stage "${stage.name}" uses ${stage.image}; only base/node and base/node-dev are in the programme`,
      );
    }
  });

  test(`${label}: no Python, no compiler, no package manager in any stage`, () => {
    for (const stage of parseStages(text)) {
      for (const instruction of stage.instructions) {
        for (const [pattern, what] of FORBIDDEN) {
          assert.doesNotMatch(instruction, pattern, `stage "${stage.name}" reintroduces ${what}: ${instruction}`);
        }
      }
    }
  });

  test(`${label}: the runtime is base/node and runs no instruction (no shell)`, () => {
    const stages = parseStages(text);
    const runtime = stageByName(stages, "runtime");
    assert.match(runtime.image, /^ghcr\.io\/rhanka\/base\/node:26@sha256:[0-9a-f]{64}$/);
    assert.deepEqual(
      runtime.instructions.filter((instruction) => /^RUN\b/i.test(instruction)),
      [],
      "base/node has no shell: the runtime stage cannot RUN anything",
    );
    const entrypoint = runtime.instructions.filter((instruction) => /^ENTRYPOINT\b/i.test(instruction));
    assert.equal(entrypoint.length, 1);
    assert.match(entrypoint[0], /^ENTRYPOINT \["\/usr\/bin\/node", /, "ENTRYPOINT must exec node on a file");
  });

  test(`${label}: installs are npm ci --ignore-scripts, and only prod prunes devDependencies`, () => {
    const stages = parseStages(text);
    const installs = stages.flatMap((stage) =>
      stage.instructions
        .filter((instruction) => /^RUN\s+npm\s+(ci|install)\b/.test(instruction))
        .map((instruction) => ({ stage: stage.name, instruction })),
    );
    assert.ok(installs.length >= 2, "expected a build install and a production install");
    for (const { stage, instruction } of installs) {
      assert.match(instruction, /^RUN\s+npm ci\b/, `stage "${stage}" must use npm ci: ${instruction}`);
      assert.match(instruction, /--ignore-scripts\b/, `stage "${stage}" must not run install scripts: ${instruction}`);
    }
    const prod = stageByName(stages, "prod");
    assert.ok(
      prod.instructions.some((instruction) => /^RUN\s+npm ci\b/.test(instruction) && instruction.includes("--omit=dev")),
      "the prod stage must install the production dependency closure only",
    );
  });

  test(`${label}: the runtime copies the prepared production tree, never sources`, () => {
    const runtime = stageByName(parseStages(text), "runtime");
    const copies = runtime.instructions.filter((instruction) => /^COPY\b/i.test(instruction));
    assert.ok(copies.length > 0, "the runtime must copy the prepared tree");
    for (const copy of copies) {
      assert.match(copy, /--from=prod\b/, `the runtime may only copy the prod stage: ${copy}`);
      assert.doesNotMatch(copy, /(^|[\s/])src(\/|\s*$)/, `the runtime must not copy sources: ${copy}`);
      assert.doesNotMatch(copy, /devDependencies/, `the runtime must not copy devDependencies: ${copy}`);
    }
  });
}

test("Dockerfile: node-pty is excluded from the image instead of built by node-gyp", () => {
  const stages = parseStages(dockerfile);
  const removals = stages.flatMap((stage) =>
    stage.instructions.filter((instruction) => /^RUN\b/.test(instruction) && /rm -rf .*node_modules\/node-pty\b/.test(instruction)),
  );
  assert.equal(removals.length, 1, "one build stage must drop node-pty (no Linux prebuild, no compiler, zero Python)");
  const runtimeUsage = stageByName(stages, "runtime").instructions.filter((instruction) => /node-pty/.test(instruction));
  assert.deepEqual(runtimeUsage, [], "the runtime cannot depend on node-pty: it is lazy and reports itself unavailable");
});
