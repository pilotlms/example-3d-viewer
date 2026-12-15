// How the app reads a scan's shape: size, triangles, holes and loose pieces, and which jaw a scan is. Plain JavaScript
// with no imports, so the same code runs on the app's server (the "Check scans" batch action) and in the viewer in the
// case card (the Holes button): the lab sees in 3D the holes the check counted.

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

/** The connected pieces of a mesh: `find(v)` gives the same number for every vertex of one piece. */
function piecesOf(index, vertices) {
    const pieces = groups(vertices)
    for (let i = 0; i < index.length; i += 3) {
        pieces.join(index[i], index[i + 1])
        pieces.join(index[i + 1], index[i + 2])
    }
    return pieces
}

/**
 * The open edges of a mesh (edges on only one triangle), grouped into rings: each ring is a flat list of vertex pairs.
 * A scan is an open surface, so each piece's longest ring is its outer border, and every other ring is a hole.
 * `index` lists each triangle's three vertex numbers; vertices shared by triangles must have one number.
 */
export function findHoles(index, vertices, pieces = piecesOf(index, vertices)) {
    const triangles = index.length / 3
    // Each edge as one number, once per triangle it's on. Sorted, an edge on only one triangle stands alone.
    const edges = new Float64Array(triangles * 3)
    for (let t = 0; t < triangles; t++) {
        const a = index[t * 3]
        const b = index[t * 3 + 1]
        const c = index[t * 3 + 2]
        edges[t * 3] = a < b ? a * vertices + b : b * vertices + a
        edges[t * 3 + 1] = b < c ? b * vertices + c : c * vertices + b
        edges[t * 3 + 2] = c < a ? c * vertices + a : a * vertices + c
    }
    edges.sort()
    const open = []
    for (let i = 0; i < edges.length; ) {
        let j = i + 1
        while (j < edges.length && edges[j] === edges[i]) j++
        if (j - i === 1) {
            const a = Math.floor(edges[i] / vertices)
            open.push(a, edges[i] - a * vertices)
        }
        i = j
    }
    const rings = groups(vertices)
    for (let e = 0; e < open.length; e += 2) rings.join(open[e], open[e + 1])
    const byRing = new Map()
    for (let e = 0; e < open.length; e += 2) {
        const root = rings.find(open[e])
        if (!byRing.has(root)) byRing.set(root, [])
        byRing.get(root).push(open[e], open[e + 1])
    }
    const borders = new Map()
    for (const ring of byRing.values()) {
        const piece = pieces.find(ring[0])
        if (ring.length > (borders.get(piece)?.length ?? 0)) borders.set(piece, ring)
    }
    const outer = new Set(borders.values())
    return { holes: [...byRing.values()].filter((ring) => !outer.has(ring)), openEdges: open.length / 2 }
}

/** Size (mm), triangles, holes and loose pieces of a mesh: `{ positions, index }`, flat arrays as three keeps them. */
export function measure({ positions: p, index }) {
    const vertices = p.length / 3
    const triangles = index.length / 3
    const min = [Infinity, Infinity, Infinity]
    const max = [-Infinity, -Infinity, -Infinity]
    for (let i = 0; i < p.length; i += 3)
        for (let k = 0; k < 3; k++) {
            if (p[i + k] < min[k]) min[k] = p[i + k]
            if (p[i + k] > max[k]) max[k] = p[i + k]
        }

    // Pieces: groups of connected triangles. Tiny ones (under 1% of the scan) are loose bits the scanner picked up.
    const pieces = piecesOf(index, vertices)
    const { holes, openEdges } = findHoles(index, vertices, pieces)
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
        holes: holes.length,
        pieces: size.size,
        looseBits,
    }
}

/** Which jaw a scan is: the scan type when the lab set one, or the file name scanners give it (UpperJaw.ply, lower_jaw_….stl, …_u.ply). */
export function jawOf(file) {
    const text = `${file.scanType ?? ''} ${file.name ?? ''}`.toLowerCase()
    if (/design|restoration/.test(text)) return null
    // Some scanners only end the name with _u or _l (shell_occlusion_u.ply).
    if (/upper|maxill|[_-]u\.\w+$/.test(text)) return 'upper'
    if (/lower|mandib|[_-]l\.\w+$/.test(text)) return 'lower'
    return null
}
