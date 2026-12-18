// Pilot demo app: "3D Viewer (demo)". A partner's server as Pilot sees it:
//   /pilot/webhook  install notices and the lab's events (signed)
//   /pilot/card     data for the card on the case page (card.load, signed)
//   /pilot/action   the card's buttons (card.action, signed)
//   /pilot/batch    the "Check scans" batch action on the Cases page (batch.run, signed): measures each case's scans
//                   (scanCheck.js) and adds a picture of them and a note to the case
//   /pilot/check    the same check as a step in the lab's workflows (action.run, signed): answers 202 at once, then tells
//                   Pilot the result, and the workflow goes on with it
//   /batch          the page of the "Review scans" batch action (opened with pilot_token): a form with a row per case,
//                   then the same check with what people filled in
//   /viewer         the page embedded in the card (opened with pilot_token), which opens the case's scans in 3D and
//                   saves a reviewed copy back to the case, and sends Pilot the app's "Scan reviewed" event; on a case
//                   with a design task, "Approve margin" sends "Margin approved", an event about that production task
//   /setup          the setup page shown on the installed app's page in Pilot
//   /oauth/*        a tiny "Demo Viewer account" sign-in, so Pilot's Connect your account can be shown too
// A check (batch or workflow step) that finds a problem also sends "Scan problem", an event about the case's customer.
// Everything Pilot-facing is in pilot.js; how to set it up is in README.md.
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { api, config, forgetToken, PilotError, putBytes, sendEvent, verifyPageToken, verifySignature } from './pilot.js'
import { jawOf } from '../public/meshCheck.js'
import { customerIdOf, designTaskOf, problemText } from './records.js'
import { loadMesh, measure, renderPng } from './scanCheck.js'
import { recordEvent, store } from './store.js'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PORT = Number(process.env.PORT ?? 8080)
const PUBLIC_URL = (process.env.PUBLIC_URL ?? `http://localhost:${PORT}`).replace(/\/$/, '')
const ADMIN_KEY = process.env.ADMIN_KEY ?? ''
const OAUTH = {
    clientId: process.env.OAUTH_CLIENT_ID ?? '',
    clientSecret: process.env.OAUTH_CLIENT_SECRET ?? '',
    // Only these may get a code: Pilot's callback address, shown on the app's Installation tab in Pilot.
    redirectUris: (process.env.OAUTH_REDIRECT_URIS ?? '').split(',').map((s) => s.trim()).filter(Boolean),
}
const MODEL_EXTENSIONS = ['stl', 'ply', 'obj']
const SESSION_LIFE_MS = 30 * 60_000
// Filling in a form for 50 cases takes longer than looking at one scan.
const BATCH_SESSION_LIFE_MS = 4 * 60 * 60_000
const MAX_MODEL_BYTES = 150 * 1024 * 1024
const MAX_SNAPSHOT_BYTES = 10 * 1024 * 1024

// ---------------------------------------------------------------------------------------------------------------------
// Helpers

const escapeHtml = (value) =>
    String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c])

const BASE_HEADERS = {
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
    'strict-transport-security': 'max-age=31536000',
}

function send(res, status, body, headers = {}) {
    if (res.headersSent) return
    res.writeHead(status, { ...BASE_HEADERS, 'cache-control': 'no-store', ...headers })
    res.end(body)
}

const json = (res, status, value, headers) => send(res, status, JSON.stringify(value), { 'content-type': 'application/json', ...headers })

function page(res, status, title, body, { frameAncestors = "'none'", nonce } = {}) {
    const csp = [
        "default-src 'none'",
        `style-src 'self'`,
        `script-src 'self'${nonce ? ` 'nonce-${nonce}'` : ''}`,
        "img-src 'self' data:",
        // The setup page saves with fetch('/api/setup'); without this, default-src 'none' blocks it.
        "connect-src 'self'",
        "form-action 'self'",
        "base-uri 'none'",
        `frame-ancestors ${frameAncestors}`,
    ].join('; ')
    send(
        res,
        status,
        `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title><link rel="stylesheet" href="/static/app.css"></head><body>${body}</body></html>`,
        { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': csp },
    )
}

async function readBody(req, limit) {
    const chunks = []
    let size = 0
    for await (const chunk of req) {
        size += chunk.length
        if (size > limit) throw new PilotError(413, 'Too large.')
        chunks.push(chunk)
    }
    return Buffer.concat(chunks)
}

/** The origin of an address, or null: keeps anything odd out of a CSP header. */
function originOf(value) {
    try {
        const url = new URL(value)
        if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname))) return null
        return url.origin
    } catch {
        return null
    }
}

// ---------------------------------------------------------------------------------------------------------------------
// Viewer sessions: a page token is good for 5 minutes, so the viewer swaps it for a session that the page's own calls use.
// The app's Pilot token never reaches the browser.

const sessions = new Map()

function newSession(claims) {
    const id = crypto.randomBytes(24).toString('base64url')
    sessions.set(id, {
        installationId: claims.installation_id,
        organizationId: claims.organization_id,
        caseId: claims.record?.id ?? null,
        runId: claims.context === 'batch' ? (claims.run?.id ?? null) : null,
        portal: originOf(claims.portal),
        viewer: claims.viewer,
        userId: claims.sub ?? null,
        context: claims.context ?? 'card',
        expiresAt: Date.now() + (claims.context === 'batch' ? BATCH_SESSION_LIFE_MS : SESSION_LIFE_MS),
    })
    return id
}

function sessionOf(req) {
    const id = req.headers['x-viewer-session']
    const session = typeof id === 'string' ? sessions.get(id) : undefined
    if (!session || session.expiresAt < Date.now()) return null
    if (!store.get().installations[session.installationId]?.active) return null // uninstalled since
    return session
}

setInterval(() => {
    const now = Date.now()
    for (const [id, s] of sessions) if (s.expiresAt < now) sessions.delete(id)
    for (const [id, t] of tickets) if (t.expiresAt < now) tickets.delete(id)
    for (const [id, u] of uploads) if (u.expiresAt < now) uploads.delete(id)
    store.change((s) => {
        for (const [code, c] of Object.entries(s.codes)) if (c.expiresAt < now) delete s.codes[code]
    })
}, 60_000).unref()

// ---------------------------------------------------------------------------------------------------------------------
// Pilot's signed requests

async function signedJson(req, res, limit = 1024 * 1024) {
    const raw = (await readBody(req, limit)).toString('utf8')
    if (!verifySignature(req.headers['x-pilot-signature'], raw)) {
        json(res, 401, { error: 'bad signature' })
        return null
    }
    try {
        return JSON.parse(raw)
    } catch {
        json(res, 400, { error: 'not JSON' })
        return null
    }
}

async function onWebhook(req, res) {
    const event = await signedJson(req, res)
    if (!event) return
    const installationId = event.installationId ?? req.headers['x-pilot-installation'] ?? null
    const fresh = recordEvent(req.headers['x-pilot-delivery'] ?? event.id, { ...event, installationId })
    if (!fresh) return json(res, 200, { ok: true, duplicate: true })

    switch (event.type) {
        case 'app.installed':
        case 'app.scopes_updated':
        case 'app.settings_updated':
        case 'app.connected':
            store.change((s) => {
                s.installations[installationId] = {
                    ...s.installations[installationId],
                    active: true,
                    organizationId: event.organizationId,
                    organizationName: event.organizationName,
                    scopes: event.scopes ?? [],
                    setupCompleted: !!event.setupCompleted,
                    updatedAt: new Date().toISOString(),
                }
            })
            forgetToken(installationId) // its scopes may have changed
            break
        case 'app.uninstalled':
            store.change((s) => {
                if (s.installations[installationId]) s.installations[installationId].active = false
            })
            forgetToken(installationId)
            break
    }
    json(res, 200, { ok: true })
}

