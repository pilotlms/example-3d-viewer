// The lab's records the app's events are about, besides the case: the case's design task (the Margin approved event) and
// its customer (the Scan problem event). Pure, so `npm test` covers them. See Backend/docs/building-pilot-apps.md, section 14.

/** A task whose name says design: "Design", "CAD design", "Crown design"... Labs name their own production tasks. */
const DESIGN = /\bdesign/i

/**
 * The design task the viewer can approve the margin of: the first open production task of the case (in schedule order, as
 * `GET /cases/{caseId}/production-tasks` gives them) whose name or task template says design. Null when there is none.
 */
export function designTaskOf(tasks) {
    for (const task of Array.isArray(tasks) ? tasks : []) {
        if (!task?.id || task.isOpen === false) continue
        const name = [task.title, task.taskTemplate?.name].find((n) => typeof n === 'string' && DESIGN.test(n))
        if (name) return { id: String(task.id), name: name.trim() }
    }
    return null
}

/** The customer of a case, as `GET /cases/{caseId}` gives it, or null. */
export function customerIdOf(caseRecord) {
    const id = caseRecord?.customerId ?? caseRecord?.customer?.id
    return id ? String(id) : null
}

/**
 * What a check found, as the text of the Scan problem event: one line, at most 500 characters (Pilot's limit). Give it the
 * problems without file names: scanners often put the patient's name in them, and events carry no patient data.
 */
export function problemText(problems) {
    const text = [...new Set((Array.isArray(problems) ? problems : []).filter(Boolean))].join(', ')
    const line = text.replace(/^./, (x) => x.toUpperCase())
    return line.length > 500 ? `${line.slice(0, 497)}...` : line
}
