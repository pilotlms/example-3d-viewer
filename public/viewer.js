// The viewer in the case card: shows the case's 3D files (one, or the upper and lower scans together), lets the person
// mark them, measure between two points and see the scan's holes, and saves a reviewed copy (the model with its marks) to
// the case, and a picture of the view as an attachment. It only talks to its own server, with the session the server gave
// this page; file bytes come from Pilot's signed download links.
import * as THREE from 'three'
import { OrbitControls } from 'three/addons/controls/OrbitControls.js'
import { STLLoader } from 'three/addons/loaders/STLLoader.js'
import { PLYLoader } from 'three/addons/loaders/PLYLoader.js'
import { OBJLoader } from 'three/addons/loaders/OBJLoader.js'
import { STLExporter } from 'three/addons/exporters/STLExporter.js'
import { mergeVertices } from 'three/addons/utils/BufferGeometryUtils.js'
// The same code the "Check scans" batch action runs on the server, so the holes shown here are the holes it counted.
import { findHoles, jawOf } from './meshCheck.js'

const session = document.querySelector('meta[name="viewer-session"]').content
const portal = document.querySelector('meta[name="pilot-portal"]').content
const $ = (id) => document.getElementById(id)
const status = (text) => ($('status').textContent = text)
const plural = (n, word) => `${n.toLocaleString('en-US')} ${word}${n === 1 ? '' : 's'}`

async function call(path, options = {}) {
    const res = await fetch(path, { ...options, headers: { ...(options.headers ?? {}), 'x-viewer-session': session } })
    const body = await res.json().catch(() => ({}))
    if (!res.ok) throw new Error(body.message ?? `The server said ${res.status}.`)
    return body
}

// --- Scene -------------------------------------------------------------------------------------------------------------
const stage = $('stage')
const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true })
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2))
stage.appendChild(renderer.domElement)
const scene = new THREE.Scene()
scene.background = new THREE.Color(matchMedia('(prefers-color-scheme: dark)').matches ? 0x0b1220 : 0xf8fafc)
const camera = new THREE.PerspectiveCamera(40, 1, 0.1, 5000)
let controls = null
scene.add(new THREE.HemisphereLight(0xffffff, 0x94a3b8, 2.4))
const light = new THREE.DirectionalLight(0xffffff, 2.2)
// A headlamp: it and what it points at move with the camera, so the side you look at is always lit.
camera.add(light, light.target)
light.position.set(1, 1, 2)
light.target.position.set(0, 0, -1)
scene.add(camera)

function resize() {
    const { clientWidth: w, clientHeight: h } = stage
    renderer.setSize(w, h, false)
    camera.aspect = w / Math.max(h, 1)
    camera.updateProjectionMatrix()
}
new ResizeObserver(resize).observe(stage)
renderer.setAnimationLoop(() => {
    controls?.update()
    renderer.render(scene, camera)
})

const model = new THREE.Group() // the files shown, one child per file
const marks = new THREE.Group() // marks: saved in the reviewed copy
const measures = new THREE.Group() // measurements: in pictures, not in the reviewed copy
const holes = new THREE.Group() // the scan's holes, while Holes is on
scene.add(model, marks, measures, holes)
let markColor = '#e11d48'
let markSize = 0.6

/** Which way a scan's surface faces on the whole (the biting side of an arch, which is open at the back), and its middle. */
function facing(object) {
    const normal = new THREE.Vector3()
    const middle = new THREE.Vector3()
    let count = 0
    const [a, b, c] = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()]
    object.traverse((o) => {
        if (!o.isMesh) return
        const position = o.geometry.getAttribute('position')
        const index = o.geometry.index
        const corners = index?.count ?? position.count
        for (let i = 0; i < corners; i += 3) {
            a.fromBufferAttribute(position, index ? index.getX(i) : i)
            b.fromBufferAttribute(position, index ? index.getX(i + 1) : i + 1)
            c.fromBufferAttribute(position, index ? index.getX(i + 2) : i + 2)
            middle.add(a)
            count++
            normal.add(b.sub(a).cross(c.sub(a)))
        }
    })
    return { normal: normal.normalize(), middle: middle.divideScalar(count || 1) }
}

