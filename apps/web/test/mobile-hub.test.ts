import 'fake-indexeddb/auto';
import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { DevTodoDatabase, type V2SyncTransport, type PushResult } from '@devtodo/sync-client';
import { buildServer } from '../../api/src/server.js';
import { MemoryStore } from '../../api/src/store.js';
import { createSyncEngine, quickCaptureV2, requestV2, setAccessToken } from '../src/api.js';
import type { TreeItemDto } from '@devtodo/contracts';
import { cacheResponse, deactivateLocalCache } from '../src/local.js';

// Exercise the actual /api handlers and transport without listening on a port.
type PushExchange = { body: Parameters<V2SyncTransport['push']>[0]; receipt: PushResult };
async function withMobileHub(
  run: (fixture: {
    db: DevTodoDatabase;
    calls: string[];
    network: { onLine: boolean };
    pushes: PushExchange[];
    app: Awaited<ReturnType<typeof buildServer>>['app'];
    headers: { authorization: string };
  }) => Promise<void>,
) {
  const pushes: PushExchange[] = [];
  const token = randomUUID();
  const origin = 'https://mobile.test';
  const { app } = await buildServer({
    store: new MemoryStore(),
    config: {
      nodeEnv: 'test',
      webRoot: '/missing-test-web-root',
      bootstrapToken: token,
      accessTokenSecret: randomUUID(),
      refreshTokenPepper: randomUUID(),
      appOrigin: origin,
      appVersion: '2.1.0',
    },
  });
  let db: DevTodoDatabase | undefined;
  const network = { onLine: true };
  const calls: string[] = [];
  try {
    const user = { username: 'phone-fixture', password: randomUUID() };
    const bootstrap = await app.inject({
      method: 'POST',
      url: '/api/v1/bootstrap',
      payload: { token, ...user },
    });
    expect(bootstrap.statusCode).toBe(201);
    const login = await app.inject({ method: 'POST', url: '/api/v1/auth/login', payload: user });
    expect(login.statusCode).toBe(200);
    const session = login.json();
    vi.stubGlobal('location', { origin, protocol: 'https:' });
    vi.stubGlobal('navigator', network);
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      const parsed = new URL(url);
      expect(parsed.origin).toBe(origin);
      if (!network.onLine) throw new TypeError('offline');
      calls.push(parsed.pathname);
      const reply = await app.inject({
        method: (init.method ?? 'GET') as 'POST' | 'GET',
        url: parsed.pathname + parsed.search,
        headers: { 'sec-fetch-mode': 'cors', ...Object.fromEntries(new Headers(init.headers)) },
        ...(typeof init.body === 'string' ? { payload: init.body } : {}),
      });
      if (parsed.pathname === '/api/v2/sync/push')
        pushes.push({ body: JSON.parse(String(init.body)), receipt: reply.json() });
      return new Response(reply.body, {
        status: reply.statusCode,
        headers: { 'content-type': 'application/json' },
      });
    });
    db = new DevTodoDatabase(origin, session.user.id);
    setAccessToken(session.accessToken, session.hubId);
    await run({
      db,
      calls,
      network,
      app,
      pushes,
      headers: { authorization: 'Bearer ' + session.accessToken },
    });
  } finally {
    setAccessToken(null);
    if (db) {
      deactivateLocalCache(db);
      await db.delete();
    }
    vi.unstubAllGlobals();
    await app.close();
  }
}

it('reopens offline captures from IndexedDB, then catches up and uploads through Fastify', async () => {
  await withMobileHub(async ({ db, calls, network, app, headers }) => {
    await createSyncEngine(db).sync();
    expect(calls).toContain('/api/v2/sync/bootstrap');
    network.onLine = false;
    const localDate = '2026-12-19';
    const title = 'offline capture';
    const { task } = await quickCaptureV2({ parentFolderId: null, title, localDate });
    deactivateLocalCache(db);
    db.close();
    await db.open();
    const engine = createSyncEngine(db);
    const path = '/today?localDate=' + localDate;
    expect(await requestV2(path)).toMatchObject({ items: [{ task: { id: task.id, title } }] });
    network.onLine = true;
    calls.length = 0;
    await engine.sync();
    expect(calls).toContain('/api/v2/sync/push');
    expect(calls.indexOf('/api/v2/sync/pull')).toBeGreaterThan(-1);
    expect(calls.indexOf('/api/v2/sync/pull')).toBeLessThan(calls.indexOf('/api/v2/sync/push'));
    const today = await app.inject({
      method: 'GET',
      url: '/api/v2' + path,
      headers,
    });
    expect(today.statusCode).toBe(200);
    expect(today.json()).toMatchObject({ items: [{ task: { id: task.id, title } }] });
    expect(await db.outbox.count()).toBe(0);
    // A restored database returning an earlier head must never accept local mutations.
    network.onLine = false;
    await quickCaptureV2({ parentFolderId: null, title: 'preserve on rollback' });
    await db.syncMeta.put({ key: 'v2:cursor', value: '9999999' });
    calls.length = 0;
    network.onLine = true;
    await expect(engine.sync()).rejects.toMatchObject({ details: { reason: 'cursor_ahead' } });
    expect(calls).not.toContain('/api/v2/sync/push');
    expect(calls).not.toContain('/api/v2/sync/bootstrap');
    expect(await db.outbox.count()).toBe(1);
    await expect(
      quickCaptureV2({ parentFolderId: null, title: 'not on restored hub' }),
    ).rejects.toMatchObject({ code: 'SYNC_CURSOR_EXPIRED' });
    expect(calls).not.toContain('/api/v2/tasks');
  });
});

