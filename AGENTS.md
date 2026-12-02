# pi-remote-web

Lets one person use Pi from their own phone over Tailscale. Keep it small, easy to read and easy to audit.

- DESIGN.md is the scope. Read its threat model, non-goals and review boundary before you change code or review it.
- Don't add features, state, protocol steps or limits that DESIGN.md does not list. Propose a DESIGN.md change first.
- Reviews: report only findings inside the review boundary. Prefer fixes that delete code. Stop when no finding is left inside the boundary.
- Use only documented Pi CLI, RPC and SDK APIs. Never change Pi's session storage or patch other packages.
- Listen on 127.0.0.1 only. Require sign-in and exact Host and Origin checks. No automatic network exposure, tunnels or service install.
- Remote prompts run with the user's full Pi tool permissions. Never claim it is sandboxed.
- No secrets in URLs, browser storage, logs or repo files. Don't save transcripts.
- No personal paths, names or machine-specific defaults in code, docs or tests.
- No npm dependencies. Render untrusted content with `textContent`, never `innerHTML`.
- Test with Node's built-in test runner. Cover what DESIGN.md's Testing section lists; no tests for routine UI changes.
- Run `npm test` and `npm run check` before reporting done. Note any phone behavior you could not test on a real device.
