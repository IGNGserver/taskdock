import { describe, expect, it } from 'vitest';
import { prepareQuery, type SqlDatabase } from '@devtodo/database';
import { SqlStore } from '../src/sql-store.js';

const owner = '00000000-0000-7000-8000-000000000001';

describe.each(['postgres', 'mysql'] as const)('%s v2 history', (dialect) => {
  function fixture(floor: string, head: string, seqs: string[] = []) {
    const queries: string[] = [];
    const sql = new SqlStore({
      dialect,
      settings: { listenEnabled: false },
      session: async () => {
        throw new Error('a pull should use one statement');
      },
      query: async (statement: string, args: unknown[]) => {
        const prepared = prepareQuery(dialect, statement, args);
        queries.push(prepared.text);
        expect(prepared.text).toContain('v2_sync_history WHERE owner_id =');
        if (dialect === 'mysql') {
          expect(prepared.text).not.toMatch(/\$\d|::/);
          expect(prepared.values).toHaveLength(prepared.text.match(/\?/g)?.length ?? 0);
        }
        const changes = seqs.map((seq) => ({
          seq,
          owner_id: owner,
          entity_type: 'task',
          entity_id: 't',
          entity_version: 2,
          operation: 'delete',
          committed_at: '2026-01-01T00:00:00Z',
          snapshot: { id: 't' },
        }));
        return {
          rows: [
            {
              owner_ok: true,
              floor_seq: floor,
              head_seq: head,
              cursor: head,
              changes: dialect === 'mysql' && !changes.length ? null : changes,
              has_more: false,
            },
          ],
          rowCount: 1,
        };
      },
    } as unknown as SqlDatabase);
    return { sql, queries };
  }

  it('detects loss even when the entire feed is gone and the old cursor was zero', async () => {
    const { sql, queries } = fixture('11', '11');
    for (const cursor of ['0', '10']) {
      await expect(sql.syncPullV2(owner, cursor, 200)).rejects.toMatchObject({
        code: 'SYNC_CURSOR_EXPIRED',
        details: { scope: 'sync', reason: 'history_expired' },
      });
    }
    expect(await sql.syncStatusV2(owner)).toEqual({
      cursor: '11',
      oldestCursor: '11',
      protocolVersion: 2,
    });
    expect(await sql.syncPullV2(owner, '11', 200)).toEqual({
      changes: [],
      nextCursor: '11',
      hasMore: false,
    });
    expect(queries).toHaveLength(4);
  });

  it('accepts a new owner at zero and never infers retention from global sequence gaps', async () => {
    expect(await fixture('0', '0').sql.syncPullV2(owner, '0', 200)).toEqual({
      changes: [],
      nextCursor: '0',
      hasMore: false,
    });
    const seq = '9007199254740993';
    const result = await fixture('0', seq, [seq]).sql.syncPullV2(owner, '0', 200);
    expect(result.nextCursor).toBe(seq);
    expect(result.changes[0]?.operation).toBe('delete');
    await expect(fixture('11', seq, [seq]).sql.syncPullV2(owner, '0', 200)).rejects.toMatchObject({
      code: 'SYNC_CURSOR_EXPIRED',
    });
  });

  it('rejects cursors ahead of a restored database without confirming an empty page', async () => {
    const { sql } = fixture('0', '9');
    for (const cursor of ['10', '999999999999999999999']) {
      await expect(sql.syncPullV2(owner, cursor, 200)).rejects.toMatchObject({
        code: 'SYNC_CURSOR_EXPIRED',
        details: { scope: 'sync', reason: 'cursor_ahead' },
      });
    }
  });
});

describe('maintenance and the durable v2 boundary', () => {
  it('advances PostgreSQL floors from exactly the rows deleted by the same statement', async () => {
    const statements: string[] = [];
    const sql = new SqlStore({
      dialect: 'postgres',
      settings: { listenEnabled: false },
      session: async () => {
        throw new Error('unexpected transaction');
      },
      query: async (text: string) => {
        statements.push(text);
        return { rows: [{ changes: 2 }], rowCount: 1 };
      },
    } as unknown as SqlDatabase);
    expect((await sql.runMaintenance()).syncChanges).toBe(2);
    expect(statements[0]).toContain('RETURNING owner_id, seq, protocol_version');
    expect(statements[0]).toContain(
      'SELECT owner_id, MAX(seq) FROM deleted_changes WHERE protocol_version = 2',
    );
    expect(statements[0]).toContain('GREATEST(v2_sync_history.floor_seq, EXCLUDED.floor_seq)');
  });

  it.each([false, true])(
    'updates MySQL floors and prunes rows atomically, inject failure %s',
    async (fail) => {
      const trace: string[] = [];
      const sql = new SqlStore({
        dialect: 'mysql',
        settings: { listenEnabled: false },
        query: async () => ({ rows: [], rowCount: 0 }),
        session: async () => ({
          dialect: 'mysql',
          begin: async () => trace.push('begin'),
          commit: async () => trace.push('commit'),
          rollback: async () => trace.push('rollback'),
          release: () => trace.push('release'),
          query: async (text: string, args: unknown[]) => {
            if (text.includes('FOR UPDATE SKIP LOCKED')) {
              return {
                rows: [
                  { change_seq: '5', owner_id: 'a', protocol_version: 2 },
                  { change_seq: '6', owner_id: 'b', protocol_version: 2 },
                  { change_seq: '8', owner_id: 'a', protocol_version: 2 },
                  { change_seq: '9', owner_id: 'b', protocol_version: 1 },
                ],
              };
            }
            if (text.includes('INSERT INTO v2_sync_history')) {
              expect(text).toContain('GREATEST(floor_seq, CAST($2 AS UNSIGNED))');
              trace.push(args.join(':'));
            } else if (text.startsWith('DELETE FROM sync_changes')) {
              trace.push('delete:' + args.join(','));
              if (fail) throw new Error('interrupted');
            }
            return { rows: [], rowCount: 4 };
          },
        }),
      } as unknown as SqlDatabase);
      if (fail) await expect(sql.runMaintenance()).rejects.toThrow();
      else expect((await sql.runMaintenance()).syncChanges).toBe(4);
      expect(trace).toEqual([
        'begin',
        'a:8',
        'b:6',
        'delete:5,6,8,9',
        fail ? 'rollback' : 'commit',
        'release',
      ]);
    },
  );
});
