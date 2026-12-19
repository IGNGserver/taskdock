import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { uuidv7 } from '@devtodo/contracts';
import {
  DevTodoDatabase,
  V2SyncEngine,
  type V2SyncTransport,
  type V2BootstrapManifest,
  type PullResult,
  type LocalTreeTask,
} from '../src/index.js';

const databases: DevTodoDatabase[] = [];
afterEach(async () => {
  await Promise.all(databases.splice(0).map((db) => db.delete()));
  vi.unstubAllGlobals();
});
function database() {
  vi.stubGlobal('navigator', { onLine: true });
  const db = new DevTodoDatabase('https://progressive.test', uuidv7());
  databases.push(db);
  return db;
}
const ownerId = uuidv7();
const manifest: V2BootstrapManifest = {
  snapshotId: uuidv7(),
  cursor: '41',
  expiresAt: '2099-01-01T00:00:00.000Z',
  pageCount: 2,
  protocolVersion: 2,
};
function task(id = uuidv7(), title = 'remote'): LocalTreeTask {
  return {
    id,
    parentFolderId: null,
    title,
    referenceId: 'FIX-' + id,
    completedAt: null,
    status: 'TODO',
    rank: '1024',
    version: 1,
    createdAt: '2026-10-20T00:00:00.000Z',
    updatedAt: '2026-10-20T00:00:00.000Z',
  };
}
function change(row: LocalTreeTask): PullResult['changes'][number] {
  return {
    seq: '41',
    entityType: 'task',
    entityId: row.id,
    entityVersion: row.version,
    operation: 'upsert',
    snapshot: row,
  };
}
function transport(): V2SyncTransport {
  return {
    snapshot: vi.fn<V2SyncTransport['snapshot']>(async () => ({
      folders: [],
      tasks: [],
      notes: [],
      taskSteps: [],
      timePoints: [],
      placements: [],
      workflows: [],
      workflowStages: [],
      workflowTaskMemberships: [],
      cursor: '41',
      settings: {
        ownerId,
        timezone: 'Asia/Shanghai',
        weekStartsOn: 1,
        defaultCaptureTarget: 'ROOT',
        version: 1,
        updatedAt: '2026-10-20T00:00:00.000Z',
      },
    })),
    beginBootstrap: vi.fn(async () => manifest),
    bootstrapPage: vi.fn(async (_id, page) => ({
      ...manifest,
      page,
      nextPage: page === 0 ? 1 : null,
      changes: [],
    })),
    preview: vi.fn<NonNullable<V2SyncTransport['preview']>>(async () => ({
      complete: false,
      changes: [],
    })),
    pull: vi.fn(async (cursor) => ({ changes: [], nextCursor: cursor, hasMore: false })),
    push: vi.fn<V2SyncTransport['push']>(async (request) => ({
      results: request.mutations.map((mutation) => ({
        mutationId: mutation.mutationId,
        status: 'applied',
      })),
    })),
  };
}

