# Claude account / Remote Control Lot 0 fixtures

All account names, organizations and paths are fictitious (`example.test`,
`org-fixture-0001`, `/fixture/...`). This repository is public.

- `auth-status-logged-out.json` — shape observed by running
  `claude auth status --json` against an empty fictitious `CLAUDE_CONFIG_DIR`
  (exit 1, `loggedIn: false`); directory values replaced with `/fixture/...`.
- `auth-status-*-synthetic-shape.json` — SYNTHETIC logged-in shapes. The
  logged-in field names are NOT verified against a real account in Lot 0; the
  observer must fail closed (`identity: null`) when they are absent.
- `auth-status-logged-in-verified-shape.json` (review q-781, blocker) —
  fictitious values under the key names and value types of one logged-in
  `claude auth status --json` run on the maintainer workstation (run once;
  only key names and value types were recorded, never a value). Top-level
  keys: `analyticsDisabled` (boolean), `apiProvider` (string),
  `authMethod` (string), `configDirectory` (string),
  `consoleProfileSignInOffered` (boolean), `email` (string),
  `loggedIn` (boolean), `loginExpiresAt` (string), `orgId` (string),
  `orgName` (string), `planTier` (string), `projectsDirectory` (string),
  `storedClaudeAiLogin` (boolean), `storedLoginOrganizationUuid` (string),
  `subscriptionType` (string). The parser's identity fields (`email`,
  `orgId`) match this shape; version drift remains possible.
- `auth-status-plain-text.txt` — the `--text` form; the observer must refuse.
- `rc-screen-*-synthetic.txt` — SYNTHETIC screen states (no real capture was
  available without sending input to a session, which Lot 0 forbids). The
  account-boundary dialog captures live in `../account-switch/` (AS-01).
  `rc-screen-disconnected-then-connected-synthetic.txt` (Lot 7) pins the
  rule that both notifications, the disconnect notice and the later
  connected line, are transcript text above the prompt, so neither
  establishes a current state and the screen reads `unknown`.
  `rc-screen-isolated-historical-synthetic.txt` (Lot 7 review fix) pins the
  structural current-zone rule: an isolated historical disconnect notice
  inside the last 12 lines, separated from the prompt chrome by later
  conversation lines, is not a current status.
  `rc-screen-historical-just-above-prompt-synthetic.txt` (review q-776b)
  pins the exact remaining case: an exact historical disconnect notice as
  the last transcript line immediately above the prompt is still not a
  current status. No fixture in this directory places an RC status below
  the `❯` input line; the only below-input content evidenced is the
  `· ? for shortcuts` hint, so no reserved below-input RC status zone is
  established by these fixtures.
