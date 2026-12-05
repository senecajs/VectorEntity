/* Copyright © 2024 Seneca Project Contributors, MIT License. */

import { describe, test, before, after } from 'node:test'
import assert from 'node:assert/strict'

import Seneca from 'seneca'
import type {} from '@seneca/entity'

import VectorStore from '../src/VectorStore'
import { pgAvailable, pgUrl, setupTable, teardown } from './support/pgsetup'


// End-to-end integration: exercise the ABSTRACTION (the Seneca entity API —
// save$/load$/list$/remove$) against a real pgvector backend. This is the layer
// the task actually asks for: "Tests that exercise the abstraction (the
// Seneca-level interface), not the underlying vendor SDK." The mock-driver suite
// proves the translation logic; this proves the whole stack wires together
// against a live database. Skips cleanly when SENECA_VECTOR_PG_URL is unset.
const describePg = pgAvailable() ? describe : describe.skip


function makeSeneca(url: string, table: string) {
  const seneca: any = Seneca({ legacy: false })
  seneca.options({ system: { exit: () => { /* swallow death watchdog */ } } })
  return seneca
    .test()
    .use('@seneca/entity')
    .use(VectorStore, {
      driver: 'pgvector',
      pg: { url },
      canon: { 'doc/chunk': { vector: { dim: 4 } } },
      table: { exact: table },
    })
}


describePg('VectorStore <-> pgvector (end-to-end via the entity API)', () => {
  const url = pgAvailable() ? pgUrl() : ''
  const table = 'test_e2e_doc_chunk'
  const dim = 4
  const canon = 'doc/chunk'

  // near cluster (apple, banana) + a far doc (car) so KNN ordering is observable.
  const apple = [1, 0, 0, 0]
  const banana = [0.99, 0.01, 0, 0]
  const car = [0, 1, 1, 1]

  let seneca: any

  before(async () => {
    await setupTable({ url, table, dim })
    seneca = makeSeneca(url, table)
    await seneca.ready()
  }, { timeout: 30000 })

  after(async () => {
    if (seneca) await seneca.close()
    await teardown({ url, table })
  }, { timeout: 30000 })


  // ---- save ----

  test('save$ persists a vector + metadata and returns the entity with an id', async () => {
    const saved = await seneca.entity(canon).make$().data$({
      text: 'apple',
      cat: 'fruit',
      vector: apple,
    }).save$()

    assert.notEqual(saved.id, undefined)
    assert.equal(typeof saved.id, 'string')
    assert.equal(saved.text, 'apple')
  })


  test('save$ with a caller-supplied id round-trips through load$', async () => {
    await seneca.entity(canon).make$().data$({
      id: 'banana-1',
      text: 'banana',
      cat: 'fruit',
      vector: banana,
    }).save$()

    await seneca.entity(canon).make$().data$({
      id: 'car-1',
      text: 'car',
      cat: 'vehicle',
      vector: car,
    }).save$()

    const loaded = await seneca.entity(canon).load$('banana-1')
    assert.notEqual(loaded, null)
    assert.equal(loaded.id, 'banana-1')
    assert.equal(loaded.text, 'banana')
    assert.equal(loaded.cat, 'fruit')
    // the embedding is never returned by load$
    assert.equal(loaded.vector, undefined)
  })


  test('save$ rejects a vector whose dim does not match the canon declaration', async () => {
    await assert.rejects(
      seneca.entity(canon).make$().data$({
        text: 'bad',
        vector: [1, 2, 3], // dim 3, canon expects 4
      }).save$(),
      { message: /dim mismatch/ },
    )
  })


  // ---- load ----

  test('load$ of an unknown id returns null', async () => {
    const loaded = await seneca.entity(canon).load$('does-not-exist')
    assert.equal(loaded, null)
  })


  // ---- list: similarity ----

  test('list$ similarity query returns nearest neighbours with a score', async () => {
    const hits = await seneca.entity(canon).list$({
      directive$: { vector$: { k: 3 } },
      vector: apple,
    })

    assert.ok(hits.length >= 3)
    // every hit carries a similarity score on custom$
    hits.forEach((h: any) => {
      assert.equal(typeof h.custom$.score, 'number')
    })

    // apple (identical) ranks ahead of car (orthogonal).
    const pos = (text: string) => hits.findIndex((h: any) => h.text === text)
    assert.ok(pos('apple') >= 0)
    assert.ok(pos('apple') < pos('car'))
    assert.ok(pos('banana') < pos('car'))
  })


  test('list$ similarity query honours k as the result limit', async () => {
    const hits = await seneca.entity(canon).list$({
      directive$: { vector$: { k: 1 } },
      vector: apple,
    })
    assert.equal(hits.length, 1)
    assert.equal(hits[0].text, 'apple')
  })


  test('list$ similarity combined with an equality filter (AND)', async () => {
    const hits = await seneca.entity(canon).list$({
      cat: 'fruit',
      directive$: { vector$: { k: 5 } },
      vector: apple,
    })
    assert.equal(hits.length, 2)
    hits.forEach((h: any) => assert.equal(h.cat, 'fruit'))
  })


  // ---- list: filter-only ----

  test('list$ with an equality filter and no vector returns matches without a score', async () => {
    const hits = await seneca.entity(canon).list$({ cat: 'vehicle' })
    assert.equal(hits.length, 1)
    assert.equal(hits[0].text, 'car')
    assert.equal(hits[0].custom$?.score, undefined)
  })


  // ---- remove ----

  test('remove$ by id deletes the row', async () => {
    await seneca.entity(canon).make$().data$({
      id: 'rm-1',
      text: 'temp',
      vector: [0.5, 0.5, 0.5, 0.5],
    }).save$()
    assert.notEqual(await seneca.entity(canon).load$('rm-1'), null)

    await seneca.entity(canon).remove$('rm-1')
    assert.equal(await seneca.entity(canon).load$('rm-1'), null)
  })
})
