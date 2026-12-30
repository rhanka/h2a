/**
 * Provenance check for a page about to be published to the artifact host.
 *
 * A publishable page is exactly what `h2a focus build` emits from the Focus renderer shipped in
 * `focus-kit/`: the build payload spliced where the renderer's `<!--FOCUS_PAYLOAD-->` placeholder
 * sits, the title filled in, and — optionally — the theme styles and `data-theme` wrapper the build
 * adds, as the standalone `document` page or the `artifact` fragment.
 *
 * Copying the payload script into a hand-written page is therefore not enough: once its title text,
 * provenance, theme styles and theme wrapper are removed, the page must reduce to the kit renderer;
 * its document must hash to the `envelopeSha256` it claims; and the renderer/validator digests it
 * names must be the ones the kit manifests (shipped next to this hook) record.
 */
import { createHash } from "node:crypto";
import { closeSync, fstatSync, openSync, readFileSync, readSync } from "node:fs";
import { isAbsolute } from "node:path";

/** Explicit read ceiling: a larger publish is refused outright, never truncated. */
export const MAX_PAGE_BYTES = 16 * 1024 * 1024;

/** The hook payload carries the whole page, so it needs headroom over the page ceiling. */
export const MAX_STDIN_BYTES = MAX_PAGE_BYTES + 1024 * 1024;

const MARKER = '<script type="application/json" data-focus-document>';
const TITLE_OPEN = "<title>";
const TITLE_CLOSE = "</title>";
const BODY_OPEN = "<body>";
const STYLE_OPEN = "<style>";
const STYLE_CLOSE = "</style>";
const THEME_BLOCKS = /^<style data-focus-theme(?:-bridge)?>[\s\S]*?<\/style>/;
const THEME_WRAPPER = '<div data-theme="';
const PAYLOAD_PLACEHOLDER = "<!--FOCUS_PAYLOAD-->";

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

/**
 * What the kit says a page must look like, per renderer. A published page is accepted only when
 * one of the two entries matches on every point:
 * - `headBefore` / `headAfter`: the standalone `document` page, split at the payload the build
 *   splices into the body;
 * - `fragmentOpen` / `betweenBlocks`: the `artifact` fragment, which opens on the kit `<title>` and
 *   keeps one newline between stylesheet and body;
 * - `baseStyle`: the exact stylesheet block the page must carry;
 * - `afterClose`: the kit closing tags, which end the standalone shape;
 * - `rendererSha256` / `validatorSha256`: what the page's own `build` block must name.
 */
const RENDERERS = [["renderer.html", "renderer-manifest.json"], ["renderer-vue.html", "renderer-vue-manifest.json"]]
  .map(([file, manifestFile]) => {
    const text = readFileSync(new URL(`../focus-kit/${file}`, import.meta.url), "utf8");
    const title = text.indexOf(TITLE_OPEN), body = text.indexOf(BODY_OPEN), style = text.indexOf(STYLE_OPEN);
    const head = text.indexOf("</head>"), styleEnd = text.lastIndexOf(STYLE_CLOSE, head);
    const placeholder = text.indexOf(PAYLOAD_PLACEHOLDER, body), close = text.lastIndexOf("</body>");
    if (title < 0 || body < 0 || style < 0 || styleEnd < style || placeholder < 0 || close < body) {
      throw new Error(`unusable kit renderer ${file}`);
    }
    const baseStyle = text.slice(style, styleEnd + STYLE_CLOSE.length);
    return {
      manifest: JSON.parse(readFileSync(new URL(`../focus-kit/${manifestFile}`, import.meta.url), "utf8")),
      rendererSha256: sha256(text),
      validatorSha256: sha256(readFileSync(new URL("../focus-kit/validator.mjs", import.meta.url), "utf8")),
      // The document target opens on the kit page up to its `<title>` element.
      headBefore: text.slice(0, title),
      headAfter: text.slice(style + baseStyle.length, body + BODY_OPEN.length),
      // The fragment target opens on the `<title>` element of the kit page.
      fragmentOpen: TITLE_OPEN,
      baseStyle,
      // The newline the fragment puts between its stylesheet and its body.
      betweenBlocks: "\n",
      // The kit body content, placeholder removed: every build keeps it after the payload.
      afterStyles: text.slice(body + BODY_OPEN.length, close).replace(PAYLOAD_PLACEHOLDER, ""),
      afterClose: text.slice(close),
    };
  });

export const kit = { renderers: RENDERERS };

