// The scan measuring the batch action and the viewer share, on small made-up meshes.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { findHoles, jawOf, measure } from '../public/meshCheck.js'

/** A flat sheet of n x n squares (1 mm each), without the squares in `missing`, starting at x. */
function sheet(n, missing = [], x = 0) {
    const positions = []
    for (let r = 0; r <= n; r++) for (let c = 0; c <= n; c++) positions.push(x + c, r, 0)
    const index = []
    for (let r = 0; r < n; r++)
        for (let c = 0; c < n; c++) {
            if (missing.some(([mr, mc]) => mr === r && mc === c)) continue
            const a = r * (n + 1) + c
            index.push(a, a + 1, a + n + 1, a + 1, a + n + 2, a + n + 1)
        }
    return { positions, index }
}

function together(a, b) {
    const shift = a.positions.length / 3
    return { positions: [...a.positions, ...b.positions], index: [...a.index, ...b.index.map((v) => v + shift)] }
}

test('a whole sheet has an outer border and no holes', () => {
    const m = measure(sheet(10))
    assert.deepEqual([m.triangles, m.holes, m.openEdges, m.pieces], [200, 0, 40, 1])
    assert.deepEqual(m.sizeMm, [10, 10, 0])
})

test('missing squares inside the sheet are holes', () => {
    assert.equal(measure(sheet(10, [[2, 2], [7, 6]])).holes, 2)
})

test('a missing corner is part of the border, not a hole', () => {
    assert.equal(measure(sheet(10, [[0, 0]])).holes, 0)
})

test('a loose bit next to the scan is a piece, not a hole', () => {
    const m = measure(together(sheet(20, [[5, 5]]), sheet(1, [], 50)))
    assert.deepEqual([m.holes, m.pieces, m.looseBits], [1, 2, 1])
})

test('a hole comes back as the edges around it', () => {
    const { positions, index } = sheet(10, [[4, 4]])
    const { holes } = findHoles(index, positions.length / 3)
    assert.equal(holes.length, 1)
    assert.deepEqual([...new Set(holes[0])].sort((a, b) => a - b), [48, 49, 59, 60])
})

test('the jaw comes from the scan type or the file name', () => {
    assert.equal(jawOf({ name: 'a.ply', scanType: 'Upper' }), 'upper')
    assert.equal(jawOf({ name: 'shell_occlusion_u.ply' }), 'upper')
    assert.equal(jawOf({ name: 'LowerJaw.stl' }), 'lower')
    assert.equal(jawOf({ name: 'upper crown design.stl' }), null)
    assert.equal(jawOf({ name: 'scan.ply' }), null)
})
