# Pilot MCP incident input (synthetic)

`pilot-mcp.json.pre-incident` is a synthetic stand-in with the same shape as
the pre-incident configuration of the R6 incident: one `sample-graph` server
launched with `npx.cmd` on Windows, plus an environment entry. No byte comes
from any private repository.

- Size: 328 bytes, UTF-8, LF, no BOM.
- SHA-256: `51ee038c1d07c8354c3de1992e7b698d363388de32fe136cc7640d11ad19a303`.

Tests verify this input's hash before executing the unchanged published
0.98.0 preparation and writer.
