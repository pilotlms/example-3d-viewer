# 3D Viewer for Pilot (example app)

A small, complete app for [Pilot LMS](https://pilotlms.com), the lab management system for dental labs. Any lab can install
it from Pilot's app store and see it on its cases, and developers can read this code to see how a Pilot app works: app
tokens and scopes, signed events, a card on the case page with an embedded page, reading the case's files and saving files
back, a setup page, and the Connect sign-in. Start your own app by copying it.

What it does in a lab that installs it:

- **A card on the case page** with a 3D viewer (an embedded page) that opens the case's STL, PLY and OBJ files. People turn and
  zoom the scan, open the upper and lower scans together (and hide either one), put marks on it, measure between two points
  in mm, and see its holes.
- **Save to case** sends a reviewed copy (the model with its marks) back to the case as a new design version (or where the lab's
  "Where files go" setting says), and **Save picture** adds a picture of the view as an attachment. The case page refreshes.
- **Data from its server** on the card: how many 3D files the case has and when a copy was last saved.
- **A batch action that runs in the background**: on the Cases page, select cases, then **Actions** > **Check scans**. Pilot tells the app which cases. The app looks up each case's scans, downloads and reads them (`public/meshCheck.js`: size, triangles, holes, loose pieces; the viewer's **Holes** button runs the same code), draws the upper and lower arches from above, adds the picture ("Scan check.png") to the case's attachments and what it found as a note on the case, and reports each case as done or needs review (a missing jaw, an empty scan or more than 5 holes), which the lab sees in Pilot. It remembers the ids of its picture and note, so checking a case again replaces them instead of adding more.
- **A field the app fills in**: the batch actions and the workflow step set **Scan check** (Good or Needs review) on each case. Pilot adds the field to a lab's cases when the lab installs the app, so the lab can show it as a column on the Cases page and save a view of the cases that need review. See `reportWithField` in `src/server.js`.
- **A batch action with its own page**: **Actions** > **Review scans** opens a form in Pilot with a row per case. Choose the upper and lower scan or upload them from your computer (files picked together are added to the case as one new scan version), look at them in 3D, say how they look, type a note and pick a follow-up date, then **Run** does the same check on every ticked case and adds what was filled in to the case's note. Copy this one to ask people for anything before your app works on many cases (`public/batch.js`).
- **A step in the lab's workflows**: **Check scans** runs the same check from a workflow, so a lab can check every case when scans are added to it and send the ones that need a look to a person. The app answers Pilot at once, reads the scans, and then finishes the run with its result (`onWorkflowAction` in `src/server.js`).
- **An event of its own**: saving a reviewed copy sends Pilot **Scan reviewed**. The lab can start a workflow on it, count it in insights and see it in the case's changelog (`sendEvent` in `src/pilot.js`).
- **Buttons** that call its server: "Choose files to open" opens Pilot's file picker, and the viewer switches to those files (it asks its own server every few seconds, because Pilot doesn't reload an open page).
- **A setup page** shown on the installed app's page in Pilot (the marker color), which tells Pilot setup is done.
- **Connect your account**: a demo "3D Viewer account" sign-in (OAuth with PKCE), so Pilot's Connect step can be shown.
- **Events**: install notices and case events, checked and logged (ids and types only, never patient data) at `/admin?key=...`.

| Path | What it is |
|---|---|
| `POST /pilot/webhook` | Install notices and events (signature checked, duplicates ignored) |
| `POST /pilot/card` | `card.load`: the card's data |
| `POST /pilot/action` | `card.action`: the card's buttons |
| `POST /pilot/batch` | `batch.run`: the Check scans batch action (answers at once, then reports each case) |
| `POST /pilot/check` | `action.run`: the Check scans workflow step (answers 202, then finishes the run) |
| `GET /batch` | The form of the Review scans batch action (needs Pilot's `pilot_token`) |
| `GET /viewer` | The page in the card (needs Pilot's `pilot_token`) |
| `GET /setup` | The setup page (needs Pilot's `pilot_token`) |
| `/oauth/authorize`, `/oauth/token` | The demo account sign-in |
| `GET /admin?key=` | Installations and events |

## Security

- Every request from Pilot is checked (`X-Pilot-Signature`, HMAC-SHA256, at most 5 minutes old). Page tokens are checked
  (HS256 only, `iss`, `aud`, `exp`), and pages send `Content-Security-Policy: frame-ancestors <the lab's Pilot>`.
- The app's Pilot token stays on the server. The viewer gets a 30-minute session bound to one installation and one case.
  The batch form gets a 4-hour session bound to one run, and can only reach that run's cases.
- Uploaded scans go from the browser straight to Pilot's storage, each to a one-time address the server asks Pilot for, so big files never pass through this server.
- File links chosen in Pilot are never trusted: the server looks the files up again with its own token.
- No patient data is stored (only ids, such as the note and picture a check added). `npm test` covers forged, changed, replayed and expired requests and tokens.

## Run it locally

Pilot only calls https addresses it can reach, so run it on a public https address (a deploy, or a tunnel to your machine).

1. In your Pilot lab: **Settings** > **Apps** > **Build** > **New app**. Copy the client id, client secret and signing
   secret. Until Pilot lists it, only your own lab can install it.
2. `npm install`, then copy `.env.example` to `.env` and fill it in.
3. `npm run dev`. In the app's builder, set the webhook address (`/pilot/webhook`), the setup page (`/setup`), the card
   (embed `/viewer`, data from your server `/pilot/card`, buttons calling `/pilot/action`), two batch
   actions, "Check scans" (in the background, `/pilot/batch`) and "Review scans" (on your own page, `/batch`; the names
   give them the keys the code looks for), a field "Scan check" on cases (a dropdown with the choices Good and Needs review), an event "Scan reviewed" about a case
   (one text property, "Saved as"), a workflow action "Check scans" that runs on a case (`/pilot/check`; a number input
   "Max holes"; outputs "Result", a choice of Good and Needs review, and "Found", a text), and the scopes
   `cases:read`, `cases:write` (the note and the field), `case_files:read`, `case_files:write` and `events:write`, then
   install it in your lab.
4. `npm test` runs the signature and token checks.

## Deploy

A Docker image (`Dockerfile`), for Cloud Run or Railway. Give it the environment from `.env.example`, a `PUBLIC_URL`, and a
disk or volume at `/data` if the admin log should survive restarts (it is fine without one). Then point the app's addresses
in Pilot at it. To offer it to other labs, request a listing on the app's page in Pilot.

## License

MIT