/**
 * The way the front teeth point, seen along `axis` (through the biting surface). An arch has more of its surface at the
 * front, where it's closed, which gives the rough direction; its own line of symmetry, which is how its points spread
 * out, then straightens it.
 */
function frontOf(middle, center, axis) {
    const rough = middle.clone().sub(center).projectOnPlane(axis).normalize()
    if (!rough.lengthSq()) return null
    const side = axis.clone().cross(rough)
    const at = new THREE.Vector3()
    const sums = { x: 0, y: 0, xy: 0 }
    model.traverse((o) => {
        if (!o.isMesh) return
        const position = o.geometry.getAttribute('position')
        for (let i = 0; i < position.count; i += 7) {
            at.fromBufferAttribute(position, i).sub(middle)
            const along = at.dot(rough)
            const across = at.dot(side)
            sums.x += along * along
            sums.y += across * across
            sums.xy += along * across
        }
    })
    let angle = 0.5 * Math.atan2(2 * sums.xy, sums.x - sums.y)
    if (angle > Math.PI / 4) angle -= Math.PI / 2
    if (angle < -Math.PI / 4) angle += Math.PI / 2
    return rough.multiplyScalar(Math.cos(angle)).addScaledVector(side, Math.sin(angle))
}

/**
 * Points the camera at the model: both jaws from the front, biting together; one scan from its biting side (an upper with
 * the front teeth at the top, a lower with them at the bottom). Scanners don't agree on which axis is up, so this goes by
 * the shape.
 */
function frame() {
    const box = new THREE.Box3().setFromObject(model)
    const size = box.getSize(new THREE.Vector3()).length() || 1
    const center = box.getCenter(new THREE.Vector3())
    const jaw = (name) => model.children.find((c) => c.userData.jaw === name)
    let from = new THREE.Vector3(0, 0, 1)
    let up = new THREE.Vector3(0, 1, 0)
    if (model.children.length === 2 && jaw('upper') && jaw('lower')) {
        const upper = facing(jaw('upper'))
        const lower = facing(jaw('lower'))
        // The two biting sides face each other: the lower's faces up.
        const rise = lower.normal.clone().sub(upper.normal).normalize()
        const front = rise.lengthSq() ? frontOf(upper.middle.clone().add(lower.middle).multiplyScalar(0.5), center, rise) : null
        if (front) [from, up] = [front, rise]
    } else {
        const { normal, middle } = facing(model)
        if (normal.lengthSq()) {
            from = normal
            const front = frontOf(middle, center, normal)
            if (front && jaw('upper')) up = front
            else if (front && jaw('lower')) up = front.negate()
        }
    }
    markSize = size / 60
    camera.up.copy(up)
    camera.position.copy(center).addScaledVector(from, size * 1.15)
    camera.near = size / 1000
    camera.far = size * 20
    camera.updateProjectionMatrix()
    // OrbitControls reads which way is up only when it's made.
    controls?.dispose()
    controls = new OrbitControls(camera, renderer.domElement)
    controls.enableDamping = true
    controls.target.copy(center)
}

// --- Files -------------------------------------------------------------------------------------------------------------
/** What the file menu offers: each file, and "Upper and lower" (both jaws' scans together) when the case has both. */
let choices = []

function extension(name) {
    return String(name).split('.').pop().toLowerCase()
}

const material = () => new THREE.MeshStandardMaterial({ color: 0xe8dcc8, roughness: 0.65, metalness: 0, side: THREE.DoubleSide })

