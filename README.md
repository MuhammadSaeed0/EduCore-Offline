# EduCore Offline

A tuition-centre manager that runs entirely in the browser of one device: students, groups,
attendance, payments and reports, stored in SQLite in the browser (OPFS). No server, no internet
needed after the first visit; the app installs itself and works offline. Backups are files the
manager downloads and can restore on another device.

## Develop

```bash
npm ci
npx ng serve        # http://localhost:4200
npx ng test         # unit tests (Vitest)
npx ng build        # dist/EduCore-Offline/browser
```

## Run on Windows

- `EduCore-Test.cmd`: double-click it to open the seller's own copy, for trying things out with
  test data. It serves the last build in `dist` (run `npm run build` after changing the code; it
  builds once by itself if there is none) at http://localhost:41730/, with its data in
  `%LOCALAPPDATA%\EduCore Offline\Test`.
- `npm run package`: builds the copy that is sent to customers, `release/EduCore-Offline/` and
  `release/EduCore-Offline-<date>.zip`. The customer extracts the ZIP and double-clicks
  `EduCore.cmd`; `README.html` next to it explains every step in Arabic. The copy still needs an
  activation code.

Both run `launcher/server.ps1` with Windows PowerShell, so there is nothing to install: it serves
the app to this computer only and opens it in a window of its own, in a Chrome (or Edge) profile of
its own. The data lives in that profile, never in the app's files, so a ZIP always starts with an
empty centre and the two copies never share data (different address, different profile; the
customers' copy uses http://localhost:41731/ and `%LOCALAPPDATA%\EduCore Offline\App`). The
launcher stops a few seconds after its window is closed, and opening it again while it runs brings
the open window to the front. Keep `launcher/server.ps1` UTF-8 with a byte order mark, and the
`.cmd` files ASCII with Windows line ends (`.gitattributes` keeps the line ends).

## Publish

See [DEPLOY.md](DEPLOY.md): Cloudflare Pages for the files, Cloudflare Access so only customers'
e-mail addresses can open the site.

## Activation codes (seller only)

Every copy is activated with a code that names the customer. Codes are signed with the seller's
private key and checked in the app with the public key in `src/app/core/license-key.ts`.

```bash
node scripts/license.mjs keygen                  # once: makes the key pair
node scripts/license.mjs issue "Customer name"   # prints a code to send to the customer
node scripts/license.mjs verify <code>           # checks a code
```

The private key lives in `~/.educore-license/private-key.pem` (or the path in
`EDUCORE_LICENSE_KEY`). Never commit or share it, and keep a backup: without it no new codes can
be made, and a new key pair invalidates every code issued before.

## Features

[docs/FEATURES.md](docs/FEATURES.md) lists what the online platform does and what this copy
carries over.