describe('v2 progressive sync', () => {
  it('restarts an expired immutable snapshot once and drops old seen rows, not local edits', async () => {
    const db = database();
    const tx = transport();
    const old = task();
    const replacement = task();
    let current = manifest;
    let creates = 0;
    tx.beginBootstrap = async () => {
      creates++;
      current = { ...manifest, snapshotId: uuidv7(), cursor: String(40 + creates) };
      return current;
    };
    tx.bootstrapPage = async (_id, page) => {
      if (creates === 1 && page === 1) throw { code: 'SYNC_CURSOR_EXPIRED' };
      return {
        ...current,
        page,
        nextPage: page === 0 ? 1 : null,
        changes: page === 0 ? [change(creates === 1 ? old : replacement)] : [],
      };
    };
    await new V2SyncEngine(db, uuidv7(), tx).sync();
    expect(creates).toBe(2);
    expect(await db.tasks.get(old.id)).toBeUndefined();
    expect(await db.tasks.get(replacement.id)).toBeDefined();
    expect((await db.syncMeta.get('v2:cursor'))?.value).toBe('42');
    expect(await db.syncMeta.where('key').startsWith('v2:seen:').count()).toBe(0);
  });

  it('bounds expiry restarts and keeps an interrupted checkpoint for the next round', async () => {
    const db = database();
    const tx = transport();
    tx.bootstrapPage = async () => {
      throw { code: 'SYNC_CURSOR_EXPIRED' };
    };
    await expect(new V2SyncEngine(db, uuidv7(), tx).sync()).rejects.toMatchObject({
      code: 'SYNC_CURSOR_EXPIRED',
    });
    expect(tx.beginBootstrap).toHaveBeenCalledTimes(2);
    expect(await db.syncMeta.get('v2:cursor')).toBeUndefined();
    expect(await db.syncMeta.get('v2:bootstrap')).toBeDefined();
  });

  it('resumes the committed page without advancing cursor or pruning on partial failure', async () => {
    const db = database();
    const stale = task();
    const first = task();
    const second = task();
    const pending = task(uuidv7(), 'local');
    await db.tasks.bulkPut([stale, pending]);
    const tx = transport();
    const pages: number[] = [];
    let failed = false;
    tx.bootstrapPage = async (_id, page) => {
      pages.push(page);
      if (page === 1 && !failed) {
        failed = true;
        throw new TypeError('network interrupted');
      }
      return {
        ...manifest,
        page,
        nextPage: page === 0 ? 1 : null,
        changes: [change(page === 0 ? first : second)],
      };
    };
    const engine = new V2SyncEngine(db, uuidv7(), tx);
    await engine.queue({
      command: 'task.create',
      entityId: pending.id,
      baseVersion: null,
      occurredAt: pending.createdAt,
      payload: { title: pending.title },
      afterImage: { rows: [{ table: 'tasks', id: pending.id, value: pending }] },
    });
    await expect(engine.sync()).rejects.toThrow('network interrupted');
    expect(await db.tasks.get(first.id)).toBeDefined();
    expect(await db.tasks.get(stale.id)).toBeDefined();
    expect(await db.syncMeta.get('v2:cursor')).toBeUndefined();
    expect(tx.push).not.toHaveBeenCalled();
    await engine.sync();
    expect(pages).toEqual([0, 1, 1]);
    expect(tx.beginBootstrap).toHaveBeenCalledTimes(1);
    expect(tx.preview).toHaveBeenCalledTimes(1);
    expect(tx.snapshot).not.toHaveBeenCalled();
    expect(await db.tasks.get(stale.id)).toBeUndefined();
    expect(await db.tasks.get(pending.id)).toMatchObject({ title: 'local' });
    expect(await db.tasks.get(second.id)).toBeDefined();
    expect((await db.syncMeta.get('v2:cursor'))?.value).toBe('41');
    expect(await db.syncMeta.get('v2:bootstrap')).toBeUndefined();
  });

  it('rejects an invalid page without losing its checkpoint or cached rows', async () => {
    const db = database();
    const tx = transport();
    const stale = task();
    await db.tasks.put(stale);
    tx.bootstrapPage = async () => ({
      ...manifest,
      cursor: '99',
      page: 0,
      nextPage: 1,
      changes: [],
    });
    await expect(new V2SyncEngine(db, uuidv7(), tx).sync()).rejects.toThrow('快照页面无效');
    expect(await db.tasks.get(stale.id)).toBeDefined();
    expect(await db.syncMeta.get('v2:cursor')).toBeUndefined();
    expect(JSON.parse((await db.syncMeta.get('v2:bootstrap'))!.value).page).toBe(0);
  });

  it('falls back only for missing paged routes, never for a network error', async () => {
    const db = database();
    const tx = transport();
    tx.preview = async () => {
      throw new TypeError('fetch failed');
    };
    const engine = new V2SyncEngine(db, uuidv7(), tx);
    await expect(engine.sync()).rejects.toThrow('fetch failed');
    expect(tx.snapshot).not.toHaveBeenCalled();
    tx.preview = async () => {
      throw { status: 404 };
    };
    await engine.sync();
    expect(tx.snapshot).toHaveBeenCalledOnce();
  });

  it('commits pull cursor per page so a later failure does not replay the whole feed', async () => {
    const db = database();
    const tx = transport();
    await db.syncMeta.put({ key: 'v2:cursor', value: '1' });
    tx.pull = vi.fn(async (cursor) => {
      if (cursor === '2') throw new TypeError('offline');
      return { changes: [change(task())], nextCursor: '2', hasMore: true };
    });
    await expect(new V2SyncEngine(db, uuidv7(), tx).sync()).rejects.toThrow('offline');
    expect((await db.syncMeta.get('v2:cursor'))?.value).toBe('2');
    expect(tx.push).not.toHaveBeenCalled();
  });

  it('bounds UTF-8 upload bytes and gives reads the first turn', async () => {
    const db = database();
    const tx = transport();
    const order: string[] = [];
    await db.syncMeta.put({ key: 'v2:cursor', value: '1' });
    tx.pull = async (cursor) => {
      order.push('read');
      return { changes: [], nextCursor: cursor, hasMore: false };
    };
    const batches: number[] = [];
    tx.push = async (request) => {
      order.push('push');
      batches.push(new TextEncoder().encode(JSON.stringify(request)).byteLength);
      return {
        results: request.mutations.map((row) => ({
          mutationId: row.mutationId,
          status: 'applied',
        })),
      };
    };
    const engine = new V2SyncEngine(db, uuidv7(), tx);
    for (let i = 0; i < 5; i++)
      await engine.queue({
        command: 'note.update',
        entityId: uuidv7(),
        baseVersion: 1,
        occurredAt: '2026-10-20T00:00:00.000Z',
        payload: { contentMarkdown: '中'.repeat(30_000) },
      });
    await engine.sync();
    expect(order).toEqual(['read', 'push', 'read']);
    expect(batches[0]).toBeLessThan(256_000);
    expect(await db.outbox.count()).toBe(3);
  });

  it('retains the original v2 capture fields, client id and intent across missing receipts', async () => {
    const db = database();
    const tx = transport();
    const original = uuidv7();
    const engine = new V2SyncEngine(db, uuidv7(), tx);
    const payload = {
      title: 'local',
      parentFolderId: uuidv7(),
      localDate: '2026-10-20',
      datePointId: uuidv7(),
      placementId: uuidv7(),
      noteId: uuidv7(),
    };
    await db.syncMeta.put({ key: 'v2:cursor', value: '1' });
    const mutationId = uuidv7();
    await db.outbox.add({
      clientId: original,
      mutationId,
      entityId: uuidv7(),
      command: 'task.create',
      payload,
      baseVersion: null,
      occurredAt: new Date().toISOString(),
      attempts: 0,
      nextAttemptAt: 0,
    });
    tx.push = vi.fn(async () => ({ results: [] }));
    await expect(engine.sync()).rejects.toThrow('回执不完整');
    expect(await db.outbox.count()).toBe(1);
    expect(tx.push).toHaveBeenCalledWith(
      expect.objectContaining({
        clientId: original,
        mutations: [expect.objectContaining({ payload, mutationId })],
      }),
    );
    tx.push = transport().push;
    await engine.sync();
    expect(await db.outbox.count()).toBe(0);
    expect(engine.getProgress().milliseconds).toMatchObject({
      pull: expect.any(Number),
      push: expect.any(Number),
      apply: expect.any(Number),
    });
  });

  it('does not resnapshot or upload after a rollback, or advance beyond an unknown change', async () => {
    const db = database();
    const tx = transport();
    const engine = new V2SyncEngine(db, uuidv7(), tx);
    await db.syncMeta.put({ key: 'v2:cursor', value: '42' });
    await engine.queue({
      entityId: uuidv7(),
      command: 'note.update',
      payload: { contentMarkdown: 'draft' },
      baseVersion: 1,
      occurredAt: new Date().toISOString(),
    });
    const rollback = {
      code: 'SYNC_CURSOR_EXPIRED',
      details: { scope: 'sync', reason: 'cursor_ahead' },
    };
    tx.pull = async () => {
      throw rollback;
    };
    await expect(engine.sync()).rejects.toEqual(rollback);
    tx.pull = async () => ({
      changes: [{ ...change(task()), entityType: 'future' }],
      nextCursor: '43',
      hasMore: false,
    });
    await expect(engine.sync()).rejects.toThrow('无法识别');
    expect(tx.push).not.toHaveBeenCalled();
    expect(tx.beginBootstrap).not.toHaveBeenCalled();
    expect(await db.outbox.count()).toBe(1);
    expect((await db.syncMeta.get('v2:cursor'))?.value).toBe('42');
  });

  it('keeps a blocked edit exportable without resurrecting a remotely deleted task', async () => {
    const db = database();
    const tx = transport();
    const engine = new V2SyncEngine(db, uuidv7(), tx);
    const row = { ...task(), pendingSync: true, version: 2 };
    await db.tasks.put(row);
    await db.syncMeta.put({ key: 'v2:cursor', value: '40' });
    await engine.queue({
      command: 'task.update',
      entityId: row.id,
      baseVersion: 1,
      occurredAt: row.createdAt,
      payload: { title: row.title },
      afterImage: { rows: [{ table: 'tasks', id: row.id, value: row }] },
    });
    tx.pull = async (cursor) => ({
      changes:
        cursor === '40'
          ? [
              {
                ...change(row),
                operation: 'delete',
                snapshot: { ...row, deletedAt: row.updatedAt, pendingSync: false },
              },
            ]
          : [],
      nextCursor: '41',
      hasMore: false,
    });
    tx.push = async (request) => ({
      results: request.mutations.map(({ mutationId }) => ({ mutationId, status: 'rejected' })),
    });
    await engine.sync();
    expect((await db.tasks.get(row.id))?.deletedAt).toBe(row.updatedAt);
    expect(await db.outbox.toCollection().first()).toMatchObject({
      nextAttemptAt: Number.MAX_SAFE_INTEGER,
      payload: { title: row.title },
    });
  });

  it('does not discard newer offline work created while a recovery snapshot was in flight', async () => {
    const db = database();
    const tx = transport();
    const engine = new V2SyncEngine(db, uuidv7(), tx);
    const enqueue = () =>
      engine.queue({
        command: 'task.create',
        entityId: uuidv7(),
        payload: { title: 'draft' },
        baseVersion: null,
        occurredAt: new Date().toISOString(),
      });
    const root = await enqueue();
    tx.snapshot = async () => {
      await enqueue();
      return transport().snapshot();
    };
    await expect(engine.discardRejectedMutation(root)).rejects.toThrow('队列已变化');
    expect(await db.outbox.count()).toBe(2);
  });

  it('does not prune a previous workspace on a resume with missing page records', async () => {
    const db = database();
    const tx = transport();
    const before = task();
    await db.tasks.put(before);
    await db.syncMeta.put({
      key: 'v2:bootstrap',
      value: JSON.stringify({ manifest, page: manifest.pageCount }),
    });
    tx.beginBootstrap = vi.fn(async () => {
      throw new TypeError('offline');
    });
    await expect(new V2SyncEngine(db, uuidv7(), tx).sync()).rejects.toThrow('offline');
    expect(await db.tasks.get(before.id)).toEqual(before);
    expect(await db.syncMeta.get('v2:cursor')).toBeUndefined();
  });

  it('never rolls back a later rename when retiring a legacy optimistic image', async () => {
    const db = database();
    const clientId = uuidv7();
    const id = uuidv7();
    const now = new Date().toISOString();
    const before = {
      id,
      title: 'original',
      rank: '1',
      parentFolderId: null,
      version: 1,
      createdAt: now,
      updatedAt: now,
    };
    const after = { ...before, version: 2, pendingSync: true, status: 'DONE' };
    const renamed = { ...before, version: 2, title: 'new name', pendingSync: true };
    await db.folders.put(renamed);
    await db.syncMeta.put({ key: 'v2:cursor', value: '1' });
    await db.outbox.add({
      command: 'folder.update',
      clientId,
      entityId: id,
      mutationId: uuidv7(),
      baseVersion: 1,
      occurredAt: now,
      payload: { status: 'DONE' },
      attempts: 0,
      nextAttemptAt: 0,
      beforeImage: { rows: [{ table: 'folders', id, value: before }] },
      afterImage: { rows: [{ table: 'folders', id, value: after }] },
    });
    await new V2SyncEngine(db, clientId, transport()).sync();
    expect(await db.folders.get(id)).toMatchObject({
      title: renamed.title,
      version: renamed.version,
    });
    expect(await db.folders.get(id)).not.toHaveProperty('status');
  });

  it('pushes a legacy status-only folder.update with the same batch and clears both applied rows', async () => {
    const db = database();
    const tx = transport();
    await db.syncMeta.put({ key: 'v2:cursor', value: '1' });
    const folderId = uuidv7();
    const taskId = uuidv7();
    const statusMutationId = uuidv7();
    const taskMutationId = uuidv7();
    const clientId = uuidv7();
    await db.folders.put({
      id: folderId,
      parentFolderId: null,
      title: '旧队列目录',
      rank: '1024',
      version: 1,
      createdAt: '2026-10-20T00:00:00.000Z',
      updatedAt: '2026-10-20T00:00:00.000Z',
    });
    await db.outbox.bulkAdd([
      {
        mutationId: statusMutationId,
        clientId,
        command: 'folder.update',
        entityId: folderId,
        baseVersion: 1,
        occurredAt: '2026-10-20T00:00:00.000Z',
        payload: { status: 'DONE' },
        attempts: 0,
        nextAttemptAt: 0,
      },
      {
        mutationId: taskMutationId,
        clientId,
        command: 'task.create',
        entityId: taskId,
        baseVersion: null,
        occurredAt: '2026-10-20T00:00:00.000Z',
        payload: { parentFolderId: null, title: '同批合法任务' },
        attempts: 0,
        nextAttemptAt: 0,
      },
    ]);
    tx.push = vi.fn<V2SyncTransport['push']>(async (request) => ({
      results: request.mutations.map((mutation) => ({
        mutationId: mutation.mutationId,
        status: 'applied' as const,
      })),
    }));
    await new V2SyncEngine(db, clientId, tx).sync();
    expect(tx.push).toHaveBeenCalledTimes(1);
    expect(tx.push).toHaveBeenCalledWith({
      protocolVersion: 2,
      clientId,
      mutations: [
        expect.objectContaining({
          command: 'folder.update',
          payload: { status: 'DONE' },
        }),
        expect.objectContaining({
          command: 'task.create',
          payload: { parentFolderId: null, title: '同批合法任务' },
        }),
      ],
    });
    expect(await db.outbox.count()).toBe(0);
    expect(await db.folders.get(folderId)).toEqual({
      id: folderId,
      parentFolderId: null,
      title: '旧队列目录',
      rank: '1024',
      version: 1,
      createdAt: '2026-10-20T00:00:00.000Z',
      updatedAt: '2026-10-20T00:00:00.000Z',
    });
  });
});
