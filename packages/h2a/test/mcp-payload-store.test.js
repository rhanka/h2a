/**
 * L1 unit tests for the durable payload-recovery store (green completer; it does
 * not import the whole runtime, only the module under test). It proves atomic
 * persistence, chunked reads, integrity, restrictive perms, tenant isolation and
 * the typed read errors — the pieces the transport-level regression relies on.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs, { mkdtempSync, rmSync, statSync } from "node:fs";
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { establishWriterControl, resolveMutationFlock, updateWriterControl, writerDirectory } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/handover/mutation";
import { createPayloadStore, PAYLOAD_MAX_READ_BYTES, PAYLOAD_ROOT_QUOTA_BYTES } from "@sentropic/cluster-mesh/workstation/local/h2a/runtime/mcp/payload-store";

function freshRoot() {
  return mkdtempSync(join(tmpdir(), "h2a-payload-"));
}

function sha256(buf) {
  return `sha256:${createHash("sha256").update(buf).digest("hex")}`;
}

test('writes below quota avoid expiry metadata scans while pressure reclaims only expired bytes', t => {
  const root=freshRoot(), directory=join(root,'mcp-payloads');
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const original=fs.readFileSync;
  let metadataReads=0;
  t.mock.method(fs,'readFileSync',function(path,...args){
    if(typeof path==='string'&&path.startsWith(directory+'/')&&path.endsWith('.json'))metadataReads++;
    return Reflect.apply(original,this,[path,...args]);
  });
  syncBuiltinESMExports();
  t.after(()=>{t.mock.restoreAll();syncBuiltinESMExports();});
  t.mock.method(performance,'now',()=>0);
  const store=createPayloadStore(root), first=store.persistOutput(Buffer.from('first'));
  const second=store.persistOutput(Buffer.from('live'));
  assert.equal(metadataReads,0,'ordinary writes must measure bytes without parsing all expiry records');
  const bin=join(directory,first.ref+'.bin'), meta=join(directory,first.ref+'.json');
  fs.truncateSync(bin,PAYLOAD_ROOT_QUOTA_BYTES);
  assert.throws(()=>store.persistOutput(Buffer.from('refused')),error=>error.cause==='quota_exceeded');
  assert.ok(metadataReads>0,'quota pressure must run the real expiry sweep');
  assert.equal(fs.existsSync(bin),true,'a live oversized payload must never be evicted');
  const expired=JSON.parse(original(meta,'utf8'));
  fs.writeFileSync(meta,JSON.stringify({...expired,expiresAt:new Date(0).toISOString()}));
  const accepted=store.persistOutput(Buffer.from('accepted'));
  assert.equal(fs.existsSync(bin),false);
  assert.equal(store.readPayload(first.ref,0,1024).error,'payload_not_found');
  assert.equal(Buffer.from(store.readPayload(second.ref,0,1024).data,'base64').toString(),'live');
  assert.equal(Buffer.from(store.readPayload(accepted.ref,0,1024).data,'base64').toString(),'accepted');
});

test('automatic expiry maintenance advances monotonically and explicit sweeps stay immediate', t => {
  const root=freshRoot(), directory=join(root,'mcp-payloads');
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  let clock=0;
  t.mock.method(performance,'now',()=>clock);
  const store=createPayloadStore(root), first=store.persistOutput(Buffer.from('expired'));
  const expire=ref=>{
    const path=join(directory,ref.ref+'.json'), meta=JSON.parse(fs.readFileSync(path,'utf8'));
    fs.writeFileSync(path,JSON.stringify({...meta,expiresAt:new Date(0).toISOString()}));
  };
  expire(first);
  const live=store.persistOutput(Buffer.from('live'));
  assert.equal(store.readPayload(first.ref,0,1024).error,'payload_expired');
  clock=30001;
  const third=store.persistOutput(Buffer.from('third'));
  assert.equal(store.readPayload(first.ref,0,1024).error,'payload_not_found');
  expire(third);
  assert.equal(store.sweepExpired(),1);
  assert.equal(store.readPayload(third.ref,0,1024).error,'payload_not_found');
  assert.equal(Buffer.from(store.readPayload(live.ref,0,1024).data,'base64').toString(),'live');
  store.persistOutput(Buffer.from('cold metadata for the slow scan'));
  const read=fs.readFileSync;
  let reads=0;
  t.mock.method(fs,'readFileSync',function(path,...args){
    if(typeof path==='string'&&path.startsWith(directory+'/')&&path.endsWith('.json')){clock+=60000;reads++;}
    return Reflect.apply(read,this,[path,...args]);
  });
  syncBuiltinESMExports();
  t.after(()=>{t.mock.restoreAll();syncBuiltinESMExports();});
  store.sweepExpired();
  assert.ok(reads>0,'the simulated slow scan must actually read cold metadata');
  const before=reads;
  store.persistOutput(Buffer.from('after a slow sweep'));
  assert.equal(reads,before,'the next write must measure its interval from sweep completion');
});

test('repeated sweeps reuse unchanged live expiry metadata and revalidate external replacements', t => {
  const root=freshRoot(), directory=join(root,'mcp-payloads');
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const store=createPayloadStore(root);
  const refs=Array.from({length:24},(_,n)=>store.persistOutput(Buffer.from(String(n))));
  const original=fs.readFileSync;
  let reads=0;
  t.mock.method(fs,'readFileSync',function(path,...args){
    if(typeof path==='string'&&path.startsWith(directory+'/')&&path.endsWith('.json'))reads++;
    return Reflect.apply(original,this,[path,...args]);
  });
  syncBuiltinESMExports();
  t.after(()=>{t.mock.restoreAll();syncBuiltinESMExports();});
  assert.equal(store.sweepExpired(),0);
  const cold=reads;
  assert.ok(cold>=refs.length,'the first sweep must read the real metadata');
  assert.equal(store.sweepExpired(),0);
  assert.equal(reads,cold,'a warm sweep must not reparse every unchanged live record');
  const path=join(directory,refs[0].ref+'.json'), old=fs.statSync(path);
  const live=JSON.parse(original(path,'utf8'));
  const expired={...live,expiresAt:new Date(0).toISOString()};
  const bytes=JSON.stringify(expired)+'\n';
  assert.equal(Buffer.byteLength(bytes),old.size,'replacement retains the same size');
  fs.writeFileSync(path+'.replacement',bytes,{mode:0o600});
  fs.utimesSync(path+'.replacement',old.atime,old.mtime);
  fs.renameSync(path+'.replacement',path);
  assert.equal(store.sweepExpired(),1,'same-sized replacement with restored mtime is observed');
  assert.equal(fs.existsSync(join(directory,refs[0].ref+'.bin')),false);
  const third=join(directory,refs[2].ref+'.json'), beforeEdit=fs.statSync(third);
  const thirdMeta=JSON.parse(original(third,'utf8'));
  fs.writeFileSync(third,JSON.stringify({...thirdMeta,expiresAt:new Date(0).toISOString()})+'\n');
  fs.utimesSync(third,beforeEdit.atime,beforeEdit.mtime);
  assert.equal(store.sweepExpired(),1,'same-inode edits with restored mtime invalidate the cached parse');
  assert.equal(fs.existsSync(join(directory,refs[2].ref+'.bin')),false);
  assert.equal(store.readPayload(refs[1].ref,0,1024).error,undefined);
  const second=join(directory,refs[1].ref+'.json');
  fs.writeFileSync(second,'invalid metadata');
  assert.equal(store.sweepExpired(Date.now()+48*60*60*1000),refs.length-3);
  assert.equal(fs.existsSync(join(directory,refs[1].ref+'.bin')),true,'corrupt external metadata never authorizes deletion');
});

/** Read a ref end-to-end in chunks and reassemble the bytes. */
function readAll(store, ref, chunk = PAYLOAD_MAX_READ_BYTES) {
  const parts = [];
  let offset = 0;
  for (let guard = 0; guard < 100000; guard += 1) {
    const r = store.readPayload(ref, offset, chunk);
    assert.ok(!("error" in r), `read at ${offset}: ${r.error ?? "ok"}`);
    parts.push(Buffer.from(r.data, "base64"));
    if (r.nextOffset === null) {
      assert.equal(offset + parts[parts.length - 1].length, r.totalBytes);
      return { bytes: Buffer.concat(parts), sha256: r.sha256, totalBytes: r.totalBytes };
    }
    assert.equal(r.nextOffset, offset + parts[parts.length - 1].length);
    offset = r.nextOffset;
  }
  throw new Error("read did not terminate");
}