/** The case's 3D files, through the app's token: what the viewer may open. */
async function modelFiles(installationId, caseId) {
    const list = await api(installationId, 'GET', `/cases/${encodeURIComponent(caseId)}/files`)
    const files = (list?.files ?? []).filter((f) => MODEL_EXTENSIONS.includes(String(f.name).split('.').pop()?.toLowerCase()))
    return { files, folders: list?.folders ?? [], fileManagement: !!list?.fileManagement }
}

const cardCache = new Map()

async function onCardLoad(req, res) {
    const body = await signedJson(req, res)
    if (!body) return
    if (body.type !== 'card.load' || body.record?.type !== 'case') return json(res, 400, { error: 'not a card load' })
    const { installationId, record } = body
    const state = store.get()
    const key = `${installationId}:${record.id}`
    try {
        let count = cardCache.get(key)
        if (!count || count.at < Date.now() - 30_000) {
            const { files } = await modelFiles(installationId, record.id)
            count = { at: Date.now(), value: files.length }
            cardCache.set(key, count)
        }
        const viewed = state.viewed[key]
        json(res, 200, {
            data: {
                status: count.value === 0 ? 'No 3D files yet' : `${count.value} 3D file${count.value === 1 ? '' : 's'} to view`,
                models: count.value,
                lastOpened: viewed?.openedAt ?? null,
                lastSaved: viewed?.savedAt ?? null,
                queued: (state.queued[key] ?? []).length,
                account: state.accounts[installationId]?.name ?? null,
            },
        })
    } catch (error) {
        console.error('card.load', error.message)
        json(res, 502, { error: 'Pilot did not answer.' })
    }
}

async function onCardAction(req, res) {
    const body = await signedJson(req, res)
    if (!body) return
    if (body.type !== 'card.action' || body.record?.type !== 'case') return json(res, 400, { error: 'not a card action' })
    const key = `${body.installationId}:${body.record.id}`
    switch (body.action) {
        case 'open_in_viewer': {
            // Don't trust the links in the request: keep the ids, and look the files up again when the viewer opens.
            const ids = (Array.isArray(body.files) ? body.files : []).map((f) => String(f.id)).slice(0, 50)
            store.change((s) => {
                s.queued[key] = ids
            })
            return json(res, 200, { message: ids.length ? `${ids.length} file${ids.length === 1 ? '' : 's'} ready in the viewer.` : 'Nothing chosen.' })
        }
        case 'clear_viewer':
            store.change((s) => {
                delete s.queued[key]
            })
            return json(res, 200, { message: 'The viewer shows every 3D file again.' })
        default:
            return json(res, 400, { message: 'This button does nothing in this version of the app.' })
    }
}

// ---------------------------------------------------------------------------------------------------------------------
// The batch actions on the Cases page. "Check scans" runs in the background: Pilot sends which cases and waits up to 10
// seconds, so we answer at once, then for each case: say it's working, look up its scans, measure them, add a picture of them
// and a note to the case, and say done or needs review. "Review scans" does the same with what people filled in on our page.

const MAX_BATCH_CASES = 50

async function onBatch(req, res) {
    const body = await signedJson(req, res)
    if (!body) return
    if (body.type !== 'batch.run' || body.action !== 'check_scans') return json(res, 400, { error: 'This app has no such batch action.' })
    const cases = (Array.isArray(body.cases) ? body.cases : []).slice(0, MAX_BATCH_CASES)
    const fresh = recordEvent(req.headers['x-pilot-delivery'] ?? body.id, { type: body.type, installationId: body.installationId, cases: cases.length })
    json(res, 200, { message: `Checking the scans of ${cases.length} case${cases.length === 1 ? '' : 's'}.` })
    if (fresh) checkCases(body.installationId, body.runId, cases).catch((e) => console.error('batch', e.message))
}

// ---------------------------------------------------------------------------------------------------------------------
// The "Check scans" step in the lab's workflows. Pilot waits up to 10 seconds for an answer, and reading scans can take
// longer, so we answer 202 and finish the run when we know. The workflow waits, then goes on with our outputs.

async function onWorkflowAction(req, res) {
    const body = await signedJson(req, res)
    if (!body) return
    if (body.type !== 'action.run' || body.action !== 'check_scans' || !body.subject?.caseId) return json(res, 400, { message: 'This app has no such action.' })
    // Pilot sends a run again when our answer didn't reach it. The run's id stays the same, so it's only worked on once.
    const fresh = recordEvent(`run:${body.runId}`, { type: body.type, installationId: body.installationId, subject: body.subject })
    json(res, 202, { message: 'Checking the scans.' })
    if (fresh) runWorkflowCheck(body).catch((e) => console.error('workflow action', e.message))
}

async function runWorkflowCheck({ installationId, runId, subject, inputs }) {
    let outcome
    let result
    try {
        const maxHoles = Number.isFinite(inputs?.maxHoles) ? inputs.maxHoles : MAX_HOLES
        result = await checkCase(installationId, { caseId: subject.caseId }, maxHoles)
    } catch (error) {
        console.error('workflow check', error.message)
        result = { caseId: subject.caseId, status: 'failed', message: 'Could not check the scans.' }
    }
    const value = SCAN_CHECK[result.status]
    // The app's own field, by the key it has in the builder: Couldn't check too, so the lab can find the cases to look at.
    await api(installationId, 'PUT', `/custom-field-values/Case/${encodeURIComponent(subject.caseId)}`, { fields: { scan_check: value } }).catch((e) =>
        console.error('case field', e.message),
    )
    await sendScansChecked(installationId, result, 'Workflow step', `scans-checked:${runId}`)
    outcome = result.status === 'failed'
        ? { status: 'failed', message: result.message }
        : { status: 'done', outputs: { result: value, found: result.message }, message: result.message }
    await api(installationId, 'POST', `/apps/actions/${encodeURIComponent(runId)}/complete`, outcome)
}

/** What each result puts in the app's Scan check field on the case. */
const SCAN_CHECK = { done: 'Good', needs_review: 'Needs review', failed: "Couldn't check" }

/**
 * The app's "Scans checked" event, about the case, each time a check finishes, however it was started and whatever it
 * found: a lab counts checks and their results in insights, or starts a workflow on them (tag the case when Good, say).
 * Never the file names or anything else about the patient: only counts and yes/no.
 */
async function sendScansChecked(installationId, result, from, idempotencyKey = crypto.randomUUID()) {
    const d = result.details ?? {}
    const properties = {
        result: SCAN_CHECK[result.status],
        from,
        ...(d.byPerson !== undefined ? { byPerson: d.byPerson } : {}),
        ...(d.scans !== undefined ? { scans: d.scans, holes: d.holes, upperScan: d.upper, lowerScan: d.lower, problems: d.problems.length } : {}),
        ...(d.problems?.length ? { found: d.problems.join(', ').slice(0, 500) } : {}),
    }
    await sendEvent(installationId, 'scans_checked', { type: 'case', id: result.caseId }, properties, { idempotencyKey }).catch((e) =>
        console.error('scans checked event', e.message),
    )
}

/** Tells Pilot what happened to some of the run's cases. */
const report = (installationId, runId, results) => api(installationId, 'POST', `/apps/batch-runs/${encodeURIComponent(runId)}/results`, { results })

const reportWorking = (installationId, runId, cases) =>
    report(installationId, runId, cases.map((c) => ({ caseId: c.caseId, status: 'working', message: 'Checking scans…' })))

async function checkCases(installationId, runId, cases) {
    await reportWorking(installationId, runId, cases)
    await checkEach(installationId, runId, cases, 'Batch action')
}

/** One case at a time: each has scans of up to 150 MB. */
async function checkEach(installationId, runId, cases, from) {
    for (const c of cases) {
        let result
        try {
            result = await checkCase(installationId, c)
        } catch (error) {
            console.error('batch case', error.message)
            result = { caseId: c.caseId, status: 'failed', message: 'Could not check the scans. Run it again.' }
        }
        // Not the details: the result's message already says what was found, and the batch report takes only what Pilot lists.
        const { details, ...reported } = result
        await reportWithField(installationId, runId, reported)
        // A case can be checked again in the same run (Run on the review page twice): each check is its own event.
        await sendScansChecked(installationId, result, from)
    }
}

