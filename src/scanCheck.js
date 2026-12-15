// What the "Check scans" batch action does with each scan, on the app's own server: read the mesh, measure it (size,
// triangles, holes, loose pieces) and draw a preview of it from above. Plain JavaScript and three's file loaders, so it
// runs anywhere Node does; a real app would do its own analysis here.
import zlib from 'node:zlib'
import { PLYLoader } from 'three/addons/loaders/PLYLoader.js'
import { STLLoader } from 'three/addons/loaders/STLLoader.js'
import { OBJLoader } from 'three/addons/loaders/OBJLoader.js'
import { mergeVertices } from 'three/addons/utils/BufferGeometryUtils.js'

/** Reads a PLY, STL or OBJ file into a mesh: shared vertices, triangles and (when the file has them) vertex colors. */
export function loadMesh(name, bytes) {
    const ext = String(name).split('.').pop()?.toLowerCase()
    const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)
    let geometry
    if (ext === 'ply') geometry = new PLYLoader().parse(buffer)
    else if (ext === 'stl') geometry = new STLLoader().parse(buffer)
    else if (ext === 'obj') {
        const group = new OBJLoader().parse(bytes.toString('utf8'))
        geometry = group.children.find((c) => c.geometry)?.geometry
    }
    if (!geometry) return null
    for (const extra of ['normal', 'uv']) geometry.deleteAttribute(extra)
    // STL and OBJ repeat each corner per triangle: merge them so edges can be matched up.
    if (!geometry.index) geometry = mergeVertices(geometry, 1e-5)
    const positions = geometry.getAttribute('position')?.array
    if (!positions || !geometry.index) return null
    const colors = geometry.getAttribute('color')
    return { positions, index: geometry.index.array, colors: colors && colors.itemSize >= 3 ? { array: colors.array, size: colors.itemSize } : null }
}

/** Union-find over vertex numbers. */
function groups(count) {
    const parent = new Int32Array(count)
    for (let i = 0; i < count; i++) parent[i] = i
    const find = (x) => {
        while (parent[x] !== x) x = parent[x] = parent[parent[x]]
        return x
    }
    return { find, join: (a, b) => (parent[find(a)] = find(b)) }
}

/**
 * Size (mm), triangles, holes and loose pieces. A scan is an open surface, so its outer border is one ring of open edges;
 * every other ring is a hole.
 */
export function measure(mesh) {
    const { positions: p, index } = mesh
    const vertices = p.length / 3
    const triangles = index.length / 3
    const min = [Infinity, Infinity, Infinity]
    const max = [-Infinity, -Infinity, -Infinity]
    for (let i = 0; i < p.length; i += 3)
        for (let k = 0; k < 3; k++) {
            if (p[i + k] < min[k]) min[k] = p[i + k]
            if (p[i + k] > max[k]) max[k] = p[i + k]
        }

    // Each edge, as one number, once per triangle it's on: an edge on only one triangle is open.
    const edges = new Float64Array(triangles * 3)
    const pieces = groups(vertices)
    for (let t = 0; t < triangles; t++) {
        const a = index[t * 3]
        const b = index[t * 3 + 1]
        const c = index[t * 3 + 2]
        edges[t * 3] = a < b ? a * vertices + b : b * vertices + a
        edges[t * 3 + 1] = b < c ? b * vertices + c : c * vertices + b
        edges[t * 3 + 2] = c < a ? c * vertices + a : a * vertices + c
        pieces.join(a, b)
        pieces.join(b, c)
    }
    edges.sort()
    const rings = groups(vertices)
    const onRing = new Uint8Array(vertices)
    let openEdges = 0
    for (let i = 0; i < edges.length; ) {
        let j = i + 1
        while (j < edges.length && edges[j] === edges[i]) j++
        if (j - i === 1) {
            openEdges++
            const a = Math.floor(edges[i] / vertices)
            const b = edges[i] - a * vertices
            rings.join(a, b)
            onRing[a] = onRing[b] = 1
        }
        i = j
    }
    const ringRoots = new Set()
    for (let v = 0; v < vertices; v++) if (onRing[v]) ringRoots.add(rings.find(v))

    // Pieces: groups of connected triangles. Tiny ones (under 1% of the scan) are loose bits the scanner picked up.
    const size = new Map()
    for (let t = 0; t < triangles; t++) {
        const root = pieces.find(index[t * 3])
        size.set(root, (size.get(root) ?? 0) + 1)
    }
    const looseBits = [...size.values()].filter((n) => n < triangles * 0.01).length

    return {
        triangles,
        vertices,
        sizeMm: [0, 1, 2].map((k) => (triangles ? Math.round((max[k] - min[k]) * 10) / 10 : 0)),
        openEdges,
        holes: Math.max(0, ringRoots.size - 1),
        pieces: size.size,
        looseBits,
    }
}

