# 3D Viewer for Pilot (example app)

A small, complete app for [Pilot LMS](https://pilotlms.com), the lab management system for dental labs. Any lab can install
it from Pilot's app store and see it on its cases, and developers can read this code to see how a Pilot app works: app
tokens and scopes, signed events, a card on the case page with an embedded page, reading the case's files and saving files
back, a setup page, and the Connect sign-in, plus fields, events, workflow steps and ready-made workflows. Start your own
app by copying it.

It shows the three ways an app takes part in a lab's own automation:

1. **It fills in its own field.** Every check sets **Scan check** on the case, so the lab can filter and sort by it.
2. **It sends its own events.** Every check sends **Scans checked**, with what it found, so the lab can count checks in
   insights and start workflows on them.
3. **It comes with ready-made workflows.** The lab sets each one up from the app's page: it gets its own copy, switched off,
   picks what only it has (a tag, a task template, who gets the email), and switches it on.

What it does in a lab that installs it:

- **A card on the case page** with a 3D viewer (an embedded page) that opens the case's STL, PLY and OBJ files. People turn and
  zoom the scan, open the upper and lower scans together (and hide either one), put marks on it, measure between two points
  in mm, and see its holes.
- **Save to case** sends a reviewed copy (the model with its marks) back to the case as a new design version (or where the lab's
  "Where files go" setting says), and **Save picture** adds a picture of the view as an attachment. The case page refreshes.
- **Data from its server** on the card: how many 3D files the case has and when a copy was last saved.
- **A batch action that runs in the background**: on the Cases page, select cases, then **Actions** > **Check scans**. Pilot tells the app which cases. The app looks up each case's scans, downloads and reads them (`public/meshCheck.js`: size, triangles, holes, loose pieces; the viewer's **Holes** button runs the same code), draws the upper and lower arches from above, adds the picture ("Scan check.png") to the case's attachments and what it found as a note on the case, and reports each case as done or needs review (a missing jaw, an empty scan or more than 5 holes), which the lab sees in Pilot. It remembers the ids of its picture and note, so checking a case again replaces them instead of adding more.
- **A field the app fills in**: the batch actions and the workflow step set **Scan check** on each case: Good, Needs review, or Couldn't check when the check itself failed (the scans couldn't be downloaded or read). Empty means the case was never checked. Pilot adds the field to a lab's cases when the lab installs the app, so the lab can show it as a column on the Cases page and save a view of the cases that need review. See `reportWithField` in `src/server.js`.
- **A batch action with its own page**: **Actions** > **Review scans** opens a form in Pilot with a row per case. Choose the upper and lower scan or upload them from your computer (files picked together are added to the case as one new scan version), look at them in 3D, say how they look, type a note and pick a follow-up date, then **Run** does the same check on every ticked case and adds what was filled in to the case's note. Copy this one to ask people for anything before your app works on many cases (`public/batch.js`).
- **A step in the lab's workflows**: **Check scans** runs the same check from a workflow, so a lab can check every case when scans are added to it and send the ones that need a look to a person. The app answers Pilot at once, reads the scans, and then finishes the run with its result (`onWorkflowAction` in `src/server.js`).
- **Events of its own**, one about each kind of record an app's event can be about (`sendEvent` in `src/pilot.js`). The lab can start a workflow on each and count it in insights:
  - **Scans checked**, about a case: every check sends it, whether it was started by the batch action, the review page or the workflow step. Its properties are the result (as in the field), where the check was run from, whether a person decided it, the number of scans, holes and problems, whether an upper and a lower scan were found, and what was found. Never file names (`sendScansChecked` in `src/server.js`).
  - **Scan reviewed**, about a case: saving a reviewed copy sends it.
  - **Margin approved**, about a production task: on a case with an open design task (a production task whose name says "design"), the viewer shows **Approve margin**. The server looks the task up again with its own token and sends the event about that task, once per task (its idempotency key is the task's id, so a second click gets "already approved"). A lab's workflow can then finish the task (`onMarginApproved` in `src/server.js`, `designTaskOf` in `src/records.js`).
  - **Scan problem**, about a customer: a check (batch action or workflow step) that finds a problem sends it about the case's customer, so a lab can count per customer whose scans need a look, make a cohort of them, or start a workflow that asks someone to call them. It says what was found, never the file names (scanners often put the patient's name in them), and the same problems on the same case count once (`sendScanProblem` in `src/server.js`).