/**
 * Reports a case, and fills in the app's "Scan check" field on it (Good, Needs review or Couldn't check), so the lab can
 * show it as a column and filter its cases by it. The field is defined on Fields in the app's builder; without it Pilot refuses the whole report, so it's sent
 * again with the result alone. A lab that archived the field, or hasn't added it yet, is no error: Pilot skips it.
 */
async function reportWithField(installationId, runId, result) {
    const value = SCAN_CHECK[result.status]
    if (!value) return report(installationId, runId, [result])
    try {
        await report(installationId, runId, [{ ...result, fields: { scan_check: value } }])
    } catch (error) {
        if (error.status !== 400) throw error
        console.error('case field', error.message)
        await report(installationId, runId, [result])
    }
}

const MAX_HOLES = 5

/** The case's 3D scans, newest first. */
async function scansOf(installationId, caseId) {
    const { files } = await modelFiles(installationId, caseId)
    return files.filter((f) => f.source === 'scan')
}

/**
 * Checks one case's scans. `choices` is what a person filled in for it on our page, if they did: which scan is the upper and
 * which the lower, whether the scans look good, a note, and a day to follow up by.
 */
async function checkCase(installationId, { caseId, choices }, maxHoles = MAX_HOLES) {
    const c = { caseId }
    const found = await scansOf(installationId, caseId)
    const chosen = choices && { upper: choices.upper, lower: choices.lower }
    const scans = chosen ? found.filter((f) => [chosen.upper, chosen.lower].includes(String(f.id))) : found.slice(0, 20)
    const jawFor = (f) => (chosen ? (String(f.id) === chosen.upper ? 'upper' : 'lower') : jawOf(f))
    const filledIn = choices && (choices.note || choices.followUp || choices.result !== 'auto')
    if (scans.length === 0 && !filledIn)
        return {
            caseId: c.caseId,
            status: 'needs_review',
            message: found.length ? 'No scans were chosen.' : 'No 3D scans on the case.',
            details: { byPerson: false, scans: 0, holes: 0, upper: false, lower: false, problems: [found.length ? 'no scans chosen' : 'no 3D scans'] },
        }

    const lines = []
    const problems = []
    const unnamed = [] // the same problems without file names, for the Scan problem event
    const jaws = {} // the biggest readable scan of each jaw, for the preview
    let firstTwo = []
    for (const f of scans) {
        const bytes = await download(f.url)
        let mesh = null
        try {
            mesh = loadMesh(f.name, bytes)
        } catch {
            mesh = null
        }
        const jaw = jawFor(f)
        const label = `**${noMarkdown(f.name)}**${jaw ? ` (${jaw})` : ''}`
        if (!mesh) {
            lines.push(`- ${label}: ${(bytes.length / 1024 / 1024).toFixed(1)} MB, could not be read`)
            problems.push(`the file ${f.name} could not be read`)
            unnamed.push('a file could not be read')
            continue
        }
        const m = measure(mesh)
        const plural = (n, word) => `${n.toLocaleString('en-US')} ${word}${n === 1 ? '' : 's'}`
        lines.push(
            `- ${label}: ${plural(m.triangles, 'triangle')}, ${m.sizeMm.join(' x ')} mm, ${plural(m.holes, 'hole')}, ${plural(m.pieces, 'piece')}` +
                (m.looseBits ? ` (${plural(m.looseBits, 'loose bit')})` : ''),
        )
        if (m.triangles < 100) {
            problems.push(`the file ${f.name} is empty`)
            unnamed.push('an empty file')
        } else {
            if (jaw && m.holes > maxHoles) {
                problems.push(`${m.holes} holes in the ${jaw} scan`)
                unnamed.push(`${m.holes} holes in the ${jaw} scan`)
            }
            if (jaw && (!jaws[jaw] || jaws[jaw].m.triangles < m.triangles)) jaws[jaw] = { mesh, m }
            if (firstTwo.length < 2) firstTwo.push(mesh)
        }
    }
    for (const jaw of ['upper', 'lower'])
        if (!jaws[jaw]) {
            problems.push(`no ${jaw} scan`)
            unnamed.push(`no ${jaw} scan`)
        }
    const holes = (jaws.upper?.m.holes ?? 0) + (jaws.lower?.m.holes ?? 0)

    // Back into Pilot: a picture of the scans from above as an attachment, and what the check found as a note. The app
    // remembers both, so checking the case again replaces its picture and updates its note instead of adding more.
    const key = `${installationId}:${c.caseId}`
    const before = store.get().checks[key] ?? {}
    const shown = jaws.upper || jaws.lower ? ['upper', 'lower'].filter((j) => jaws[j]).map((j) => jaws[j].mesh) : firstTwo
    const remember = (ids) => store.change((s) => (s.checks[key] = { ...s.checks[key], ...ids }))
    const pictureId = shown.length ? (await saveAttachment(installationId, c.caseId, 'Scan check.png', 'image/png', renderPng(shown))).id : null
    remember({ pictureId })
    if (before.pictureId) await api(installationId, 'DELETE', `/case-attachments/${encodeURIComponent(before.pictureId)}`).catch(() => {}) // the lab may have deleted it already
    const good = choices?.result === 'done' || (choices?.result !== 'needs_review' && problems.length === 0)
    const byPerson = choices && choices.result !== 'auto'
    const said = byPerson && [
        `**Scan review: ${good ? 'looks good' : 'needs a look'}.**${problems.length ? ` The check found: ${noMarkdown(problems.join(', '))}.` : ''}`,
    ]
    const text = [
        ...(said || [checkLine(problems, holes)]),
        ...(choices?.note ? ['', ...choices.note.split('\n').map(noMarkdown)] : []),
        ...(choices?.followUp ? ['', `**Follow up by** ${longDay(choices.followUp)}`] : []),
        ...(lines.length ? ['', ...lines] : []),
        '',
        `${pictureId ? 'The picture of the arches is **Scan check.png** in the attachments. ' : ''}The 3D Viewer app updates this note each time it checks the case.`,
    ]
    const note = await saveNote(installationId, c.caseId, before.noteId, text.join('\n'), good ? '#dcfce7' : '#ffedd5')
    if (note.id) remember({ noteId: note.id })

    const done = [pictureId && 'picture attached', note.id && (note.updated ? 'note updated' : 'note added')].filter(Boolean)
    const tail = [done.length ? `${sentence(done.join(', '))}.` : '', note.problem ?? ''].filter(Boolean).join(' ')
    // Tell Pilot about the customer whose scans need a look, so the lab can count it per customer (section 14 of the docs).
    if ((byPerson ? !good : problems.length > 0) && unnamed.length) {
        sendScanProblem(installationId, c.caseId, unnamed).catch((e) => console.error('scan problem event', e.message))
    }
    // For the Scans checked event: counts and yes/no only, and the problems without file names.
    const details = { byPerson: Boolean(byPerson), scans: scans.length, holes, upper: Boolean(jaws.upper), lower: Boolean(jaws.lower), problems: unnamed }
    if (byPerson) return { caseId: c.caseId, status: good ? 'done' : 'needs_review', message: `${good ? 'Looks good' : 'Needs a look'}, says the reviewer. ${tail}`.trim(), details }
    if (problems.length) return { caseId: c.caseId, status: 'needs_review', message: `${sentence(problems.join(', '))}. ${tail}`.trim(), details }
    return { caseId: c.caseId, status: 'done', message: `Upper and lower look complete (${holes} hole${holes === 1 ? '' : 's'}). ${tail}`.trim(), details }
}

/**
 * The app's "Scan problem" event, about the case's customer: a lab counts it per customer in insights, makes a cohort of the
 * customers whose scans often need a look, or starts a workflow that asks someone to call them. The same problems on the
 * same case count once, however often the case is checked.
 */
