/**
 * Reading and provenance for a page about to be published to the artifact host.
 */
import { createHash } from "node:crypto";
import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { isAbsolute } from "node:path";

/** Explicit read ceiling: a larger publish is refused outright, never truncated. */
export const MAX_PAGE_BYTES = 16 * 1024 * 1024;

/** The hook payload carries the whole page, so it needs headroom over the page ceiling. */
export const MAX_STDIN_BYTES = MAX_PAGE_BYTES + 1024 * 1024;

const MARKER = '<script type="application/json" data-focus-document>';

const sha256 = (text) => createHash("sha256").update(text).digest("hex");

/** Read a whole regular file through one descriptor, refusing rather than truncating past the ceiling. */
export function readPage(path) {
  if (typeof path !== "string" || !isAbsolute(path)) throw new Error("no absolute path given");
  let fd;
  try {
    fd = openSync(path, "r");
  } catch (error) {
    throw new Error(error?.code === "ENOENT" ? "missing file" : "unreadable file");
  }
  try {
    // fstat on the open descriptor: no window between the size check and the read.
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error("not a regular file");
    if (stat.size > MAX_PAGE_BYTES) throw new Error(`file too large (${stat.size} bytes > ${MAX_PAGE_BYTES})`);
    const buffer = Buffer.allocUnsafe(stat.size);
    let read = 0;
    while (read < stat.size) {
      const chunk = readSync(fd, buffer, read, stat.size - read, null);
      if (chunk === 0) break;
      read += chunk;
    }
    return buffer.subarray(0, read).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

/** Whether an HTML text carries the Focus build provenance: the payload script AND the build block. */
export function isFocusBuild(html) {
  if (typeof html !== "string") return false;
  const start = html.indexOf(MARKER);
  if (start < 0) return false;
  const end = html.indexOf("</script>", start);
  if (end < 0) return false;
  let payload;
  try {
    payload = JSON.parse(html.slice(start + MARKER.length, end));
  } catch {
    return false;
  }
  const build = payload?.build;
  return typeof build?.rendererVersion === "string" && build.rendererVersion.length > 0 &&
    typeof build?.documentDigest === "string" && /^sha256:[0-9a-f]{64}$/.test(build.documentDigest);
}

export { sha256 };