async function load(file) {
    const res = await fetch(file.url)
    if (!res.ok) throw new Error(`Pilot didn't send ${file.name} (${res.status}).`)
    const bytes = await res.arrayBuffer()
    switch (extension(file.name)) {
        case 'stl': {
            const geometry = new STLLoader().parse(bytes)
            geometry.computeVertexNormals()
            return new THREE.Mesh(geometry, material())
        }
        case 'ply': {
            const geometry = new PLYLoader().parse(bytes)
            geometry.computeVertexNormals()
            const colored = geometry.hasAttribute('color')
            return geometry.index || geometry.attributes.position.count % 3 === 0
                ? new THREE.Mesh(geometry, colored ? new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.7, side: THREE.DoubleSide }) : material())
                : new THREE.Points(geometry, new THREE.PointsMaterial({ size: 0.05, vertexColors: colored }))
        }
        case 'obj': {
            const object = new OBJLoader().parse(new TextDecoder().decode(bytes))
            object.traverse((child) => {
                if (child.isMesh) child.material = material()
            })
            return object
        }
        default:
            throw new Error(`${file.name} isn't a format the viewer opens.`)
    }
}

/** How big the shown files are: triangles, and the size of the box around them in mm. */
function describe() {
    let triangles = 0
    model.traverse((o) => {
        if (o.isMesh) triangles += (o.geometry.index?.count ?? o.geometry.attributes.position.count) / 3
    })
    const size = new THREE.Box3().setFromObject(model).getSize(new THREE.Vector3())
    return `${plural(triangles, 'triangle')}, ${[size.x, size.y, size.z].map((n) => Math.round(n * 10) / 10).join(' x ')} mm`
}

/** Counts up with each file picked, so a slow download of the one before can't land on top of it. */
let showing = 0

async function show(choice) {
    const turn = ++showing
    status(`Opening ${choice.name}…`)
    $('save').disabled = $('snapshot').disabled = true
    model.clear()
    clearMarks()
    holes.clear()
    $('holes').setAttribute('aria-pressed', 'false')
    const objects = await Promise.all(choice.files.map(load))
    if (turn !== showing) return
    for (const [i, object] of objects.entries()) {
        object.userData = { name: choice.files[i].name, jaw: jawOf(choice.files[i]) }
        model.add(object)
    }
    $('jaws').hidden = choice.files.length < 2
    for (const jaw of ['upper', 'lower']) $(`show-${jaw}`).setAttribute('aria-pressed', 'true')
    frame()
    $('save').disabled = $('snapshot').disabled = !canSave
    const version = choice.files.length === 1 && choice.files[0].version ? ` (version ${choice.files[0].version})` : ''
    status(`${choice.name}${version}: ${describe()}. Drag to turn, scroll or pinch to zoom.`)
}

let canSave = false

let chosen = ''

/** Fills the file menu and shows the chosen files, "Upper and lower", or the first file. */
async function loadFiles() {
    const list = await call('/api/files')
    const files = list.files
    chosen = files.filter((f) => f.chosen).map((f) => String(f.id)).sort().join(',')
    const select = $('file')
    select.replaceChildren()
    if (files.length === 0) return status('This case has no STL, PLY or OBJ files yet.')
    // Both jaws together: the newest scan of each.
    const scans = files.filter((f) => f.source === 'scan').sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
    const upper = scans.find((f) => jawOf(f) === 'upper')
    const lower = scans.find((f) => jawOf(f) === 'lower')
    choices = [
        ...(upper && lower ? [{ name: 'Upper and lower', files: [upper, lower] }] : []),
        ...files.map((f) => ({ name: f.name, files: [f], chosen: f.chosen, label: `${f.chosen ? '★ ' : ''}${f.name}${f.version ? ` · v${f.version}` : ''}` })),
    ]
    for (const [i, c] of choices.entries()) {
        const option = document.createElement('option')
        option.value = String(i)
        option.textContent = c.label ?? c.name
        select.append(option)
    }
    const first = Math.max(0, choices.findIndex((c) => c.chosen))
    select.value = String(first)
    await show(choices[first])
}