async function sendScanProblem(installationId, caseId, unnamed) {
    const found = await api(installationId, 'GET', `/cases/${encodeURIComponent(caseId)}`)
    const customerId = customerIdOf(found)
    if (!customerId) return
    const problem = problemText(unnamed)
    const idempotencyKey = `scan-problem:${caseId}:${crypto.createHash('sha256').update(problem).digest('hex').slice(0, 16)}`
    await sendEvent(installationId, 'scan_problem', { type: 'customer', id: customerId }, { problem, ...(found.caseNumber ? { caseNumber: String(found.caseNumber) } : {}) }, { idempotencyKey })
}

const checkLine = (problems, holes) =>
    problems.length ? `**Scan check: needs a look.** ${noMarkdown(sentence(problems.join(', ')))}.` : `**Scan check: upper and lower look complete** (${holes} hole${holes === 1 ? '' : 's'}).`
/** A day such as 2027-01-05 in words. */
const longDay = (day) => new Date(`${day}T00:00:00Z`).toLocaleDateString('en-US', { timeZone: 'UTC', month: 'long', day: 'numeric', year: 'numeric' })
const sentence = (text) => text.replace(/^./, (x) => x.toUpperCase())
/** File names go into the note as text, not Markdown. */
const noMarkdown = (text) => String(text).replace(/[\\`*_[\]<>#|]/g, (x) => `\\${x}`)

/**
 * Adds the check's note to the case, or updates the one it added last time. Notes need the app's "cases:write" access:
 * a lab that hasn't approved it yet still gets the picture and the result, and the result says what's missing.
 */
async function saveNote(installationId, caseId, noteId, text, color) {
    try {
        if (noteId) {
            const updated = await api(installationId, 'PATCH', `/cases/${encodeURIComponent(caseId)}/notes/${encodeURIComponent(noteId)}`, { text, color }).catch((e) => {
                if (e.status === 404) return null // the lab deleted it: add a new one
                throw e
            })
            if (updated) return { id: updated.id ?? noteId, updated: true }
        }
        const created = await api(installationId, 'POST', `/cases/${encodeURIComponent(caseId)}/notes`, { text, color })
        return { id: created?.id ?? null }
    } catch (error) {
        if (error.status === 403) return { id: null, problem: 'Approve the app\'s access to change cases to get the note too.' }
        throw error
    }
}

/**
 * Downloads a file from a link Pilot sent (`GET /cases/{caseId}/files`): a signed storage URL, so the bytes come straight from
 * storage. Only where Pilot keeps files (`fileOrigins`): anything else in a request is not ours to fetch.
 */
async function download(url) {
    if (!fileOrigins().includes(new URL(url).origin)) throw new Error('not a Pilot link')
    const res = await fetch(url, { signal: AbortSignal.timeout(120_000) })
    if (!res.ok) throw new Error(`download: ${res.status}`)
    const bytes = Buffer.from(await res.arrayBuffer())
    if (bytes.length > MAX_MODEL_BYTES) throw new Error('file too large')
    return bytes
}

// ---------------------------------------------------------------------------------------------------------------------
// The "Review scans" page and its calls. Its token says which run it is for; the run's cases come from Pilot, so the page
// can only ever touch those.

/** An active install we hadn't heard of (the server was down for app.installed): Pilot's signed token is proof enough. */
function learnInstall(claims) {
    if (store.get().installations[claims.installation_id]?.active) return
    store.change((s) => {
        s.installations[claims.installation_id] = { ...s.installations[claims.installation_id], active: true, organizationId: claims.organization_id, updatedAt: new Date().toISOString() }
    })
}

function onBatchPage(req, res, url) {
    const claims = verifyPageToken(url.searchParams.get('pilot_token'))
    const portal = claims && originOf(claims.portal)
    if (!claims || claims.context !== 'batch' || claims.run?.action !== 'review_scans' || !claims.run.id || !portal) {
        return page(res, 401, 'Open it from Pilot', `<main class="note"><h1>Open this from the Cases page in Pilot</h1><p>Select cases, then pick Review scans under Actions.</p></main>`)
    }
    learnInstall(claims)
    // The page sends a scan someone uploads straight to Pilot's storage (onBatchUpload).
    const csp = ["default-src 'none'", "script-src 'self'", "style-src 'self'", "img-src 'self' data:", `connect-src 'self' ${fileOrigins().join(' ')}`, "frame-src 'self'", "base-uri 'none'", "form-action 'none'", `frame-ancestors ${portal}`].join('; ')
    const html = fs
        .readFileSync(path.join(root, 'public/batch.html'), 'utf8')
        .replace('{{session}}', escapeHtml(newSession(claims)))
        .replace('{{portal}}', escapeHtml(portal))
    send(res, 200, html, { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': csp })
}

/** The session of the batch page, or an answer that says to open it again. */
function batchSession(req, res) {
    const session = sessionOf(req)
    if (session?.runId) return session
    json(res, 401, { message: 'This page was open too long. Close it and open it again in Pilot.' })
    return null
}

const runOf = (session) => api(session.installationId, 'GET', `/apps/batch-runs/${encodeURIComponent(session.runId)}/cases`)

/** The run's case with this id, or null: the page can't name another one. */
const caseInRun = async (session, caseId) => (await runOf(session)).cases.find((c) => c.caseId === caseId) ?? null

async function onBatchCases(req, res) {
    const session = batchSession(req, res)
    if (!session) return
    const run = await runOf(session)
    json(res, 200, { cases: run.cases.map((c) => ({ caseId: c.caseId, caseNumber: c.caseNumber, status: c.status, message: c.message ?? null })) })
}

async function onBatchCase(req, res, url) {
    const session = batchSession(req, res)
    if (!session) return
    const c = await caseInRun(session, url.searchParams.get('id'))
    if (!c) return json(res, 404, { message: "This case isn't in the run." })
    const [details, scans] = await Promise.all([api(session.installationId, 'GET', `/cases/${encodeURIComponent(c.caseId)}`), scansOf(session.installationId, c.caseId)])
    const newest = (jaw) => scans.find((f) => jawOf(f) === jaw)?.id ?? null
    json(res, 200, { patient: details?.patient ?? null, due: details?.dueDate ?? null, scans: scans.map(scanChoice), upper: newest('upper'), lower: newest('lower') })
}

const scanChoice = (f) => ({ id: String(f.id), name: f.version ? `${f.name} · v${f.version}` : f.name })

/** Scans being uploaded from the page: what Pilot needs to hear when one is in. The page only gets its id and the address. */
const uploads = new Map()

/**
 * "Upload scans", step 1: asks Pilot for a one-time address for each file. The page sends the files there itself, so big
 * scans don't pass through this server (hosts such as Cloud Run refuse requests over 32 MB).
 */
async function onBatchUpload(req, res) {
    const session = batchSession(req, res)
    if (!session) return
    const body = await jsonBody(req)
    const c = await caseInRun(session, body.caseId)
    if (!c) return json(res, 404, { message: "This case isn't in the run." })
    const files = (Array.isArray(body.files) ? body.files : []).map((f) => ({ fileName: cleanName(f?.name, 'scan'), contentType: UPLOAD_TYPE, size: Number(f?.size) }))
    if (!files.length || files.length > MAX_UPLOADS) return json(res, 400, { message: `Choose 1 to ${MAX_UPLOADS} files.` })
    for (const { fileName, size } of files) {
        if (!MODEL_EXTENSIONS.includes(fileName.split('.').pop().toLowerCase())) return json(res, 400, { message: `${fileName} isn't an STL, PLY or OBJ file.` })
        if (!Number.isInteger(size) || size <= 0) return json(res, 400, { message: `${fileName} is empty.` })
        if (size > MAX_MODEL_BYTES) return json(res, 400, { message: `${fileName} is over ${MAX_MODEL_BYTES / 1024 / 1024} MB.` })
    }
    // Pilot tells the files of one version apart by name.
    if (new Set(files.map((f) => f.fileName.toLowerCase())).size < files.length) return json(res, 400, { message: 'Two of the files have the same name. Rename one and try again.' })
    let start
    try {
        start = await api(session.installationId, 'POST', `/cases/${encodeURIComponent(c.caseId)}/case-scans/initiate-upload`, { files })
    } catch (error) {
        if (error.status === 403) return json(res, 403, { message: "Approve the app's access to change case files to upload scans." })
        throw error
    }
    const id = crypto.randomBytes(24).toString('base64url')
    uploads.set(id, { expiresAt: Date.now() + 60 * 60_000, runId: session.runId, installationId: session.installationId, caseId: c.caseId, folderPath: start.folderPath, files: start.files.map((f) => ({ fileName: f.fileName, cloudPath: f.cloudPath })) })
    json(res, 200, { id, urls: start.files.map((f) => f.uploadUrl), contentType: UPLOAD_TYPE }) // in the order of the files
}

