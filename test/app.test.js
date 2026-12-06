'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { TaskStore } = require('../src/store');
const { createServer } = require('../src/server');

async function withServer(fn, store = new TaskStore()) {
  const server = createServer(store);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, url, body) => {
    const res = await fetch(base + url, {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
      body: body !== undefined ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* not json */ }
    return { status: res.status, json, text, headers: res.headers };
  };
  try {
    await fn(call, store);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('GET /health returns ok', async () => {
  await withServer(async (call) => {
    const r = await call('GET', '/health');
    assert.equal(r.status, 200);
    assert.equal(r.json.status, 'ok');
  });
});

test('serves the UI with security headers', async () => {
  await withServer(async (call) => {
    const r = await call('GET', '/');
    assert.equal(r.status, 200);
    assert.match(r.text, /FocusBoard/);
    assert.match(r.headers.get('content-security-policy'), /default-src 'self'/);
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  });
});

test('blocks path traversal', async () => {
  await withServer(async (call) => {
    const r = await call('GET', '/..%2f..%2fetc/passwd');
    assert.equal(r.status, 404);
    const r2 = await call('GET', '/%2e%2e/package.json');
    assert.equal(r2.status, 404);
  });
});

test('create, read, update, delete a task', async () => {
  await withServer(async (call) => {
    const created = await call('POST', '/api/tasks', {
      title: '  Deploy to ECS  ',
      priority: 'high',
      due: '2030-01-31',
      tags: ['AWS', 'aws', ' ecs '],
    });
    assert.equal(created.status, 201);
    assert.equal(created.json.title, 'Deploy to ECS');
    assert.deepEqual(created.json.tags, ['aws', 'ecs']);
    assert.equal(created.json.done, false);

    const id = created.json.id;
    const got = await call('GET', `/api/tasks/${id}`);
    assert.equal(got.json.title, 'Deploy to ECS');

    const updated = await call('PATCH', `/api/tasks/${id}`, { done: true });
    assert.equal(updated.json.done, true);
    assert.ok(updated.json.completedAt);

    const undone = await call('PATCH', `/api/tasks/${id}`, { done: false });
    assert.equal(undone.json.completedAt, null);

    const del = await call('DELETE', `/api/tasks/${id}`);
    assert.equal(del.status, 200);
    assert.equal((await call('GET', `/api/tasks/${id}`)).status, 404);
    assert.equal((await call('DELETE', `/api/tasks/${id}`)).status, 404);
  });
});

test('validates input', async () => {
  await withServer(async (call) => {
    assert.equal((await call('POST', '/api/tasks', {})).status, 400);
    assert.equal((await call('POST', '/api/tasks', { title: '   ' })).status, 400);
    assert.equal((await call('POST', '/api/tasks', { title: 'x'.repeat(141) })).status, 400);
    assert.equal((await call('POST', '/api/tasks', { title: 'ok', priority: 'urgent' })).status, 400);
    assert.equal((await call('POST', '/api/tasks', { title: 'ok', due: '2030-02-31' })).status, 400);
    assert.equal((await call('POST', '/api/tasks', { title: 'ok', due: 'tomorrow' })).status, 400);
    assert.equal((await call('POST', '/api/tasks', { title: 'ok', tags: 'a' })).status, 400);
    assert.equal(
      (await call('POST', '/api/tasks', { title: 'ok', tags: ['a', 'b', 'c', 'd', 'e', 'f'] })).status,
      400
    );
    assert.equal((await call('POST', '/api/tasks', '{not json')).status, 400);
    assert.equal((await call('POST', '/api/tasks', [])).status, 400);
    assert.equal((await call('PATCH', '/api/tasks/1', { done: 'yes' })).status, 404); // no such task
  });
});

test('rejects oversized bodies', async () => {
  await withServer(async (call) => {
    const r = await call('POST', '/api/tasks', JSON.stringify({ title: 'a', pad: 'x'.repeat(20000) })).catch(
      (e) => ({ status: 'closed', error: e })
    );
    assert.ok(r.status === 413 || r.status === 'closed');
  });
});

test('filters, searches and sorts', async () => {
  await withServer(async (call) => {
    await call('POST', '/api/tasks', { title: 'Write docs', priority: 'low', tags: ['docs'] });
    await call('POST', '/api/tasks', { title: 'Fix prod bug', priority: 'high', due: '2030-05-01' });
    const third = await call('POST', '/api/tasks', { title: 'Plan sprint', priority: 'medium' });
    await call('PATCH', `/api/tasks/${third.json.id}`, { done: true });

    const all = (await call('GET', '/api/tasks')).json.tasks.map((t) => t.title);
    assert.deepEqual(all, ['Fix prod bug', 'Write docs', 'Plan sprint']); // high first, done last

    const active = (await call('GET', '/api/tasks?status=active')).json.tasks;
    assert.equal(active.length, 2);
    const done = (await call('GET', '/api/tasks?status=done')).json.tasks;
    assert.equal(done.length, 1);
    const high = (await call('GET', '/api/tasks?priority=high')).json.tasks;
    assert.equal(high.length, 1);
    const search = (await call('GET', '/api/tasks?q=DOCS')).json.tasks;
    assert.equal(search.length, 1);
    const tagged = (await call('GET', '/api/tasks?tag=docs')).json.tasks;
    assert.equal(tagged.length, 1);
  });
});

test('stats and clearing completed tasks', async () => {
  await withServer(async (call) => {
    await call('POST', '/api/tasks', { title: 'Old thing', due: '2000-01-01' });
    const b = await call('POST', '/api/tasks', { title: 'Done thing' });
    await call('PATCH', `/api/tasks/${b.json.id}`, { done: true });

    const s = (await call('GET', '/api/stats')).json;
    assert.equal(s.total, 2);
    assert.equal(s.done, 1);
    assert.equal(s.active, 1);
    assert.equal(s.overdue, 1);
    assert.equal(s.completionRate, 50);

    const cleared = await call('DELETE', '/api/tasks?completed=true');
    assert.equal(cleared.json.removed, 1);
    assert.equal((await call('GET', '/api/stats')).json.total, 1);
  });
});

test('unknown API route returns 404 JSON', async () => {
  await withServer(async (call) => {
    const r = await call('GET', '/api/nope');
    assert.equal(r.status, 404);
    assert.equal(r.json.error, 'Not found');
  });
});

test('persists tasks to a file when DATA_FILE is set', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'focusboard-'));
  const file = path.join(dir, 'data.json');
  const a = new TaskStore({ file });
  a.create({ title: 'Survive a restart' });
  const b = new TaskStore({ file });
  assert.equal(b.list().length, 1);
  assert.equal(b.create({ title: 'Second' }).id, 2);
  fs.rmSync(dir, { recursive: true, force: true });
});