async function start() {
    const settings = await call('/api/settings')
    markColor = settings.markerColor
    canSave = settings.canSave
    $('file').addEventListener('change', () => show(choices[Number($('file').value)]).catch((e) => status(e.message)))
    await loadFiles()
    findDesignTask().catch(() => {}) // the viewer works without it
    // Pilot doesn't load this page again when someone uses the card's "Choose files to open" button (that would lose their
    // marks), so the page asks its own server now and then whether the choice changed.
    setInterval(async () => {
        if (document.hidden) return
        const now = await call('/api/choice').catch(() => null)
        if (!now || now.chosen.map(String).sort().join(',') === chosen) return
        // Pilot's frame allows no confirm(): with marks on, wait until they're saved or undone.
        if (marks.children.length > savedMarks) return status('The card chose other files. Save or undo your marks to open them.')
        await loadFiles().catch((e) => status(e.message))
    }, 4000)
}

// --- Upper and lower ---------------------------------------------------------------------------------------------------
for (const jaw of ['upper', 'lower']) {
    $(`show-${jaw}`).addEventListener('click', () => {
        const button = $(`show-${jaw}`)
        const visible = button.getAttribute('aria-pressed') !== 'true'
        button.setAttribute('aria-pressed', String(visible))
        for (const child of model.children) if (child.userData.jaw === jaw) child.visible = visible
        for (const child of holes.children) if (child.userData.jaw === jaw) child.visible = visible
    })
}

// --- Marks and measurements --------------------------------------------------------------------------------------------
/** What a click on the model does: nothing (turn the view), put a mark, or measure. */
let tool = null
/** Marks already in a saved copy: switching files then loses nothing. */
let savedMarks = 0
/** Marks and measurements in the order they were added, for Undo. */
const added = []
/** The first point of a measurement, until the second click. */
let measureStart = null

function useTool(next) {
    tool = tool === next ? null : next
    $('mark').setAttribute('aria-pressed', String(tool === 'mark'))
    $('measure').setAttribute('aria-pressed', String(tool === 'measure'))
    if (measureStart) {
        measures.remove(measureStart.dot)
        measureStart = null
    }
    status(
        tool === 'mark' ? 'Click the model to put a mark on it.'
        : tool === 'measure' ? 'Click two points on the model to measure the distance between them.'
        : 'Drag to turn, scroll or pinch to zoom.',
    )
}
$('mark').addEventListener('click', () => useTool('mark'))
$('measure').addEventListener('click', () => useTool('measure'))

function clearMarks() {
    marks.clear()
    measures.clear()
    added.length = 0
    savedMarks = 0
    measureStart = null
    $('undo').disabled = true
}

const dot = (point, color, size) => {
    const mesh = new THREE.Mesh(new THREE.SphereGeometry(size, 16, 12), new THREE.MeshStandardMaterial({ color, emissive: color, emissiveIntensity: 0.4 }))
    mesh.position.copy(point)
    return mesh
}

/** A label that stays the same size on screen and in front of the model, so pictures of the view show it too. */
function label(text, at) {
    const canvas = document.createElement('canvas')
    canvas.width = 256
    canvas.height = 72
    const g = canvas.getContext('2d')
    g.fillStyle = 'rgba(15, 23, 42, 0.85)'
    g.beginPath()
    g.roundRect(4, 4, 248, 64, 14)
    g.fill()
    g.fillStyle = '#ffffff'
    g.font = '600 36px system-ui, sans-serif'
    g.textAlign = 'center'
    g.textBaseline = 'middle'
    g.fillText(text, 128, 38)
    const texture = new THREE.CanvasTexture(canvas)
    texture.colorSpace = THREE.SRGBColorSpace
    const sprite = new THREE.Sprite(new THREE.SpriteMaterial({ map: texture, depthTest: false, sizeAttenuation: false }))
    sprite.scale.set(0.11, 0.031, 1)
    sprite.center.set(0.5, -0.5) // above the line, not over the points
    sprite.position.copy(at)
    sprite.renderOrder = 10
    return sprite
}