const UPLOAD_TYPE = 'application/octet-stream'
const MAX_UPLOADS = 10

/** Step 2, once the files are in storage: Pilot adds them to the case, together, as one new scan version. */
async function onBatchUploaded(req, res) {
    const session = batchSession(req, res)
    if (!session) return
    const body = await jsonBody(req)
    const upload = uploads.get(body.id)
    if (!upload || upload.runId !== session.runId || upload.installationId !== session.installationId) return json(res, 404, { message: 'Upload the scans again.' })
    uploads.delete(body.id) // once: a second call would add the scans twice
    const { installationId, caseId, folderPath, files } = upload
    const before = new Set((await scansOf(installationId, caseId)).map((f) => String(f.id)))
    await api(installationId, 'POST', `/cases/${encodeURIComponent(caseId)}/case-scans/complete-upload`, {
        folderPath,
        files: files.map((f, i) => ({ ...f, plyHasVertexColors: body.colors?.[i] === true })),
    })
    cardCache.delete(`${installationId}:${caseId}`)
    const scans = await scansOf(installationId, caseId)
    const added = scans.filter((f) => !before.has(String(f.id)) && files.some((u) => u.fileName === f.name))
    json(res, 200, { scans: scans.map(scanChoice), added: added.map((f) => ({ id: String(f.id), name: f.name, jaw: jawOf(f) })) })
}

/** The case page's viewer for one of the run's cases, inside our page: an address that works once, for a minute. */
const tickets = new Map()

async function onBatchViewer(req, res) {
    const session = batchSession(req, res)
    if (!session) return
    const body = await jsonBody(req)
    const c = await caseInRun(session, body.caseId)
    if (!c) return json(res, 404, { message: "This case isn't in the run." })
    const ticket = crypto.randomBytes(24).toString('base64url')
    tickets.set(ticket, {
        expiresAt: Date.now() + 60_000,
        portal: session.portal,
        claims: { installation_id: session.installationId, organization_id: session.organizationId, record: { type: 'case', id: c.caseId }, portal: session.portal, viewer: session.viewer, sub: session.userId },
    })
    json(res, 200, { url: `/batch/viewer?ticket=${ticket}` })
}

function onTicketViewer(req, res, url) {
    const key = url.searchParams.get('ticket') ?? ''
    const ticket = tickets.get(key)
    tickets.delete(key)
    if (!ticket || ticket.expiresAt < Date.now()) return page(res, 401, 'Open it again', `<main class="note"><p>Click View in 3D again.</p></main>`, { frameAncestors: `'self' ${ticket?.portal ?? ''}`.trim() })
    // It's in our page, which is in Pilot: both have to be allowed, and our page is the one it talks to.
    sendViewer(res, newSession(ticket.claims), new URL(PUBLIC_URL).origin, `'self' ${ticket.portal}`)
}

const MAX_NOTE = 1000
const checking = new Set() // run and case being worked on now: Run twice doesn't check a case twice at once

/** Run: checks the ticked cases in the background with what people filled in. What they typed goes to Pilot only. */
async function onBatchRun(req, res) {
    const session = batchSession(req, res)
    if (!session) return
    const body = await jsonBody(req, 256 * 1024)
    const inRun = new Set((await runOf(session)).cases.map((c) => c.caseId))
    const cases = []
    for (const item of (Array.isArray(body.cases) ? body.cases : []).slice(0, MAX_BATCH_CASES)) {
        const caseId = String(item?.caseId ?? '')
        const key = `${session.runId}:${caseId}`
        if (!inRun.has(caseId) || checking.has(key)) continue
        checking.add(key)
        cases.push({ caseId, choices: readChoices(item) })
    }
    if (cases.length === 0) return json(res, 400, { message: 'Tick at least one case that isn\'t being worked on.' })
    const free = () => cases.forEach((c) => checking.delete(`${session.runId}:${c.caseId}`))
    try {
        await reportWorking(session.installationId, session.runId, cases)
    } catch (error) {
        free()
        throw error
    }
    json(res, 200, { started: cases.length })
    checkEach(session.installationId, session.runId, cases, 'Review page').catch((e) => console.error('batch', e.message)).finally(free)
}

/** What a person filled in for a case, and nothing else. */
function readChoices(item) {
    const text = (value) => (typeof value === 'string' ? value : '')
    const day = text(item.followUp)
    return {
        upper: text(item.upper),
        lower: text(item.lower),
        result: ['done', 'needs_review'].includes(item.result) ? item.result : 'auto',
        note: text(item.note).trim().slice(0, MAX_NOTE),
        followUp: /^\d{4}-\d{2}-\d{2}$/.test(day) && !Number.isNaN(Date.parse(day)) ? day : '',
    }
}

async function jsonBody(req, limit = 4096) {
    try {
        return JSON.parse((await readBody(req, limit)).toString('utf8') || '{}') ?? {}
    } catch (error) {
        if (error instanceof PilotError) throw error
        return {}
    }
}

// ---------------------------------------------------------------------------------------------------------------------
// The viewer page and its calls

function onViewer(req, res, url) {
    const claims = verifyPageToken(url.searchParams.get('pilot_token'))
    if (!claims || claims.context || claims.record?.type !== 'case' || !claims.portal) {
        return page(res, 401, 'Open it from Pilot', `<main class="note"><h1>Open this from a case in Pilot</h1><p>This page only works inside Pilot's case page.</p></main>`)
    }
    const portal = originOf(claims.portal)
    if (!portal) return page(res, 400, 'Not available', `<main class="note"><p>This Pilot address can't show the viewer.</p></main>`)
    learnInstall(claims)
    sendViewer(res, newSession(claims), portal, portal)
}

/** Where Pilot keeps the case's files: our pages read them from there, and upload to it. */
const fileOrigins = () => [...new Set([originOf(config.api), 'https://storage.googleapis.com', ...(process.env.FILE_ORIGINS ?? '').split(',').map(originOf)].filter(Boolean))]

/** The viewer for a session. `parent` is the page it's in and talks to; `ancestors` are all the pages around it. */
function sendViewer(res, session, parent, ancestors) {
    const nonce = crypto.randomBytes(16).toString('base64')
    const csp = [
        "default-src 'none'",
        `script-src 'self' 'nonce-${nonce}'`,
        "style-src 'self'",
        "img-src 'self' data: blob:",
        `connect-src 'self' ${fileOrigins().join(' ')}`,
        "base-uri 'none'",
        "form-action 'none'",
        `frame-ancestors ${ancestors}`,
    ].join('; ')
    const html = fs
        .readFileSync(path.join(root, 'public/viewer.html'), 'utf8')
        .replaceAll('{{nonce}}', nonce)
        .replace('{{session}}', escapeHtml(session))
        .replace('{{portal}}', escapeHtml(parent))
    send(res, 200, html, { 'content-type': 'text/html; charset=utf-8', 'content-security-policy': csp })
}