test("persist + chunked read reproduces the bytes and verifies sha256", () => {
  const root = freshRoot();
  try {
    const store = createPayloadStore(root);
    // > 3 chunks so the loop and offset arithmetic are exercised.
    const original = Buffer.from("é".repeat(90000), "utf8"); // multibyte, ~180 kB
    const ref = store.persistOutput(original);
    assert.match(ref.ref, /^[0-9a-f]{64}$/, "ref is a 256-bit hex capability");
    assert.equal(ref.totalBytes, original.length);
    assert.equal(ref.sha256, sha256(original));

    const got = readAll(store, ref.ref);
    assert.ok(got.bytes.equals(original), "reassembled bytes are byte-identical");
    assert.equal(got.sha256, sha256(original));
    assert.equal(sha256(got.bytes), got.sha256);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("store directory is 0700 and payload files are 0600", () => {
  const root = freshRoot();
  try {
    const store = createPayloadStore(root);
    const ref = store.persistOutput(Buffer.from("secret-ish output"));
    const dir = join(root, "mcp-payloads");
    assert.equal(statSync(dir).mode & 0o777, 0o700, "payload dir is private");
    assert.equal(statSync(join(dir, `${ref.ref}.bin`)).mode & 0o777, 0o600, "payload file is 0600");
    assert.equal(statSync(join(dir, `${ref.ref}.json`)).mode & 0o777, 0o600, "meta file is 0600");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("typed read errors: not_found, invalid_offset", () => {
  const root = freshRoot();
  try {
    const store = createPayloadStore(root);
    const bad = store.readPayload("f".repeat(64), 0, 1024);
    assert.equal(bad.error, "payload_not_found");
    const notHex = store.readPayload("../etc/passwd", 0, 1024);
    assert.equal(notHex.error, "payload_not_found", "a non-ref path never resolves");

    const ref = store.persistOutput(Buffer.from("abc"));
    const past = store.readPayload(ref.ref, 4, 1024);
    assert.equal(past.error, "invalid_offset", "offset past total is rejected");
    // offset === total returns an empty terminal chunk, not an error.
    const end = store.readPayload(ref.ref, 3, 1024);
    assert.ok(!("error" in end));
    assert.equal(end.nextOffset, null);
    assert.equal(end.data, "");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("two roots are isolated: one store cannot read another's ref", () => {
  const rootA = freshRoot();
  const rootB = freshRoot();
  try {
    const storeA = createPayloadStore(rootA);
    const storeB = createPayloadStore(rootB);
    const refA = storeA.persistOutput(Buffer.from("tenant-A only"));
    // B has its own namespace; A's ref is not in B's directory.
    const cross = storeB.readPayload(refA.ref, 0, 1024);
    assert.equal(cross.error, "payload_not_found", "cross-tenant recovery is refused");
    // A can still read it.
    const own = storeA.readPayload(refA.ref, 0, 1024);
    assert.ok(!("error" in own));
  } finally {
    rmSync(rootA, { recursive: true, force: true });
    rmSync(rootB, { recursive: true, force: true });
  }
});

test("maxBytes is capped at 65536 and never cuts a chunk mid-read", () => {
  const root = freshRoot();
  try {
    const store = createPayloadStore(root);
    const original = Buffer.alloc(200000, 0x41);
    const ref = store.persistOutput(original);
    const r = store.readPayload(ref.ref, 0, 10_000_000); // ask for more than the cap
    assert.ok(!("error" in r));
    assert.ok(Buffer.from(r.data, "base64").length <= PAYLOAD_MAX_READ_BYTES, "chunk never exceeds 64 KiB");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("read-only payload quota and expiry scans run outside the global writer mutation lock while mutations still enforce the barrier and quota", (t) => {
  const base = freshRoot();
  const root = join(base, "store");
  const state = join(base, "state");
  fs.mkdirSync(root, { mode: 0o700 });
  fs.mkdirSync(state, { mode: 0o700 });
  t.after(() => rmSync(base, { recursive: true, force: true }));

  establishWriterControl(root, state);
  const store = createPayloadStore(root);
  const dir = join(root, "mcp-payloads");
  const lockFile = join(writerDirectory(root), ".mutation.lock");
  const flock = resolveMutationFlock();

  const isMutationLockHeld = () => {
    const fd = fs.openSync(lockFile, fs.constants.O_RDWR | fs.constants.O_NOFOLLOW);
    try {
      const res = spawnSync(flock, ["--nonblock", "--exclusive", "3"], {
        stdio: ["ignore", "ignore", "ignore", fd],
        env: {}
      });
      return res.status !== 0;
    } finally {
      fs.closeSync(fd);
    }
  };

  // Seed initial payloads so the directory and quota watermark exist.
  const seeded = Array.from({ length: 4 }, (_, i) => store.persistOutput(Buffer.from(`seed-${i}`)));

  let persistScanFree = 0;
  let persistScanHeld = 0;
  let sweepScanFree = 0;
  let sweepScanHeld = 0;
  let mode = "";

  const origStatSync = fs.statSync;
  const origLstatSync = fs.lstatSync;
  t.mock.method(fs, "statSync", function (p, ...args) {
    if (mode === "persist" && typeof p === "string" && p.startsWith(dir + "/")) {
      if (isMutationLockHeld()) persistScanHeld++;
      else persistScanFree++;
    }
    return Reflect.apply(origStatSync, this, [p, ...args]);
  });
  t.mock.method(fs, "lstatSync", function (p, ...args) {
    if (mode === "sweep" && typeof p === "string" && p.startsWith(dir + "/") && p.endsWith(".json")) {
      if (isMutationLockHeld()) sweepScanHeld++;
      else sweepScanFree++;
    }
    return Reflect.apply(origLstatSync, this, [p, ...args]);
  });
  syncBuiltinESMExports();
  t.after(() => {
    mode = "";
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });

  mode = "persist";
  store.persistOutput(Buffer.from("below-quota-write"));
  mode = "";
  assert.ok(persistScanFree >= seeded.length * 2, `expected unlocked dirBytes scan, saw free=${persistScanFree} held=${persistScanHeld}`);
  assert.equal(persistScanHeld, 0, "below-quota persistOutput must not scan directory entries while holding the global mutation lock");

  mode = "sweep";
  assert.equal(store.sweepExpired(), 0);
  mode = "";
  assert.ok(sweepScanFree >= seeded.length, `expected unlocked sweepExpired scan, saw free=${sweepScanFree} held=${sweepScanHeld}`);
  assert.equal(sweepScanHeld, 0, "sweepExpired with no expired entries must not scan metadata while holding the global mutation lock");

  // Concurrent quota safety: if a racing writer or external truncation fills quota
  // after the unlocked pre-scan (or if the watermark is corrupt/missing), persistOutput
  // must fail closed inside the lock and enforce PAYLOAD_ROOT_QUOTA_BYTES.
  const bin0 = join(dir, `${seeded[0].ref}.bin`);
  const origWrite = fs.writeFileSync;
  const watermarkPath = join(dir, ".quota-written");
  fs.writeFileSync(watermarkPath, "corrupt-not-a-number\n", { mode: 0o600 });
  fs.truncateSync(bin0, PAYLOAD_ROOT_QUOTA_BYTES);
  assert.throws(() => store.persistOutput(Buffer.from("over-quota")), (err) => err.cause === "quota_exceeded");
  fs.truncateSync(bin0, 6);
  // Watermark recovers cleanly after a valid write.
  const recovered = store.persistOutput(Buffer.from("recovered"));
  assert.equal(Buffer.from(store.readPayload(recovered.ref, 0, 1024).data, "base64").toString(), "recovered");
  assert.ok(typeof origWrite === "function");

  // Barrier enforcement: both persistOutput and sweepExpired must still fail closed under BARRIER.
  const meta1 = join(dir, `${seeded[1].ref}.json`);
  const parsedMeta1 = JSON.parse(fs.readFileSync(meta1, "utf8"));
  fs.writeFileSync(meta1, JSON.stringify({ ...parsedMeta1, expiresAt: new Date(0).toISOString() }) + "\n");
  updateWriterControl(root, { gate: "BARRIER", handoverId: "h-payload-barrier" });
  assert.throws(() => store.persistOutput(Buffer.from("blocked")), /store_admission_closed/);
  assert.throws(() => store.sweepExpired(), /store_admission_closed/);
  assert.equal(fs.existsSync(meta1), true, "barrier must prevent sweepExpired from unlinking files");
});