function addMeasurement(a, b) {
    const group = new THREE.Group()
    const line = new THREE.Line(new THREE.BufferGeometry().setFromPoints([a, b]), new THREE.LineBasicMaterial({ color: 0x2563eb, depthTest: false }))
    line.renderOrder = 9
    const distance = a.distanceTo(b)
    group.add(line, dot(a, '#2563eb', markSize * 0.5), dot(b, '#2563eb', markSize * 0.5), label(`${distance.toFixed(2)} mm`, a.clone().add(b).multiplyScalar(0.5)))
    measures.add(group)
    added.push(group)
    status(`${distance.toFixed(2)} mm between the two points. Click two more to measure again.`)
}

const raycaster = new THREE.Raycaster()
let down = null
renderer.domElement.addEventListener('pointerdown', (e) => (down = { x: e.clientX, y: e.clientY }))
renderer.domElement.addEventListener('pointerup', (e) => {
    if (!tool || !down || Math.hypot(e.clientX - down.x, e.clientY - down.y) > 4) return
    const rect = renderer.domElement.getBoundingClientRect()
    raycaster.setFromCamera(new THREE.Vector2(((e.clientX - rect.left) / rect.width) * 2 - 1, -((e.clientY - rect.top) / rect.height) * 2 + 1), camera)
    const hit = raycaster.intersectObjects(model.children.filter((c) => c.visible), true)[0]
    if (!hit) return
    if (tool === 'mark') {
        const mark = dot(hit.point, markColor, markSize)
        marks.add(mark)
        added.push(mark)
        status(`${plural(marks.children.length, 'mark')}. Save to case keeps them in the copy.`)
    } else if (!measureStart) {
        measureStart = { point: hit.point.clone(), dot: dot(hit.point, '#2563eb', markSize * 0.5) }
        measures.add(measureStart.dot)
        status('Now click the second point.')
        return
    } else {
        measures.remove(measureStart.dot)
        addMeasurement(measureStart.point, hit.point.clone())
        measureStart = null
    }
    $('undo').disabled = false
})
$('undo').addEventListener('click', () => {
    const last = added.pop()
    last?.removeFromParent()
    $('undo').disabled = added.length === 0
})

// --- Holes -------------------------------------------------------------------------------------------------------------
/**
 * Draws each shown scan's holes: the open edges around them, and a dot at each so a small one can be found. A scan's
 * outer border is open too, but it's its edge, not a hole, so it isn't drawn.
 */
function drawHoles() {
    const found = []
    let total = 0
    model.traverse((object) => {
        if (!object.isMesh) return
        // Triangles that share a corner must share its vertex number, which STL and OBJ files don't do: merge them.
        let geometry = object.geometry
        if (!geometry.index) {
            geometry = new THREE.BufferGeometry().setAttribute('position', geometry.getAttribute('position'))
            geometry = mergeVertices(geometry, 1e-5)
        }
        const position = geometry.getAttribute('position')
        const { holes: rings } = findHoles(geometry.index.array, position.count)
        // An OBJ file is a group of meshes: the file's name and jaw are on the group.
        const file = object.parent === model ? object : object.parent
        const { jaw, name } = file.userData
        total += rings.length
        const lines = []
        for (const ring of rings) {
            const center = new THREE.Vector3()
            for (const v of ring) {
                const p = new THREE.Vector3().fromBufferAttribute(position, v)
                lines.push(p)
                center.add(p)
            }
            const marker = dot(center.divideScalar(ring.length), '#f97316', markSize * 0.6)
            marker.userData.jaw = jaw
            marker.visible = file.visible
            holes.add(marker)
        }
        if (lines.length) {
            const edges = new THREE.LineSegments(new THREE.BufferGeometry().setFromPoints(lines), new THREE.LineBasicMaterial({ color: 0xf97316 }))
            edges.userData.jaw = jaw
            edges.visible = file.visible
            holes.add(edges)
        }
        found.push(`${plural(rings.length, 'hole')} in ${name}`)
    })
    return { found, total }
}

