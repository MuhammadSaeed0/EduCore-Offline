# Deploying EduCore Offline to Cloudflare Pages

Instructions for the person or AI agent who publishes this app. Follow them in order. Every step
uses a free Cloudflare plan; do not buy anything or turn on a paid plan.

## What this app is

- A static web app (Angular, built to plain files). It has **no server and no database on the
  internet**: each customer's data is stored in their own browser (SQLite in the browser's private
  storage, OPFS), with a copy in a folder they choose on their computer. Cloudflare only serves the
  files.
- Once opened, the app installs itself as a desktop/phone app and keeps working with no internet.
- Each copy must be activated with a code the seller issues (`Activation-Codes.cmd`,
  `scripts/license.mjs`, or the page "النسخة الأوفلاين" on the online platform's admin site). The code names the customer, can be tied to the device number shown on
  the activation page and can have a last day. It is checked on the device with a public key built
  into the app.

## 1. Build settings (Cloudflare Pages, connected to this Git repository)

In the Cloudflare dashboard: **Workers & Pages** → **Create** → **Pages** → **Connect to Git**,
then choose this repository and the `main` branch.

| Setting                | Value                          |
| ---------------------- | ------------------------------ |
| Framework preset       | None                           |
| Build command          | `npm ci && npx ng build`       |
| Build output directory | `dist/EduCore-Offline/browser` |
| Root directory         | (leave empty)                  |
| Environment variable   | `NODE_VERSION` = `24`          |

Notes:

- Do **not** add a `404.html` or a `_redirects` file. Without a top-level `404.html`, Pages sends
  `index.html` for any unknown path, which is what this app needs.
- `public/_headers` is copied to the output and sets the security headers (a strict
  Content-Security-Policy) and `no-cache` on `index.html` and the service-worker files so updates
  reach users. Keep it.
- No secrets or environment variables are needed to build. The seller's private key is **not**
  part of the build and must never be uploaded to Cloudflare or to this repository.

Every push to `main` deploys again. A deploy takes a few minutes.

## 2. Check the deployment

Open the `https://<project>.pages.dev` address. Expected:

1. The page "تفعيل البرنامج" shows the device number under "رقم هذا الجهاز" and asks for an
   activation code.
2. A wrong code shows "كود التفعيل غير صحيح".
3. A code made for that number, with `Activation-Codes.cmd` or with
   `node scripts/license.mjs issue "Name" --device <number> --days 14`, opens the first-run setup,
   and the name appears under it as "نسخة مرخصة لـ …".
4. After choosing a save folder in Settings and clearing the site's data, "اختيار فولدر الحفظ" on the
   activation page opens the app again with the same code.
5. In Chrome DevTools → Application → Service Workers, `ngsw-worker.js` is activated.

## 3. Only paying customers can open the site (Cloudflare Access)

The link alone must not be enough. Put the site behind Cloudflare Access so only e-mail addresses
the seller adds can open it. Cloudflare Zero Trust is free for up to 50 users.

1. In the Pages project: **Settings** → **General** → **Access policy** → **Enable access
   policy**. This protects the preview deployments (`*.<project>.pages.dev`).
2. Then protect the main address too (Cloudflare does not do it by default):
   **Zero Trust** → **Access controls** → **Applications** → select the application that step 1
   created → **Configure** → under **Public hostname**, delete the `*` in the **Subdomain**
   field → **Save**. (Rename the application if the dashboard reports a duplicate name.)
   Go back to the Pages project and select **Enable access policy** again, so both the main
   address and the previews are covered.
3. Login method: **Zero Trust** → **Integrations** → **Identity providers** → **Add new** →
   **One-time PIN**. Customers type their e-mail and receive a code; they need no account.
   Make sure the application from step 2 uses One-time PIN as a login method.
4. Policy: on the application, keep one **Allow** policy with the rule **Include → Emails** and
   list each customer's e-mail address. Session duration: 1 month is fine.
5. If a custom domain is added to the project later, create a separate Access application for
   that hostname as well (**Applications** → **Create new application** → **Self-hosted and
   private** → **Add public hostname**). Without it, visitors of the custom domain get a login
   page that does not work.

To add a customer later: add their e-mail to the Allow policy. To stop new downloads for someone:
remove their e-mail.

Test: open the site in a private window. It must show the Cloudflare login page, not the app.
An e-mail that is not on the list must not get in.

## 4. Things not to change

- Do not change `src/app/core/license-key.ts` unless the seller made a new key pair with
  `node scripts/license.mjs keygen`. A different key there makes every issued code stop working.
- Do not commit `*.pem` files or anything from `~/.educore-license/`.
- Do not add analytics, trackers or third-party scripts; the Content-Security-Policy blocks them
  and the customers' data must stay on their devices.
