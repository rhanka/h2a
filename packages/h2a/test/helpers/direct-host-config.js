import { join } from "node:path";

export function isolateDirectHostConfig(t, home) {
  for (const [key, directory] of [["CLAUDE_CONFIG_DIR", ".claude"], ["CODEX_HOME", ".codex"]]) {
    const previous = process.env[key];
    process.env[key] = join(home, directory);
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
}