$('holes').addEventListener('click', () => {
    const on = $('holes').getAttribute('aria-pressed') !== 'true'
    $('holes').setAttribute('aria-pressed', String(on))
    holes.clear()
    if (!on) return status('Drag to turn, scroll or pinch to zoom.')
    status('Looking for holes…')
    // Let the status show before the work, which takes a moment on a big scan.
    setTimeout(() => {
        const { found, total } = drawHoles()
        status(found.length ? `${found.join(', ')}.${total ? ' Each has an orange dot and outline.' : ''}` : 'This file has no surface to check for holes.')
    }, 30)
})

// --- Full screen -------------------------------------------------------------------------------------------------------
// Pilot's own button on the card does this too. Pilot tells the page each time it changes, whoever changed it.
$('full').addEventListener('click', () => {
    window.parent.postMessage({ type: 'pilot.fullScreen', on: $('full').getAttribute('aria-pressed') !== 'true' }, portal)
})

window.addEventListener('message', (event) => {
    if (event.source !== window.parent || event.origin !== portal || event.data?.type !== 'pilot.fullScreenChanged') return
    $('full').setAttribute('aria-pressed', String(event.data.on))
})

// --- Saving ------------------------------------------------------------------------------------------------------------
function tellPilotTheCaseChanged() {
    window.parent.postMessage({ type: 'pilot.refresh' }, portal)
}

$('save').addEventListener('click', async () => {
    const choice = choices[Number($('file').value)]
    $('save').disabled = true
    status('Saving a reviewed copy to the case…')
    try {
        const group = new THREE.Group()
        for (const child of model.children) if (child.visible) group.add(child.clone())
        group.add(marks.clone())
        const stl = new STLExporter().parse(group, { binary: true })
        const name = `${choice.name.replace(/\.[^.]+$/, '')} reviewed.stl`
        const saved = await call(`/api/save?name=${encodeURIComponent(name)}`, { method: 'POST', headers: { 'content-type': 'model/stl' }, body: stl })
        status(saved.where === 'design' ? `Saved as design version ${saved.version ?? ''}. The lab sends it to the customer from the case.` : `Saved ${saved.name ?? name} to the case.`)
        savedMarks = marks.children.length
        tellPilotTheCaseChanged()
    } catch (error) {
        status(error.message)
    } finally {
        $('save').disabled = false
    }
})

$('snapshot').addEventListener('click', async () => {
    $('snapshot').disabled = true
    status('Saving a picture of this view…')
    try {
        const blob = await new Promise((resolve) => renderer.domElement.toBlob(resolve, 'image/png'))
        const d = new Date()
        const pad = (n) => String(n).padStart(2, '0')
        const at = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}.${pad(d.getMinutes())}`
        const saved = await call(`/api/snapshot?at=${encodeURIComponent(at)}`, { method: 'POST', headers: { 'content-type': 'image/png' }, body: blob })
        status(`Saved "${saved.name}" to the case's attachments.`)
        tellPilotTheCaseChanged()
    } catch (error) {
        status(error.message)
    } finally {
        $('snapshot').disabled = false
    }
})

// --- Margin approved ---------------------------------------------------------------------------------------------------
// When the case has an open design task, the person who looked at the scan can approve its margin. The app sends Pilot its
// "Margin approved" event about that task, and the lab's workflow can finish the task (or anything else) on it.
let designTask = null

async function findDesignTask() {
    designTask = (await call('/api/design-task')).task
    $('approve').hidden = !designTask
    if (designTask) $('approve').title = `Tell Pilot the margin of ${designTask.name} is approved`
}

$('approve').addEventListener('click', async () => {
    if (!designTask) return
    $('approve').disabled = true
    status(`Approving the margin of ${designTask.name}…`)
    try {
        const answer = await call('/api/margin-approved', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ taskId: designTask.id, marks: marks.children.length }),
        })
        status(answer.message)
        // A workflow may finish the task in a moment: the case page shows it after a refresh.
        setTimeout(tellPilotTheCaseChanged, 3000)
    } catch (error) {
        status(error.message)
        $('approve').disabled = false
    }
})

start().catch((error) => status(error.message))
