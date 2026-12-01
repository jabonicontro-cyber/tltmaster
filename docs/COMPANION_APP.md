# Taviron companion app

Tracked separately from the main platform (master plan §12 rows B49 and APP1). Last updated 2026-11-27 (store app shell,
§2a and §7a).

## 1. What existed before

No app. Drivers already had a mobile-first web page, **My Day** (`/driver`), inside the main application: assignments
with instructions, tickets with photos, delay and breakdown reports, maintenance notices, and access to
Communications and Time off through the normal menu. No manifest, service worker, native project or app-store
listing existed. The agreed scope (master plan §7) lists a "driver mobile app (future)": assignments,
acknowledgments, photos, digital tickets, documents, exceptions, PTO, inspections, announcements, messaging; paper
tickets stay supported.

## 2. Architecture and why

**An installable web app (PWA) served by the existing Next.js application**, not a separate product:

- One backend, one source of truth. Sign-in (Supabase Auth), company isolation (row-level security), permissions
  (`src/server/auth.ts` + database), validation and audit are exactly the ones the office uses. A driver's action
  from the phone runs the same server actions and database functions as anywhere else.
- No API keys or service credentials on the device: the phone holds only the user's session cookie, like the
  browser.
- Updates ship with every Taviron release; no store review.
- **Not a native app.** It is installed from the browser ("Add to Home Screen" on iPhone, "Install app" on
  Android). Section 7 covers what a store-published native build would need.

Files: `src/app/manifest.ts` (manifest), `public/app-icons/` (icons from the Taviron emblem), `public/sw.js`
(service worker), `src/app/offline/page.tsx`, `src/lib/companion.ts`, `src/components/companion/*`, the driver tab
bar in `src/components/layout/app-shell.tsx`, and the My Day additions in `src/app/(app)/driver/page.tsx`.

### 2a. Store app shell (APP1, 2026-11-27)

The App Store and Google Play app is a **thin native shell (Capacitor 8) that opens the same website**. Nothing about a
company is inside the app; sign-in, the early access code (entered once per phone, as with the home-screen install),
permissions, company isolation and every server check are the website's own. Status: code written and tested locally,
on branch `app1-shell`, not pushed; the native builds run in GitHub Actions (master plan APP1). The focused app screens
(My Day, My jobs, Today, owner decisions 6 to 8) and the server side of notifications are built separately.

