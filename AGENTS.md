# pi-remote-web

Public, single-user browser companion for Pi sessions. Keep what it can control small and easy to audit.

- Read DESIGN.md before changing the protocol or security boundaries.
- Use only documented Pi CLI, RPC, SDK and extension APIs. Never change Pi's session storage, patch its UI or patch other packages.
- Listen on 127.0.0.1 only. Require sign-in and exact Host and Origin checks. No automatic network exposure, tunnels or service install.
- Remote prompts run with the user's full Pi tool permissions. Never claim it is sandboxed.
- No secrets in URLs, browser storage, logs or repo files. Don't save transcripts.
- No personal paths, names or machine-specific defaults in code, docs or tests.
- Frontend has no dependencies. Render untrusted content with `textContent`, never `innerHTML`.
- Test with Node's built-in test runner: sign-in, stale targets, duplicate requests and disconnects.
- Run `npm test` and `npm run check` before reporting done. Note any phone behavior you could not test on a real device.
