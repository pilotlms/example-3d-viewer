// The page of the "Review scans" batch action, which Pilot opens for the cases someone selected. One row per case: choose its
// scans or upload them, look at them in 3D, say how they look, type a note and pick a date. Then Run works on every case that is ticked, and
// each row shows how it went. It only talks to its own server, with the session the server gave this page.
const session = document.querySelector('meta[name="viewer-session"]').content
const portal = document.querySelector('meta[name="pilot-portal"]').content
const $ = (id) => document.getElementById(id)
const STATUS = { waiting: 'Not run yet', working: 'Working', done: 'Done', needs_review: 'Needs review', failed: 'Failed' }
const finished = (status) => !['waiting', 'working'].includes(status)
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`
/** Pilot's window around this page: see "Batch actions" in Pilot's app guide. */
const tellPilot = (message) => window.parent.postMessage(message, portal)

async function call(path, body) {
    const res = await fetch(path, {
        method: body ? 'POST' : 'GET',
        headers: { 'x-viewer-session': session, ...(body ? { 'content-type': 'application/json' } : {}) },
        body: body ? JSON.stringify(body) : undefined,
    })
    const answer = await res.json().catch(() => ({}))
    if (!res.ok) throw new Error(answer.message ?? `The server said ${res.status}.`)
    return answer
}

/** An element with properties and children: file and patient names go in as text, never as HTML. */
function el(tag, props = {}, ...children) {
    const node = document.createElement(tag)
    for (const [key, value] of Object.entries(props)) {
        if (key in node) node[key] = value
        else node.setAttribute(key, value)
    }
    node.append(...children.filter((c) => c !== null && c !== undefined))
    return node
}

const rows = new Map() // caseId -> its row
let running = false

/** One case. Its choices stay in the page until Run sends them. */
function addRow(c) {
    const row = { id: c.caseId, number: c.caseNumber, status: c.status, dirty: false, ready: false, uploading: false }
    row.include = el('input', { type: 'checkbox', checked: ['waiting', 'failed'].includes(c.status), 'aria-label': `Run on case ${c.caseNumber}` })
    row.badge = el('span', { className: 'badge' })
    row.about = el('span', { className: 'muted' })
    row.message = el('p', { className: 'message', hidden: true })
    row.upper = el('select')
    row.lower = el('select')
    row.result = el('select', {}, new Option('Let the check decide', 'auto'), new Option('Looks good', 'done'), new Option('Needs a look', 'needs_review'))
    row.followUp = el('input', { type: 'date' })
    row.note = el('textarea', { rows: 2, maxLength: 1000, placeholder: 'Anything the team should know' })
    row.look = el('button', { type: 'button', textContent: 'View in 3D' })
    row.viewer = el('div', { className: 'look', hidden: true })
    row.file = el('input', { type: 'file', accept: '.stl,.ply,.obj', multiple: true, hidden: true })
    row.upload = el('button', { type: 'button', textContent: 'Upload scans', disabled: true })
    row.uploadNote = el('p', { className: 'message', hidden: true, role: 'status' })
    const field = (label, control, wide) => el('label', wide ? { className: 'wide' } : {}, label, control)
    row.form = el(
        'fieldset',
        { disabled: true },
        field('Upper scan', row.upper),
        field('Lower scan', row.lower),
        field('Result', row.result),
        field('Follow up by', row.followUp),
        field('Note', row.note, true),
    )
    row.node = el(
        'section',
        { className: 'case', 'aria-label': `Case ${c.caseNumber}` },
        el('header', {}, el('label', { className: 'pick' }, row.include, el('strong', { textContent: c.caseNumber })), row.about, el('span', { className: 'grow' }), row.badge, row.upload, row.look, row.file),
        row.message,
        row.uploadNote,
        row.form,
        row.viewer,
    )
    // One scan can't be both jaws: choosing it for one takes it off the other.
    for (const [jaw, other] of [[row.upper, row.lower], [row.lower, row.upper]]) jaw.addEventListener('input', () => jaw.value === other.value && (other.value = ''))
    for (const control of [row.upper, row.lower, row.result, row.followUp, row.note])
        control.addEventListener('input', () => {
            row.dirty = true
            row.include.checked = true // filled in: it's meant to run
            changed()
        })
    row.include.addEventListener('change', changed)
    row.look.addEventListener('click', () => look(row))
    row.upload.addEventListener('click', () => row.file.click())
    row.file.addEventListener('change', () => {
        const files = [...row.file.files]
        row.file.value = '' // so the same files can be chosen again
        if (files.length) upload(row, files)
    })
    rows.set(row.id, row)
    show(row, c)
    return row
}

/** The case's latest result, as Pilot has it. */
function show(row, c) {
    row.status = c.status
    row.badge.className = `badge ${c.status}`
    row.badge.textContent = STATUS[c.status] ?? c.status
    row.message.textContent = c.message ?? ''
    row.message.hidden = !c.message
    row.form.disabled = !row.ready || c.status === 'working'
    row.upload.disabled = row.form.disabled || row.uploading
}

/** Who the case is for and its scans, with the newest upper and lower chosen. */
async function fill(row) {
    try {
        const details = await call(`/api/batch/case?id=${encodeURIComponent(row.id)}`)
        row.about.textContent = [details.patient, details.due ? `Due ${day(details.due)}` : null].filter(Boolean).join(' · ')
        choices(row, details.scans, details.upper, details.lower)
        if (details.scans.length === 0) row.include.checked = row.dirty // nothing to check, unless someone types something
        row.ready = true
        row.form.disabled = row.upload.disabled = row.status === 'working'
    } catch (error) {
        row.about.textContent = error.message
        row.include.checked = false
        row.include.disabled = true
        row.look.disabled = true
    }
    changed()
}

/** The case's scans to choose from, and the two that are chosen. */
function choices(row, scans, upper, lower) {
    for (const [select, value] of [[row.upper, upper], [row.lower, lower]]) {
        select.replaceChildren(new Option(scans.length ? 'None' : 'No scans on the case', ''), ...scans.map((s) => new Option(s.name, s.id)))
        select.value = value ?? ''
    }
    row.look.disabled = scans.length === 0
}

/**
 * Adds scans from this computer to the case, together as one scan version, and chooses them. The files go straight to Pilot's
 * storage, to addresses our server asks for; then our server tells Pilot they're there. They're on the case from then on,
 * whether or not the case is run.
 */
async function upload(row, files) {
    const say = (text) => {
        row.uploadNote.textContent = text
        row.uploadNote.hidden = !text
    }
    row.uploading = true
    row.upload.disabled = true
    say(`Uploading ${files.length === 1 ? files[0].name : `${files.length} files`}…`)
    changed()
    try {
        const to = await call('/api/batch/upload', { caseId: row.id, files: files.map((f) => ({ name: f.name, size: f.size })) })
        const sent = await Promise.all(files.map((file, i) => fetch(to.urls[i], { method: 'PUT', headers: { 'content-type': to.contentType }, body: file }).catch(() => null)))
        if (!sent.every((r) => r?.ok)) throw new Error("The upload didn't finish, so nothing was added. Check your connection and try again.")
        const { scans, added } = await call('/api/batch/uploaded', { id: to.id, colors: await Promise.all(files.map(hasColors)) })
        // A file's name says which jaw it is. The others fill a jaw that still has no scan.
        const chosen = { upper: added.find((f) => f.jaw === 'upper'), lower: added.find((f) => f.jaw === 'lower') }
        for (const f of added.filter((f) => !f.jaw)) {
            const empty = ['upper', 'lower'].find((jaw) => !chosen[jaw] && !row[jaw].value)
            if (empty) chosen[empty] = f
        }
        choices(row, scans, chosen.upper?.id ?? row.upper.value, chosen.lower?.id ?? row.lower.value)
        const picked = ['upper', 'lower'].filter((jaw) => chosen[jaw]).map((jaw) => `${chosen[jaw].name} as the ${jaw} scan`)
        say(`${files.length === 1 ? 'The file is' : `${files.length} files are`} on the case. ${picked.length ? `Chose ${picked.join(' and ')}.` : 'Choose the upper and lower scan to check them.'}`)
        row.include.checked = true
        if (!row.viewer.hidden) {
            await look(row) // close it and open it again, so that it has the new scans
            await look(row)
        }
    } catch (error) {
        say(error.message)
    } finally {
        row.uploading = false
        row.upload.disabled = row.form.disabled
        changed()
    }
}

/** Whether a PLY is colored per vertex, from its header: Pilot's own viewer asks. */
async function hasColors(file) {
    if (!/\.ply$/i.test(file.name)) return false
    return /^property\s+\w+\s+(red|diffuse_red)\b/m.test((await file.slice(0, 8192).text()).split('end_header')[0])
}

/** A day as the person writes it; the day itself, not a moment in their time zone. */
const day = (value) => new Date(`${String(value).slice(0, 10)}T00:00:00Z`).toLocaleDateString(undefined, { timeZone: 'UTC', month: 'short', day: 'numeric' })

/** The same 3D viewer as on the case page, in the row. One at a time: each holds two big scans in memory. */
async function look(row) {
    const open = !row.viewer.hidden
    for (const other of rows.values()) {
        other.viewer.hidden = true
        other.viewer.replaceChildren()
        other.look.textContent = 'View in 3D'
    }
    if (open) return
    row.look.disabled = true
    try {
        const { url } = await call('/api/batch/viewer', { caseId: row.id })
        row.viewer.replaceChildren(el('iframe', { src: url, title: `Scans of case ${row.number}` }))
        row.viewer.hidden = false
        row.look.textContent = 'Hide 3D'
    } catch (error) {
        $('summary').textContent = error.message
    } finally {
        row.look.disabled = false
    }
}

const ticked = () => [...rows.values()].filter((r) => r.include.checked && r.ready && !r.uploading && r.status !== 'working')

function changed() {
    const all = [...rows.values()]
    const working = all.filter((r) => r.status === 'working').length
    const done = all.filter((r) => finished(r.status)).length
    const chosen = ticked().length
    $('run').disabled = running || chosen === 0
    $('run').textContent = chosen ? `Run on ${plural(chosen, 'case')}` : 'Run'
    $('summary').textContent = working ? `Working on ${plural(working, 'case')}…` : `${done} of ${plural(all.length, 'case')} finished`
    tellPilot({ type: 'pilot.unsaved', unsaved: all.some((r) => r.dirty || r.uploading) })
}

async function run() {
    const chosen = ticked()
    running = true
    changed()
    try {
        await call('/api/batch/run', {
            cases: chosen.map((r) => ({ caseId: r.id, upper: r.upper.value, lower: r.lower.value, result: r.result.value, followUp: r.followUp.value, note: r.note.value })),
        })
        for (const r of chosen) {
            r.dirty = false
            r.include.checked = false
            r.uploadNote.hidden = true
            show(r, { status: 'working', message: 'Checking scans…' })
        }
        running = false
        changed()
        await follow()
    } catch (error) {
        running = false
        changed()
        $('summary').textContent = error.message
    }
}

/** Asks our server how the run is going until no case is being worked on. */
let following = false
async function follow() {
    if (following) return
    following = true
    try {
        while ([...rows.values()].some((r) => r.status === 'working')) {
            await new Promise((resolve) => setTimeout(resolve, 1500))
            const latest = await call('/api/batch')
            let news = false
            for (const c of latest.cases) {
                const row = rows.get(c.caseId)
                if (!row || (row.status === c.status && row.message.textContent === (c.message ?? ''))) continue
                news = true
                show(row, c)
            }
            changed()
            if (news) tellPilot({ type: 'pilot.refresh' })
        }
    } finally {
        following = false
    }
}

$('run').addEventListener('click', run)
$('close').addEventListener('click', () => {
    const waiting = [...rows.values()].filter((r) => r.dirty).length
    const uploading = [...rows.values()].some((r) => r.uploading)
    if ($('close').dataset.sure || (!waiting && !uploading)) return tellPilot({ type: 'pilot.close' })
    $('close').dataset.sure = 'yes'
    $('close').textContent = 'Close anyway'
    $('summary').textContent = uploading ? 'Scans are still uploading.' : `${plural(waiting, 'case')} filled in but not run.`
})

try {
    const { cases } = await call('/api/batch')
    $('cases').replaceChildren(...cases.map((c) => addRow(c).node))
    changed()
    // A few cases at a time: Pilot limits how fast an app may ask.
    const queue = [...rows.values()]
    await Promise.all(Array.from({ length: 4 }, async () => {
        for (let row = queue.shift(); row; row = queue.shift()) await fill(row)
    }))
    await follow()
} catch (error) {
    $('cases').replaceChildren(el('p', { className: 'muted', textContent: error.message }))
}
