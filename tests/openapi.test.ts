import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { v1Operations } from '../workers/admin/src/api-v1';

const spec = JSON.parse(readFileSync(resolve(process.env.PRODUCT_ROOT ?? 'product', 'docs/openapi/openapi.json'), 'utf8')) as {
  paths: Record<string, Record<string, { operationId?: string; summary?: string; responses?: Record<string, unknown> }>>;
  components: Record<string, Record<string, unknown>>;
};

test('the OpenAPI document describes exactly the routes the worker serves', () => {
  const documented = Object.entries(spec.paths)
    .flatMap(([path, ops]) => Object.keys(ops).map((method) => `${method.toUpperCase()} ${path.replace(/\{[^}]+\}/g, '{}')}`))
    .sort();
  const served = v1Operations().map((o) => `${o.method} ${o.pattern}`).sort();
  assert.deepEqual(documented, served);
});

test('every operation has a unique operationId, a summary and responses, and all references resolve', () => {
  const ids = new Set<string>();
  for (const [path, ops] of Object.entries(spec.paths)) {
    for (const [method, op] of Object.entries(ops)) {
      assert.ok(op.operationId && !ids.has(op.operationId), `${method} ${path} operationId`);
      ids.add(op.operationId!);
      assert.ok(op.summary && op.responses, `${method} ${path} summary/responses`);
    }
  }
  const text = JSON.stringify(spec);
  for (const [, section, name] of text.matchAll(/"#\/components\/(\w+)\/([\w-]+)"/g).map((m) => [m[0], m[1]!, m[2]!])) {
    assert.ok(spec.components[section!]?.[name!], `${section}/${name} exists`);
  }
});