/**
 * Bounds and value of the build payload. The JSON the build emits escapes `<`, so a `</script>`
 * inside it would end the element early for a reading host; the build payload is then closed at
 * the later `</script>` that makes the block parse — and only a block reporting a build counts.
 */
function payload(html) {
  const start = html.indexOf(MARKER);
  if (start < 0) return undefined;
  for (let end = html.indexOf("</script>", start); end >= 0; end = html.indexOf("</script>", end + 1)) {
    try {
      const value = JSON.parse(html.slice(start + MARKER.length, end));
      if (value?.build && typeof value.build === "object") return { start, end: end + "</script>".length, value };
    } catch { /* not the closing tag this payload ends on; keep scanning */ }
  }
  return undefined;
}

/**
 * Whether the page is the standalone `document` output: the kit page up to its `<title>`, the title
 * text the build filled in, then the kit stylesheet and the body — with nothing added anywhere.
 */
function standalone(html, found, kit) {
  if (!html.startsWith(kit.headBefore)) return false;
  // The payload sits in the body, so everything between the title and it must be the kit's own head tail.
  const beforePayload = html.slice(0, found.start);
  if (beforePayload.indexOf(TITLE_CLOSE) < 0 || !beforePayload.endsWith(kit.headAfter)) return false;
  // After it: the kit body as it stands in the renderer, then the closing tags.
  return html.slice(found.end) === `${kit.afterStyles}${kit.afterClose}`;
}

/**
 * Whether the page is the `artifact` fragment output: the title element the build filled in, the kit
 * stylesheet (theme styles aside), one newline, the provenance payload, then the kit body content,
 * which a theme id may wrap in a single `data-theme` div — and nothing else, the host supplies the shell.
 */
function fragment(html, found, kit) {
  if (!html.startsWith(kit.fragmentOpen)) return false;
  const beforePayload = html.slice(0, found.start);
  const title = beforePayload.indexOf(TITLE_CLOSE);
  if (title < 0) return false;
  // Between the title and the payload: one newline, the kit stylesheet, the theme styles the build
  // appends, then one newline.
  let between = beforePayload.slice(title + TITLE_CLOSE.length);
  if (!between.startsWith(kit.betweenBlocks)) return false;
  between = between.slice(kit.betweenBlocks.length);
  if (!between.startsWith(kit.baseStyle)) return false;
  between = between.slice(kit.baseStyle.length);
  while (THEME_BLOCKS.test(between)) between = between.replace(THEME_BLOCKS, "");
  if (!between.startsWith(kit.betweenBlocks)) return false;
  // With a theme id the build opens one wrapper div around the body content, and closes it last.
  const wrapper = between.slice(kit.betweenBlocks.length);
  // The body content is the kit's own, verbatim: the build renders the dossier into that mount,
  // it never hand-writes markup around it.
  const body = html.slice(found.end);
  if (wrapper === "") return body === kit.afterStyles;
  if (!wrapper.startsWith(THEME_WRAPPER) || !wrapper.endsWith('">') || wrapper.length === THEME_WRAPPER.length + 2) return false;
  return body === `${kit.afterStyles}</div>`;
}

/** Whether the payload's document digest and renderer identity are the ones the kit vouches for. */
export function provenanced(value) {
  const document = value?.document, build = value?.build;
  if (typeof document !== "object" || document === null || Array.isArray(document)) return false;
  if (sha256(JSON.stringify(document)) !== build?.envelopeSha256) return false;
  return kit.renderers.some(({ manifest, rendererSha256, validatorSha256 }) =>
    build.rendererVersion === manifest.rendererVersion &&
    build.validatorVersion === manifest.validatorVersion &&
    build.rendererSha256 === rendererSha256 &&
    build.validatorSha256 === validatorSha256);
}

/**
 * The build version a refused page names when it differs from every shipped renderer, for the
 * refusal text only: the page is not trusted, so this never takes part in accepting it.
 */
export function otherBuildVersion(html) {
  const version = typeof html === "string" ? payload(html)?.value.build.rendererVersion : undefined;
  if (typeof version !== "string" || version.length > 64 || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?$/.test(version)) return undefined;
  const shipped = kit.renderers.map(({ manifest }) => manifest.rendererVersion);
  return shipped.includes(version) ? undefined : { page: version, shipped: shipped[0] };
}

/** Whether the page is a Focus build: provenance bound to the kit, and the kit's own page shape. */
export function isFocusBuild(html) {
  if (typeof html !== "string") return false;
  const found = payload(html);
  if (found === undefined || !provenanced(found.value)) return false;
  return kit.renderers.some((renderer) => standalone(html, found, renderer) || fragment(html, found, renderer));
}
