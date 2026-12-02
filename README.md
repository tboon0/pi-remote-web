# pi-remote-web

Use your [Pi](https://pi.dev) coding sessions from a phone browser. A small web app runs on your computer, listens only on `127.0.0.1`, and talks to Pi. You reach it from your phone over a private network such as Tailscale.

> **Early release.** Prompts sent from the browser run with **all of Pi's tool permissions**. This is not a sandbox. Anyone who signs in can do anything your Pi can do.

## Features

- Start, resume and chat with Pi sessions in your project folders from the browser.
- Share a Pi session that is already open in a terminal (`/remote-web attach`).
- Send prompts, steer or queue follow-ups, stop work, rename and close conversations.
- Answer Pi's standard dialogs (select, confirm, input, editor) in the browser.
- Username and password sign-in. Dark, mobile-first UI. No build step, no CDN, one dependency (`ws`).

## Quick start

Requires Node 22.19+ and Pi.

```sh
git clone https://github.com/tboon0/pi-remote-web.git
cd pi-remote-web
npm ci --ignore-scripts
node bin/pi-remote-web.mjs
```

The first run asks for:

1. A project root (default: the current folder). The root and its direct subfolders become projects. Hidden folders and symlinks are skipped.
2. A username and a password of at least 12 characters (hidden input).

Open the printed address, sign in, pick a project, and start a conversation. Keep the command running. Ctrl+C stops it and every conversation started from the browser.

| Option | Effect |
| --- | --- |
| `--root <dir>` | Use a different project root |
| `--remote-origin <url>` | Allow an exact HTTPS address, such as `https://mac.tailnet.ts.net` |
| `--local-only` | Remove the remote address |
| `--port <n>` | Listen on another port (default 8787) |
| `--change-password` | Replace the username and password |
| `--pi-dir <dir>` | Use this Pi install if it is not found automatically |

Settings are saved in `~/.config/pi-remote-web/config.json` (mode 0600). Stop the running service before you change settings. Restart to see new project folders.

## Use it from your phone

Use [Tailscale](https://tailscale.com). Never expose the port to the internet.

1. Install Tailscale on the computer and the phone. Limit access to your own devices.
2. On the computer, run `tailscale serve --bg 8787`. Use **Serve, not Funnel**: Funnel makes the app public.
3. Run `node bin/pi-remote-web.mjs --remote-origin https://<machine>.<tailnet>.ts.net`.
4. Open that address on the phone and sign in. You can add it to the home screen.

The local address and the remote address work at the same time, with separate sign-ins. Raw IP addresses are refused. Keep the computer awake.

## Share a session that is open in a terminal

Load the extension in Pi, then run `/remote-web attach` in that session:

```sh
pi install ./pi-remote-web     # or, for one run: pi -e ./pi-remote-web
```

Loading the extension shares nothing. `/remote-web detach` stops sharing; `/remote-web status` shows the state. Run `/remote-web attach` again after `/new`, `/resume` or `/reload`. The service must be running.

## Security and limits

- **Full permissions.** A prompt from the browser can do anything your Pi session can.
- **Local only.** The server listens on `127.0.0.1`. Use Tailscale Serve for remote access. Never bind it to `0.0.0.0`, and never use Funnel or a public tunnel.
- **Exact origins.** Requests must match the local address or the configured remote address exactly, in both `Host` and `Origin`.
- **Private config.** The config stores a salted scrypt hash of the password, never the password.
- **Sign-in limits.** At most 10 attempts a minute, for all clients together. Someone who can reach the address can lock you out for a minute; they cannot get in without the password.
- **No saved transcripts.** The app keeps at most 100 recent messages per session in memory. Pi still saves its own session history. Each tool call shows a one-line summary of its arguments (such as the bash command or file path), and tool output is shown too; both can contain secrets.
- **"Submitted" means sent to Pi**, not finished. After a timeout or disconnect the outcome is unknown, and the page blocks new changes, also after a reload, until you confirm you checked. Nothing retries automatically.
- **Sign-out.** If the server does not confirm a sign-out, the page stays cleared and offers **Retry sign-out**. Signing in again also ends the earlier sign-in. A browser that blocks tab storage asks you to sign in on every load.
- **Project root is not a sandbox.** It limits which folders you can pick, not what Pi tools can do. Pi's own project-trust checks still apply. The root and its folders must belong to you alone: someone else who can rename or replace folders there could make Pi open a different folder or session from the one the app checked.
- **Other local web servers see the local sign-in cookie.** Browsers send cookies for `127.0.0.1` to every port on it, so any other web server you run on this computer receives the cookie of the local address. Sign out of the local address when you are done, or use only the Tailscale address. The remote address has its own cookie, which goes only to that host.
- **Shared computers.** The terminal extension and the service each prove they know a shared secret before either sends anything, so another user cannot pose as the service. Still, run it only on a computer where you trust the other accounts.
- Don't resume a conversation that is still open in another terminal. The app asks you to confirm because it cannot always detect this.
- **Dialogs.** Select, confirm, input and editor dialogs appear in the browser exactly as Pi sent them. A dialog too large to show unchanged is cancelled, and the conversation shows as blocked. Custom extension UI (`ctx.ui.custom()`) does nothing in sessions started from the browser: in that mode Pi returns no value and sends nothing the app can show.
- **Very long conversations.** Pi output larger than 8 MiB in one piece is not shown; a note marks the gap.

Not supported yet: push notifications, reliable background use on Android, images, Markdown rendering, model switching.

## Development

```sh
npm test        # Node's test runner; loopback server and a fake Pi, no model calls
npm run check   # syntax check
```

See [DESIGN.md](DESIGN.md) for the protocol and security design.

## License

MIT
