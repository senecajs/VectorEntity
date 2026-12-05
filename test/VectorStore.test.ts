/* Copyright © 2024 Seneca Project Contributors, MIT License. */

import { describe, test, before, beforeEach } from 'node:test'
import assert from 'node:assert/strict'

import Seneca from 'seneca'
import type {} from '@seneca/entity'

import VectorStore, { DriverName } from '../src/VectorStore'
import VectorStoreDoc from '../src/VectorStoreDoc'
import { MockDriver } from './support/MockDriver'


function makeSeneca() {
  // system.exit override defends against seneca's death watchdog (which calls
  // process.exit after death_delay on fatal plugin errors).
  const seneca: any = Seneca({ legacy: false })
  seneca.options({ system: { exit: () => { /* swallowed */ } } })
  return seneca.test().use('@seneca/entity')
}


// ---------------------------------------------------------------------------
// Plugin surface — exports, driver registry, option validation, table resolve.
// No backend involved.
// ---------------------------------------------------------------------------

describe('VectorStore plugin surface', () => {

  test('plugin + doc exports defined', () => {
    assert.notEqual(VectorStore, undefined)
    assert.notEqual(VectorStoreDoc, undefined)
  })


  test('driver registry contains opensearch + pgvector', () => {
    const utils = (VectorStore as any)['utils']
    assert.notEqual(utils.drivers, undefined)
    assert.ok(Object.keys(utils.drivers).includes('opensearch'))
    assert.ok(Object.keys(utils.drivers).includes('pgvector'))
  })


  test('DriverName enum entries are all registered', () => {
    assert.equal(DriverName.Opensearch, 'opensearch')
    assert.equal(DriverName.Pgvector, 'pgvector')
    const utils = (VectorStore as any)['utils']
    Object.values(DriverName).forEach((name) => {
      assert.ok(Object.keys(utils.drivers).includes(name))
    })
  })


  test('checkDriverChoice rejects missing driver', () => {
    const utils = (VectorStore as any)['utils']
    assert.throws(() => utils.checkDriverChoice(''), { message: /options\.driver is required/ })
    assert.throws(() => utils.checkDriverChoice(undefined), { message: /options\.driver is required/ })
  })


  test('checkDriverChoice rejects unknown driver', () => {
    const utils = (VectorStore as any)['utils']
    assert.throws(() => utils.checkDriverChoice('weaviate'), { message: /unknown driver 'weaviate'/ })
  })


  test('checkDriverChoice accepts registered drivers', () => {
    const utils = (VectorStore as any)['utils']
    assert.doesNotThrow(() => utils.checkDriverChoice('opensearch'))
    assert.doesNotThrow(() => utils.checkDriverChoice('pgvector'))
  })


  test('utils.resolveTable', { timeout: 22222 }, () => {
    const utils = (VectorStore as any)['utils']
    const resolveTable = utils.resolveTable
    const seneca = makeSeneca()
    const ent0 = seneca.make('foo')
    const ent1 = seneca.make('foo/bar')

    // Same cases as the original utils.resolveIndex test, but reading options.index.
    assert.equal(resolveTable(ent0, { index: {} }), 'foo')
    assert.equal(resolveTable(ent0, { index: { exact: 'qaz' } }), 'qaz')
    assert.equal(resolveTable(ent1, { index: {} }), 'foo_bar')
    assert.equal(resolveTable(ent1, { index: { prefix: 'p0', suffix: 's0' } }), 'p0_foo_bar_s0')
    assert.equal(resolveTable(ent1, {
      index: { map: { '-/foo/bar': 'FOOBAR' }, prefix: 'p0', suffix: 's0' }
    }), 'FOOBAR')

    // options.table (new name) produces the same result as options.index (legacy alias).
    assert.equal(resolveTable(ent1, { table: { exact: 'qaz' } }), 'qaz')
    assert.equal(resolveTable(ent1, { table: { prefix: 'p0', suffix: 's0' } }), 'p0_foo_bar_s0')
    assert.equal(resolveTable(ent1, {
      table: { map: { '-/foo/bar': 'FOOBAR' } }
    }), 'FOOBAR')

    // table.exact wins over index.exact
    assert.equal(resolveTable(ent1, {
      table: { exact: 'TBL' },
      index: { exact: 'IDX' }
    }), 'TBL')
  })

})


