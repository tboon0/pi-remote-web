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
- Standard RPC dialogs (select, confirm, input, editor) can be answered from the browser. They are shown unchanged or not at all: a dialog over the size limits, or any other extension UI request, is cancelled and the session shows as blocked. In RPC mode Pi's `ctx.ui.custom()` returns `undefined` without a request, so the service never sees it.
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
| `POST /api/login`, `POST /api/logout` | Session cookie: HttpOnly, SameSite=Strict, Secure on HTTPS, 8 hours, bound server-side to the origin that issued it. A new sign-in revokes the cookie the browser sent with it. If sign-out is not confirmed, the page stays cleared (also after a reload) and offers a retry. Sign-in and sign-out never run at once |
| `GET /api/state` | `{generation, projects, sessions}`; each session has `kind: 'attached' or 'started'`. A started session also lists `queued` steering and follow-up messages Pi has not delivered yet, from Pi's `queue_update` event (the extension API has no queue event, so attached sessions do not); it keeps the first 20, steering first, and `queuedTotal` counts them all. It also has `prompt`: `null`, or the latest prompt's request `id` and `state` (`pending`, `accepted`, `rejected` or `unknown`) |
| `GET /api/archives?projectId=` | Previous conversations of one project |
| `POST /api/sessions` | `{id, generation, projectId, archiveId?}`: start or resume |
| `POST /api/command` | `{id, sessionId, epoch, action, ...}` with `action` one of prompt, abort, stop, rename, answer |

Every `POST /api/sessions` and `/api/command` goes through one server ledger keyed by the request's UUID. An identical retry shares the first result; a changed payload with the same ID is refused; entries are never evicted, so the ledger refuses new requests when full (10,000) instead of forgetting old ones. The ledger keeps only a SHA-256 hash of each payload (keys sorted), never the prompt or answer text. `generation` changes on restart, and `epoch` changes on every attach or start, so requests aimed at an older target fail. A browser-started process also gets a new `epoch` when it switches to another Pi session (an extension command can do this). The service checks with `get_state` after Pi replies to each prompt, after each `agent_settled`, when a run starts while a prompt is unconfirmed (a slash command can switch sessions and run the new one before it replies), and before it shows a dialog that arrives while a prompt is unconfirmed or a check is running (a slash command can switch sessions and then ask; if the check fails, the dialog is cancelled), and reloads the transcript after a slash command (it can also move to another branch). Prompts and renames wait for a running check, are refused while a check has failed or Pi has not yet replied to the previous prompt, and are refused before the first check at startup. Stop, abort and dialog answers never wait. A worker without a Pi session ID is not started. The new epoch, history and name appear together.

Success means "submitted to Pi", not "finished". Pi acknowledges a slash command only when it finishes. If Pi opens a dialog first, the request returns `{awaitingDialog: true}`: the prompt is not confirmed, the browser keeps the draft and disables Send for that conversation until a poll shows Pi's reply (so the same text is never sent twice), and the user can answer the dialog above, in the conversation. When the session's `prompt` shows Pi's reply to that request, in a state read begun after the request returned, the browser reports it (an earlier read, or one still showing the prompt from before, is not an answer): on `accepted` it clears the draft only if it is still exactly the text sent to that conversation and epoch; if Pi rejected it or the epoch changed, it says so and keeps the draft (moved to the new epoch after a switch, never sent again by itself). If the reply was unreadable, or the conversation closed or Pi exited before a reply was seen, Pi may have run it: that is an unknown outcome and locks the browser as below, keeping the draft. Until Pi's reply is seen, the tab's pending flag stays set, so a reload or sign-out also locks. Attached sessions never return `awaitingDialog`. The prompt's own reply is still awaited without a deadline, also when writing the prompt to Pi stalls, so the next prompt or rename waits for it. Dialogs opened by a slash command stay until answered, expired, replaced with the session or the process exits; dialogs opened during an agent run close when it settles. A timeout, disconnect, unreadable response or a stop that only partly applied (queue cleared, abort refused) is an unknown outcome. A dialog answer that surely never reached Pi brings the dialog back. The browser then blocks every new change (prompts, stops, starts, answers, renames) until the user confirms they checked, and never retries. It sends one change at a time and waits up to 75 seconds for it (the server socket allows 90; a resume spends at most 20 seconds finding the session and 30 starting Pi). A flag in the tab's `sessionStorage` keeps the lock across a reload; it holds no IDs or text. If the browser refuses tab storage, every load starts locked and signed out, because it cannot tell what an earlier load left unconfirmed.

