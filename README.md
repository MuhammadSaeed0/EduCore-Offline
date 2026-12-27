# EduCore Offline

A tuition-centre manager that runs entirely in the browser of one device: students, groups,
attendance, payments and reports, stored in SQLite in the browser (OPFS). No server, no internet
needed after the first visit; the app installs itself and works offline. After every change the app
also saves the whole database to a file on the computer, outside the browser, so clearing the
browser does not lose the data (see [Copies on the computer](#copies-on-the-computer)). Backups are files the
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
  activation code made for the customer's device (see below).

Both run `launcher/server.ps1` with Windows PowerShell, so there is nothing to install: it serves
the app to this computer only and opens it in a window of its own, in a Chrome (or Edge) profile of
its own. The data lives in that profile, never in the app's files, so a ZIP always starts with an
empty centre and the two copies never share data (different address, different profile; the
customers' copy uses http://localhost:41731/ and `%LOCALAPPDATA%\EduCore Offline\App`). The
launcher stops a few seconds after its window is closed, and opening it again while it runs brings
the open window to the front. Keep `launcher/server.ps1` UTF-8 with a byte order mark, and the
`.cmd` files ASCII with Windows line ends (`.gitattributes` keeps the line ends).

## Copies on the computer

The working database is in the browser (OPFS). `src/app/local/copy/` keeps a copy of it in an
ordinary SQLite file: `educore.sqlite3`, one `educore-<date>.sqlite3` for each of the last 14 days
of work, and `educore-old-<date>-<time>.sqlite3` for data that was set aside (before a restore or a
fresh start), which is never removed.

- **Windows copy:** the launcher saves the files in `%LOCALAPPDATA%\EduCore Offline\App-Data`, next
  to the browser profile, with nothing for the customer to do.
- **Website:** the manager chooses a folder once (Settings, data and licence tab; Chrome or Edge on a
  computer). The files go in `EduCore-Data` inside it. The browser may ask for leave again after a
  restart; until it is given, a bar above every page says that saving has stopped.

A device with no centre never writes, so an emptied browser cannot empty the copy; its first page
offers to bring the copy back. The files are not encrypted (nor are backups).

The same folder remembers the activation, so an emptied browser needs no new code (see
[Activation codes](#activation-codes-seller-only)).

## Publish

See [DEPLOY.md](DEPLOY.md): Cloudflare Pages for the files, Cloudflare Access so only customers'
e-mail addresses can open the site.

## Activation codes (seller only)

Every copy is activated with a code that names the customer. Codes are signed with the seller's
private key and checked in the app, offline, with the public key in `src/app/core/license-key.ts`.
A code can be tied to one device, and it can have a last day:

- **One device.** The activation page shows the device's number, `XXXX-XXXX-XXXX-XXXX`, whose last
  symbol is a check, so a mistyped number is caught. The number comes from a key pair the browser
  keeps for the app and cannot export, so a code made for it opens no other computer.
- **Remembered by the computer.** Once a code works, the device's key signs a note that names this
  computer, and the note is kept outside the browser as `activation.json` beside the copies of the
  data. After the browser is cleared the note brings the number and the code back
  (`src/app/core/device.ts` and `computer.ts`). What names the computer:
  - _Windows copy:_ a key of the launcher's own, `activation.key`, sealed by Windows to the computer
    (DPAPI, machine scope). The files copied to another computer open nothing. A new code is needed
    after the whole `EduCore Offline` folder is deleted or Windows is installed again.
  - _Website:_ the graphics card's name and the number of processor threads, all a page can see. The
    customer must have chosen a folder; after a clear they choose it again on the activation page.
    This is weaker: two computers of the same model with the folder copied between them both open.
    A changed graphics card or processor together with a cleared browser needs a new code, and so
    does a browser that hides the graphics card.
- **A last day.** The code works up to and including that day. From 14 days before, managers see
  a reminder on the home page; a new code goes in the data and licence tab of Settings and leaves
  the data alone. After the last day the app opens on the activation page, with the data kept.
  Setting the computer's clock more than two days behind the last time the app was opened stops it
  until the clock is right again. If a customer's clock was once set ahead by mistake, a new code
  clears this, because the app remembers that time per code. The computer's note carries it too, so
  clearing the browser gives an ending code no extra time.

Double-click `Activation-Codes.cmd` (needs Node.js) for a window that makes codes: the customer's
name, one device or any device, the period, and a note for yourself. It gives the code with a
message ready to send, keeps a searchable history, and checks any code pasted into it. Only this
computer can reach the window, and the tool stops when the window is closed.

Codes can also be made from any computer on the online platform's admin site, on the page
"النسخة الأوفلاين" (accounts with full access). It keeps the private key sealed with a passphrase
that only the seller knows, and holds the ZIP that customers get. The two histories are separate:
to see this tool's codes there, import `issued.jsonl` on that page.

The same from the command line:

```bash
node scripts/license.mjs issue "Customer name" --device XXXX-XXXX-XXXX-XXXX --months 1
node scripts/license.mjs issue "Customer name" --device XXXX-XXXX-XXXX-XXXX --until 2027-06-30 --note "paid"
node scripts/license.mjs issue "Customer name" --days 14   # any device, for a trial
node scripts/license.mjs verify <code>
node scripts/license.mjs keygen                            # made once already; it refuses to replace the key
```

Every code made is added to `issued.jsonl` next to the private key (or to the file in
`EDUCORE_LICENSE_LOG`). Codes made before device numbers existed (version 1) still open any copy,
with no last day.

The private key lives in `~/.educore-license/private-key.pem` (or the path in
`EDUCORE_LICENSE_KEY`). Never commit or share it, and keep a backup: without it no new codes can
be made, and a new key pair invalidates every code issued before.

## Features

[docs/FEATURES.md](docs/FEATURES.md) lists what the online platform does and what this copy
carries over.