// ---------------------------------------------------------------------------
// Translation layer — the plugin's actual job. Verified with a MockDriver:
// we receive Seneca inputs correctly, translate them to Driver calls correctly,
// and map Driver results back into Seneca's entity shape. No real DB.
// ---------------------------------------------------------------------------

describe('VectorStore translation (mock driver)', () => {
  const canon = 'foo/chunk'
  const table = 'mock_table'
  const dim = 4

  before(() => {
    // Register the mock in the plugin's driver registry.
    const utils = (VectorStore as any)['utils']
    utils.drivers.mock = MockDriver
  })

  beforeEach(() => {
    MockDriver.reset()
  })

  async function loadMock(driverName: string = 'mock') {
    const seneca = makeSeneca().use(VectorStore, {
      driver: driverName,
      canon: { [canon]: { vector: { dim } } },
      table: { map: { [`-/${canon}`]: table } },
    })
    await seneca.ready()
    return seneca
  }


  // ---- save ----

  test('save translates entity → upsert(table, id, vector, metadata)', async () => {
    const seneca = await loadMock()
    const mock = MockDriver.last()

    const saved = await seneca.entity(canon).make$().data$({
      text: 'hello',
      rank: 5,
      vector: [0.1, 0.2, 0.3, 0.4],
    }).save$()

    const call = mock.lastCall('upsert')
    assert.notEqual(call, undefined)
    const [t, id, vector, metadata] = call!.args

    // Correct table resolution.
    assert.equal(t, table)
    // No id provided by caller → passes undefined through (driver/seneca decides).
    assert.equal(id, undefined)
    // Vector forwarded verbatim.
    assert.deepEqual(vector, [0.1, 0.2, 0.3, 0.4])
    // Metadata carries scalar fields but NOT id or vector.
    assert.equal(metadata.text, 'hello')
    assert.equal(metadata.rank, 5)
    assert.equal(metadata.vector, undefined)
    assert.equal(metadata.id, undefined)

    // Response id comes from the driver result.
    assert.equal(saved.id, 'mock-generated-id')

    await seneca.close()
  })


  test('save forwards a caller-provided id to upsert', async () => {
    const seneca = await loadMock()
    const mock = MockDriver.last()

    await seneca.entity(canon).make$().data$({
      id: 'given-id',
      text: 't',
      vector: [1, 2, 3, 4],
    }).save$()

    const [, id] = mock.lastCall('upsert')!.args
    assert.equal(id, 'given-id')

    await seneca.close()
  })


  test('save rejects on per-canon dim mismatch without calling the driver', async () => {
    const seneca = await loadMock()
    const mock = MockDriver.last()

    await assert.rejects(
      seneca.entity(canon).make$().data$({
        text: 't',
        vector: [1, 2, 3], // dim 3, canon expects 4
      }).save$(),
      { message: /dim mismatch/ },
    )

    assert.equal(mock.callsOf('upsert').length, 0)

    await seneca.close()
  })


  test('save forwards undefined vector (the driver decides whether to reject)', async () => {
    const seneca = await loadMock()
    const mock = MockDriver.last()

    await seneca.entity(canon).make$().data$({ text: 'no-vec' }).save$()

    const [, , vector] = mock.lastCall('upsert')!.args
    assert.equal(vector, undefined)

    await seneca.close()
  })


  // ---- load ----

  test('load translates id → get(table, id) and maps metadata back', async () => {
    const seneca = await loadMock()
    const mock = MockDriver.last()
    mock.getResult = { id: 'row-1', metadata: { text: 'hi', n: 2 } }

    const loaded = await seneca.entity(canon).load$('row-1')

    const call = mock.lastCall('get')
    assert.deepEqual(call!.args, [table, 'row-1'])
    assert.equal(loaded.id, 'row-1')
    assert.equal(loaded.text, 'hi')
    assert.equal(loaded.n, 2)

    await seneca.close()
  })


  test('load returns null when the driver finds nothing', async () => {
    const seneca = await loadMock()
    const mock = MockDriver.last()
    mock.getResult = null

    const loaded = await seneca.entity(canon).load$('missing')
    assert.equal(loaded, null)

    await seneca.close()
  })


  test('load without an id does not call the driver', async () => {
    const seneca = await loadMock()
    const mock = MockDriver.last()

    await seneca.entity(canon).load$({ text: 'no-id-here' })
    assert.equal(mock.callsOf('get').length, 0)

    await seneca.close()
  })


  // ---- list: KNN ----

  test('list with vector$ {k} → query with vector + k, maps custom$.score', async () => {
    const seneca = await loadMock()
    const mock = MockDriver.last()
    mock.queryResult = [
      { id: 'a', metadata: { text: 'A' }, score: 0.9 },
      { id: 'b', metadata: { text: 'B' }, score: 0.8 },
    ]

    const list = await seneca.entity(canon).list$({
      directive$: { vector$: { k: 2 } },
      vector: [0.1, 0.2, 0.3, 0.4],
    })

    const [t, opts] = mock.lastCall('query')!.args
    assert.equal(t, table)
    assert.deepEqual(opts.vector, [0.1, 0.2, 0.3, 0.4])
    assert.equal(opts.k, 2)

    assert.equal(list.length, 2)
    assert.equal(list[0].id, 'a')
    assert.equal(list[0].text, 'A')
    assert.equal(list[0].custom$.score, 0.9)
    assert.equal(list[1].custom$.score, 0.8)

    await seneca.close()
  })


  test('list with vector$ boolean → k defaults to cmd.list.size (11)', async () => {
    const seneca = await loadMock()
    const mock = MockDriver.last()

    await seneca.entity(canon).list$({
      directive$: { vector$: true },
      vector: [0.1, 0.2, 0.3, 0.4],
    })

    const [, opts] = mock.lastCall('query')!.args
    assert.deepEqual(opts.vector, [0.1, 0.2, 0.3, 0.4])
    assert.equal(opts.k, 11)

    await seneca.close()
  })


  // ---- list: filters ----

  test('list with equality fields → query with filters, no score on results', async () => {
    const seneca = await loadMock()
    const mock = MockDriver.last()
    mock.queryResult = [{ id: 'c', metadata: { code: 'x', text: 'C' } }] // no score

    const list = await seneca.entity(canon).list$({ code: 'x' })

    const [, opts] = mock.lastCall('query')!.args
    assert.deepEqual(opts.filters, { code: 'x' })
    assert.equal(opts.vector, undefined)

    assert.equal(list.length, 1)
    assert.equal(list[0].code, 'x')
    // No score set: custom$ stays the entity's built-in (a function), never our {score}.
    assert.equal(list[0].custom$?.score, undefined)

    await seneca.close()
  })


  test('list partitions filters: skips "vector" and $-suffixed keys', async () => {
    const seneca = await loadMock()
    const mock = MockDriver.last()

    await seneca.entity(canon).list$({
      code: 'x',
      kind: 'y',
      vector: [0.1, 0.2, 0.3, 0.4],
      directive$: { vector$: true },
    })

    const [, opts] = mock.lastCall('query')!.args
    assert.deepEqual(opts.filters, { code: 'x', kind: 'y' })
    assert.deepEqual(opts.vector, [0.1, 0.2, 0.3, 0.4])
    // 'vector' and 'directive$' must not leak into filters.
    assert.equal(opts.filters.vector, undefined)
    assert.equal(opts.filters.directive$, undefined)

    await seneca.close()
  })


  test('empty query → query called with neither vector nor filters → []', async () => {
    const seneca = await loadMock()
    const mock = MockDriver.last()
    mock.queryResult = []

    const list = await seneca.entity(canon).list$()

    const [, opts] = mock.lastCall('query')!.args
    assert.equal(opts.vector, undefined)
    assert.equal(opts.filters, undefined)
    assert.deepEqual(list, [])

    await seneca.close()
  })


  // ---- remove ----

  test('remove translates id → driver.remove(table, id)', async () => {
    const seneca = await loadMock()
    const mock = MockDriver.last()

    await seneca.entity(canon).remove$('rm-1')

    const call = mock.lastCall('remove')
    assert.deepEqual(call!.args, [table, 'rm-1'])

    await seneca.close()
  })


  test('remove with all$ translates to driver.removeQuery(table, {filters})', async () => {
    const seneca = await loadMock()
    const mock = MockDriver.last()

    await seneca.entity(canon).remove$({ all$: true, code: 'x' })

    const call = mock.lastCall('removeQuery')
    assert.notEqual(call, undefined)
    const [t, opts] = call!.args
    assert.equal(t, table)
    assert.deepEqual(opts.filters, { code: 'x' })

    await seneca.close()
  })

})
