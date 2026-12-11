// The viewer in the case card: shows the case's 3D files, lets the person mark them, and saves a reviewed copy (the model
// with its marks) to the case, and a picture of the view as an attachment. It only talks to its own server, with the
// session the server gave this page; file bytes come from Pilot's signed download links.
import * as THREE from 'three'
import { OrbitControls } from 'three/addons/controls/OrbitControls.js'
import { STLLoader } from 'three/addons/loaders/STLLoader.js'
import { PLYLoader } from 'three/addons/loaders/PLYLoader.js'
import { OBJLoader } from 'three/addons/loaders/OBJLoader.js'
import { STLExporter } from 'three/addons/exporters/STLExporter.js'

const session = document.querySelector('meta[name="viewer-session"]').content
const portal = document.querySelector('meta[name="pilot-portal"]').content
const $ = (id) => document.getElementById(id)
const status = (text) => ($('status').textContent = text)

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
const controls = new OrbitControls(camera, renderer.domElement)
controls.enableDamping = true
scene.add(new THREE.HemisphereLight(0xffffff, 0x94a3b8, 1.6))
const light = new THREE.DirectionalLight(0xffffff, 1.4)
camera.add(light)
light.position.set(1, 1, 2)
scene.add(camera)

function resize() {
    const { clientWidth: w, clientHeight: h } = stage
    renderer.setSize(w, h, false)
    camera.aspect = w / Math.max(h, 1)
    camera.updateProjectionMatrix()
}
new ResizeObserver(resize).observe(stage)
renderer.setAnimationLoop(() => {
    controls.update()
    renderer.render(scene, camera)
})

const model = new THREE.Group()
const marks = new THREE.Group()
scene.add(model, marks)
let markColor = '#e11d48'
let markSize = 0.6

function frame(object) {
    const box = new THREE.Box3().setFromObject(object)
    const size = box.getSize(new THREE.Vector3()).length() || 1
    const center = box.getCenter(new THREE.Vector3())
    markSize = size / 35
    controls.target.copy(center)
    camera.position.copy(center).add(new THREE.Vector3(0, -size * 0.2, size * 1.1))
    camera.near = size / 1000
    camera.far = size * 20
    camera.updateProjectionMatrix()
}

// --- Files -------------------------------------------------------------------------------------------------------------
let files = []

function extension(name) {
    return String(name).split('.').pop().toLowerCase()
}

async function show(file) {
    status(`Opening ${file.name}…`)
    $('save').disabled = $('snapshot').disabled = true
    model.clear()
    marks.clear()
    savedMarks = 0
    $('undo').disabled = true
    const res = await fetch(file.url)
    if (!res.ok) throw new Error(`Pilot didn't send ${file.name} (${res.status}).`)
    const bytes = await res.arrayBuffer()
    const material = new THREE.MeshStandardMaterial({ color: 0xe8dcc8, roughness: 0.65, metalness: 0, side: THREE.DoubleSide })
    let object
    switch (extension(file.name)) {
        case 'stl': {
            const geometry = new STLLoader().parse(bytes)
            geometry.computeVertexNormals()
            object = new THREE.Mesh(geometry, material)
            break
        }
        case 'ply': {
            const geometry = new PLYLoader().parse(bytes)
            geometry.computeVertexNormals()
            const colored = geometry.hasAttribute('color')
            object = geometry.index || geometry.attributes.position.count % 3 === 0
                ? new THREE.Mesh(geometry, colored ? new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.7, side: THREE.DoubleSide }) : material)
                : new THREE.Points(geometry, new THREE.PointsMaterial({ size: 0.05, vertexColors: colored }))
            break
        }
        case 'obj': {
            object = new OBJLoader().parse(new TextDecoder().decode(bytes))
            object.traverse((child) => {
                if (child.isMesh) child.material = material
            })
            break
        }
        default:
            throw new Error(`${file.name} isn't a format the viewer opens.`)
    }
    model.add(object)
    frame(model)
    $('save').disabled = $('snapshot').disabled = !canSave
    status(`${file.name}${file.version ? ` (version ${file.version})` : ''}. Drag to turn, scroll or pinch to zoom.`)
}

let canSave = false

let chosen = ''
/** Marks already in a saved copy: switching files then loses nothing. */
let savedMarks = 0

/** Fills the file menu and shows the first chosen file, or the first file. */
async function loadFiles() {
    const list = await call('/api/files')
    files = list.files
    chosen = files.filter((f) => f.chosen).map((f) => String(f.id)).sort().join(',')
    const select = $('file')
    select.replaceChildren()
    if (files.length === 0) return status('This case has no STL, PLY or OBJ files yet.')
    for (const [i, f] of files.entries()) {
        const option = document.createElement('option')
        option.value = String(i)
        option.textContent = `${f.chosen ? '★ ' : ''}${f.name}${f.version ? ` · v${f.version}` : ''}`
        select.append(option)
    }
    const first = Math.max(0, files.findIndex((f) => f.chosen))
    select.value = String(first)
    await show(files[first])
}

async function start() {
    const settings = await call('/api/settings')
    markColor = settings.markerColor
    canSave = settings.canSave
    $('file').addEventListener('change', () => show(files[Number($('file').value)]).catch((e) => status(e.message)))
    await loadFiles()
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

// --- Marks -------------------------------------------------------------------------------------------------------------
const raycaster = new THREE.Raycaster()
let marking = false
$('mark').addEventListener('click', () => {
    marking = !marking
    $('mark').setAttribute('aria-pressed', String(marking))
    status(marking ? 'Click the model to put a mark on it.' : 'Drag to turn, scroll or pinch to zoom.')
})
let down = null
renderer.domElement.addEventListener('pointerdown', (e) => (down = { x: e.clientX, y: e.clientY }))
renderer.domElement.addEventListener('pointerup', (e) => {
    if (!marking || !down || Math.hypot(e.clientX - down.x, e.clientY - down.y) > 4) return
    const rect = renderer.domElement.getBoundingClientRect()
    raycaster.setFromCamera(new THREE.Vector2(((e.clientX - rect.left) / rect.width) * 2 - 1, -((e.clientY - rect.top) / rect.height) * 2 + 1), camera)
    const hit = raycaster.intersectObject(model, true)[0]
    if (!hit) return
    const mark = new THREE.Mesh(new THREE.SphereGeometry(markSize, 16, 12), new THREE.MeshStandardMaterial({ color: markColor, emissive: markColor, emissiveIntensity: 0.4 }))
    mark.position.copy(hit.point)
    marks.add(mark)
    $('undo').disabled = false
    status(`${marks.children.length} mark${marks.children.length === 1 ? '' : 's'}. Save to case keeps them in the copy.`)
})
$('undo').addEventListener('click', () => {
    marks.remove(marks.children.at(-1))
    $('undo').disabled = marks.children.length === 0
})

// --- Saving ------------------------------------------------------------------------------------------------------------
function tellPilotTheCaseChanged() {
    window.parent.postMessage({ type: 'pilot.refresh' }, portal)
}

$('save').addEventListener('click', async () => {
    const file = files[Number($('file').value)]
    $('save').disabled = true
    status('Saving a reviewed copy to the case…')
    try {
        const group = new THREE.Group()
        group.add(model.clone(), marks.clone())
        const stl = new STLExporter().parse(group, { binary: true })
        const name = `${file.name.replace(/\.[^.]+$/, '')} reviewed.stl`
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

start().catch((error) => status(error.message))