async function onFiles(req, res) {
    const session = sessionOf(req)
    if (!session?.caseId) return json(res, 401, { message: 'Open the viewer again from the case.' })
    const key = `${session.installationId}:${session.caseId}`
    const { files } = await modelFiles(session.installationId, session.caseId)
    const queued = new Set(store.get().queued[key] ?? [])
    store.change((s) => {
        s.viewed[key] = { ...s.viewed[key], openedAt: new Date().toISOString() }
    })
    json(res, 200, {
        files: files.map((f) => ({
            id: f.id,
            name: f.name,
            source: f.source,
            version: f.version ?? null,
            scanType: f.scanType ?? null,
            size: f.size ?? null,
            createdAt: f.createdAt ?? null,
            url: f.url,
            chosen: queued.has(String(f.id)),
        })),
    })
}

/** Which files the card's "Choose files to open" button picked, so an open viewer can switch to them. Read from our own
 * store only: asking it every few seconds costs Pilot nothing. */
function onChoice(req, res) {
    const session = sessionOf(req)
    if (!session?.caseId) return json(res, 401, { message: 'Open the viewer again from the case.' })
    json(res, 200, { chosen: store.get().queued[`${session.installationId}:${session.caseId}`] ?? [] })
}

function cleanName(value, fallback) {
    const name = String(value ?? '')
        .replace(/[^\w.\- ()]+/g, '_')
        .trim()
        .slice(0, 120)
    return name || fallback
}

/** Where the lab wants our files ("Where files go" field, key save_to): a design version unless it chose otherwise. */
async function saveTarget(installationId) {
    const installation = await api(installationId, 'GET', '/apps/installation')
    return { target: installation?.settings?.save_to || 'design', scopes: installation?.scopes ?? installation?.grantedScopes ?? [] }
}

async function onSave(req, res, url) {
    const session = sessionOf(req)
    if (!session?.caseId || session.viewer !== 'lab') return json(res, 401, { message: 'Open the viewer again from the case.' })
    const bytes = await readBody(req, MAX_MODEL_BYTES)
    if (bytes.length < 84) return json(res, 400, { message: 'Nothing to save.' })
    const fileName = cleanName(url.searchParams.get('name'), 'reviewed.stl').replace(/(\.stl)?$/i, '.stl')
    const { caseId, installationId } = session
    const { target } = await saveTarget(installationId)
    let saved
    if (target === 'attachment') {
        saved = await saveAttachment(installationId, caseId, fileName, 'model/stl', bytes)
    } else if (target !== 'design' && target !== 'scan') {
        // A file management folder: the case's file group is in its file list.
        const { groupId } = await api(installationId, 'GET', `/cases/${caseId}/files`)
        if (!groupId) return json(res, 409, { message: 'This lab no longer uses file management folders. Pick another place to save to.' })
        const start = await api(installationId, 'POST', `/files/groups/${groupId}/upload/initiate`, { folderId: target, subPath: 'Demo viewer', fileName, contentType: 'model/stl' })
        await putBytes(start.uploadUrl, bytes, 'model/stl')
        await api(installationId, 'POST', `/files/groups/${groupId}/upload/complete`, {
            folderId: target,
            subPath: 'Demo viewer',
            cloudPath: start.cloudPath,
            fileName: start.fileName,
            size: bytes.length,
            contentType: 'model/stl',
        })
        saved = { where: 'folder', name: start.fileName }
    } else {
        const start = await api(installationId, 'POST', `/cases/${caseId}/design-versions/initiate-upload`, {
            files: [{ fileName, contentType: 'model/stl', size: bytes.length }],
        })
        await putBytes(start.files[0].uploadUrl, bytes, 'model/stl')
        const version = await api(installationId, 'POST', `/cases/${caseId}/design-versions/complete-upload`, {
            folderPath: start.folderPath,
            files: [{ fileName, cloudPath: start.files[0].cloudPath }],
        })
        saved = { where: 'design', version: version?.versionNumber ?? version?.version ?? null }
    }
    store.change((s) => {
        const key = `${installationId}:${caseId}`
        s.viewed[key] = { ...s.viewed[key], savedAt: new Date().toISOString() }
    })
    cardCache.delete(`${installationId}:${caseId}`)
    json(res, 200, saved)
    // The lab can start a workflow on it, count it in insights and see it in the case's changelog. The copy is saved
    // whether or not Pilot takes the event (a lab that hasn't approved events:write yet refuses it).
    sendEvent(installationId, 'scan_reviewed', { type: 'case', id: caseId }, { savedAs: SAVED_AS[saved.where] ?? saved.where }).catch((e) =>
        console.error('event', e.message),
    )
}

const SAVED_AS = { design: 'Design version', attachment: 'Attachment', folder: 'Folder' }

async function saveAttachment(installationId, caseId, fileName, contentType, bytes) {
    const start = await api(installationId, 'POST', `/cases/${caseId}/attachments/initiate-upload`, { fileName, size: bytes.length, contentType })
    await putBytes(start.uploadUrl, bytes, contentType)
    const added = await api(installationId, 'POST', `/cases/${caseId}/attachments/complete-upload`, { fileKey: start.fileKey, fileName })
    return { where: 'attachment', name: fileName, id: added?.id ?? null }
}

async function onSnapshot(req, res) {
    const session = sessionOf(req)
    if (!session?.caseId || session.viewer !== 'lab') return json(res, 401, { message: 'Open the viewer again from the case.' })
    const bytes = await readBody(req, MAX_SNAPSHOT_BYTES)
    // Only a real PNG goes into the lab's case.
    if (bytes.length < 8 || !bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
        return json(res, 400, { message: 'A snapshot is a PNG picture.' })
    }
    // The viewer sends the time where the person is (a lab's day isn't UTC's); anything else falls back to UTC.
    const at = new URL(req.url, 'https://viewer').searchParams.get('at') ?? ''
    const stamp = /^\d{4}-\d{2}-\d{2} \d{2}\.\d{2}$/.test(at) ? at : new Date().toISOString().slice(0, 16).replace('T', ' ').replace(':', '.')
    json(res, 200, await saveAttachment(session.installationId, session.caseId, `Viewer snapshot ${stamp}.png`, 'image/png', bytes))
}

// ---------------------------------------------------------------------------------------------------------------------
// Margin approved: an event about a production task. When the case has an open design task, the viewer shows "Approve
// margin"; the app tells Pilot the margin of that task was approved, and a lab's workflow can finish the task on it.

/** The case's open design task, read again with the app's own token: the page only ever gets its id and name. */
async function designTaskFor(session) {
    return designTaskOf(await api(session.installationId, 'GET', `/cases/${encodeURIComponent(session.caseId)}/production-tasks`))
}

async function onDesignTask(req, res) {
    const session = sessionOf(req)
    if (!session?.caseId) return json(res, 401, { message: 'Open the viewer again from the case.' })
    if (session.viewer !== 'lab') return json(res, 200, { task: null })
    json(res, 200, { task: await designTaskFor(session) })
}

async function onMarginApproved(req, res) {
    const session = sessionOf(req)
    if (!session?.caseId || session.viewer !== 'lab') return json(res, 401, { message: 'Open the viewer again from the case.' })
    const body = await jsonBody(req)
    const task = await designTaskFor(session)
    // Only the case's own open design task: an id from the page is never trusted on its own.
    if (!task || task.id !== String(body.taskId ?? '')) return json(res, 409, { message: 'The case has no open design task now. Reload the viewer.' })
    const marks = Number.isInteger(body.marks) && body.marks >= 0 ? body.marks : 0
    try {
        // One key per task: approving the same task twice records it once, and Pilot answers "duplicate".
        const answer = await sendEvent(session.installationId, 'margin_approved', { type: 'production_task', id: task.id }, { marks }, { idempotencyKey: `margin-approved:${task.id}` })
        const message = {
            duplicate: `The margin of ${task.name} was already approved.`,
            off: 'Your lab switched the Margin approved event off, so Pilot did not record it.',
        }[answer?.status] ?? `Margin approved on ${task.name}. Your lab's workflows can take it from here.`
        json(res, 200, { status: answer?.status ?? 'recorded', message })
    } catch (error) {
        if (!(error instanceof PilotError) || error.status >= 500) throw error
        console.error('margin approved', error.message)
        json(res, 400, { message: 'Pilot did not take it. Ask whoever manages apps in your lab to approve the app\'s new access on its page in Settings > Apps.' })
    }
}