it('replays a legacy folder status and a real task status together without reviving a deleted folder', async () => {
  await withMobileHub(async ({ db, app, headers, network, pushes }) => {
    const write = async (
      method: 'POST' | 'DELETE',
      path: string,
      payload: Record<string, unknown>,
    ) => {
      const response = await app.inject({
        method,
        url: '/api/v2' + path,
        headers: { ...headers, 'x-client-id': randomUUID(), 'idempotency-key': randomUUID() },
        payload,
      });
      expect(response.statusCode).toBeGreaterThanOrEqual(200);
      expect(response.statusCode).toBeLessThan(300);
      return response.json();
    };
    const get = async (path: string) => {
      const response = await app.inject({ url: '/api/v2' + path, headers });
      expect(response.statusCode).toBe(200);
      return response.json();
    };
    const folderId = randomUUID();
    const taskId = randomUUID();
    await write('POST', '/folders', { id: folderId, title: 'old directory' });
    await write('POST', '/tasks', { id: taskId, parentFolderId: null, title: 'ordinary task' });
    const engine = createSyncEngine(db);
    await engine.sync();
    const folder = await get('/folders/' + folderId);
    const before = (await get('/sync/status')).cursor;
    const clientId = randomUUID();
    const occurredAt = new Date().toISOString();
    const folderMutation = randomUUID();
    const taskMutation = randomUUID();
    const common = { clientId, occurredAt, attempts: 0, nextAttemptAt: 0, baseVersion: 1 };
    // Old builds persisted both an intent and a complete optimistic row.
    const projected = {
      ...folder,
      status: 'DONE',
      completedAt: occurredAt,
      pendingSync: true,
      version: 2,
    };
    const queue = [
      {
        ...common,
        command: 'folder.update',
        entityId: folderId,
        mutationId: folderMutation,
        payload: { status: 'DONE' },
        beforeImage: { rows: [{ table: 'folders' as const, id: folderId, value: folder }] },
        afterImage: { rows: [{ table: 'folders' as const, id: folderId, value: projected }] },
      },
      {
        ...common,
        command: 'task.update',
        entityId: taskId,
        mutationId: taskMutation,
        payload: { status: 'DONE' },
      },
    ];
    network.onLine = false;
    await db.folders.put(projected);
    await db.outbox.bulkAdd(structuredClone(queue));
    expect(await db.outbox.count()).toBe(2);
    network.onLine = true;
    await engine.sync();
    expect(pushes).toHaveLength(1);
    expect(pushes[0]!.body).toMatchObject({
      clientId,
      mutations: [
        { mutationId: folderMutation, command: 'folder.update', payload: { status: 'DONE' } },
        { mutationId: taskMutation, command: 'task.update', payload: { status: 'DONE' } },
      ],
    });
    expect(pushes[0]!.receipt.results).toMatchObject([
      { mutationId: folderMutation, status: 'applied', replayed: false },
      { mutationId: taskMutation, status: 'applied', replayed: false },
    ]);
    expect(await db.outbox.count()).toBe(0);
    expect(await get('/folders/' + folderId)).toEqual(folder);
    expect(await db.folders.get(folderId)).toMatchObject({
      title: folder.title,
      version: folder.version,
    });
    expect(await db.folders.get(folderId)).not.toHaveProperty('status');
    expect(await db.folders.get(folderId)).not.toHaveProperty('completedAt');
    const feed = await get('/sync/pull?cursor=' + before + '&limit=100');
    expect(feed.changes).toMatchObject([
      { entityType: 'task', entityId: taskId, snapshot: { status: 'DONE', version: 2 } },
    ]);
    expect((await get('/tasks/' + taskId)).task).toMatchObject({ status: 'DONE', version: 2 });
    expect(await db.tasks.get(taskId)).toMatchObject({ status: 'DONE', version: 2 });

    // Restore the same old queue after another client deletes the folder. The
    // checkpoint now has no live folder and the original receipt may be stale.
    const { confirmationToken } = await write(
      'POST',
      '/folders/' + folderId + '/delete-preview',
      {},
    );
    await write('DELETE', '/folders/' + folderId + '/tree', { confirmationToken });
    const deletedAt = (await get('/sync/status')).cursor;
    await db.outbox.bulkAdd(structuredClone(queue));
    await db.syncMeta.delete('v2:cursor');
    await engine.sync();
    expect(pushes).toHaveLength(2);
    expect(pushes[1]!.body).toEqual(pushes[0]!.body);
    expect(pushes[1]!.receipt.results).toMatchObject([
      { mutationId: folderMutation, status: 'applied', replayed: true },
      { mutationId: taskMutation, status: 'applied', replayed: true },
    ]);
    expect(await db.outbox.count()).toBe(0);
    expect((await get('/sync/status')).cursor).toBe(deletedAt);
    expect((await get('/sync/snapshot')).folders).toEqual([]);
    expect(await db.folders.get(folderId)).toBeUndefined();
    expect((await get('/tasks/' + taskId)).task).toMatchObject({ status: 'DONE', version: 2 });
    expect(await db.tasks.get(taskId)).toMatchObject({ status: 'DONE', version: 2 });
  });
});

