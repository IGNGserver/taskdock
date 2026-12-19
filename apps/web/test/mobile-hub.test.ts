import 'fake-indexeddb/auto';
import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { DevTodoDatabase } from '@devtodo/sync-client';
import { buildServer } from '../../api/src/server.js';
import { MemoryStore } from '../../api/src/store.js';
import { createSyncEngine, quickCaptureV2, requestV2, setAccessToken } from '../src/api.js';
import { deactivateLocalCache } from '../src/local.js';

// Exercise the actual /api handlers and transport without listening on a port.
it('reopens offline captures from IndexedDB, then catches up and uploads through Fastify', async () => {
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
        headers: Object.fromEntries(new Headers(init.headers)),
        ...(typeof init.body === 'string' ? { payload: init.body } : {}),
      });
      return new Response(reply.body, {
        status: reply.statusCode,
        headers: { 'content-type': 'application/json' },
      });
    });
    db = new DevTodoDatabase(origin, session.user.id);
    setAccessToken(session.accessToken, session.hubId);
    await createSyncEngine(db).sync();
    expect(calls).toContain('/api/v2/sync/bootstrap');
    network.onLine = false;
    const localDate = '2026-12-19';
    const title = 'offline capture';
    const { task } = await quickCaptureV2({ parentFolderId: null, title, localDate });
    deactivateLocalCache(db);
    db.close();
    db = new DevTodoDatabase(origin, session.user.id);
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
      headers: { authorization: 'Bearer ' + session.accessToken },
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
  } finally {
    setAccessToken(null);
    if (db) {
      deactivateLocalCache(db);
      await db.delete();
    }
    vi.unstubAllGlobals();
    await app.close();
  }
});