const TILE = 420
const GAP = 12

/**
 * Draws each mesh from the side most of its surface faces (the biting surface of an arch scan) into a PNG, side by side:
 * flat shading, the scan's own colors when it has them, and a z-buffer so nearer surfaces hide farther ones.
 */
export function renderPng(meshes, tints = []) {
    const width = meshes.length * TILE + (meshes.length + 1) * GAP
    const height = TILE + 2 * GAP
    const rgb = Buffer.alloc(width * height * 3, 0xf6)
    meshes.forEach((mesh, n) => drawTile(mesh, rgb, width, GAP + n * (TILE + GAP), GAP, tints[n] ?? [0.86, 0.82, 0.76]))
    return png(rgb, width, height)
}

/** three's loaders store colors linear: back to the file's own (sRGB) for a picture. */
const srgb = (c) => (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055)

function drawTile(mesh, rgb, width, left, top, tint) {
    const { positions: p, index, colors } = mesh
    const triangles = index.length / 3
    // Tile background.
    for (let y = 0; y < TILE; y++) rgb.fill(0xff, ((top + y) * width + left) * 3, ((top + y) * width + left + TILE) * 3)

    // Look along the thinnest side of the scan, from the side its triangles face.
    const min = [Infinity, Infinity, Infinity]
    const max = [-Infinity, -Infinity, -Infinity]
    for (let i = 0; i < p.length; i += 3)
        for (let k = 0; k < 3; k++) {
            min[k] = Math.min(min[k], p[i + k])
            max[k] = Math.max(max[k], p[i + k])
        }
    const extent = [0, 1, 2].map((k) => max[k] - min[k])
    const k = extent.indexOf(Math.min(...extent))
    const a = (k + 1) % 3
    const b = (k + 2) % 3
    const normal = (t) => {
        const i0 = index[t * 3] * 3
        const i1 = index[t * 3 + 1] * 3
        const i2 = index[t * 3 + 2] * 3
        const u = [p[i1] - p[i0], p[i1 + 1] - p[i0 + 1], p[i1 + 2] - p[i0 + 2]]
        const v = [p[i2] - p[i0], p[i2 + 1] - p[i0 + 1], p[i2 + 2] - p[i0 + 2]]
        return [u[1] * v[2] - u[2] * v[1], u[2] * v[0] - u[0] * v[2], u[0] * v[1] - u[1] * v[0]]
    }
    let facing = 0
    for (let t = 0; t < triangles; t += 7) facing += normal(t)[k]
    const side = facing >= 0 ? 1 : -1

    const span = Math.max(extent[a], extent[b]) || 1
    const scale = (TILE - 40) / span
    const offX = left + (TILE - extent[a] * scale) / 2
    const offY = top + (TILE - extent[b] * scale) / 2
    // Seen from the other side, the picture is mirrored: flip it back.
    const sx = (x) => (side > 0 ? offX + (x - min[a]) * scale : offX + (max[a] - x) * scale)
    const sy = (y) => offY + (max[b] - y) * scale
    const depth = new Float32Array(TILE * TILE).fill(-Infinity)
    const light = [0, 0, 0]
    light[k] = side * 0.8
    light[a] = -0.35
    light[b] = 0.5
    const ll = Math.hypot(...light)

    for (let t = 0; t < triangles; t++) {
        const v0 = index[t * 3]
        const v1 = index[t * 3 + 1]
        const v2 = index[t * 3 + 2]
        const x0 = sx(p[v0 * 3 + a]), y0 = sy(p[v0 * 3 + b]), z0 = p[v0 * 3 + k] * side
        const x1 = sx(p[v1 * 3 + a]), y1 = sy(p[v1 * 3 + b]), z1 = p[v1 * 3 + k] * side
        const x2 = sx(p[v2 * 3 + a]), y2 = sy(p[v2 * 3 + b]), z2 = p[v2 * 3 + k] * side
        const area = (x1 - x0) * (y2 - y0) - (x2 - x0) * (y1 - y0)
        if (area === 0) continue
        const n = normal(t)
        const nl = Math.hypot(...n) || 1
        const shade = 0.3 + 0.7 * Math.abs((n[0] * light[0] + n[1] * light[1] + n[2] * light[2]) / (nl * ll))
        let r = tint[0], g = tint[1], bl = tint[2]
        if (colors) {
            const c = colors.array
            const s = colors.size
            r = srgb((c[v0 * s] + c[v1 * s] + c[v2 * s]) / 3)
            g = srgb((c[v0 * s + 1] + c[v1 * s + 1] + c[v2 * s + 1]) / 3)
            bl = srgb((c[v0 * s + 2] + c[v1 * s + 2] + c[v2 * s + 2]) / 3)
        }
        const minX = Math.max(left, Math.floor(Math.min(x0, x1, x2)))
        const maxX = Math.min(left + TILE - 1, Math.ceil(Math.max(x0, x1, x2)))
        const minY = Math.max(top, Math.floor(Math.min(y0, y1, y2)))
        const maxY = Math.min(top + TILE - 1, Math.ceil(Math.max(y0, y1, y2)))
        for (let y = minY; y <= maxY; y++)
            for (let x = minX; x <= maxX; x++) {
                const px = x + 0.5
                const py = y + 0.5
                const w0 = ((x1 - px) * (y2 - py) - (x2 - px) * (y1 - py)) / area
                const w1 = ((x2 - px) * (y0 - py) - (x0 - px) * (y2 - py)) / area
                const w2 = 1 - w0 - w1
                // Tiny triangles (most of a scan at this size) still mark the pixel they sit in.
                const inside = (w0 >= 0 && w1 >= 0 && w2 >= 0) || (maxX - minX <= 1 && maxY - minY <= 1)
                if (!inside) continue
                const z = inside && w0 >= 0 && w1 >= 0 && w2 >= 0 ? w0 * z0 + w1 * z1 + w2 * z2 : (z0 + z1 + z2) / 3
                const d = (y - top) * TILE + (x - left)
                if (z <= depth[d]) continue
                depth[d] = z
                const o = (y * width + x) * 3
                rgb[o] = Math.min(255, r * shade * 255)
                rgb[o + 1] = Math.min(255, g * shade * 255)
                rgb[o + 2] = Math.min(255, bl * shade * 255)
            }
    }
}

const CRC = new Int32Array(256).map((_, n) => {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    return c
})
const crc32 = (buf) => {
    let c = -1
    for (const byte of buf) c = CRC[(c ^ byte) & 0xff] ^ (c >>> 8)
    return (c ^ -1) >>> 0
}
const chunk = (type, data) => {
    const head = Buffer.alloc(8)
    head.writeUInt32BE(data.length)
    head.write(type, 4, 'latin1')
    const tail = Buffer.alloc(4)
    tail.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])))
    return Buffer.concat([head, data, tail])
}

/** An 8-bit RGB PNG. */
function png(rgb, width, height) {
    const rows = Buffer.alloc((width * 3 + 1) * height)
    for (let y = 0; y < height; y++) rgb.copy(rows, y * (width * 3 + 1) + 1, y * width * 3, (y + 1) * width * 3)
    const header = Buffer.alloc(13)
    header.writeUInt32BE(width, 0)
    header.writeUInt32BE(height, 4)
    header[8] = 8
    header[9] = 2
    return Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        chunk('IHDR', header),
        chunk('IDAT', zlib.deflateSync(rows)),
        chunk('IEND', Buffer.alloc(0)),
    ])
}
