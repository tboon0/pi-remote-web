# Design

## Goal

One person uses Pi from their own phone over their own Tailscale network: start or resume a Pi conversation in a project, send prompts, answer Pi's dialogs, and stop work. After Tailscale Serve is set up, one command starts it. The code stays small enough to read in one sitting.

## Threat model

Trusted:

- The computer and the user account that runs the service. Other local processes are not attackers.
- The user's own devices on the tailnet.
- The project root and its folders. Only the user can change them.

Defended against:

- Anyone who reaches the address without the password: another device on the tailnet, or an address made public by mistake.
- Web pages on other sites: cross-site requests (CSRF) and DNS rebinding.
- Untrusted text from Pi or the browser: script injection in the page, and local paths or transcript text in error messages.

Accepted risks:

- A hostile process or a second user on the same computer.
- A folder under the project root replaced between the app's check and Pi's start.
- A prompt sent twice or lost after a timeout or network drop. The page says the outcome is unknown; the user checks the chat and decides. Nothing retries automatically.
- Browsers send the `127.0.0.1` cookie to every local port, so other local web servers see the local sign-in cookie.
- A conversation resumed from the phone while it is still open in a terminal. The page asks the user to confirm first.
- After an extension command switches a Pi process to a conversation from another project, the page still shows the first project's name. The chat shows the new conversation.

## Non-goals

Sharing a session that is open in a terminal, more than one user, exactly-once delivery, renaming conversations, push notifications, reliable background use, images, Markdown, model switching, file or shell routes, saved transcripts, public exposure, tunnels and service install.

## Architecture

```
Phone ──HTTPS (Tailscale Serve)──▶ 127.0.0.1:<port> Node service ──stdio RPC──▶ pi --mode rpc
                                                                                 (one per conversation)
```

No npm dependencies. No build step.

| File | Job |
| --- | --- |
| `src/cli.mjs` | Options, first-run setup, start and stop |
| `src/config.mjs` | Load, validate and save the config; hash and check the password |
| `src/projects.mjs` | Find project folders at startup |
| `src/server.mjs` | HTTP, sign-in, Host and Origin checks, routes |
| `src/sessions.mjs` | Start Pi processes, RPC, transcript, dialogs |
| `src/list-sessions.mjs`, `src/list-child.mjs` | Previous conversations, read in a child process |
| `src/pi-install.mjs` | Find the Pi CLI and SDK |
| `public/` | Browser app |

## Configuration

One file, `~/.config/pi-remote-web/config.json` (or `PI_REMOTE_WEB_CONFIG`), mode 0600:

| Field | Meaning |
| --- | --- |
| `port` | Loopback port |
| `remoteOrigin` | Optional exact HTTPS origin, host name only |
| `credentials` | `{username, algorithm: 'scrypt', salt, hash}`; password 12+ characters |
| `root` | Absolute project root |
| `pi` | `{cliPath, sdkPath}` of the Pi install |

Unknown fields are refused, except the retired `agentToken` and `maxProcesses`, which are dropped on the next save. Passwords come only from a hidden terminal prompt, never from arguments.

## Projects

At startup the root and its direct, non-hidden, non-symlink subfolders become projects, with IDs derived from their paths. The browser sends only these IDs, never paths. Previous conversations get random IDs that map to session files on the server. Restart to see new folders.

## Sign-in and requests

- Every request needs an exact `Host`. Every POST needs the matching `Origin`. No CORS.
- CSP allows only same-origin scripts, styles and connections, and forbids framing. Authenticated responses are `no-store`.
- Sign-in checks a salted scrypt hash. At most 10 attempts a minute for all clients together, because forwarded client addresses cannot be trusted.
- The cookie is a random 32-byte value: HttpOnly, SameSite=Strict, Secure on HTTPS, 8 hours, valid only on the origin that issued it. Cookies live in memory, so a restart signs everyone out.

| Route | Purpose |
| --- | --- |
| `POST /api/login`, `POST /api/logout` | Sign in, sign out |
| `GET /api/state` | `{projects, sessions}`. Each session: `id, projectId, name, busy, status, messages, live, dialogs, queued`; `name` is Pi's session name, else the first prompt, else "New conversation" |
| `GET /api/archives?projectId=` | Previous conversations of one project. Each: `archiveId, name, firstMessage, modified`; `firstMessage` is the first prompt, shown when there is no name |
| `POST /api/sessions` | `{projectId, archiveId?}`: start or resume; returns `{sessionId}` |
| `POST /api/command` | `{sessionId, action, ...}`: `prompt {text, mode}`, `abort`, `stop`, `answer {dialogId, value \| confirmed \| cancelled}` |

The browser polls `/api/state` every second while visible. It sends one change at a time and disables the controls while it waits. A timeout or network error shows "This may have reached Pi. Check the chat before you send it again." Nothing locks and nothing retries.

Error messages reach the browser only when the code made them safe (`OperationError`). Other errors become "Request failed".

## Running Pi

- Each conversation is `node <pi cli> --mode rpc [--session <file>]` in the project folder, with the user's normal environment minus `PI_SESSION_*`. Providers, extensions and project trust apply as usual.
- At most 4 Pi processes at once. The service does not open one session file twice.
- Each RPC request has a random ID and, except for prompts, a 15-second timeout.
- When Pi starts, and after each prompt reply and each `agent_settled`, the service reads the name and the last 100 messages with `get_state` and `get_messages`. The chat shows whatever conversation Pi holds now, including after an extension command switches session.
- A prompt succeeds when it is written to Pi. Pi replies to an extension command only when it finishes, so the browser does not wait for the reply. If Pi rejects the prompt later, the session `status` says so.
- A failed reply from `message_end` is held until `agent_end` and shown only if its `willRetry` is false. Pi drops a retried reply from its history.
- `live` holds the text Pi is streaming. `queued` lists steering and follow-up messages Pi has not delivered yet, from `queue_update`.
- Select, confirm, input and editor dialogs are shown in the browser. Pi's other extension UI requests (notices, status, widgets, title) need no answer and are ignored. A dialog stays until it is answered, its own timeout passes or Pi exits. An answer succeeds when it is written to Pi; Pi sends no confirmation. An answer to a dialog that is gone fails with a clear message.
- Abort sends `clear_queue`, then `abort`, so no queued message starts after it. Stop ends the process: close stdin, then SIGKILL after one second.
- An RPC line over 8 MiB is dropped and leaves a note in the chat. A request that waited for it times out. If `get_messages` is too large, the chat shows "Earlier history unavailable", keeps working, and adds new messages from `message_end`. No paging.
- Pi's stderr is drained and never logged.

## Limits

100 messages of 8,000 characters per session, a 300-character summary of each tool call's arguments, 16,000-character prompts, 64 KiB request bodies, 8 MiB RPC lines, 4 Pi processes, 10 sign-ins a minute. Previous conversations: the newest 500 per project, each first prompt cut to one line of 100 characters (also the label of a live conversation without a name), read in a child process with a 256 MiB heap and a 30-second limit.

## Testing

Node's built-in test runner, a loopback server and a fake Pi. Cover sign-in and cookies, Host and Origin checks, unknown session IDs, Pi exit during a request, dialog answers and malformed input. Test on a real phone over Tailscale by hand.

## Review boundary

Review against this document. A finding counts only when it shows a realistic failure for one user on their own computer and phone, inside the threat model. These are out of scope:

- Anything under accepted risks or non-goals.
- Rare races whose result the user can see and fix: reload, check the chat, press Stop.
- Hardening against the local machine.

Prefer deleting code to adding it. A fix that adds new state, a new protocol step or a new limit needs a line in this document first.
