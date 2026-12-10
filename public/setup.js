const main = document.querySelector('main')
const session = main.dataset.session
const status = document.getElementById('status')
document.getElementById('done').addEventListener('click', async () => {
    status.textContent = 'Saving…'
    const res = await fetch('/api/setup', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-viewer-session': session },
        body: JSON.stringify({ color: document.getElementById('color').value }),
    })
    const body = await res.json().catch(() => ({}))
    if (!res.ok) return (status.textContent = body.message ?? 'That did not work.')
    status.textContent = 'Saved. Setup is done.'
    // Have Pilot load the installation again, so it shows setup as done.
    window.parent.postMessage({ type: 'pilot.refresh' }, main.dataset.portal)
})
window.parent.postMessage({ type: 'pilot.resize', height: 260 }, main.dataset.portal)
