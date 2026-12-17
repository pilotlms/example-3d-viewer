// Talking to Pilot: checking what Pilot sends us (signed requests and page tokens), and calling Pilot's API with a
// token per installation. See Backend/docs/building-pilot-apps.md, sections 4, 5, 9, 10, 14 and 15.
import crypto from 'node:crypto'

export const config = {
    api: (process.env.PILOT_API ?? 'https://api.pilotlms.com/api/v1').replace(/\/$/, ''),
    clientId: process.env.PILOT_CLIENT_ID ?? '',
    clientSecret: process.env.PILOT_CLIENT_SECRET ?? '',
    signingSecret: process.env.PILOT_SIGNING_SECRET ?? '',
}

const MAX_SKEW_SECONDS = 5 * 60

function safeEqual(a, b) {
    const x = Buffer.from(a)
    const y = Buffer.from(b)
    return x.length === y.length && crypto.timingSafeEqual(x, y)
}

/**
 * Whether a request really came from Pilot: `X-Pilot-Signature: t=<timestamp>,v1=<hex>`, where v1 is HMAC-SHA256 of
 * "{timestamp}.{body}" with the signing secret. Old timestamps are refused, so a captured request can't be replayed later.
 */
export function verifySignature(header, rawBody, now = Date.now()) {
    if (!header || !config.signingSecret) return false
    const parts = Object.fromEntries(
        String(header)
            .split(',')
            .map((p) => p.trim().split('='))
            .filter((p) => p.length === 2),
    )
    const t = Number(parts.t)
    if (!Number.isFinite(t) || !/^[0-9a-f]{64}$/.test(parts.v1 ?? '')) return false
    if (Math.abs(now / 1000 - t) > MAX_SKEW_SECONDS) return false
    const expected = crypto.createHmac('sha256', config.signingSecret).update(`${t}.${rawBody}`).digest('hex')
    return safeEqual(expected, parts.v1)
}

/**
 * Checks a page token (`pilot_token`, a JWT signed with HS256 and the signing secret) and returns its claims, or null.
 * Only HS256 is accepted, so a token that says `alg: none` (or anything else) is refused.
 */
export function verifyPageToken(token, now = Date.now()) {
    if (typeof token !== 'string' || !config.signingSecret) return null
    const pieces = token.split('.')
    if (pieces.length !== 3) return null
    const [header, payload, signature] = pieces
    let head, claims
    try {
        head = JSON.parse(Buffer.from(header, 'base64url').toString())
        claims = JSON.parse(Buffer.from(payload, 'base64url').toString())
    } catch {
        return null
    }
    if (head?.alg !== 'HS256') return null
    const expected = crypto.createHmac('sha256', config.signingSecret).update(`${header}.${payload}`).digest('base64url')
    if (!safeEqual(expected, signature)) return null
    const seconds = now / 1000
    if (claims.iss !== 'pilotlms' || claims.aud !== config.clientId) return null
    if (typeof claims.exp !== 'number' || claims.exp < seconds - 30) return null
    if (typeof claims.iat === 'number' && claims.iat > seconds + 60) return null
    if (!claims.installation_id || !claims.organization_id) return null
    return claims
}

const tokens = new Map() // installationId -> { token, scope, expiresAt }

export class PilotError extends Error {
    constructor(status, message) {
        super(message)
        this.status = status
    }
}

/** An app token for one installation (one lab), from the client credentials. Kept until a minute before it runs out. */
export async function tokenFor(installationId) {
    const cached = tokens.get(installationId)
    if (cached && cached.expiresAt > Date.now() + 60_000) return cached
    const res = await fetch(`${config.api}/apps/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
            grant_type: 'client_credentials',
            client_id: config.clientId,
            client_secret: config.clientSecret,
            installation_id: installationId,
        }),
        signal: AbortSignal.timeout(10_000),
    })
    const body = await res.json().catch(() => ({}))
    if (!res.ok) {
        tokens.delete(installationId)
        throw new PilotError(res.status, body.error_description ?? body.error ?? `token: ${res.status}`)
    }
    const entry = { token: body.access_token, scope: String(body.scope ?? '').split(' '), expiresAt: Date.now() + body.expires_in * 1000 }
    tokens.set(installationId, entry)
    return entry
}

export function forgetToken(installationId) {
    tokens.delete(installationId)
}

/** Calls Pilot's API for an installation. Throws PilotError with Pilot's message when it fails. */
export async function api(installationId, method, path, body, { timeout = 15_000 } = {}) {
    const { token } = await tokenFor(installationId)
    const res = await fetch(`${config.api}${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeout),
    })
    if (res.status === 401) forgetToken(installationId)
    const text = await res.text()
    let json = null
    try {
        json = text ? JSON.parse(text) : null
    } catch {
        /* not JSON */
    }
    if (!res.ok) {
        const message = json?.message ?? json?.detail ?? json?.title ?? json?.error_description ?? (text.slice(0, 200) || res.statusText)
        throw new PilotError(res.status, `${method} ${path}: ${res.status} ${message}`)
    }
    return json
}

/**
 * Sends one of the app's own events (defined under Events in the app's builder) to POST /analytics/events, the same
 * route the lab's own systems send events to, and tries again once. The idempotency
 * key stays the same for both tries, so Pilot records the event once even when only its first answer got lost. Pass your
 * own key when the event can only happen once (a task's margin is approved once): Pilot then answers `duplicate` to a
 * second one for 30 days. `subject.type` is `case`, `production_task` or `customer`, as the event is about.
 */
export async function sendEvent(installationId, event, subject, properties = {}, { idempotencyKey = crypto.randomUUID() } = {}) {
    const body = {
        eventName: event,
        subjectType: subject?.type,
        subjectId: subject?.id,
        properties,
        timestamp: new Date().toISOString(),
        idempotencyKey,
    }
    try {
        return await api(installationId, 'POST', '/analytics/events', body)
    } catch (error) {
        if (error instanceof PilotError && error.status < 500) throw error // Pilot refused it: the same again won't help
        await new Promise((r) => setTimeout(r, 2000))
        return api(installationId, 'POST', '/analytics/events', body)
    }
}

/** PUTs bytes to a signed upload address Pilot gave us. */
export async function putBytes(url, bytes, contentType) {
    const res = await fetch(url, { method: 'PUT', headers: { 'content-type': contentType }, body: bytes, signal: AbortSignal.timeout(60_000) })
    if (!res.ok) throw new PilotError(res.status, `upload: ${res.status} ${(await res.text()).slice(0, 200)}`)
}
