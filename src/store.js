// What the app remembers, in one JSON file (DATA_DIR/store.json). Enough for a demo with a few labs; a real app would use
// a database. It never keeps patient data: event payloads are not stored, only their type, ids and time.
import fs from 'node:fs'
import path from 'node:path'

const dir = process.env.DATA_DIR ?? path.resolve('data')
const file = path.join(dir, 'store.json')

const empty = () => ({ installations: {}, events: [], deliveries: [], viewed: {}, queued: {}, accounts: {}, codes: {}, grants: {}, checks: {} })

let state = empty()
try {
    state = { ...empty(), ...JSON.parse(fs.readFileSync(file, 'utf8')) }
} catch {
    /* first start */
}

let timer = null
function save() {
    clearTimeout(timer)
    timer = setTimeout(() => {
        fs.mkdirSync(dir, { recursive: true })
        fs.writeFileSync(`${file}.tmp`, JSON.stringify(state))
        fs.renameSync(`${file}.tmp`, file)
    }, 200)
}

export const store = {
    get: () => state,
    change(fn) {
        const result = fn(state)
        save()
        return result
    },
}

const MAX_EVENTS = 500
const MAX_DELIVERIES = 5000

/** Records an event (type, ids, time), and whether this delivery was already seen (Pilot retries). */
export function recordEvent(delivery, event) {
    return store.change((s) => {
        if (delivery && s.deliveries.includes(delivery)) return false
        if (delivery) s.deliveries = [...s.deliveries, delivery].slice(-MAX_DELIVERIES)
        s.events = [
            {
                at: new Date().toISOString(),
                delivery,
                type: String(event.type ?? '').slice(0, 80),
                installationId: event.installationId ?? event.data?.installationId ?? null,
                subject: event.subject?.type ? `${event.subject.type} ${event.subject.id}` : null,
            },
            ...s.events,
        ].slice(0, MAX_EVENTS)
        return true
    })
}
