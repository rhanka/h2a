import { closeSync, constants, fstatSync, openSync, readlinkSync, type Stats } from "node:fs";
import { resolve, sep } from "node:path";

export function inTranscriptStore(path: string, roots: readonly string[]): boolean {
  return roots.some((root) => {
    const absolute = resolve(root);
    return path.startsWith(absolute.endsWith(sep) ? absolute : absolute + sep);
  });
}

export function withTranscriptFile<T>(
  path: string, roots: readonly string[], read: (fd: number, stat: Stats, openedPath: string) => T, viaProcessFd = false,
): T | undefined {
  if (!viaProcessFd && !inTranscriptStore(resolve(path), roots)) return undefined;
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | (viaProcessFd ? 0 : constants.O_NOFOLLOW));
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.uid !== process.getuid?.()) return undefined;
    // Verify the open file itself. A parent directory or a process descriptor
    // can resolve somewhere other than the path used to select the file.
    const openedPath = readlinkSync(`/proc/self/fd/${fd}`);
    if (!inTranscriptStore(openedPath, roots)) return undefined;
    return read(fd, stat, openedPath);
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