Error messages reach the browser only when the code created them as safe (`OperationError`). Other errors become "Request failed", because system and SDK errors can hold paths or transcript text.

## Attached-session protocol

The extension connects to `ws://127.0.0.1:<port>/agent` with no `Origin`. The token never crosses the wire; each side proves it knows it with HMAC-SHA256:

1. The extension sends a random nonce in `X-Pi-Remote-Web-Nonce`.
2. The service answers the upgrade with `X-Pi-Remote-Web-Proof: HMAC(token, service, port, nonce)` and a random `X-Pi-Remote-Web-Challenge`. The extension drops the connection unless the proof matches, so a process that takes the port while the service is down learns nothing and gets nothing.
3. The extension's first frame is `{type: 'auth', proof: HMAC(token, extension, port, challenge, nonce)}`. The service reads nothing else before it.

Both proofs name the port: the one the extension dialed and the one the service listens on. A process on an old port therefore cannot relay a handshake to the service on a new port. Proofs that are not exactly 43 base64url characters are refused before any comparison.

Then the extension sends `{type: 'state', session: {id, epoch, name, cwd, busy, waiting, messages, live}}`; the server replaces its copy each time. A socket owns one session identity. The server forwards `{type: 'command', ...}` and waits for `{type: 'result', id, ok, code?}`, where `code` is one of `stale`, `conflict`, `limit` or `rejected`. The server maps each code to a fixed message, so text from the extension never reaches the browser. The extension keeps its own ledger per attachment, so a retry after a reconnect never runs twice.

## Limits

100 messages of 8,000 characters per session, a 300-character one-line argument summary per tool call (it can hold secrets, like tool output), 16,000-character prompts, 64 KiB request bodies, 6 MiB agent frames, 100 agent frames per second, 32 agent sockets, 32 browser sign-ins, 15-second command timeout. RPC records over 8 MiB are dropped unread. A response is matched by the `id` Pi writes first and becomes an unknown outcome (oversized history loads as a note instead); an oversized dialog is matched the same way and cancelled; any other dropped event leaves a note in the transcript. Listing previous conversations runs in a child process in the project folder with a 256 MiB heap. It reads the same session folder the Pi CLI uses (`PI_CODING_AGENT_SESSION_DIR`, then the `sessionDir` setting; a relative folder is read from the project folder) and returns only metadata of the newest 500 sessions, at most twice at once, 30 seconds each; concurrent listings of one project share one scan. At most 5,000 archive IDs exist per service run; past that, new sessions are skipped and mapped ones still show. Sign-in: 10 attempts per minute and 2 in parallel, globally, because forwarded client addresses cannot be trusted.

## Testing

Node's built-in test runner with a loopback server and a fake Pi: sign-in, origins, cookies, stale targets, duplicate requests, disconnects, timeouts, malformed input, project-root swaps and the extension handshake. Real Pi on a phone over Tailscale still needs manual checks.

## Known limits

- Cookies are scoped to hosts, not ports, so other web servers on `127.0.0.1` receive the local sign-in cookie. The remote origin has its own host and cookie.
- After Pi switches a browser-started process to another session, the app still shows the project it was started in. Commands go to the right process with the new epoch; only the label can be wrong.
- The project checks and Pi's own path lookups are separate steps. Someone else who can rename folders under the root could swap a folder or session file in between. The root must be writable only by the user.