it('rejects even a cached d1 continuation and reopens the recovered d2 pages offline', async () => {
  await withMobileHub(async ({ db, app, headers, network, calls }) => {
    createSyncEngine(db);
    const ids = Array.from({ length: 5 }, () => randomUUID());
    for (const [index, id] of ids.entries()) {
      const response = await app.inject({
        method: 'POST',
        url: index < 3 ? '/api/v2/folders' : '/api/v2/tasks',
        headers: { ...headers, 'x-client-id': randomUUID(), 'idempotency-key': randomUUID() },
        payload: { id, parentFolderId: null, title: 'row ' + index },
      });
      expect(response.statusCode).toBe(201);
    }
    const first = '/tree/children?parentFolderId=root&limit=2';
    const legacy = await app.inject({
      url: '/api/v2' + first,
      headers: { ...headers, 'x-client-platform': 'android' },
    });
    expect(legacy.statusCode).toBe(200);
    expect(legacy.json().items[0]).toMatchObject({
      folder: { status: 'TODO', completedAt: null },
      aggregate: { status: 'TODO' },
    });
    const old =
      first + '&cursor=' + encodeURIComponent(legacy.json().nextCursor.replace(/^d2\./, 'd1.'));
    await cacheResponse('/v2' + old, { items: [], parentFolderId: null, nextCursor: null });
    expect(await db.syncMeta.where('key').startsWith('v2:directory-page:root:2:d1.').count()).toBe(
      1,
    );
    await expect(requestV2(old)).rejects.toMatchObject({
      status: 410,
      code: 'SYNC_CURSOR_EXPIRED',
      details: { scope: 'directory' },
    });
    const walk = async () => {
      const seen: string[] = [];
      let path = first;
      for (let i = 0; i < 3; i++) {
        const page = await requestV2<{ items: TreeItemDto[]; nextCursor: string | null }>(path);
        expect(page.items).toHaveLength(i === 2 ? 1 : 2);
        for (const item of page.items) {
          if (item.kind === 'FOLDER') {
            expect(item.folder).not.toHaveProperty('status');
            expect(item.aggregate).not.toHaveProperty('status');
            seen.push(item.folder.id);
          } else {
            expect(item.task.status).toBe('TODO');
            seen.push(item.task.id);
          }
        }
        if (i === 2) expect(page.nextCursor).toBeNull();
        else {
          expect(page.nextCursor).toMatch(/^d2\./);
          path = first + '&cursor=' + encodeURIComponent(page.nextCursor!);
        }
      }
      expect([...seen].sort()).toEqual([...ids].sort());
      return seen;
    };
    const online = await walk();
    expect(await db.syncMeta.get('v2:cursor')).toBeUndefined();
    expect(calls).not.toContain('/api/v2/sync/bootstrap');
    network.onLine = false;
    expect(await walk()).toEqual(online);
  });
});
