# Design

```
Phone browser ──HTTPS (Tailscale Serve)──▶ 127.0.0.1:<port> Node service ──stdio RPC──▶ Pi processes it started
                                                                 ▲
                                              loopback WebSocket │ (agent token)
                                                                 │
                                              Pi terminal session with the extension, after /remote-web attach
```

The service runs as the user and is trusted. It is not a relay and adds no end-to-end encryption. Tailscale is extra network protection, not a replacement for sign-in.

## Scope

- Browser-started sessions: one Pi process per conversation, in RPC mode, spawned with the normal CLI so the user's providers, extensions and project trust apply. No resource-disabling flags.
- Attached sessions: a terminal Pi session that ran `/remote-web attach`. Prompt, steer/follow-up, abort and rename only.
- Standard RPC dialogs (select, confirm, input, editor) can be answered from the browser. Any other extension UI request is cancelled and the session shows as blocked.
- Out of scope: shell or file routes, arbitrary paths from the browser, transcript storage, schedules, public relays, changes to Pi's session storage or UI.

## Configuration

One file, `~/.config/pi-remote-web/config.json` (or `PI_REMOTE_WEB_CONFIG`), mode 0600, with exactly these fields:

| Field | Meaning |
| --- | --- |
| `port` | Loopback port |
| `remoteOrigin` | Optional exact HTTPS origin; host name only, no IP, path or credentials |
| `credentials` | `{username, algorithm: 'scrypt', salt, hash}`; password at least 12 characters, at most 1024 UTF-8 bytes |
| `agentToken` | Random 32-byte token for the extension socket; never sent to the browser |
| `root` | Absolute project root |
| `pi` | `{cliPath, sdkPath}` of the Pi install |
| `maxProcesses` | 1–32 browser-started sessions at once |

Unknown fields are refused. Changes are validated before an atomic replace. Passwords are only read from a hidden terminal prompt, never from arguments.

## Projects

At startup the root and its direct, non-hidden, non-symlink subfolders become projects with IDs derived from their real paths. The browser sends only these IDs. Before each archive lookup and each spawn the service checks again that the root is the same directory (device and inode) and that the project still resolves inside it. Archives get random IDs mapped to session files on the server.

## Browser API

All routes need an exact `Host`; requests that change state need the matching `Origin`. No CORS. CSP allows only same-origin scripts, styles and connections, and forbids framing. Authenticated responses are `no-store`.

| Route | Purpose |
| --- | --- |
| `POST /api/login`, `POST /api/logout` | Session cookie: HttpOnly, SameSite=Strict, Secure on HTTPS, 8 hours, bound server-side to the origin that issued it |
| `GET /api/state` | `{generation, projects, sessions}`; each session has `kind: 'attached' or 'started'` |
| `GET /api/archives?projectId=` | Previous conversations of one project |
| `POST /api/sessions` | `{id, generation, projectId, archiveId?}`: start or resume |
| `POST /api/command` | `{id, sessionId, epoch, action, ...}` with `action` one of prompt, abort, stop, rename, answer |

Every `POST /api/sessions` and `/api/command` goes through one server ledger keyed by the request's UUID. An identical retry shares the first result; a changed payload with the same ID is refused; entries are never evicted, so the ledger refuses new requests when full (10,000) instead of forgetting old ones. `generation` changes on restart, and `epoch` changes on every attach or start, so requests aimed at an older target fail.

Success means "submitted to Pi", not "finished". A timeout or disconnect returns `unknown: true`. The browser then blocks new commands until the user confirms they checked, and never retries.

Error messages reach the browser only when the code created them as safe (`OperationError`). Other errors become "Request failed", because system and SDK errors can hold paths or transcript text.

## Attached-session protocol

The extension connects to `ws://127.0.0.1:<port>/agent` with `Authorization: Bearer <agentToken>` and no `Origin`. It sends `{type: 'state', session: {id, epoch, name, cwd, busy, waiting, messages, live}}`; the server replaces its copy each time. A socket owns one session identity. The server forwards `{type: 'command', ...}` and waits for `{type: 'result', id, ok, error?, unknown?}`. The extension keeps its own ledger per attachment, so a retry after a reconnect never runs twice.

## Limits

100 messages of 8,000 characters per session, 16,000-character prompts, 64 KiB request bodies, 6 MiB agent frames, 100 agent frames per second, 32 agent sockets, 32 browser sign-ins, 8 MiB RPC records, 15-second command timeout. Sign-in: 10 attempts per minute and 2 in parallel, globally, because forwarded client addresses cannot be trusted.

## Testing

Node's built-in test runner with a loopback server and a fake Pi: sign-in, origins, cookies, stale targets, duplicate requests, disconnects, timeouts, malformed input and project-root swaps. Real Pi on a phone over Tailscale still needs manual checks.