- **Two ready-made workflows**. They aren't files in this repo: the builder saves them in Pilot from its own lab's workflows (see [Ready-made workflows](#ready-made-workflows)). A lab sets up its own copy of each, switched off, from the app's page in Pilot, picks what only it has, and switches it on.
  - **Check every new scan**: when scans are added to a case, run the Check scans step; when the result is Needs review, or the check fails or times out, add an exception task to the case and email the lab. The lab picks its exception task template and who gets the email.
  - **Tag cases with good scans**: when the app sends Scans checked with the result Good, tag the case. The lab picks the tag.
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
| `GET /api/design-task` | The viewer: the case's open design task, if it has one |
| `POST /api/margin-approved` | The viewer's **Approve margin**: sends Margin approved about that task |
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
   give them the keys the code looks for), a field "Scan check" on cases (a dropdown with the choices Good, Needs review and
   Couldn't check), four events (the names give them the keys the code sends):
   - "Scans checked" about a case, with these properties (set each key as shown, since some differ from the name): text
     "Result" (`result`), "Run from" (`from`) and "Found" (`found`); number "Scans" (`scans`), "Holes" (`holes`) and
     "Problems" (`problems`); yes/no "Decided by a person" (`byPerson`), "Upper scan found" (`upperScan`) and "Lower scan
     found" (`lowerScan`);
   - "Scan reviewed" about a case, with one text property, "Saved as";
   - "Margin approved" about a production task, with one number property, "Marks";
   - "Scan problem" about a customer, with two text properties, "Problem" and "Case number";

   a workflow action "Check scans" that runs on a case (`/pilot/check`; a number input "Max holes"; outputs "Result", a
   choice of Good and Needs review, and "Found", a text), and the scopes `cases:read`, `cases:write` (the note and the
   field), `case_files:read`, `case_files:write` and `events:write`, then install it in your lab.
4. Add the ready-made workflows (next section).
5. `npm test` runs the signature and token checks, and the helpers that find the design task and the customer.

## Ready-made workflows

A workflow that comes with an app lives in Pilot, not in the app's code: the builder saves one of its own lab's workflows as
the app's, and Pilot keeps a copy without anything only that lab has. To add **Check every new scan**:

1. Install the app in your own lab (above), and in **Admin** > **Workflows** make a new workflow on **Cases**:
   1. Trigger: **Something happens**, the event **Scans added to a case**.
   2. Your app's step **Check scans**, with Max holes 5. Save its outputs Result and Found to two new variables, `result`
      and `found`.
   3. After **Done**, a condition: the variable `result` equals `Needs review`.
   4. After the condition's true (green) branch, and after the step's **Failed** and **Timed out**: **Add Exception
      Task**, with one of your task templates.
   5. After it, **Send an Email** to lab users (pick yourself), for example "Case {{case.caseNumber}}: scans need review",
      with `{{ variables.found }}` in the message.
2. Try it: add a scan to a case and look at the workflow's run.
3. In the app's builder: **Workflows** > **Add a workflow**, pick it, name it "Check every new scan", and click **Add to
   the app**. Pilot takes out the task template and the people, and lists those steps as the ones each lab chooses for
   itself.

To add **Tag cases with good scans**:

1. In **Admin** > **Workflows**, make a new workflow on **Cases**:
   1. Trigger: **Something happens**, your app's event **Scans checked**. Under **Only when the event matches**, add the
      condition **Result** is `Good`.
   2. **Add Case Tag**, with one of your tags.
2. Try it: select a case with good scans on the Cases page, **Actions** > **Check scans**, and look at its tags.
3. Add it to the app as above. Pilot keeps the trigger and its condition, takes out the tag, and lists **Add Case Tag** as
   the step each lab chooses for itself.

A lab that installed the app then finds them on the app's page in **Settings** > **Apps**. **Set up** makes the lab's own
copy, switched off, and opens it in the editor; the lab fills in the steps marked **Configuration Required** (the
exception task template and who gets the email, or the tag), and switches it on. To change it later, edit your workflow, then in the builder use **Update from your workflow** on the
app's copy: labs see there's a new version and can set it up beside their own.

A workflow can start on the app's other events too. For example: trigger **Margin approved**, then **Finish a Production
Task** finishes the design task the event is about.

## Deploy

A Docker image (`Dockerfile`), for Cloud Run or Railway. Give it the environment from `.env.example`, a `PUBLIC_URL`, and a
disk or volume at `/data` if the admin log should survive restarts (it is fine without one). Then point the app's addresses
in Pilot at it. To offer it to other labs, request a listing on the app's page in Pilot.

## License

MIT
