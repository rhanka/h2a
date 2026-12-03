import { canonicalWorkPath, isSystemTempPath } from "@sentropic/h2a-runtime/scoped-temp";

export function isOsTemporaryPath(candidate: string): boolean {
  return isSystemTempPath(candidate) || isSystemTempPath(canonicalWorkPath(candidate));
}
