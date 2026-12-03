import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import test from "node:test";
import { assertWorkPath, scopedTempEnv } from "@sentropic/h2a-runtime/scoped-temp";
import { createMcpServer } from "../dist/index.js";
import { inspectTempUsage } from "../dist/runtime/temp-usage.js";

async function fixture(t) {
  const base = await mkdtemp(join(tmpdir(), "h2a-temp-fixture-"));
  t.after(() => rm(base, { recursive: true, force: true }));
  const workspace = join(base, "repo");
  const proc = join(base, "proc-fixture");
  await Promise.all([mkdir(workspace), mkdir(proc)]);
  return { workspace, proc, base };
}

test("refuses a system temp workspace and routes all three variables to a supplied session scratchpad", async t => {
  const { base, workspace } = await fixture(t);
  assert.throws(() => assertWorkPath("/tmp/fictional-lane"), /refusing work under \/tmp/);
  const alias = join(base, "alias");
  await symlink("/tmp", alias);
  assert.throws(() => assertWorkPath(join(alias, "missing")), /refusing work under \/tmp/);
  const scratchpad = join(base, "scratchpad");
  const { TMPDIR, TMP, TEMP } = scopedTempEnv(workspace, "lane-a", scratchpad);
  assert.equal(TMPDIR, join(scratchpad, ".h2a-tmp", "lane-a"));
  assert.equal(TMP, TMPDIR);
  assert.equal(TEMP, TMPDIR);
});

test("reports an attributed descendant and its open temp file, then OK when it exits", { skip: process.platform !== "linux" }, async t => {
  const { base, workspace, proc } = await fixture(t);
  const makeProcess = async (pid, parent, cwd, env) => {
    const dir = join(proc, String(pid));
    await mkdir(join(dir, "fd"), { recursive: true });
    await Promise.all([
      symlink(cwd, join(dir, "cwd")), writeFile(join(dir, "comm"), "fictional-agent\n"),
      writeFile(join(dir, "stat"), `${pid} (fictional-agent) S ${parent}\n`),
      writeFile(join(dir, "environ"), env),
    ]);
    return dir;
  };
  await makeProcess(100, 1, workspace, "");
  const offender = await makeProcess(101, 100, base, "TMPDIR=/tmp/fictional-lane\0");
  await symlink("/tmp/fictional-lane/output.txt (deleted)", join(offender, "fd", "3"));
  await makeProcess(102, 1, base, "TEMP=/tmp/unrelated\0");
  const report = await inspectTempUsage(workspace, proc);
  assert.equal(report.status, "OFFENDERS");
  assert.deepEqual(report.processes, [{
    pid: 101, command: "fictional-agent", references: [
      { source: "TMPDIR", path: "/tmp/fictional-lane" },
      { source: "fd", path: "/tmp/fictional-lane/output.txt" },
    ],
  }]);
  assert.deepEqual(report.files, ["/tmp/fictional-lane/output.txt"]);
  await rm(offender, { recursive: true });
  assert.deepEqual(await inspectTempUsage(workspace, proc), {
    ok: true, status: "OK", workspace, processes: [], files: [],
  });
  const server = createMcpServer({ root: join(base, "bus"), workspaceRoot: workspace });
  assert.ok(server.listTools().some(tool => tool.name === "h2a_doctor_no_tmp"));
  const mcpReport = await server.callTool("h2a_doctor_no_tmp", {});
  assert.equal(mcpReport.workspace, workspace);
  assert.equal(mcpReport.status, "OK");
});
