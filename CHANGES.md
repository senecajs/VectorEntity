# Changes

## 0.1.0 2026-11-21

First release of `@seneca/vector-store`.

* Seneca 4: the peer dependencies are `seneca` `^4.0.0` and `@seneca/entity` `^29.0.0`. Seneca 3 and `seneca-entity` are not supported.
* Node.js 24 or later (`engines.node` `>=24`).
* The option defaults are built with the validator that Seneca provides (`valid`), not with `gubu` (B1).
* No `seneca-promisify` or `@seneca/entity-util` peer: Seneca 4 has the promise API built in, and the plugin does not use the entity utilities.
* Drivers: `pgvector` (tested against `pgvector/pgvector:pg16`) and `opensearch` (AWS OpenSearch Serverless, service `aoss`). The OpenSearch tests ran against a local OpenSearch 3.10 node with the k-NN plugin, not against AWS OpenSearch Serverless.
* Tests run on the Node.js test runner (`node:test`) with `node:assert/strict` instead of jest 29. They stay in TypeScript: `npm test` compiles them with `src/` into `dist-test/` (`tsc -p test`, ignored by git) and runs every test file under `dist-test/test/`, including `driver/`, with a coverage report of `src/` and no threshold. It also writes `coverage/lcov.info`, as jest did, for the Coveralls step of the build workflow. The 55 tests are the same, and keep their timeouts. The pgvector and OpenSearch suites still skip without `SENECA_VECTOR_PG_URL` and `SENECA_OPENSEARCH_TEST_NODE`; `node:test` reports each as one skipped suite, where jest listed their 32 tests as skipped. The check that a list with no query is empty was a jest `expect` with no matcher, and now asserts. jest, `@types/jest`, esbuild, esbuild-jest, `jest.config.js` and the `test-watch` script are removed. The repository has an `.nvmrc` that selects Node.js 24.