| File | What it does |
| --- | --- |
| `capacitor.config.ts` | ID `com.mytaviron.app`, name Taviron. Opens `https://www.mytaviron.com` (the site root; the site sends each person to their app home). `TAVIRON_APP_URL` (build time, https only) opens another deployment for a test build, e.g. a Preview URL. Taviron's hosts (`www.mytaviron.com`, `mytaviron.com`, plus a test build's own host) stay in the app; any other site opens in the phone's browser. Adds `TavironApp/1 (com.mytaviron.app)` to the user agent |
| `mobile/www/index.html` | The bundled "could not open" page: shown by the shell when a page cannot be loaded (no signal before the site's offline page was ever saved, or the page failed). Taviron emblem, plain words, **Try again**; no company data, reads and sends nothing. On Android the shell also shows it for a page that answers with an error (for example a 404), so its wording covers both |
| `scripts/mobile/write-start-url.mjs` | Runs after `npx cap sync` (`capacitor:copy:after`): tells that page where Try again goes, from the config |
| `android/` | The Android project as Capacitor generates it, plus `MainActivity.java` (new-window links open the phone's browser), the manifest (permissions below), icons and splash |
| `ios/` | The iOS project as Capacitor generates it, with Swift Package Manager (`ios/App/CapApp-SPM`; no CocoaPods, no Mac needed to generate it). `Info.plist` (usage strings, App-Bound Domains, background notifications), `App.entitlements` (notifications), `AppDelegate.swift` (passes the notification device token to the plugin) |
| `mobile/assets/`, `scripts/mobile/make-assets.mjs` | Icon and splash sources drawn from the Taviron emblem (navy, white, electric blue) and every size cut by `@capacitor/assets` (`npm run mobile:assets`) |
| `src/lib/native.ts` | `isNativeApp()`, `useNativeApp()` and `takePhoto()` (below) |
| `.github/workflows/mobile.yml` | Builds an Android debug APK (Linux) and an unsigned iOS Simulator app (macOS) as downloadable artifacts; no secrets. Runs by hand (Actions, Mobile app builds, optionally with a Preview URL) and on pushes that change the native side; the macOS job only when the iOS side changed or on request |

**Leaving the app for the full website (how the web side marks links).** A link that opens a **new window** opens in the
phone's browser, Taviron's own pages included: `<a href="https://www.mytaviron.com/..." target="_blank" rel="noopener">`
or `window.open(url)` from a tap. iOS does this through Capacitor; Android through `MainActivity.java`. A link without
`target="_blank"` to a Taviron page stays in the app; a link to any other site always opens the browser. Pop-ups a page
opens without a tap are dropped on Android. The phone's browser does not share the app's sign-in: the person signs in
there (and, while early access is on, enters the code in that browser too).

**Recognising the app on the server.** The user agent ends with `TavironApp/1 (com.mytaviron.app)`. It may only narrow
what is shown (the focused app screens); it is never a reason to grant access or skip the early access code, because any
browser can send the same text. In the page, `isNativeApp()` (the shell's `window.Capacitor`) does the same job.

**Camera.** In the app, **Take a photo** (ticket photos), **Add proof of delivery** and the shared photo picker
(inspection defects, work orders) open the phone's own camera through `@capacitor/camera` (`takePhoto()`, loaded with a
dynamic import, so nothing from Capacitor reaches browsers). The photo becomes a normal file and goes through the same
shrinking, format and 4 MB checks and the same upload as before; nothing is saved to the phone's photos. The file input
stays as **Choose a photo instead**, and as the fallback when the camera cannot be used (the reason is shown where the
person is looking: camera access refused, no camera, or the photo could not be taken). Browsers and the home-screen
install are unchanged.

**Service worker, cookies and App-Bound Domains (iOS).** WKWebView runs a site's service worker only for app-bound
domains, so `Info.plist` lists Taviron's hosts in `WKAppBoundDomains` and the config sets
`limitsNavigationsToAppBoundDomains`. That keeps the offline page and saved day (section 4) working in the iPhone app.
Cookies (the sign-in and early access cookies) work in WKWebView either way and persist like Safari's; the app's
cookies are separate from Safari's. A test build for another host adds that host to the list in the workflow. Android's
web view runs the service worker without any setting.

**Lock-screen notifications (prepared, not switched on).** Both projects include `@capacitor/push-notifications`. iOS:
the notifications entitlement (`aps-environment`), background mode `remote-notification`, and the device token handed
to the plugin. Android: `POST_NOTIFICATIONS`; the build succeeds without `google-services.json` and notifications
switch on once the owner's Firebase file is added at build time (section 7a). With this plugin an iPhone gives an Apple
(APNs) device token and an Android phone a Firebase token, so the server sends iPhone notices with the Apple
notification key and Android notices through Firebase. Asking the person and registering the device are the web
side's job; on Android it must not call `register()` until Firebase is configured in that build.

**Android permissions:** `INTERNET` and `POST_NOTIFICATIONS` only. No `CAMERA` permission: photos are taken through the
phone's camera app, which needs none (declaring it would make Android ask for camera access first). No location,
storage or contacts. The workflow fails if the merged manifest asks for camera, location, contacts or microphone.
`allowBackup` is off, so the sign-in and the saved day are not copied to a cloud backup. Web debugging is on only in
test builds (`TAVIRON_APP_DEBUG=1`, set by the workflow), never in a release build.

**Known limits of the shell (2026-11-27):** sign-in links from emails and the office's sign-in QR code (DS1) open in the
phone's browser, not the app, and face or fingerprint sign-in (passkeys) is not available inside the app yet. Both need
the app linked to mytaviron.com (Apple associated domains and Android app links: files on the site that name the Apple
team ID and the Android signing key), which waits for the developer accounts. Not tested on a real iPhone or Android
phone yet; the status bar and safe-area look need that check.

### 2b. Store app mode and Today (APP1 part 4, owner 2026-11-27, decisions 6–8)

The store app (com.mytaviron.app, the native shell built separately) loads this same web app and appends the marker
**`TavironApp/1`** to the browser's user agent. With the marker the server shows the focused app; without it (the
normal website and the home-screen install) nothing changes.

- **Detection:** `isAppUserAgent` in `src/lib/app-mode.ts` (the marker as its own token, `TavironApp/1` or
  `TavironApp/1.x.y`), read on the server by `isAppMode()` (`src/server/app-mode.ts`) and in `src/proxy.ts`. App mode
  only narrows the interface: every page and action still checks permissions on the server and in the database, and a
  spoofed marker only gives a narrower screen.
- **Who gets what (from permissions, never role names; `appKind`, `appTabs`, `appModeHome`):**
  - a driver-only login: My Day with the driver tabs (My Day, Messages, Time off, Profile);
  - a shop-only login: My jobs with the mechanic tabs (My jobs, All jobs, Messages, Time off, Profile);
  - a login that also drives and has office or dispatch work (a dispatcher who also drives, an owner with a driver
    record; in demos the Owner mode, whose persona drives): **My Day, Today, Messages, Profile**, landing on **My Day
    when they have a load today, otherwise Today** (owner decision 12, 2026-11-27). "A load today" is read from the
    person's own My Day (`driver_portal_home`, the same rows and business day in the company's time zone, under their
    own access; `appModeLanding` in `src/server/app-mode.ts`, `hasLoadOn` in `src/lib/app-mode.ts`); if My Day cannot
    be read, Today. Only landing addresses ask (`/`, `/dashboard`, `/command-center`, the header's home link); the tabs
    never move;
  - everyone else (owners, office staff, dispatchers, an outside accountant): **Today, Messages, Time off, Profile**
    (Messages with `comms.message`; Time off only with an employee record, i.e. someone who can ask for it).
  The tab bar shows at every width in the app (tablets too); the website's menus, search and Ask Taviron are hidden.
  After signing in (and from the app's start address `/` or `/dashboard`, and from `/command-center`) each person
  lands on their app home.
- **Pages the app shows itself** (`isAppModePath`): Today and its lists, My Day and its pages, My jobs and work orders,
  Communications, Time off, Profile, Delete my account and the page after it (`/account`, Apple requires deleting inside
  the app), sign-in and sign-out, two-step verification, invitations, early access, offline,
  and the files those pages open (photos, documents, the company logo). **Any other page** (including the public
  website) shows "This is on the full website" (`src/app/full-website/page.tsx`; the proxy rewrites, the address stays):
  **Open the full website** is a full https link with `target="_blank" rel="noopener"`, which the shell opens in the
  phone's browser, and **Back** returns to the previous screen (or the app home). No company data is shown there.
- **Today** (`/today`, `src/server/data/today.ts`; also opens on the website but is linked only in the app): the
  Command Center's own figures from the same loaders and rules, never a second calculation: Urgent (critical red),
  Loads today and their coverage (Taviron Live's rule, the same words: "still needs a truck", "on a truck that cannot
  run", "All covered"), Trucks ready today and Drivers ready today (the Fleet page's readiness rule), Driver reports not
  resolved, Tickets to review, and **Money owed only with billing access** (the Command Center's figure,
  `loadMoneyOwed`). A figure the person's permissions do not show on the website is left out, never shown as zero; one
  that cannot be read says so. Freshness line "Updated 7:41 AM", "may be out of date" with Refresh after 5 minutes, as
  on My Day.
- **Lists behind the figures** (`/today/loads`, `/urgent`, `/reports`, `/tickets`, `/trucks`, `/drivers`), read-only:
  today's loads with truck, driver and where each stands (dispatch.view); urgent items most urgent first; driver reports
  not resolved; tickets waiting for review; trucks and trailers that cannot run today with the reason; drivers not
  ready today with the reason. Each links to its page on the full website for bigger work.
- **Quick actions** (decision 7), each the website's own server action with its permission checks, database rules and
  audit: **Acknowledge** an urgent order still waiting for it (`updateOrderUrgency`, dispatch.edit), **Mark as seen** a
  driver report (`reviewFieldReport` acknowledge, field_reports.manage), and **Approve / Deny** time off waiting for
  the person (`decideTimeOff`; deny needs a reason the employee sees). The result is said under the button (and at the
  top); errors in plain words. Buttons appear only for people whose permissions allow the action.
- **Phone layout:** 390 px first, 44 px and larger touch targets, safe-area insets (`viewport-fit=cover` in app mode),
  light and dark through the theme tokens.
- **Demo:** the same pages in every demo company and role preview, from the existing sample data (loads, driver
  reports, invoices); no new samples were needed. `tests/e2e/demo-parity.spec.ts` checks Today and its lists in the
  Owner, Office, Dispatcher and Dispatcher-who-drives modes (money owed only in Owner and Office).
- **Tests:** `tests/unit/app-mode.test.ts` (marker, tabs per permission set, landing with and without a load today,
  allowlist including `/account`, load coverage),
  `tests/e2e/app-mode.spec.ts` (phone with the marker: driver lands on My Day with app tabs; office lands on Today with
  the Command Center's numbers and money owed; the website without the marker unchanged; dispatcher's loads list and no
  money owed; "This is on the full website" with the full address and Back; Mark as seen, Acknowledge, Approve with the
  deny reason required; no decision offered without time_off.approve; an owner who drives opens on My Day with a load
  today and on Today once it is canceled; Profile → Account → Delete my account opens inside the app, not the "full
  website" screen, with no notification card in a browser). The database refusals of those actions are in
  `tests/db/driver-portal.test.ts`, `tests/db/order-management.test.ts` and `tests/db/time-off.test.ts` (42501 without the permission).
- **Coordination with the shell:** links that leave the app are full https addresses with `target="_blank"`; the shell
  opens them in the system browser. The shell must keep the marker exactly `TavironApp/1` (a later version can be
  `TavironApp/1.x`).

### 2c. Phones get the focused app (MOB1, owner decision 2026-11-28)

The owner's decision (the recommended option): on iPhone and Android phones, in the browser and when added to the home
screen, Taviron opens the same focused per-role app as the store app (§2b), with the full website one tap away. Status:
**written and tested locally 2026-11-29 on branch `mobile-polish` (not pushed, not deployed).** No migration.

- **Who sees what (unchanged from §2b):** drivers My Day, mechanics My jobs, owners and office Today, dispatchers Today
  with the loads list behind its figure (`/today/loads`), someone who drives and has office or dispatch work My Day or
  Today (decision 12). The app's tabs, no website menu. Permissions never change: every page and action still checks
  them on the server and in the database.
- **Phone detection (`isPhoneRequest`, `src/lib/app-mode.ts`):** the user agent plus the `Sec-CH-UA-Mobile` client hint,
  never the screen width. iPhone, iPod and Android with "Mobile" are phones; iPads (also iPadOS's "Macintosh" user agent),
  Android tablets (no "Mobile", hint `?0`), Chromebooks and computers are not. A computer's user agent wins over a `?1`
  hint (desktop device emulation); Chromium's `?0` wins over a phone user agent ("Request desktop site").
- **One machinery, not a second phone version:** `appModeSource()` (`src/server/app-mode.ts`) is "store" (the store
  app's marker), "phone" (a phone whose person has not chosen the full website) or null. `isAppMode()` is true for both,
  so the shell, `/dashboard`, `/command-center` and the Today screens behave as in the store app. Demo companies get it
  the same way (demo parity unchanged; no demo branch).
- **Full website and back:** "Full website" sits in the phone view's header on every screen; "Phone view" is in the
  profile menu on the full website when the device is a phone. Both go through `/api/view-mode?to=full|phone&next=<path>`
  (`src/app/api/view-mode/route.ts`): it remembers the choice on this phone (cookie `taviron-view`, one year, HttpOnly,
  SameSite=Lax), opens the same page with its filters, and follows only addresses on this site. On a phone the Today
  screens' "Open … on the full website" links switch to the full website in the same tab (in the store app they still
  open the system browser).
- **Deep links:** an address from an email or a notification opens its own page on a phone (the store app's "This is on
  the full website" screen is for the store app only); the phone view shows it with the app's tabs and the "Full website"
  switch. Exceptions, as in the store app: the start address (`/`, signed in), `/dashboard` and `/command-center` open the
  person's phone home.
- **Tests:** `tests/unit/phone-view.test.ts` (detection, tablets and iPads as a Mac, hint rules, the choice, the switch
  address); `tests/e2e/phone-view.spec.ts` (each role's phone home with the app's tabs, the loads list, a deep link,
  Full website remembered and Phone view back on the same page, an unsafe `next` refused, an iPad-as-Mac and an Android
  tablet keep the full website, key phone pages without sideways scrolling in both views). The existing store-app spec
  (`tests/e2e/app-mode.spec.ts`) is unchanged; other browser specs use a desktop user agent and are unaffected.

## 3. Scope: agreed items and their state

| Agreed item | State in the companion app |
| --- | --- |
| Assignments, schedule, load instructions | Working (My Day: today, earlier, later; instructions, directions, site contact) |
| Whether the site's directions were checked (B51) | Working once `20261115000200` is applied: "Not checked by the office yet" / "Last checked by the office …" under the directions; unverified safety or access directions, and overdue ones, show a red line on the load ("Confirm them with dispatch before relying on them"). The phone never shows who checked them |
| Dispatch updates (new load, changed date/time, truck changed, stop added) | Working: in-app notices on My Day with **Got it** (20261114000500 and 20261120011400 triggers; Communications notifications). A stop added to the order of a load already assigned to the driver (from today on) is one notice per save, "Stop added: …" or "2 stops added: …", with the new stops named under it (20261120024600, owner 2026-11-16/17); no texts |
| Acknowledgments | **Got it** marks the notice read on that account. It is *not* proof the driver read or understood it, and the screen says dispatch still confirms what matters |
| Photos and digital tickets | Working (existing ticket form with photos; paper tickets supported) |
| Proof of delivery at a stop (MK2) | Working once `20261120020800` is applied: each delivery stop of the driver's own load (today or the two days before) has Add proof of delivery (camera, or a photo or PDF file); the office sees it on the order and its billing page. Needs signal (section 4) |
| Exceptions (delay, breakdown, equipment issue) | Working (existing field reports) |
| Maintenance notices (truck and the trailer it usually pulls) | Working |
| Messaging, announcements, critical alerts with acknowledgment | Working through Communications (same membership rules and acknowledgment audit); Messages tab when the login has `comms.message` |
| Presence (Available, Busy, Away, Busy – Active Delivery) | Working (Communications; active delivery is derived from the assignment, never set to Available automatically) |
| Time off (requests, balances) | Working (Time off tab; same approval chains and balance checks) |
| Mechanic workspace (owner 2026-10-25) | Working: **My jobs** (`/maintenance/my-jobs`) is a shop login's home, with a mechanic tab bar on phones (My jobs, Work orders, Messages, Time off, Profile). Each job shows the next step that fits it (Start this job, Start/Stop timer, My part is done), the running timer is pinned on top, and "Needs a mechanic" lists unled open jobs (most urgent first) to take. Same server actions and database functions as the work order page (crews, timers, statuses from `20261120002900`); nothing bypasses the work order rules. Before that migration the page says "Not available yet" |
| Dispatcher who also drives (UX8, 2026-11-04) | Working: a login with both `driver.portal` and `dispatch.view` keeps the full menu and, on a phone, also gets tabs for My Day, Dispatch, Messages and Profile (`isDispatcherDriver`, `dispatcherDriverTabs` in `src/lib/companion.ts`) |
| Inspection photos and dump body (UX9, 2026-11-04) | Working once `20261120006700` is applied: a defect can carry up to 8 photos (sent after the inspection is saved, to the work order it opened; not kept offline, the driver is told). Dump trucks also check air lines, hoist and body, PTO, tarp and tailgate (not safety items) |
| Inspections (DVIR) | Working (B132, 2026-11-02): pre-trip and post-trip on My Day; defects open work orders, safety defects take the truck out of service; a missing pre-trip is flagged, never blocking |
| Offline day and queued sends | Working (B133, owner 2026-11-02): see section 4 |
| Push notifications to the lock screen | **Server and web side written and tested locally, not pushed; migration `20261120024800` not applied hosted** (APP1, 2026-11-27). In the Taviron store app only: the dispatch updates My Day shows (new load, changed date or time, truck changed, stop added, an assignment canceled: "Assignment canceled: Tue Dec 2, 6:00 AM", owner decision 11), critical alerts and messages from dispatch reach the lock screen as the kind and the time only ("Load changed: Tue Dec 2, 6:00 AM", "New message from dispatch"); a tap opens My Day, the message or the alert after unlock and sign-in. Held during an active delivery or quiet hours, then ONE catch-up ("3 updates waiting"). iPhones directly through Apple (APNs), Android through Firebase. Sends nothing until the owner adds the keys (section 7a); the card "Turn on notifications" appears only for a phone type whose keys are set. The home-screen web app has none. Not tested on a real phone |
| Native iOS / Android store apps | **Shell written and tested locally, not pushed** (APP1, 2026-11-27; §2a): Capacitor projects, icons, splash, native camera, build workflow. Android and iOS builds not run yet (CI after the push). Not published: needs the owner's accounts and store listings (§7a) |
| Today for owners, office and dispatchers (APP1) | Written and tested locally, not pushed (section 2a) |

## 4. Safety, connectivity and stale data

- **Driving:** My Day says "Use Taviron only when you are parked. Nothing here needs an answer while you drive." The
  tab bar has no counters or badges, and nothing asks for an immediate reply. Notifications for drivers on an
  active delivery are already deferred by Communications (one catch-up afterwards).
- **Freshness:** My Day shows when its data was read ("Updated 7:41 AM"). After 5 minutes it says "This may be out of
  date … check with dispatch" with a Refresh button. When the phone goes offline it says "No connection". It reloads
  when the app comes back to the foreground or back online.
- **Offline (B133, owner 2026-11-02: cached day + queued sends):**
  - *Saved day.* After My Day loads, the app keeps today's loads on the phone (browser storage, under the signed-in
    person's id): order, load, times, customer and project, site, truck and trailer, instructions, Arrived/Left state,
    the ticket form's lines and units, and the trucks still due an inspection. With no signal the app opens on
    `/offline`, which shows that day headed "Your day as of 9:42. No connection: this may be out of date — check with
    dispatch before acting on it". A saved day older than 18 hours is not shown. The service worker never stores it;
    the page as served carries no company data.
  - *Queued sends.* Without signal, a delivery ticket, a problem report (breakdown, delay and the other report kinds;
    walkthrough P1, 2026-11-16), an inspection and an Arrived/Left tap are saved on the phone ("Saved on this phone,
    not sent yet") and listed under **Waiting to send**. The offline page offers **Report a problem** on each saved
    load. Photos of a queued ticket or report wait with it (P2): shrunk to a small JPEG (`src/lib/files/phone-photo.ts`)
    and kept beside the queue under the same person; if the phone has no room, the driver is told (a report is then
    kept without its photos). They are sent, oldest first, as soon as there is signal (on My Day: on load, when the
    phone comes back online, and every 20 seconds); a ticket's photos are uploaded first with their own upload keys,
    a report's right after the report, so a retry never stores a second copy. Each goes through the same server action
    and database checks as a live one. Tickets and reports keep their submission key, so a retry never creates a second
    one; a queued report says when it was written. Taps keep the time they were tapped (`load_stop_mark_at`: at most
    16 hours back, never in the future, Left never before Arrived). Inspections keep their day (today or yesterday
    only). Once items reach the office the driver is told what was sent (P3: a message on My Day, or the banner when
    the offline page reopens My Day).
  - *Refusals.* If Taviron refuses an item (for example a delivery time in the future), it stays under Waiting to send
    with the reason until the driver deletes it. It is never dropped silently.
  - *Sign-out.* Sign-out removes the saved day, the queue and the photos kept with it. If anything is still waiting, the driver is told how
    many items will be deleted first. Items belong to the person who made them and are never sent under someone
    else's sign-in.
  - *Yard tank fills (FUEL3, 20261120026500).* "Filled from yard tank" on My Day (tank, truck, gallons from the pump,
    optional odometer and meter photo) is kept on the phone without signal like a problem report: it keeps the moment it
    was tapped and its submission key (the outbox id), so a replay records one fill; its meter photo is sent after it.
    The database accepts a phone fill up to 48 hours after the tap, only for a truck the driver may fuel that day.
  - *Not offline.* Messages, inspection defect photos, fuel and trip sheets, time off and anything for another day
    still need signal. Proof of delivery at a stop (MK2, 2026-11-14) too: without signal nothing is sent, the stop says
    "Not sent: no signal", and the photo waits on that screen (not saved on the phone) to go with Retry or as soon as
    the phone is back online; a retry reuses its upload key, so Taviron never keeps a second copy.
- **Scan ticket on Today (SCAN2, owner 2026-11-29; branch `scan2-office-scan`, not deployed):** owners and office
  staff (anyone with `tickets.edit`, while Dispatch is on) get a **Scan ticket** button at the top of Today, and the
  Tickets page has the same button on the full website. Take or choose one photo or several; each is read (docs/AI.md
  §18, office Scan ticket), Taviron matches the load across the company's drivers and trucks with its reasons, or asks
  to choose from a short list, and the person taps **Confirm 22.4 tons**. Saved through the normal office entry with
  the photo; **Next ticket** and **Scan another** go through a stack. Needs signal (no offline queue for the office).
- **Scan ticket (SCAN1, owner 2026-11-28; branch `scan1-scan-ticket`, not deployed):** a big **Scan ticket** button on
  My Day (shown when a load today takes a ticket) opens the camera in one tap (`src/components/driver/scan-ticket.tsx`).
  - *Reading.* When the AI ticket reading (B84, `ticket_reading`, docs/AI.md §18) is available for the driver, the photo
    is read through `/driver/scan` (`src/app/(app)/driver/scan/route.ts`, `src/server/ai/ticket-scan.ts`): same
    instructions and schema, the driver's own gate, budgets and usage ledger, only the photo and fixed text sent. GET
    answers whether reading is available, so no photo is sent when it is not. Off, not allowed, over budget, failed or
    unreadable: the same screen without the AI fill, with a plain sentence saying why to type.
  - *The load.* Taviron picks it, never the AI (`matchScan`, `src/lib/driver/scan-match.ts`, pure and unit tested):
    (1) the ticket number equals a number known for the load (stop references today; TKP1 pad numbers plug into the
    saved day's `refs`) or the paper number of a ticket already sent for it (then a "possible second copy" warning);
    (2) the load in progress (Arrived tapped, last stop not left), then the load just left today without a ticket, then
    (no taps) the load planned closest to now, then loads that already have a ticket; (3) tie-breaks: the truck printed
    on the ticket, the material, the time, the load number. The reasons are listed under "Load picked by Taviron"; when
    only a near time decided, it says another load fits too. Taps still waiting on the phone count.
  - *Confirm.* A one-line summary ("Load 2 for Prairie View Landscaping · 21.36 t · ticket SC-…"), every field editable,
    fields filled from the photo marked **Read by AI** (or "Changed by you"), a date on the photo that differs is pointed
    out. **Confirm** uploads the photo to the chosen load (`/driver/photos`, its own upload key) and saves through
    `submitDriverTicket` (the normal driver ticket: the same checks, the duplicate question, the planned-quantity
    question, the location once). **Pick another load** lists today's loads. Nothing is saved before Confirm.
  - *No signal.* The day saved on the phone is used for the match. Confirm keeps the ticket and its photo in the
    outbox (sent by itself later, like a typed ticket). **Check it later** keeps the photo and the chosen load as a
    `scan` item that is never sent by itself: My Day shows "Ticket photo waiting to be checked" with **Check it now**
    (reads it then, when AI is available) and Delete; it is not listed under Waiting to send. Sign-out removes it with
    the rest of the queue.
  - *Demo:* the same code; AI follows `AI_IN_DEMOS` like every capability (off: the typing path). No sample data
    needed (the demos' loads today). Office Tickets page scan (pick a driver and truck, then match): follow-up.
- **Phone location for drivers (PHONE1, owner decisions 2026-11-30; GPS1 rules 2026-11-28).** Goal: drivers spend as
  little time on their phones as possible (commercial drivers may not hold a phone while driving). Code written and
  tested locally 2026-12-01 on the worktree branch, migration `20261120027500_phone_location.sql` (rollback in
  `supabase/rollbacks/`); not pushed, not deployed, the migration not applied to a hosted database.
  - *Platform limit, said in the app:* this is a web app. The phone gives Taviron its location **only while Taviron is
    open on the screen** (for example on a dash mount, screen on). The page asks to keep the screen on (Screen Wake
    Lock) while location is on; once Taviron is closed or the screen turns off, nothing is recorded and the Arrived and
    Left buttons are the way. Background location needs the store app (on hold, §7a). No background tricks.
  - *Consent, asked once on My Day* ("Arrive and leave without tapping", `LocationChoice`): what it does, only while on
    a load, dispatch sees the truck from the first arrival at the pit to the last delivery of the day (never off duty),
    keep Taviron open on the screen, positions kept 90 days then only daily miles. **Turn on location** or **Not now**;
    "Location is off: tap Arrived and Left yourself" with **Turn on location** afterwards. If the phone refuses location,
    My Day says so in plain words. Stored per driver (`driver_location_consents`, history `location.consent`).
  - *"Location on"* line at the top of every driver page while the phone uses its location (`LocationOnBar`), saying
    whether dispatch sees the truck now, with **Turn off**.
  - *Automatic Arrived / Left* (`src/components/driver/phone-location.tsx`, rules in `src/lib/driver/location.ts`): the
    phone watches its position (`watchPosition`) while location is on and a load is left today, and watches the current
    load's pit (the order's pickup location) and then its job site (the order's saved site). Area: **300 m** around the
    place (`AREA_RADIUS_M`, the database's `private.location_area_radius_m()`); Arrived after two fixes inside over
    15 seconds while slow (or 90 seconds inside); Left after two fixes beyond **450 m** over 15 seconds (a wider circle,
    so a wobbling fix at the edge does not flip). Fixes less precise than 100 m are ignored. Recorded through
    `load_stop_auto`, which calls `load_stop_mark_at` (every check of a tap) and marks the time `location`; the driver
    sees "Arrived at Pit 3, 7:42 AM · Recorded by your phone's location" with **Not right**, and the stop row says
    "(by location)" with **Not right** until the next event. Not right (`load_stop_auto_undo`, today) clears it and the
    phone does not record it again by itself; a tap still does, but an Arrived sent later may not be earlier than the
    one taken back (`declined_arrived_at`), so a wait is never lengthened that way. Without signal the event waits in the outbox like a tap
    (then it shows as a tap). Orders with their own stops (freight) and truck-day jobs are tapped; places without map
    coordinates are tapped.
  - *Driving screen:* while the phone moves (above **4.5 m/s, about 10 mph**, on two fixes; `MOVING_SPEED_MPS`) every
    driver page shows only a calm full screen: where the load goes ("Pick up at Pit 3", the address, order, load,
    truck) and "Pull over to use Taviron". No buttons, typing or forms; the page behind is `inert`. It goes away once the
    phone has been below about 3 mph for **60 seconds** (`STOPPED_AFTER_MS`; a red light does not open the full app),
    or when no fix came for 90 seconds (no signal never locks the driver out). Needs location on.
  - *No pop-ups while moving:* the toaster is not shown on driver pages while moving (`src/lib/driver/quiet.ts`); notes
    raised meanwhile wait and appear once stopped (Sonner replays active toasts). The phone's own lock-screen
    notifications are the operating system's and are not held back by the page.
  - *Positions for dispatch:* from the first arrival of the day until every load of today is done (Left at its last
    stop, a ticket in, or a truck day released), one position every 30 seconds or 200 m, sent every 2 minutes
    (`driver_position_record`, the driver's own load, at most 30 minutes old). Never off duty: nothing is stored or
    recorded automatically while the driver's latest hours record (last 24 hours, entered by hand or from a provider)
    says off duty; without hours records the working window (first arrival to last load finished) is the limit. They go into the one truck position table
    (`vehicle_positions`, source `phone`, with driver, load and accuracy), read with `dispatch.view` only. After 90 days
    the nightly job keeps only each driver's daily miles per truck (`driver_positions_rollup`, then
    `src/server/location/retention.ts` removes the old phone positions with the service role). Profit miles still use
    provider feed positions only. The fleet's latest position per truck reads phone positions apart from the others
    (`latestPositionRows`, `src/server/data/telematics.ts`), so phone positions never push another truck off the list. A demo company stores no positions (the plan says "This is a demo: positions are not
    saved"). Fleet → Locations shows positions only when the company's GPS source is not "off": showing phone positions
    there (and a live map) is a follow-up.
  - *Next load by itself:* after a ticket is sent, or while an earlier load of today is done and the next one has not
    started, My Day shows **Your next load / Up next** (time, customer, where to pick up, truck) with **Navigate** and
    **See the load**.
  - *Ticket step:* the ticket page opens with **Scan the ticket** first (SCAN1, this load chosen first; today's loads),
    then "Or type it in".
  - *Tests:* `tests/unit/driver-location.test.ts` (areas, moving and stopped, which place is watched),
    `tests/unit/driver-quiet.test.ts` (no pop-ups while moving), `tests/unit/phone-position-retention.test.ts`,
    `tests/db/phone-location.test.ts` (consent, automatic times through the tap's checks, correction, positions: own
    writes only, window, company isolation, dispatch-only reads, demo, 90-day roll-up, rollback),
    `tests/e2e/phone-location.spec.ts` (asked once, Location on, automatic Arrived and Not right, driving screen; emulated
    location).
- **Signing in without typing (DS1):** the office shows a one-time QR code (Fleet → a driver); the phone's camera opens
  it and the phone is signed in on My Day. My Day then offers face or fingerprint sign-in when the site has passkeys on
  (ACCOUNT_PROVISIONING §7). On iPhone a home-screen app keeps its own sign-in apart from Safari: a code opened from the
  camera signs Safari in, not the installed app (not tested on a device).
- **Sessions:** an expired or revoked session sends the person to sign-in on the next request, as in the browser. A
  removed permission takes effect on the next request (every page checks on the server).

## 5. Security

- `/manifest.webmanifest`, `/sw.js`, `/offline` and the icons are reachable without signing in or early access
  (`src/proxy.ts`, `src/server/site-access.ts`). Browsers fetch the manifest without cookies. None of them contains
  company data (checked in `tests/e2e/gate.spec.ts`).
- Everything else keeps the gate and sign-in. Driver logins get the tab bar only; administrative pages still refuse
  them on the server.
- **Store app (§2a):** the app holds no keys, no company data and no way around the early access code or sign-in; it is
  the website in a native frame. Its user agent marker and `isNativeApp()` only change which screens and camera button
  are shown and never grant anything. Only `https` Taviron hosts load inside the app (no plain http, no mixed content);
  other sites open in the phone's browser. Signing keys, the App Store Connect key and the Firebase files are GitHub
  secrets the owner creates, never files in the repository.

- **Lock-screen notifications (APP1, 2026-11-27):**
  - *What the lock screen shows.* Only the kind of update and the time, from a fixed list of words; never a customer
    name, an address, message text or an id. The database's outbox can store only a kind, a time label of the form
    "Tue Dec 2, 6:00 AM", a count and a path from a fixed list (check constraints), so nothing else can be sent.
  - *One source.* A push is a delivery channel for an in-app notice that already exists (`comm_notifications`); who is
    told what is decided by Communications and the dispatch notice triggers, as before. Each notice reaches a phone at
    most once (a lost result is not retried).
  - *What is pushed.* The dispatch updates My Day shows (new load, changed date or time, truck changed, stop added) and,
    since owner decision 11 (2026-11-27), a canceled assignment: the in-app notice "Your assignment on <order> load <n>
    was canceled" (`dispatch.assignment_canceled`, raised when the change is saved, silent for a truck-only swap) pushes
    as **"Assignment canceled: Tue Dec 2, 6:00 AM"** (kind `load_canceled`, the load's day and start time only), opens
    My Day, is held during an active delivery like the others and counted in the one catch-up, at most once per phone,
    never from a demo. Plus critical alerts and messages from dispatch.
  - *Driving.* Non-critical pushes wait while the driver is on an active delivery (and in quiet hours), then one
    catch-up; critical alerts are never held, as in Communications. Notices already read in the app are not counted.
  - *Phones.* Registered per sign-in through `push_register_device` (the person's own; the token format is checked; an
    iPhone gives Apple's device token); people see only their own phones and never a token. A token that moves to
    another sign-in (a shared phone) takes nothing of the earlier person with it. Sign-out turns this phone off. A dead
    token reported by Apple or Firebase turns the phone off.
  - *Never from a demo* (DEMO_TENANTS §2) and never during a Taviron support visit (no registration; support is not a
    membership, so it receives no company notice).
  - *Keys.* Apple's `.p8` key and the Firebase service account are server-only environment variables in Vercel, never
    in the app, the repository or a log. Sending runs with the service role through three functions only
    (`push_claim`, `push_report`, `push_housekeeping`). A tap opens only an allowlisted same-site path.
  - *Not covered.* A phone whose sign-in expired without signing out keeps getting the kind-and-time pushes until the
    person signs in as someone else or signs out, or the token dies.

### 5a. Delete my account (APP1, owner decision 2026-11-27; Apple 5.1.1(v))

**Status: code written, tested locally, committed on `app1-integrated` (owner decisions 10, 13, 14, 15 and 16 added
2026-11-27); not pushed; migration `20261120024900_delete_my_account` applied to the local dev database only, not to
any hosted database.** Wording is plain on purpose and goes to the
lawyer in January.

**Where:** My profile → **Account** (folded, at the bottom) → **Delete My Account** → `/account/delete`. Someone
without company access reaches it from the "waiting for access" page. Same web app, so the store app and the browser
behave alike.

**The page says before anything is asked:** what happens (sign-in closed everywhere; own details erased; access to
each company ends), what stays ("Your work records stay with <company> because they are business records … under your
name"), who is told (each company's owners, in Taviron) and that it cannot be undone. Then: type **DELETE** and confirm it
is them **on this phone or computer** (security review L1, 2026-11-27): someone with an authenticator app enters a code
from it (checked in this session, the same 5-wrong-codes limit as the two-step page); someone with a password enters it
(this session signs in again with it; wrong passwords count toward the sign-in page's per-login limit, security review
L2); someone who signs in without a password (QR code, face or fingerprint) signs out, signs in again and deletes within
5 minutes. A confirmation from the last 5 minutes in this same session is enough without typing it again. The database
checks this session's own sign-in methods in its token (`private.account_session_fresh`: the token's `amr` within 5
minutes; for an account with a password only the password or the authenticator counts, never a QR code, email link or
passkey alone), never `auth.users.last_sign_in_at`, which any sign-in anywhere refreshes (for example someone with
sign-in management scanning the person's sign-in QR code). Two-step by text message only (where allowed): sign in
again. The button stays off until the word is typed.

**Refused, with the next step shown instead of the form** (and refused again by the server action and the database):

| Who | What they see |
| --- | --- |
| A real company's only owner | "You are the only owner of <company>" and how to make someone else an owner (People → Sign-ins & roles), with a button there. A second active owner who has not deleted their own account is required. A demo never counts here. |
| Someone working inside a demo company who also has a real company (active access to a real, active company) | "Not available in a demo": switch to the own company first, then delete from there (DEMO_TENANTS §2). A demo membership alone does not refuse (owner decision 14), and **a sign-in whose only companies are demos can delete itself** (owner decision 15; Apple's reviewer tests deletion with a demo login): see below. |
| Someone viewing a demo as another role (role preview, Change view) | "Not available while you view the demo as another role": go back to their own view first (Change view → Myself). A preview is a cookie on the app server, never database state, so the page and the server action refuse it; the database cannot see it. |
| The Taviron team (active `private.platform_admins`) | "Ask another Taviron Admin to remove your Taviron access first." So this never becomes a way around the team rules. |
| A Taviron support visit | "Only the person can delete their own account. A Taviron support visit cannot." (also the membership triggers). |
| A sign-in that is also a customer portal account | Ask the company that invited them to the portal to remove the portal access first (see open questions). |

**How it works:** `public.delete_my_account('DELETE')` does the data part in one transaction for `auth.uid()` only (no
person or company argument), locking the owner memberships so two owners cannot both pass the only-owner check. The
app server then closes the sign-in with the Auth admin API (`src/server/account-deletion.ts`): authenticator factors
and passkeys removed, email replaced by `deleted-<id>@deleted.invalid` (Auth updates the email identity too), a random
password nobody knows, personal metadata cleared, a 100-year ban, then `public.my_account_deletion_finish()` confirms
from `auth.users` itself and every session is signed out; the person lands on the public "Your account is deleted"
page (`/account/deleted`). If closing the sign-in fails part-way, the page offers **Finish Deleting My Account**
(safe to repeat). **The Auth user is never hard-deleted:** 24 foreign keys to `auth.users` cascade (profiles,
customer activities, CRM opportunities and tasks, help requests, security events …) and 247 set "by whom" to null, so
a delete would remove or anonymise company records.

| Erased (the person's own details) | Kept with each company (business records), under the person's name |
| --- | --- |
| Phone, the name they chose to be shown by, profile photo, email on the profile (placeholder) | Name on record (`profiles.full_name`), so records still say who did the work |
| Sign-in: email in Auth (placeholder), password (random), Auth metadata, authenticator factors, passkeys (face or fingerprint), recovery codes and attempts, open sign-in QR codes (closed), sessions (signed out, banned) | Tickets, inspections, hours, time off, work orders, messages they sent, conversation history, customer activities, field reports, alert acknowledgments, announcement receipts |
| Settings: accessibility, push devices (when `push_devices` is installed, migration 20261120024800); in real companies: preferences, notification settings and quiet hours, presence status, their own in-app notifications (a demo's stay with the demo, below) | Audit history: every event stays; one new event per real company: "<name> deleted their account" (with whether a driver record was made inactive) |
| History values (owner decision 13): in the person's own profile events (`audit_events` with entity user = that person, in every real company; a demo's history stays as it is), each earlier phone and email value becomes "erased" (an empty value stays empty); other values in those events, other people's events and every other history stay as they are. `audit_events` stays append-only: the one exception (`private.account_history_erasure_ok`, used by `private.prevent_modification`) accepts only exactly that change, for a deleted account, during its deletion. No other history table keeps profile values: the profile is audited only into `audit_events`; security, platform, alert, conversation and ticket histories do not record the phone or email | The person's driver record in each real company, **marked inactive** (owner decision 10): the same change as Fleet's "Mark inactive" (the driver's history shows it; the People record follows only as with any deactivation, i.e. for a driver without a login; on leave and terminated stay). Earlier and planned assignments are **not** canceled, exactly as with any deactivation: they stay on the board under the inactive driver for dispatch to reassign. An owner can turn the record back on in Fleet, as today |
| Pending invitations to real companies (declined; a demo's stays pending, the sign-in is closed anyway) | Employee directory record (the company's HR record) and the driver record itself (marked inactive, below), username reservation |
| Company access: every membership ends, demo memberships too (owner decisions 14 and 15) | Security log of the account (`private.security_events`, plus "account.deleted") and the record `private.account_deletions`. In a demo company nothing but the membership changes: sample data, the demo's drivers, history and notices stay, the person's own notices, settings, presence, profile history and pending invitation there included; a demo left without an owner is noted in the Taviron team's activity log for staff to give it one |

**Owners are told** in the app (notification "<name> deleted their Taviron account. Their work records stay with the
company.", or, where their driver record was made inactive, "<name> deleted their Taviron account. Their driver record
is now inactive. Their work records stay with the company.", linking to People → Sign-ins & roles), in every real
company where the person had active access or a driver record. **Loads to reassign (owner decision 16):** where the
driver record was made inactive and upcoming loads are still assigned to it in that company, the notice adds "N upcoming
loads are still assigned to them: reassign them on the Dispatch board." ("1 upcoming load is still assigned to them:
reassign it on the Dispatch board.") and links to the Dispatch board on the first of those days
(`/dispatch?date=<day>`) instead of People. Upcoming means: an active assignment of that company's driver record linked
to the person, the load's date today or later on the company's business day, the load not canceled, not released (a
truck-day slot) and not delivered on a live ticket (a set-number-of-loads order), its order not completed or canceled.
Only that company's own loads count; with none the sentence is left out. Nothing is reassigned. A notice holds 200
characters, so the loads sentence always fits: "Their work records stay with the company." is left out when it does not
fit, then the name is shortened. **No email is sent and no phone notification:** there is no existing email path for
this kind of notice, and the "membership" notices are never pushed, so it is in-app only. A demo's owners are not told
(nothing changes in a demo).

**A sign-in with only demos (owner decision 15):** a prospect demo login (or any sign-in whose only active companies
are demos) deletes itself exactly as a real account, from inside the demo: the sign-in is closed the same way, its
own details erased, every demo membership ends, and it can never be given access again. The demo company and its
sample data stay as they are (no deletion event and no notice in the demo beyond the membership's own history line;
the Taviron team's activity log records it, as for any demo membership); a demo left without an owner is fine, for
staff to give it one. The page says "Your access to the demo <name> ends. The demo and its sample data stay as they
are."

**Never again:** a deleted account cannot be given access again (membership turned back on or added, portal account,
invitation: database triggers), and a company cannot lift its ban (`account_unblock_allowed`). The address is free:
the person can get a new account with the same email.

**Tests:** `tests/db/delete-account.test.ts` (own only; others untouched; DELETE, fresh sign-in and two-step; only
owner refused, second owner allowed and told; this session's own proof only (a fresh sign-in elsewhere, a QR code,
link or passkey alone for an account with a password, a token without methods or with a future time are refused; the
password or authenticator code in this session allowed); support visit, working inside a demo while also having a real company,
Taviron team and portal refused; a demo-only sign-in deletes itself, demo data untouched, never given access again; an
ended real membership does not hold back a person inside a demo; the owners' notice counts only that company's upcoming
loads still assigned (yesterday's, delivered, canceled and another driver's not counted), none leaves the sentence out,
a long name is shortened to keep it, no phone notification;
erased vs kept; earlier phone and email values in the history become "erased", the events stay, a colleague's history
untouched, nobody can blank history by hand; driver record inactive with its history line, assignments kept, owners
told, an owner turns it back on; a demo membership does not block, ends, leaves the demo untouched and without an owner
noted for staff, the console still opens it; the person's own notices, settings, presence, history and invitation in
a demo stay while the real company's are erased; several companies; never given access again; closure confirmed only from
Auth),
`tests/unit/account-deletion.test.ts`, `tests/e2e/delete-account.spec.ts` (a fresh person deletes their account and can
no longer sign in; the only owner sees the refusal; a demo-only owner login is refused in a role preview, then deletes
itself and can no longer sign in, the demo's sample data untouched; wrong passwords reach the sign-in limit and then
even the right one is refused; an owner with an authenticator confirms with a code, a wrong code deletes nothing). Rollback: `supabase/rollbacks/20261120024900_delete_my_account.down.sql`
(keeps `private.account_deletions`; deleted accounts stay deleted).

**Open product questions (not decided, not built):** see master plan APP1.

## 6. Tests (2026-10-15)

- Unit: `tests/unit/companion.test.ts` (who gets the tab bar, tabs per permission, freshness states) and
  `tests/unit/site-access.test.ts` (exemptions).
- Browser, phone size 390×844 (Chromium), `tests/e2e/companion.spec.ts`:
  - The manifest, icons and service worker are served while signed out; `/driver` is not.
  - A driver gets the tabs, the freshness line, the parked-only notice and a real "New load" update from an
    assignment. **Got it** removes it, and going offline shows "No connection".
  - Office staff get no driver tabs.
  - The service worker controls the app, and `/offline` holds no company data.
- Offline fallback: `tests/unit/service-worker.test.ts` runs `public/sw.js` against stand-ins for the browser APIs. It
  checks that only the offline page, an icon and build files (`/_next/static`, the same for every company) are stored,
  that a failed page load returns the offline page, and that data, actions and POSTs are never handled or stored.
- Offline queue: `tests/unit/offline-store.test.ts` covers per-person storage, age limit, one item per key, refusals
  kept, sign-out clearing and storage failures. `tests/e2e/offline-driver.spec.ts` (phone size): a ticket and an
  Arrived tap without signal wait on the phone, the offline page shows the saved day, both reach the office once signal
  returns (one ticket, tapped time kept), and sign-out removes everything. DB rules: `tests/db/wait-times.test.ts`
  (`load_stop_mark_at`) and `tests/db/inspections.test.ts` (today or yesterday). A browser test can't prove this reliably here: in the full suite,
  Playwright's offline mode let the service worker's own page request through while blocking the page's CSS. The
  result was an unstyled live page, which can't happen on a real phone with no signal.
- Gate spec: the companion files are reachable with the gate on and carry no company data.
- Lock-screen notifications (APP1): `tests/db/push-devices.test.ts` (own phones only, token checks, support visits
  refused, the four dispatch updates and a canceled assignment (none for a truck-only swap; held while driving, then the
  catch-up; never from a demo), critical alerts and messages from dispatch queued with the kind and time only while
  the in-app notices name the customer and stops, demo companies never queue, held during a delivery with one catch-up
  that skips what was read, at most once per phone, dead tokens, per phone type, rollback), `tests/unit/push-sender.test.ts`
  (keys parsing, Firebase OAuth assertion and APNs ES256 provider token, request shapes, error handling, drain routing,
  no-op without keys; mocked HTTP, never Apple or Firebase), `tests/unit/native-push.test.ts` (nothing on the web, the
  phone asks only on a tap, Android never calls `register()` on its own, tap allowlist, sign-out),
  `tests/e2e/push.spec.ts` (no card and no permission request on the web; the cron sender refuses without the secret).
- Store app (2026-11-27): `tests/unit/native.test.ts` (Capacitor mocked: app detection on the server, in a browser and
  in the app; the camera module never loaded outside the app; a photo comes back as a File and is never saved to the
  phone's photos; cancel, refused camera, no camera and unreadable photo in plain words). `npx cap sync` runs cleanly;
  `MainActivity.java` was compiled against the Android 14 framework classes with stand-ins for Capacitor. The Android
  APK and the iOS Simulator app are built by `.github/workflows/mobile.yml`, not yet run.
- **Not tested on a real iPhone or Android device**, and not on iOS Safari (Playwright runs Chromium here). Real
  delivery through Apple and Firebase is unverified until the owner's keys exist.

## 7. Owner decisions and dependencies

**Devices (owner 2026-10-25: iPhone, iPad and Android).** The companion app is the installable web app on all three:
iPhone and iPad through Safari → Share → Add to Home Screen; Android phones and tablets through Chrome → Install app.
Phones show the bottom tab bar; tablets (768 px and wider, e.g. iPad) show the regular sidebar layout. The app follows
the device's orientation (manifest `orientation: "any"`; it was portrait-only before, which locked iPads upright).
Store-published apps are a separate, optional step (item 3 below).

1. **Install it on your phone (no setup):** open the Taviron site in Safari on iPhone → Share → Add to Home Screen,
   or Chrome on Android → menu → Install app. Sign in as a driver to check My Day.
2. **Lock-screen push notifications:** decided 2026-11-27 for the store app (APP1), not for the home-screen install.
   Steps in section 7a, "Lock-screen notifications".
3. **Store-published native apps (optional, paid accounts):** the proportional route is a thin native shell
   (Capacitor) around this same app. It needs an Apple Developer account ($99/year), a Google Play developer account
   (one-time $25), app signing keys, store listings and privacy labels. These are your decision and your accounts.
   Nothing will be published without them.


### 7a. Store apps (deferred, owner 2026-10-25)

**Current decision (owner, later on 2026-10-25):** keep the home-screen install on iPhone, iPad and Android for now;
store apps come closer to launch. Nothing below is being built until the owner says so; the steps stay here for then.

**Update (owner 2026-11-27): build the store apps now** (master plan §12 APP1): name Taviron, ID `com.mytaviron.app`,
lock-screen notifications in the first version, the early access code kept (once per phone), and Delete my account in
the app (sign-in closed, personal details erased, company work records kept, owner told; the only owner hands over first).

**Decision:** publish the companion app in the Apple App Store and Google Play, in addition to the home-screen install.
**Approach:** a thin native shell (Capacitor) around the same app; one codebase, same sign-in, permissions and tenant
isolation. Builds run in GitHub Actions (a macOS runner for iOS), so no Mac is needed. Signing keys are stored as GitHub
secrets by the owner, never in the repository.

**Owner steps (accounts are yours; none exists yet, 2026-11-27).** One at a time; tell Claude when each is done.
1. **D-U-N-S number** (free, a few days): needed to enrol as a company so the stores show the company name, not a
   person's. Request it through Apple's D-U-N-S lookup page (developer.apple.com/enroll/duns-lookup), with the company's
   legal name and address exactly as registered.
2. **Apple Developer Program** ($99/year): developer.apple.com/programs/enroll, **as an organization**, with the D-U-N-S
   number, a company email and website (mytaviron.com), and the authority to bind the company. Then register the
   identifier `com.mytaviron.app` (Certificates, Identifiers & Profiles, with Push Notifications on) and create the app
   Taviron in App Store Connect.
3. **Google Play Console** ($25 once): play.google.com/console/signup, **as an organization** (with the D-U-N-S number);
   Google verifies identity and the organization. Create the app Taviron with package `com.mytaviron.app`. Keep Play App
   Signing on (Google holds the app signing key; you keep only an upload key).
4. **Firebase project** (free) for Android notifications: console.firebase.google.com, add a project (Analytics not
   needed), add an Android app with package `com.mytaviron.app`, download `google-services.json`. It belongs at
   `android/app/google-services.json` at build time. An iOS app in Firebase (`GoogleService-Info.plist`, which would go
   at `ios/App/App/GoogleService-Info.plist`) is only needed if iPhone notices are also sent through Firebase; with the
   current plugin the iPhone uses the Apple key directly (step 5). These files are not secret-grade (the same values
   ship inside every copy of the app and are limited to it), but keep them out of the repository anyway: save each as a
   GitHub secret (base64), and the build writes it in place. The server also needs a Firebase service account key to
   send notices: that one **is** secret and goes only into Vercel as a server-only environment variable.
5. **Apple notification key**: developer.apple.com, Certificates, Identifiers & Profiles, Keys, a new key with Apple
   Push Notifications service (APNs). Download the `.p8` file once (Apple does not show it again) and note its Key ID
   and your Team ID. It is a secret: it goes only into Vercel as a server-only environment variable (the server sends
   iPhone notices), never into the app or the repository.
6. **Signing keys as GitHub secrets** (repository, Settings, Secrets and variables, Actions), with the names the TODO
   steps in `.github/workflows/mobile.yml` use:
   - iOS: an App Store Connect API key (Users and Access, Integrations, App Store Connect API, role App Manager):
     `APP_STORE_CONNECT_KEY_ID`, `APP_STORE_CONNECT_ISSUER_ID`, `APP_STORE_CONNECT_KEY_P8_BASE64`, and `APPLE_TEAM_ID`.
     Xcode then creates the signing certificate and profile itself.
   - Android: an upload keystore (Claude gives the one command to create it on your own computer):
     `ANDROID_UPLOAD_KEYSTORE_BASE64`, `ANDROID_UPLOAD_KEYSTORE_PASSWORD`, `ANDROID_UPLOAD_KEY_ALIAS`,
     `ANDROID_UPLOAD_KEY_PASSWORD`. Keep a copy of the keystore and its passwords somewhere safe outside GitHub.
   - Firebase: `GOOGLE_SERVICES_JSON_BASE64` (and `GOOGLE_SERVICE_INFO_PLIST_BASE64` only if step 4 adds iOS).
7. **Store listings** (both stores):
   - Privacy policy URL: the published privacy page (https://www.mytaviron.com/privacy); Apple's App Privacy labels and
     Google's Data safety form, answered from what the app really collects.
   - Support contact: a support email and a support web page.
   - Screenshots: iPhone (6.9-inch and 6.5-inch) and **iPad** (13-inch; the app runs on iPad, owner 2026-10-25), and an
     Android phone; taken from the demo company (docs/SCREENSHOTS.md).
   - Description, category (Business), Apple's age rating questions, Google's content rating.
   - **For the reviewers:** the early access code (Apple's App Review notes; Google's "App access" section) and a
     reviewer demo login in a demo company that shows the driver and Today screens with sample data, plus where Delete
     my account is. Reviewers must reach everything without waiting for a person.

**What Claude builds meanwhile (no accounts needed):** the Capacitor project, app icons and splash screens, the build
workflows (Android test build first), and the native features that make the app more than a website in a frame
(lock-screen notifications, camera for tickets and defect photos). **Risk, stated plainly:** Apple can reject apps that
are only a wrapped website (App Review guideline 4.2); native notifications and camera use reduce that risk, but approval
is Apple's decision. Store listings need a privacy policy URL (the published privacy page), screenshots and a support
contact, and Apple requires a way to request account deletion from inside the app.

**Apple 4.2 (minimum functionality) risk, stated plainly:** the app loads the website, which Apple reviews closely.
What argues for it: a focused set of phone screens rather than the whole site (owner decisions 6 to 8), lock-screen
notifications, the phone's own camera for tickets, proof of delivery and defects, the saved day and queued sends without
signal, and Delete my account in the app. What still risks a rejection: a reviewer meeting marketing pages or desktop
screens inside the app, or not getting past the early access code and sign-in (both go in the review notes). A
rejection is answered by changing the app and resubmitting; nothing is published without the owner.

#### Lock-screen notifications: owner steps (APP1, owner decisions 2026-11-27)

Nothing is sent until these exist; each phone type switches on by itself when its keys are set. All keys go into
**Vercel → Settings → Environment Variables** (Production, and Preview if wanted), never into the repository or the app.

1. **iPhone (directly through Apple, not Firebase).** In the Apple Developer account: Certificates, Identifiers &
   Profiles → Keys → +, tick **Apple Push Notifications service (APNs)**, download the `.p8` file once (Apple does not
   show it again) and note its **Key ID** and your **Team ID** (top right of the account). In Vercel set:
   `APNS_KEY_P8` (the file's whole text, including the BEGIN/END lines), `APNS_KEY_ID`, `APNS_TEAM_ID`,
   `APNS_TOPIC=com.mytaviron.app` and `APNS_ENV=production` (`sandbox` only for builds run from Xcode). The app ID
   `com.mytaviron.app` needs Push Notifications switched on.
2. **Android (through Firebase).** A free Firebase project with an Android app `com.mytaviron.app`: its
   `google-services.json` goes into the Android build (GitHub secret, see the build steps above). The app only calls
   Android's notification registration after a tap and only when the server has the Firebase key, because an Android
   build without that file would crash: add the build file and the server key **together**. Server key: Firebase
   console → Project settings → Service accounts → Generate new private key; put the whole JSON in Vercel as
   `FIREBASE_SERVICE_ACCOUNT_JSON`.
3. **Database.** Migration `20261120024800_push_devices` is applied by the production migration workflow when the
   release is promoted (DEPLOYMENT §2c; rollback script in `supabase/rollbacks/`).
4. **Sending schedule.** Pushes go out right after the action that created them. The scheduled safety net
   `/api/cron/push` (needs `CRON_SECRET`) is not in `vercel.json`: the current plan allows two daily jobs and both are in
   use, so the evening Communications run calls the same sender once a day. **On Vercel Pro:** add
   `{"path": "/api/cron/push", "schedule": "* * * * *"}` to `vercel.json` so catch-ups after a delivery go out within a
   minute even when nobody acts in Taviron.
5. **Check.** On a phone with the store app: My Day → Turn on notifications → allow; assign that driver a load from
   another account; the lock screen shows "New load: <day>, <time>" and a tap opens My Day.
