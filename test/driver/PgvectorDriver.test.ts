/* Copyright © 2024 Seneca Project Contributors, MIT License. */

import { describe, test, before, after } from 'node:test'
import assert from 'node:assert/strict'

import { Client } from 'pg'

import { PgvectorDriver } from '../../src/driver/PgvectorDriver'
import { pgAvailable, pgUrl, setupTable, teardown } from '../support/pgsetup'


// Driver-level integration tests: exercise the SQL / pgvector behaviour directly,
// WITHOUT Seneca in the loop. This is where "we use the driver's API correctly and
// produce the right shapes" is verified. Skips cleanly when SENECA_VECTOR_PG_URL unset.
const describePg = pgAvailable() ? describe : describe.skip


describePg('PgvectorDriver (direct, against pgvector)', () => {
  const url = pgAvailable() ? pgUrl() : ''
  const table = 'test_driver_query'
  const dim = 4

  // near cluster (a,b) + a far doc (c) so KNN ordering / filtering is observable.
  const near = [1, 0, 0, 0]
  const near2 = [0.99, 0.01, 0, 0]
  const far = [0, 1, 1, 1]

  let driver: PgvectorDriver

  before(async () => {
    await setupTable({ url, table, dim })
    driver = new PgvectorDriver({ pg: { url } })
    await driver.connect()

    await driver.upsert(table, 'a', near, { code: 'a', category: 'x' })
    await driver.upsert(table, 'b', near2, { code: 'b', category: 'x' })
    await driver.upsert(table, 'c', far, { code: 'a', category: 'y' })
  }, { timeout: 30000 })

  after(async () => {
    if (driver) await driver.close()
    await teardown({ url, table })
  }, { timeout: 30000 })


  // ---- upsert / get ----

  test('upsert + get round-trips metadata (without the embedding)', async () => {
    await driver.upsert(table, 'rt', [0.5, 0.5, 0.5, 0.5], { code: 'z', n: 7 })
    const row = await driver.get(table, 'rt')
    assert.notEqual(row, null)
    assert.equal(row!.id, 'rt')
    assert.equal(row!.metadata.code, 'z')
    assert.equal(row!.metadata.n, 7)
    // get never selects the embedding column
    assert.equal((row!.metadata as any).embedding, undefined)
  })


  test('upsert generates an id when none given', async () => {
    const res = await driver.upsert(table, undefined, [0.1, 0.1, 0.1, 0.1], { code: 'gen' })
    assert.equal(typeof res.id, 'string')
    assert.ok(res.id.length > 0)
    const row = await driver.get(table, res.id)
    assert.equal(row!.metadata.code, 'gen')
  })


  test('upsert on conflict updates embedding + metadata', async () => {
    await driver.upsert(table, 'dup', [1, 0, 0, 0], { v: 1 })
    await driver.upsert(table, 'dup', [0, 1, 0, 0], { v: 2 })
    const row = await driver.get(table, 'dup')
    assert.equal(row!.metadata.v, 2)
  })


  test('get of an unknown id returns null', async () => {
    const row = await driver.get(table, 'nope')
    assert.equal(row, null)
  })


  test('vector is stored as a pgvector literal, not a Postgres array', async () => {
    await driver.upsert(table, 'enc', [0.11, 0.22, 0.33, 0.44], {})
    const client = new Client({ connectionString: url })
    await client.connect()
    try {
      const res = await client.query(
        `SELECT embedding::text AS emb_text FROM ${table} WHERE id = $1`,
        ['enc'],
      )
      const embText: string = res.rows[0].emb_text
      assert.match(embText, /^\[/)
      assert.match(embText, /\]$/)
      const parsed = JSON.parse(embText) as number[]
      assert.equal(parsed.length, 4)
      // jest toBeCloseTo(x, 4): |actual - x| < 10 ** -4 / 2
      assert.ok(Math.abs(parsed[0] - 0.11) < 10 ** -4 / 2)
      assert.ok(Math.abs(parsed[3] - 0.44) < 10 ** -4 / 2)
    } finally {
      await client.end()
    }
  })


  // ---- query: KNN ----

  test('KNN query orders by cosine similarity and scores in [0,1]', async () => {
    // Full scan (k large enough to include every seeded row, regardless of how many
    // other tests have inserted into the shared table).
    const rows = await driver.query(table, { vector: near, k: 100 })
    assert.ok(rows.length >= 3)

    rows.forEach((r) => {
      assert.equal(typeof r.score, 'number')
      assert.ok(r.score! >= -0.0001)
      assert.ok(r.score! <= 1.0001)
    })

    // Scores are descending (best match first). HNSW is an approximate index and
    // float rounding can reorder near-ties by a hair, so allow a small epsilon.
    const EPS = 1e-6
    for (let i = 1; i < rows.length; i++) {
      assert.ok(rows[i - 1].score! >= rows[i].score! - EPS)
    }

    // 'a' (identical to the query) and 'b' (near) rank ahead of 'c' (orthogonal).
    const pos = (id: string) => rows.findIndex((r) => r.id === id)
    assert.ok(pos('a') >= 0)
    assert.ok(pos('a') < pos('c'))
    assert.ok(pos('b') < pos('c'))
  })


  test('KNN with identical vector yields top score ~1.0', async () => {
    const rows = await driver.query(table, { vector: near, k: 1 })
    assert.equal(rows.length, 1)
    assert.equal(rows[0].id, 'a')
    assert.ok(rows[0].score! > 0.99)
  })


  test('KNN respects k as the limit', async () => {
    const rows = await driver.query(table, { vector: near, k: 2 })
    assert.equal(rows.length, 2)
  })


  test('KNN + equality filter returns only the matching subset, ordered', async () => {
    const rows = await driver.query(table, { vector: near, k: 5, filters: { category: 'x' } })
    assert.equal(rows.length, 2)
    rows.forEach((r) => assert.ok(['a', 'b'].includes(r.id)))
    assert.ok(rows[0].score! >= rows[1].score!)
  })


  // ---- query: filter-only ----

  test('filter-only query returns matches without a score', async () => {
    const rows = await driver.query(table, { filters: { category: 'y' } })
    assert.equal(rows.length, 1)
    assert.equal(rows[0].id, 'c')
    assert.equal(rows[0].score, undefined)
  })


  test('filter-only query honours the limit', async () => {
    const rows = await driver.query(table, { filters: { category: 'x' }, limit: 1 })
    assert.equal(rows.length, 1)
  })


  test('query with neither vector nor filters returns []', async () => {
    const rows = await driver.query(table, {})
    assert.deepEqual(rows, [])
  })


  // ---- remove / removeQuery ----

  test('remove deletes a row by id', async () => {
    await driver.upsert(table, 'del-me', [0.2, 0.2, 0.2, 0.2], { code: 'del' })
    assert.notEqual(await driver.get(table, 'del-me'), null)

    await driver.remove(table, 'del-me')
    assert.equal(await driver.get(table, 'del-me'), null)
  })


  test('remove of an unknown id is a no-op (no throw)', async () => {
    assert.equal(await driver.remove(table, 'never-existed'), undefined)
  })


  test('removeQuery deletes the matching subset by filter', async () => {
    await driver.upsert(table, 'z1', [0.3, 0.3, 0.3, 0.3], { category: 'zdel' })
    await driver.upsert(table, 'z2', [0.4, 0.4, 0.4, 0.4], { category: 'zdel' })
    assert.equal((await driver.query(table, { filters: { category: 'zdel' } })).length, 2)

    await driver.removeQuery(table, { filters: { category: 'zdel' } })

    assert.equal((await driver.query(table, { filters: { category: 'zdel' } })).length, 0)
    // unrelated rows survive
    assert.notEqual(await driver.get(table, 'a'), null)
  })


  // ---- guards / validation ----

  test('upsert rejects a missing vector', async () => {
    await assert.rejects(
      driver.upsert(table, 'x', undefined as any, {}),
      { message: /vector is required/ },
    )
  })


  test('upsert rejects a non-finite vector', async () => {
    await assert.rejects(
      driver.upsert(table, 'x', [1, 2, NaN, 4], {}),
      { message: /finite number/ },
    )
  })


  test('query rejects an oversized k', async () => {
    await assert.rejects(
      driver.query(table, { vector: near, k: 5000 }),
      { message: /exceeds max/ },
    )
  })


  test('a malicious table name is rejected (identifier guard)', async () => {
    await assert.rejects(
      driver.get('test; DROP TABLE users; --', 'id'),
      { message: /invalid table/ },
    )
  })


  test('a malicious filter key is rejected (identifier guard)', async () => {
    await assert.rejects(
      driver.query(table, { filters: { "x'; DROP TABLE y; --": 'v' } }),
      { message: /invalid filter key/ },
    )
  })
})
