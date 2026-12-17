// The records the app's events are about: the design task (Margin approved) and the customer (Scan problem).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { customerIdOf, designTaskOf, problemText } from '../src/records.js'

const task = (id, title, extra = {}) => ({ id, title, isOpen: true, taskTemplate: { name: title }, ...extra })

test('the first open task that says design', () => {
    const tasks = [task('t1', 'Model'), task('t2', 'CAD Design'), task('t3', 'Crown design')]
    assert.deepEqual(designTaskOf(tasks), { id: 't2', name: 'CAD Design' })
})

test('a finished design task is skipped', () => {
    assert.deepEqual(designTaskOf([task('t1', 'Design', { isOpen: false }), task('t2', 'Design review')]), { id: 't2', name: 'Design review' })
})

test("the task template's name counts when the task has its own title", () => {
    assert.deepEqual(designTaskOf([task('t1', 'Step 3', { taskTemplate: { name: 'Design' } })]), { id: 't1', name: 'Design' })
})

test('words that only contain design are not a design task', () => {
    assert.equal(designTaskOf([task('t1', 'Redesigned model')]), null)
})

test('no tasks, or not a list', () => {
    assert.equal(designTaskOf([]), null)
    assert.equal(designTaskOf(null), null)
    assert.equal(designTaskOf({ message: 'not found' }), null)
})

test("a case's customer", () => {
    assert.equal(customerIdOf({ customerId: 'c1' }), 'c1')
    assert.equal(customerIdOf({ customer: { id: 'c2' } }), 'c2')
    assert.equal(customerIdOf({}), null)
    assert.equal(customerIdOf(null), null)
})

test('the problem text is one sentence of at most 500 characters', () => {
    assert.equal(problemText(['no lower scan', '7 holes in the upper scan']), 'No lower scan, 7 holes in the upper scan')
    assert.equal(problemText(Array.from({ length: 100 }, (_, i) => `${i} holes in scan ${i}`)).length, 500)
    assert.equal(problemText(['an empty file', 'an empty file', 'no lower scan']), 'An empty file, no lower scan')
    assert.equal(problemText([]), '')
})
