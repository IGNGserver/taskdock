import { describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import {
  decodeDirectoryCursor,
  encodeDirectoryCursor,
  paginateDirectory,
  DirectoryCursorError,
  type TreeItemDto,
} from '@devtodo/contracts';
import { DirectoryReads } from '../src/directory-reads.js';
import { MemoryTreeStore } from '../src/tree-store.js';
import { buildServer } from '../src/server.js';
import { MemoryStore } from '../src/store.js';
import { SqlTreeStore } from '../src/sql-tree-store.js';
import type { SqlStore } from '../src/sql-store.js';
import { directoryChildrenQuery, OWNER_SNAPSHOT_QUERY } from '../src/sql-statements.js';

describe('directory keyset reads', () => {
  it('bounds SQL candidate keys before constructing any task or folder payload', async () => {
    const statements: string[] = [];
    const postgres = {
      v2ReadSnapshot: async <T>(operation: () => Promise<T>) => operation(),
      v2Query: async (sql: string) => {
        statements.push(sql);
        return { rows: sql.includes('AS revision') ? [{ revision: '1' }] : [], rowCount: 0 };
      },
    } as unknown as SqlStore;
    const tree = new SqlTreeStore(postgres);
    tree.prepare = async () => {
      throw new Error('unexpected full projection');
    };
    expect((await new DirectoryReads(tree).children(randomUUID(), null, 100)).items).toEqual([]);
    const pageSql = statements[1]!;
    expect(pageSql).toContain('page AS MATERIALIZED');
    expect(pageSql.indexOf('LIMIT')).toBeLessThan(pageSql.indexOf('to_jsonb'));
    expect(pageSql).not.toMatch(
      /(?:FROM|JOIN)\s+(?:notes|task_steps|workflow_task_memberships)\b/i,
    );
    expect(pageSql).not.toContain('f.status');
    expect(pageSql).not.toContain('f.completed_at');
    expect(pageSql).not.toContain('to_jsonb(f)');
  });
  it('never selects legacy folder lifecycle columns in snapshots or directory SQL', () => {
    for (const dialect of ['postgres', 'mysql'] as const) {
      const snapshot = OWNER_SNAPSHOT_QUERY[dialect];
      expect(snapshot).not.toContain('f.status');
      expect(snapshot).not.toMatch(/'status',\s*f\./);
      expect(snapshot).not.toContain("'completed_at', f.completed_at");
      const directory = directoryChildrenQuery(dialect, {
        parentWhere: 'parent_folder_id IS NULL',
        seek: '',
        take: '',
      });
      expect(directory).not.toContain('f.status');
      expect(directory).not.toMatch(/'status',\s*f\./);
      expect(directory).not.toContain('f.completed_at');
      expect(directory).not.toContain('to_jsonb(f)');
    }
  });
  it('expires d1 cursors on the SQL path before issuing a keyset query', async () => {
    const statements: string[] = [];
    const owner = randomUUID();
    const postgres = {
      v2ReadSnapshot: async <T>(operation: () => Promise<T>) => operation(),
      v2Query: async (sql: string) => {
        statements.push(sql);
        return { rows: sql.includes('AS revision') ? [{ revision: '1' }] : [], rowCount: 0 };
      },
    } as unknown as SqlStore;
    const tree = new SqlTreeStore(postgres);
    tree.prepare = async () => {
      throw new Error('unexpected full projection');
    };
    const oldCursor = `d1.${encodeURIComponent(
      JSON.stringify({
        owner,
        parent: null,
        revision: '1',
        group: 0,
        rank: '1024',
        kind: 'FOLDER',
        id: randomUUID(),
      }),
    )}`;
    await expect(
      new DirectoryReads(tree).children(owner, null, 1, oldCursor),
    ).rejects.toMatchObject({
      code: 'SYNC_CURSOR_EXPIRED',
      details: { scope: 'directory' },
    });
    expect(statements).toHaveLength(1);
    expect(statements[0]).toContain('AS revision');
  });
  it('keeps bigint precision and deterministic kind/id ties across page boundaries', () => {
    const owner = randomUUID();
    const tree = new MemoryTreeStore();
    const folder = tree.createFolder(owner, { title: 'folder', parentFolderId: null });
    const task = tree.createTask(owner, { title: 'task', parentFolderId: null }).task;
    const items: TreeItemDto[] = [
      { kind: 'TASK', task: { ...task, rank: '9007199254740993' } },
      {
        kind: 'FOLDER',
        folder: { ...folder, rank: '9007199254740993' },
        aggregate: {
          todoCount: 0,
          doneCount: 0,
          inProgressCount: 0,
          totalCount: 0,
        },
      },
      { kind: 'TASK', task: { ...task, id: randomUUID(), rank: '9007199254740992' } },
    ];
    const scope = { owner, parent: null, revision: '1' };
    const first = paginateDirectory(items, scope, 1);
    expect(first.nextCursor).toMatch(/^d2\./);
    const second = paginateDirectory(items, scope, 1, first.nextCursor!);
    expect(second.nextCursor).toMatch(/^d2\./);
    const third = paginateDirectory(items, scope, 1, second.nextCursor!);
    // Folder group first, then tasks by rank (the low-rank task precedes the
    // high-rank tie with the folder even though its rank is larger).
    expect(first.items[0]).toEqual(items[1]);
    expect(second.items[0]).toEqual(items[2]);
    expect(third.items[0]).toEqual(items[0]);
    expect(third.nextCursor).toBeNull();
  });
  it('walks folder group then task status groups without gaps', async () => {
    const owner = randomUUID();
    const tree = new MemoryTreeStore();
    const folder = tree.createFolder(owner, { title: 'empty', parentFolderId: null });
    const a = tree.createTask(owner, { title: 'todo', parentFolderId: null }).task;
    const b = tree.createTask(owner, { title: 'progress', parentFolderId: null }).task;
    const c = tree.createTask(owner, { title: 'done', parentFolderId: null }).task;
    tree.updateTask(owner, b.id, { status: 'IN_PROGRESS' }, b.version);
    tree.updateTask(owner, c.id, { status: 'DONE' }, c.version);
    const reads = new DirectoryReads(tree);
    const all = await reads.children(owner, null);
    expect(
      all.items.map((item) => (item.kind === 'FOLDER' ? item.folder.id : item.task.id)),
    ).toEqual([folder.id, b.id, a.id, c.id]);
    const rows = [];
    let token: string | undefined;
    let pages = 0;
    do {
      const page = await reads.children(owner, null, 1, token);
      rows.push(...page.items);
      pages += 1;
      if (page.nextCursor) expect(page.nextCursor).toMatch(/^d2\./);
      token = page.nextCursor ?? undefined;
    } while (token);
    expect(pages).toBe(all.items.length);
    expect(rows).toEqual(all.items);
    expect((await reads.children(randomUUID(), null, 1)).items).toEqual([]);
  });

  it('expires previous d1 sort-key cursors even on the same revision and reloads from page one', async () => {
    const owner = randomUUID();
    const tree = new MemoryTreeStore();
    const folder = tree.createFolder(owner, { title: 'folder', parentFolderId: null });
    const todo = tree.createTask(owner, { title: 'todo', parentFolderId: null }).task;
    const done = tree.createTask(owner, { title: 'done', parentFolderId: null }).task;
    tree.updateTask(owner, done.id, { status: 'DONE' }, done.version);
    const reads = new DirectoryReads(tree);
    const first = await reads.children(owner, null, 1);
    expect(first.items[0]).toMatchObject({ kind: 'FOLDER', folder: { id: folder.id } });
    expect(first.nextCursor).toMatch(/^d2\./);
    const oldToken = first.nextCursor!.replace(/^d2\./, 'd1.');
    const { revision } = JSON.parse(decodeURIComponent(first.nextCursor!.slice(3))) as {
      revision: string;
    };
    expect(() => decodeDirectoryCursor(oldToken, { owner, parent: null, revision })).toThrowError(
      DirectoryCursorError,
    );
    await expect(reads.children(owner, null, 1, oldToken)).rejects.toMatchObject({
      code: 'SYNC_CURSOR_EXPIRED',
      details: { scope: 'directory' },
    });
    // Reloading without the old cursor returns the complete d2 traversal.
    const walked: string[] = [];
    let token: string | undefined;
    do {
      const page = await reads.children(owner, null, 1, token);
      walked.push(
        ...page.items.map((item) => (item.kind === 'FOLDER' ? item.folder.id : item.task.id)),
      );
      token = page.nextCursor ?? undefined;
    } while (token);
    expect(walked).toEqual([folder.id, todo.id, done.id]);
    expect(new Set(walked).size).toBe(walked.length);
  });

  it('rejects malformed, cross-owner, cross-directory and changed-revision cursors', async () => {
    const owner = randomUUID();
    const tree = new MemoryTreeStore();
    tree.createTask(owner, { title: 'a', parentFolderId: null });
    tree.createTask(owner, { title: 'b', parentFolderId: null });
    const reads = new DirectoryReads(tree);
    const first = await reads.children(owner, null, 1);
    await expect(reads.children(owner, null, 1, 'broken')).rejects.toMatchObject({
      code: 'VALIDATION_FAILED',
    });
    await expect(reads.children(randomUUID(), null, 1, first.nextCursor!)).rejects.toMatchObject({
      code: 'VALIDATION_FAILED',
    });
    await expect(reads.children(owner, randomUUID(), 1, first.nextCursor!)).rejects.toMatchObject({
      code: 'VALIDATION_FAILED',
    });
    tree.createTask(owner, { title: 'new', parentFolderId: null });
    await expect(reads.children(owner, null, 1, first.nextCursor!)).rejects.toMatchObject({
      code: 'SYNC_CURSOR_EXPIRED',
    });
    const invalid = encodeDirectoryCursor({
      owner,
      parent: null,
      revision: '0',
      group: 1,
      rank: '99999999999999999999',
      kind: 'TASK',
      id: randomUUID(),
    });
    expect(() => decodeDirectoryCursor(invalid, { owner, parent: null, revision: '0' })).toThrow(
      '游标无效',
    );
  });

  it('validates HTTP page budgets and retains the unpaged compatibility response', async () => {
    const token = randomUUID();
    const password = randomUUID();
    const { app } = await buildServer({
      store: new MemoryStore(),
      config: { bootstrapToken: token, logLevel: 'silent' },
    });
    try {
      await app.inject({
        method: 'POST',
        url: '/api/v1/bootstrap',
        payload: { token, username: 'directory-owner', password },
      });
      const login = (
        await app.inject({
          method: 'POST',
          url: '/api/v1/auth/login',
          payload: { username: 'directory-owner', password },
        })
      ).json();
      const headers = { authorization: `Bearer ${login.accessToken}` };
      for (const query of [
        'limit=0',
        'limit=201',
        'limit=1.5',
        'cursor=bad',
        'limit=2&cursor=bad',
      ]) {
        expect(
          (await app.inject({ url: `/api/v2/tree/children?${query}`, headers })).statusCode,
        ).toBe(400);
      }
      const response = await app.inject({ url: '/api/v2/tree/children', headers });
      expect(response.json()).toEqual({ items: [], parentFolderId: null, nextCursor: null });
      expect(response.headers['cache-control']).toBe('private, no-store');

      const writeHeaders = {
        ...headers,
        'x-client-id': randomUUID(),
        'idempotency-key': randomUUID(),
      };
      const created = await app.inject({
        method: 'POST',
        url: '/api/v2/folders',
        headers: writeHeaders,
        payload: { id: randomUUID(), title: '分页目录' },
      });
      expect(created.statusCode).toBe(201);
      const task = await app.inject({
        method: 'POST',
        url: '/api/v2/tasks',
        headers: { ...writeHeaders, 'idempotency-key': randomUUID() },
        payload: { id: randomUUID(), parentFolderId: null, title: '分页任务' },
      });
      expect(task.statusCode).toBe(201);
      const pageOne = await app.inject({
        url: '/api/v2/tree/children?parentFolderId=root&limit=1',
        headers,
      });
      expect(pageOne.statusCode).toBe(200);
      expect(pageOne.json().nextCursor).toMatch(/^d2\./);
      const oldD1 = pageOne.json().nextCursor.replace(/^d2\./, 'd1.');
      const expired = await app.inject({
        url: `/api/v2/tree/children?parentFolderId=root&limit=1&cursor=${encodeURIComponent(oldD1)}`,
        headers,
      });
      expect(expired.statusCode).toBe(410);
      expect(expired.json().code).toBe('SYNC_CURSOR_EXPIRED');
      const reloaded = await app.inject({
        url: '/api/v2/tree/children?parentFolderId=root&limit=1',
        headers,
      });
      expect(reloaded.statusCode).toBe(200);
      expect(reloaded.json().items).toEqual(pageOne.json().items);
      const pageTwo = await app.inject({
        url: `/api/v2/tree/children?parentFolderId=root&limit=1&cursor=${encodeURIComponent(reloaded.json().nextCursor)}`,
        headers,
      });
      expect(pageTwo.statusCode).toBe(200);
      expect(pageTwo.json().items[0]).toMatchObject({ kind: 'TASK' });
    } finally {
      await app.close();
    }
  });
});