// ---------------------------------------------------------------------------------------------------------------------
// Setup page: one choice (the marker color), then tells Pilot setup is done.

function onSetupPage(req, res, url) {
    const claims = verifyPageToken(url.searchParams.get('pilot_token'))
    const portal = claims && originOf(claims.portal)
    if (!claims || claims.context !== 'setup' || !portal) return page(res, 401, 'Open it from Pilot', `<main class="note"><p>Open this page from the installed app in Pilot.</p></main>`)
    const session = newSession(claims)
    const nonce = crypto.randomBytes(16).toString('base64')
    const color = store.get().installations[claims.installation_id]?.markerColor ?? '#e11d48'
    page(
        res,
        200,
        'Set up 3D Viewer',
        `<main class="setup" data-session="${escapeHtml(session)}" data-portal="${escapeHtml(portal)}">
            <h1>Set up 3D Viewer</h1>
            <p>Pick the color of the marks your team puts on a scan.</p>
            <label>Marker color <input type="color" id="color" value="${escapeHtml(color)}"></label>
            <button id="done">Save and finish setup</button>
            <p id="status" role="status"></p>
        </main><script src="/static/setup.js" nonce="${nonce}"></script>`,
        { frameAncestors: portal, nonce },
    )
}

async function onSetupSave(req, res) {
    const session = sessionOf(req)
    if (!session || session.context !== 'setup') return json(res, 401, { message: 'Open the page again from Pilot.' })
    const body = JSON.parse((await readBody(req, 4096)).toString('utf8') || '{}')
    const color = /^#[0-9a-f]{6}$/i.test(body.color ?? '') ? body.color : '#e11d48'
    store.change((s) => {
        s.installations[session.installationId] = { ...s.installations[session.installationId], markerColor: color }
    })
    await api(session.installationId, 'POST', '/apps/installation/setup', { done: true })
    json(res, 200, { ok: true })
}

function onViewerSettings(req, res) {
    const session = sessionOf(req)
    if (!session) return json(res, 401, { message: 'Open the viewer again from the case.' })
    json(res, 200, { markerColor: store.get().installations[session.installationId]?.markerColor ?? '#e11d48', canSave: session.viewer === 'lab' })
}

// ---------------------------------------------------------------------------------------------------------------------
// A tiny OAuth server for "Connect your Demo Viewer account" (authorization code with PKCE)

const sha256url = (value) => crypto.createHash('sha256').update(value).digest('base64url')

function authorizeProblem(p) {
    if (!OAUTH.clientId) return 'Connect is not set up on this server.'
    if (p.get('response_type') !== 'code') return 'Only response_type=code is supported.'
    if (p.get('client_id') !== OAUTH.clientId) return 'Unknown client.'
    if (!OAUTH.redirectUris.includes(p.get('redirect_uri') ?? '')) return 'That redirect address is not registered.'
    if (p.get('code_challenge_method') !== 'S256' || !/^[\w-]{43,128}$/.test(p.get('code_challenge') ?? '')) return 'PKCE (S256) is required.'
    return null
}

function onAuthorizePage(req, res, url) {
    const p = url.searchParams
    const problem = authorizeProblem(p)
    if (problem) return page(res, 400, 'Sign in', `<main class="note"><h1>Can't connect</h1><p>${escapeHtml(problem)}</p></main>`)
    const hidden = ['client_id', 'redirect_uri', 'state', 'code_challenge', 'code_challenge_method', 'scope', 'response_type']
        .map((k) => `<input type="hidden" name="${k}" value="${escapeHtml(p.get(k) ?? '')}">`)
        .join('')
    page(
        res,
        200,
        'Sign in to 3D Viewer',
        `<main class="signin"><h1>Sign in to 3D Viewer</h1><p>This is a demo account: any name works.</p>
        <form method="post" action="/oauth/authorize">${hidden}
            <label>Your name <input name="account" required maxlength="60" autocomplete="name"></label>
            <button name="decision" value="allow">Allow Pilot to use my account</button>
            <button name="decision" value="deny" class="secondary">Cancel</button>
        </form></main>`,
    )
}

async function onAuthorizeDecision(req, res) {
    const p = new URLSearchParams((await readBody(req, 8192)).toString('utf8'))
    const problem = authorizeProblem(p)
    if (problem) return page(res, 400, 'Sign in', `<main class="note"><p>${escapeHtml(problem)}</p></main>`)
    const back = new URL(p.get('redirect_uri'))
    if (p.get('state')) back.searchParams.set('state', p.get('state'))
    if (p.get('decision') !== 'allow') {
        back.searchParams.set('error', 'access_denied')
        return send(res, 302, '', { location: back.toString() })
    }
    const code = crypto.randomBytes(24).toString('base64url')
    store.change((s) => {
        s.codes[sha256url(code)] = {
            account: String(p.get('account') ?? '').trim().slice(0, 60) || 'Demo account',
            redirectUri: p.get('redirect_uri'),
            challenge: p.get('code_challenge'),
            expiresAt: Date.now() + 5 * 60_000,
        }
    })
    back.searchParams.set('code', code)
    send(res, 302, '', { location: back.toString() })
}

function clientFrom(req, p) {
    const basic = /^Basic (.+)$/i.exec(req.headers.authorization ?? '')
    if (basic) {
        const [id, secret] = Buffer.from(basic[1], 'base64').toString().split(':')
        return { id: decodeURIComponent(id ?? ''), secret: decodeURIComponent(secret ?? '') }
    }
    return { id: p.get('client_id') ?? '', secret: p.get('client_secret') ?? '' }
}

function issueTokens(account) {
    const access = crypto.randomBytes(24).toString('base64url')
    const refresh = crypto.randomBytes(24).toString('base64url')
    store.change((s) => {
        s.grants[sha256url(access)] = { account, kind: 'access', expiresAt: Date.now() + 3600_000 }
        s.grants[sha256url(refresh)] = { account, kind: 'refresh' }
    })
    return { access_token: access, token_type: 'Bearer', expires_in: 3600, refresh_token: refresh, scope: 'viewer' }
}

async function onToken(req, res) {
    const raw = (await readBody(req, 8192)).toString('utf8')
    const p = (req.headers['content-type'] ?? '').includes('json') ? new URLSearchParams(JSON.parse(raw || '{}')) : new URLSearchParams(raw)
    const client = clientFrom(req, p)
    const fail = (error, status = 400) => json(res, status, { error })
    if (!OAUTH.clientId || client.id !== OAUTH.clientId || !OAUTH.clientSecret || client.secret.length !== OAUTH.clientSecret.length || !crypto.timingSafeEqual(Buffer.from(client.secret), Buffer.from(OAUTH.clientSecret))) {
        return fail('invalid_client', 401)
    }
    if (p.get('grant_type') === 'authorization_code') {
        const key = sha256url(p.get('code') ?? '')
        const grant = store.change((s) => {
            const g = s.codes[key]
            delete s.codes[key] // one use only
            return g
        })
        if (!grant || grant.expiresAt < Date.now()) return fail('invalid_grant')
        if (grant.redirectUri !== p.get('redirect_uri')) return fail('invalid_grant')
        if (sha256url(p.get('code_verifier') ?? '') !== grant.challenge) return fail('invalid_grant')
        return json(res, 200, issueTokens(grant.account))
    }
    if (p.get('grant_type') === 'refresh_token') {
        const key = sha256url(p.get('refresh_token') ?? '')
        const grant = store.change((s) => {
            const g = s.grants[key]
            if (g?.kind === 'refresh') delete s.grants[key] // rotate
            return g
        })
        if (grant?.kind !== 'refresh') return fail('invalid_grant')
        return json(res, 200, issueTokens(grant.account))
    }
    fail('unsupported_grant_type')
}

