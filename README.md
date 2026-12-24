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
