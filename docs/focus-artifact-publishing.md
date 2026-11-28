# Publish a Focus dossier with Claude Code Artifact

Publish the Svelte Focus renderer once per manifest, then reuse its files in every dossier. The recipient opens the dossier's Claude artifact URL. Its entry page contains the title, the readable document JSON and relative asset tags. The browser runs the same Focus components and diagram layouts as the standalone dossier.

## 1. Prepare the engine

Start the new engine artifact with `Artifact({"action":"quickstart","intent":"other"})`. From a built h2a checkout, run the following commands in its working directory. The installed `@sentropic/h2a` package also ships `focus-kit/artifact-shared/`.

Use a session with enough remaining context for a complete Read. In Claude Code 2.1.332, `CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS=120000 claude` starts a session with a larger Read output ceiling for an evidence dossier such as STE100. Start Read at line 1 with a line limit covering the file (`wc -l`). This lets the tool record a complete read even on hosts that distinguish it from a series of partial views. Read and publish one engine file at a time.

```sh
kit=packages/h2a/focus-kit/artifact-shared
node scripts/build-focus-dossier.mjs --check
engine_id=$(sha256sum "$kit/manifest.json" | cut -d' ' -f1)
engine_dir="$PWD/.focus-publication/engines/$engine_id"
mkdir -p "$engine_dir/focus-engine"
cp "$kit"/*.js "$kit"/*.css "$kit/manifest.json" "$engine_dir/focus-engine/"
printf '<title>Focus renderer %s</title>\n<p>Focus renderer %s</p>\n' "$engine_id" "$engine_id" > "$engine_dir/engine.html"
```

The SHA-256 covers the exact manifest bytes, including its final newline. The manifest records the renderer version, build fingerprint, entry module, ordered file paths, byte counts and SHA-256 of every module and stylesheet. To regenerate the checked-in kit after a source change, run `npm --prefix packages/h2a/focus-kit ci` and `npm --prefix packages/h2a/focus-kit run build`. To rebuild just the shared files from the current renderer sources and portable manifest, run `npm --prefix packages/h2a/focus-kit run build:artifact-shared`.

### Publish one engine artifact

1. Use **Read** on the absolute paths to `engine.html` and `focus-engine/manifest.json`. Read through the end of both files. Create the engine using its version-specific local entry path. Substitute actual absolute paths in each tool call.

   ```json
   {
     "action": "publish",
     "file_path": "<engine_dir>/engine.html",
     "icon": "code",
     "files": {
       "focus-engine/manifest.json": "<engine_dir>/focus-engine/manifest.json"
     }
   }
   ```

2. Save the returned engine URL. For **each** entry in `manifest.files`, use **Read** on its local file through EOF. The build caps each file at 60,000 UTF-8 bytes. When Read returns a partial view or hits its token budget, use consecutive `offset` and `limit` ranges until every line has been read. Immediately publish that file to the **same URL**, using the same local entry page. Each call adds one file. Earlier files stay in the artifact.

   ```json
   {
     "action": "publish",
     "url": "<engine-url>",
     "file_path": "<engine_dir>/engine.html",
     "files": { "focus-engine/<path>": "<engine_dir>/focus-engine/<path>" }
   }
   ```

3. Call `Artifact({"action":"list","scope":"files","url":"<engine-url>"})`. On tool versions exposing `list_files`, use `{"action":"list_files","url":"<engine-url>"}`. Compare the complete file inventory, byte counts and displayed digest prefixes with the manifest. Record the **final version string** reported by Artifact alongside the URL and the manifest SHA-256. This is the engine version to copy.

## 2. Publish a dossier

For each new dossier artifact, call `Artifact({"action":"quickstart","intent":"other"})`. Build the entry in the session's workspace. Give each dossier its own local HTML path. Keep the emitted fragment intact so the Artifact service can wrap it in its own HTML shell.

```sh
mkdir -p "$PWD/.focus-publication/dossiers/example"
node packages/h2a/dist/bin.js focus build dossier.json --target artifact-shared \
  -o "$PWD/.focus-publication/dossiers/example/dossier.html"
```

Use **Read** on that page, from its first line through EOF. Its JSON has structural line breaks for pagination. For an evidence dossier, the document's source bytes and annexes are part of the page and count toward the read. Check that `data-focus-renderer-sha256` equals the recorded manifest SHA-256.

Generate the exact `files` object from that manifest. The keys are published paths below the dossier URL. Each source refers to a file in the completed engine version.

```sh
node --input-type=module - "$kit/manifest.json" '<engine-url>' '<final-version-string>' <<'JS'
import { readFileSync } from 'node:fs';
const [manifestPath, artifact, ver] = process.argv.slice(2);
const manifest = JSON.parse(readFileSync(manifestPath));
const paths = ['manifest.json', ...manifest.files.map(file => file.path)];
const files = Object.fromEntries(paths.map(name => {
  const path = 'focus-engine/' + name;
  return [path, { artifact, path, ver }];
}));
console.log(JSON.stringify(files, null, 2));
JS
```

Pass that complete object to **Artifact** in one call. For example, the entry module's copy has this shape. Include the manifest, every imported JS module and every CSS file from the generated object.

```json
{
  "action": "publish",
  "file_path": "<absolute dossier page path>",
  "icon": "document",
  "files": {
    "focus-engine/start.js": {
      "artifact": "<engine-url>",
      "path": "focus-engine/start.js",
      "ver": "<final-version-string>"
    }
  }
}
```

Artifact copies these resources server-side. The URL belongs in the tool's copy descriptor. The page uses `./focus-engine/…` so all runtime requests stay inside the dossier artifact. Open the returned **dossier URL**, check its title and diagram at phone and desktop widths, and deliver that URL to the recipient.

## 3. Change versions

Reuse the recorded engine URL and final version for every page carrying the same manifest digest. A changed digest starts a new engine artifact. Repeat step 1 with the new digest directory and omit `url` on its first publish. Claude Code can associate a previous publication with its local entry path, so a distinct path is important. Keep both engine records for reproducible publication of older dossiers. The manifest digest is a SHA-256 string. The tool's `ver` is its own opaque version string.