/** Who an access token is: the app's server asks this when Pilot says the lab connected (app.connected). */
function accountFor(accessToken) {
    const grant = store.get().grants[sha256url(accessToken ?? '')]
    return grant?.kind === 'access' && grant.expiresAt > Date.now() ? grant.account : null
}

async function learnAccount(installationId) {
    const installation = await api(installationId, 'GET', '/apps/installation')
    const token = installation?.connection?.accessToken ?? installation?.connection?.access_token
    const name = accountFor(token)
    store.change((s) => {
        if (name) s.accounts[installationId] = { name, at: new Date().toISOString() }
        else delete s.accounts[installationId]
    })
}

// ---------------------------------------------------------------------------------------------------------------------
// Pages for people

function onHome(res) {
    page(
        res,
        200,
        '3D Viewer for Pilot',
        `<main class="note"><h1>3D Viewer for Pilot (demo)</h1>
        <p>A demo of a Pilot app. It opens a case's scans in 3D on the case page, lets your team mark them up, and saves a reviewed copy back to the case as a design version.</p>
        <p>Install it in Pilot: <strong>Settings</strong> &gt; <strong>Apps</strong>, and search for 3D Viewer.</p></main>`,
    )
}

function onAdmin(res, url) {
    const key = url.searchParams.get('key') ?? ''
    if (!ADMIN_KEY || key.length !== ADMIN_KEY.length || !crypto.timingSafeEqual(Buffer.from(key), Buffer.from(ADMIN_KEY))) {
        return send(res, 404, 'Not found', { 'content-type': 'text/plain' })
    }
    const s = store.get()
    const rows = (list) => list.join('') || '<tr><td colspan="9">None yet</td></tr>'
    page(
        res,
        200,
        'Demo viewer admin',
        `<main class="admin"><h1>Installations</h1><table><tr><th>Installation</th><th>Lab</th><th>Active</th><th>Scopes</th><th>Account</th><th>Updated</th></tr>${rows(
            Object.entries(s.installations).map(
                ([id, i]) =>
                    `<tr><td>${escapeHtml(id)}</td><td>${escapeHtml(i.organizationName ?? i.organizationId)}</td><td>${i.active ? 'yes' : 'no'}</td><td>${escapeHtml((i.scopes ?? []).join(' '))}</td><td>${escapeHtml(s.accounts[id]?.name)}</td><td>${escapeHtml(i.updatedAt)}</td></tr>`,
            ),
        )}</table>
        <h1>Last events</h1><table><tr><th>At</th><th>Type</th><th>Installation</th><th>Subject</th></tr>${rows(
            s.events.slice(0, 100).map((e) => `<tr><td>${escapeHtml(e.at)}</td><td>${escapeHtml(e.type)}</td><td>${escapeHtml(e.installationId)}</td><td>${escapeHtml(e.subject)}</td></tr>`),
        )}</table></main>`,
    )
}

const STATIC_TYPES = { '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png' }

function serveFile(res, base, relative, caching) {
    const file = path.resolve(base, relative)
    if (!file.startsWith(base + path.sep) || !STATIC_TYPES[path.extname(file)] || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
        return send(res, 404, 'Not found', { 'content-type': 'text/plain' })
    }
    send(res, 200, fs.readFileSync(file), { 'content-type': STATIC_TYPES[path.extname(file)], 'cache-control': caching })
}

// ---------------------------------------------------------------------------------------------------------------------

async function route(req, res) {
    const url = new URL(req.url, PUBLIC_URL)
    const p = url.pathname
    const m = req.method
    if (m === 'GET' && p === '/') return onHome(res)
    if (m === 'GET' && p === '/health') return json(res, 200, { ok: true })
    if (m === 'GET' && p === '/admin') return onAdmin(res, url)
    if (m === 'POST' && p === '/pilot/webhook') {
        await onWebhook(req, res)
        // Who the lab connected as, once Pilot says so (after answering Pilot, which waits on us).
        const last = store.get().events[0]
        if (last?.type === 'app.connected' && last.installationId) learnAccount(last.installationId).catch((e) => console.error('connected', e.message))
        return
    }
    if (m === 'POST' && p === '/pilot/card') return onCardLoad(req, res)
    if (m === 'POST' && p === '/pilot/action') return onCardAction(req, res)
    if (m === 'POST' && p === '/pilot/batch') return onBatch(req, res)
    if (m === 'POST' && p === '/pilot/check') return onWorkflowAction(req, res)
    if (m === 'GET' && p === '/batch') return onBatchPage(req, res, url)
    if (m === 'GET' && p === '/batch/viewer') return onTicketViewer(req, res, url)
    if (m === 'GET' && p === '/api/batch') return onBatchCases(req, res)
    if (m === 'GET' && p === '/api/batch/case') return onBatchCase(req, res, url)
    if (m === 'POST' && p === '/api/batch/viewer') return onBatchViewer(req, res)
    if (m === 'POST' && p === '/api/batch/upload') return onBatchUpload(req, res)
    if (m === 'POST' && p === '/api/batch/uploaded') return onBatchUploaded(req, res)
    if (m === 'POST' && p === '/api/batch/run') return onBatchRun(req, res)
    if (m === 'GET' && p === '/viewer') return onViewer(req, res, url)
    if (m === 'GET' && p === '/setup') return onSetupPage(req, res, url)
    if (m === 'GET' && p === '/api/files') return onFiles(req, res)
    if (m === 'GET' && p === '/api/choice') return onChoice(req, res)
    if (m === 'GET' && p === '/api/settings') return onViewerSettings(req, res)
    if (m === 'POST' && p === '/api/save') return onSave(req, res, url)
    if (m === 'POST' && p === '/api/snapshot') return onSnapshot(req, res)
    if (m === 'GET' && p === '/api/design-task') return onDesignTask(req, res)
    if (m === 'POST' && p === '/api/margin-approved') return onMarginApproved(req, res)
    if (m === 'POST' && p === '/api/setup') return onSetupSave(req, res)
    if (m === 'GET' && p === '/oauth/authorize') return onAuthorizePage(req, res, url)
    if (m === 'POST' && p === '/oauth/authorize') return onAuthorizeDecision(req, res)
    if (m === 'POST' && p === '/oauth/token') return onToken(req, res)
    if (m === 'GET' && p.startsWith('/static/')) return serveFile(res, path.join(root, 'public'), p.slice('/static/'.length), 'no-cache') // a new deploy's page needs its own scripts at once
    if (m === 'GET' && p.startsWith('/vendor/three/')) return serveFile(res, path.join(root, 'node_modules/three'), p.slice('/vendor/three/'.length), 'public, max-age=3600')
    send(res, 404, 'Not found', { 'content-type': 'text/plain' })
}

async function handler(req, res) {
    try {
        await route(req, res)
    } catch (error) {
        const status = error instanceof PilotError ? (error.status === 413 ? 413 : 502) : 500
        console.error(req.method, req.url?.split('?')[0], error.message)
        json(res, status, { message: status === 413 ? 'That file is too large.' : status === 502 ? `Pilot said: ${error.message}` : 'Something went wrong.' })
    }
}

for (const [name, value] of Object.entries({ PILOT_CLIENT_ID: config.clientId, PILOT_CLIENT_SECRET: config.clientSecret, PILOT_SIGNING_SECRET: config.signingSecret })) {
    if (!value) console.warn(`${name} is not set: Pilot's requests and pages will be refused.`)
}

const server =
    process.env.TLS_CERT && process.env.TLS_KEY
        ? https.createServer({ cert: fs.readFileSync(process.env.TLS_CERT), key: fs.readFileSync(process.env.TLS_KEY) }, handler)
        : http.createServer(handler)
server.requestTimeout = 120_000
server.listen(PORT, () => console.log(`3D Viewer demo on ${PUBLIC_URL} (port ${PORT}), Pilot API ${config.api}`))
