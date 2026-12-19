import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { databaseFromPool, databaseReady } from '@devtodo/database';
import {
  uuidSchema,
  uuidv7,
  type DeviceDto,
  type ErrorCode,
  type Mutation,
  type NoteDto,
  type PlacementDto,
  type ProjectDto,
  type ProjectTaskCountDto,
  type SettingsDto,
  type TaskCategory,
  type TaskDto,
  type TaskPriority,
  type TaskStatus,
  type TimePointDto,
  type TimePointPlacementCountDto,
  type TimePointType,
  type UserDto,
} from '@devtodo/contracts';
import {
  allocateReference,
  assertTaskPlacement,
  DomainError,
  nextLocalDate,
  ranksForIds,
  transitionTask,
  validateLocalDate,
} from '@devtodo/domain';
import type pg from 'pg';
import type { SqlDatabase, SqlSession } from '@devtodo/database';
import type {
  DeviceRecord,
  McpAccessTokenRecord,
  McpAuditEventRecord,
  McpAuthCodeRecord,
  McpConnectionRecord,
  McpOAuthClientRecord,
  McpRefreshTokenRecord,
  NoteRecord,
  PlacementRecord,
  ProjectRecord,
  RefreshSessionRecord,
  RolloverRecord,
  SettingsRecord,
  Store,
  SyncChange,
  TaskFilters,
  TaskRecord,
  TimePointRecord,
  UserRecord,
} from './store.js';
import { SYNC_PULL_QUERY, V2_FLOOR, V2_HEAD } from './sql-statements.js';

type Row = Record<string, unknown>;

export interface DatabaseConstraintDiagnostic {
  sqlState: string;
  constraint?: string;
  table?: string;
  schema?: string;
}

/** Carries safe PostgreSQL constraint metadata to the request logger only. */
export class DatabaseConstraintError extends DomainError {
  readonly diagnostic: DatabaseConstraintDiagnostic;

  constructor(code: ErrorCode, message: string, error: unknown) {
    super(code, message);
    this.name = 'DatabaseConstraintError';
    this.diagnostic = databaseConstraintDiagnostic(error);
  }
}

interface TxContext {
  session: SqlSession;
  pending: Map<string, string>;
}

const SYNC_CHANNEL = 'devtodo_sync_changes';

export interface V2ChangeWrite {
  entityType: SyncChange['entityType'];
  entityId: string;
  entityVersion: number;
  operation: SyncChange['operation'];
  snapshot: unknown;
  committedAt: string;
}

export interface PostgresPage<T> {
  items: T[];
  nextCursor: string | null;
}

type PageCursor = {
  group: 'rank' | 'date' | 'event';
  value: string;
  id: string;
};

/**
 * The database adapter intentionally has no domain-table mirror. Reads are
 * owner-scoped SQL queries and every mutation, receipt, and change-feed row
 * is committed by the same PostgreSQL transaction.
 */
export class SqlStore implements Store {
  private readonly tx = new AsyncLocalStorage<TxContext>();
  private readonly database: SqlDatabase;
  private readonly clock: () => Date;
  private readonly changeRetentionDays: number;
  private readonly mutationReceiptRetentionDays: number;
  private readonly transactionTimeoutMs: number;
  private readonly listenEnabled: boolean;
  private readonly listeners = new Set<(ownerId: string, cursor: string) => void>();
  private listener: SqlSession | null = null;
  private listenerReconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private listenerConnecting = false;
  private listenerReconnectAttempt = 0;
  private closed = false;
  private ready = false;

  constructor(
    pointOfTruth: SqlDatabase | pg.Pool,
    options: {
      clock?: () => Date;
      changeRetentionDays?: number;
      mutationReceiptRetentionDays?: number;
      transactionTimeoutMs?: number;
      listenEnabled?: boolean;
    } = {},
  ) {
    this.database = isSqlDatabase(pointOfTruth) ? pointOfTruth : databaseFromPool(pointOfTruth);
    this.clock = options.clock ?? (() => new Date());
    this.changeRetentionDays = options.changeRetentionDays ?? 90;
    this.mutationReceiptRetentionDays = options.mutationReceiptRetentionDays ?? 90;
    this.transactionTimeoutMs = options.transactionTimeoutMs ?? 30_000;
    this.listenEnabled = options.listenEnabled ?? this.database.settings.listenEnabled;
  }

  get dialect(): SqlDatabase['dialect'] {
    return this.database.dialect;
  }

  /** Narrow bridge used by the v2 tree adapter; resolves to the ambient transaction. */
  async v2Query(
    text: string,
    values: unknown[] = [],
  ): Promise<{ rows: Row[]; rowCount: number | null }> {
    return this.query(text, values);
  }

  async init(): Promise<void> {
    this.closed = false;
    this.database.onConnectionError(this.handlePoolError);
    if (!(await databaseReady(this.database)))
      throw new Error(
        `${this.database.dialect === 'mysql' ? 'MySQL' : 'PostgreSQL'} schema is not ready; run the migrate job first`,
      );
    if (this.listenEnabled && this.database.dialect === 'postgres') await this.openListener();
    this.ready = true;
  }

  private readonly handlePoolError = (error: Error): void => {
    if (this.closed) return;
    this.ready = false;
    console.warn(
      JSON.stringify({
        event: 'database.pool_error',
        message: error.message,
        code: (error as Error & { code?: string }).code,
      }),
    );
  };

  private handleNotification(payload: string): void {
    try {
      const parsed = JSON.parse(payload) as { ownerId?: unknown; cursor?: unknown };
      if (typeof parsed.ownerId === 'string' && typeof parsed.cursor === 'string')
        this.notify(parsed.ownerId, parsed.cursor);
    } catch {
      /* Notifications are advisory; the pull cursor remains authoritative. */
    }
  }

  private async openListener(): Promise<void> {
    const session = await this.database.session();
    try {
      await session.listen?.(SYNC_CHANNEL, {
        onPayload: (payload) => this.handleNotification(payload),
        onFailure: (error) => this.handleListenerFailure(session, error),
      });
    } catch (error) {
      session.release(error instanceof Error ? error : new Error(String(error)));
      throw error;
    }
    this.listener = session;
  }

  private handleListenerFailure(session: SqlSession, error?: Error): void {
    if (this.listener !== session || this.closed) return;
    this.listener = null;
    try {
      session.release(error);
    } catch {
      /* The pool may already have removed a failed connection. */
    }
    this.scheduleListenerReconnect();
  }

  private scheduleListenerReconnect(): void {
    if (this.closed || this.listener || this.listenerReconnectTimer) return;
    const delay = Math.min(30_000, 1_000 * 2 ** Math.min(this.listenerReconnectAttempt, 5));
    this.listenerReconnectAttempt += 1;
    this.listenerReconnectTimer = setTimeout(() => {
      this.listenerReconnectTimer = undefined;
      void this.reconnectListener();
    }, delay);
    this.listenerReconnectTimer.unref?.();
  }

  private async reconnectListener(): Promise<void> {
    if (!this.listenEnabled || this.closed || this.listener || this.listenerConnecting) return;
    if (this.database.dialect !== 'postgres') return;
    this.listenerConnecting = true;
    try {
      const session = await this.database.session();
      if (this.closed) {
        session.release();
        return;
      }
      try {
        await session.listen?.(SYNC_CHANNEL, {
          onPayload: (payload) => this.handleNotification(payload),
          onFailure: (error) => this.handleListenerFailure(session, error),
        });
      } catch (error) {
        session.release(error instanceof Error ? error : new Error(String(error)));
        throw error;
      }
      this.listener = session;
      this.listenerReconnectAttempt = 0;
    } catch (error) {
      console.warn(
        JSON.stringify({ event: 'sync.listener_reconnect_failed', message: String(error) }),
      );
      this.scheduleListenerReconnect();
    } finally {
      this.listenerConnecting = false;
    }
  }

  isReady(): boolean {
    return this.ready;
  }

  async checkReady(): Promise<boolean> {
    try {
      await this.database.query('SELECT 1');
      this.ready = true;
      return true;
    } catch {
      this.ready = false;
      return false;
    }
  }

  async createNativeChallenge(origin: string, expiresAt: string): Promise<string> {
    const id = uuidv7();
    await this.query(
      'INSERT INTO native_auth_challenges (id, origin, expires_at) VALUES ($1, $2, $3)',
      [id, origin, expiresAt],
    );
    return id;
  }

  async consumeNativeChallenge(id: string, origin: string): Promise<boolean> {
    const result = await this.executeReturning(
      'DELETE FROM native_auth_challenges WHERE id = $1 AND origin = $2 AND expires_at > now() RETURNING id',
      [id, origin],
    );
    return result.rowCount === 1;
  }

  /** Best-effort warm-up after the schema check has succeeded. */
  async warmConnections(count: number): Promise<void> {
    await this.database.warm(count);
  }

  // MySQL has no DELETE ... RETURNING. Lock a bounded batch and advance the
  // owner floors and delete those exact rows in the same transaction. Readers
  // therefore see either the old feed or the new boundary, never a silent gap.
  private async pruneMysqlChanges(): Promise<number> {
    return this.withMutation(async () => {
      const { rows } = await this.query(
        `SELECT CAST(seq AS CHAR) AS change_seq, owner_id, protocol_version
         FROM sync_changes WHERE committed_at < NOW(6) - INTERVAL $1 DAY
         ORDER BY seq LIMIT 1000 FOR UPDATE SKIP LOCKED`,
        [this.changeRetentionDays],
      );
      if (!rows.length) return 0;
      const boundaries = new Map<string, string>();
      for (const row of rows) {
        if (Number(row.protocol_version) === 2)
          boundaries.set(String(row.owner_id), String(row.change_seq));
      }
      for (const [owner, floor] of [...boundaries].sort(([a], [b]) => a.localeCompare(b))) {
        await this.query(
          `INSERT INTO v2_sync_history (owner_id, floor_seq) VALUES ($1, $2)
           ON DUPLICATE KEY UPDATE floor_seq = GREATEST(floor_seq, CAST($2 AS UNSIGNED))`,
          [owner, floor],
        );
      }
      const ids = rows.map((row) => row.change_seq);
      const removed = await this.query(
        `DELETE FROM sync_changes WHERE seq IN (${ids.map((_, index) => `$${index + 1}`).join(',')})`,
        ids,
      );
      return removed.rowCount ?? 0;
    });
  }

  /** Bounded retention cleanup stays outside the request transaction. */
  async runMaintenance(): Promise<{
    syncChanges: number;
    mutationReceipts: number;
    nativeChallenges: number;
  }> {
    if (this.database.dialect === 'mysql') {
      const changes = await this.pruneMysqlChanges();
      const receipts = await this.query(
        'DELETE FROM client_mutations WHERE expires_at <= NOW(6) ORDER BY expires_at LIMIT 1000',
      );
      const challenges = await this.query(
        'DELETE FROM native_auth_challenges WHERE expires_at <= NOW(6) ORDER BY expires_at LIMIT 1000',
      );
      await this.query(
        'DELETE FROM mcp_auth_codes WHERE expires_at < NOW(6) - INTERVAL 1 DAY ORDER BY expires_at LIMIT 1000',
      );
      await this.query(
        'DELETE FROM mcp_refresh_tokens WHERE expires_at < NOW(6) - INTERVAL 1 DAY ORDER BY expires_at LIMIT 1000',
      );
      await this.query(
        'DELETE FROM mcp_audit_events WHERE created_at < NOW(6) - INTERVAL 90 DAY ORDER BY created_at LIMIT 1000',
      );
      return {
        syncChanges: changes,
        mutationReceipts: receipts.rowCount ?? 0,
        nativeChallenges: challenges.rowCount ?? 0,
      };
    }
    const result = await this.query(
      `WITH deleted_changes AS (
         DELETE FROM sync_changes WHERE seq IN (
           SELECT seq FROM sync_changes
           WHERE committed_at < now() - ($1::double precision * interval '1 day')
           ORDER BY seq LIMIT 1000 FOR UPDATE SKIP LOCKED
         ) RETURNING owner_id, seq, protocol_version
       ), advanced_floors AS (
         INSERT INTO v2_sync_history (owner_id, floor_seq)
         SELECT owner_id, MAX(seq) FROM deleted_changes WHERE protocol_version = 2
         GROUP BY owner_id ORDER BY owner_id
         ON CONFLICT (owner_id) DO UPDATE
         SET floor_seq = GREATEST(v2_sync_history.floor_seq, EXCLUDED.floor_seq)
       ), deleted_receipts AS (
         DELETE FROM client_mutations WHERE (owner_id, client_id, mutation_id) IN (
           SELECT owner_id, client_id, mutation_id FROM client_mutations
           WHERE expires_at <= now() ORDER BY expires_at LIMIT 1000 FOR UPDATE SKIP LOCKED
         ) RETURNING 1
       ), deleted_challenges AS (
         DELETE FROM native_auth_challenges WHERE id IN (
           SELECT id FROM native_auth_challenges
           WHERE expires_at <= now() ORDER BY expires_at LIMIT 1000 FOR UPDATE SKIP LOCKED
         ) RETURNING 1
       )
       SELECT (SELECT count(*) FROM deleted_changes)::int AS changes,
              (SELECT count(*) FROM deleted_receipts)::int AS receipts,
              (SELECT count(*) FROM deleted_challenges)::int AS challenges`,
      [this.changeRetentionDays],
    );
    await this.query(
      "DELETE FROM mcp_auth_codes WHERE id IN (SELECT id FROM mcp_auth_codes WHERE expires_at < now() - interval '1 day' ORDER BY expires_at LIMIT 1000 FOR UPDATE SKIP LOCKED)",
    );
    await this.query(
      "DELETE FROM mcp_refresh_tokens WHERE id IN (SELECT id FROM mcp_refresh_tokens WHERE expires_at < now() - interval '1 day' ORDER BY expires_at LIMIT 1000 FOR UPDATE SKIP LOCKED)",
    );
    await this.query(
      "DELETE FROM mcp_audit_events WHERE id IN (SELECT id FROM mcp_audit_events WHERE created_at < now() - interval '90 days' ORDER BY created_at LIMIT 1000 FOR UPDATE SKIP LOCKED)",
    );
    const row = result.rows[0];
    return {
      syncChanges: Number(row?.changes ?? 0),
      mutationReceipts: Number(row?.receipts ?? 0),
      nativeChallenges: Number(row?.challenges ?? 0),
    };
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.listenerReconnectTimer) {
      clearTimeout(this.listenerReconnectTimer);
      this.listenerReconnectTimer = undefined;
    }
    const listener = this.listener;
    this.listener = null;
    if (listener) {
      try {
        await listener.unlisten?.(SYNC_CHANNEL);
      } catch {
        /* Preserve shutdown even when the listener connection is already closed. */
      }
      listener.release();
    }
    this.listenerReconnectAttempt = 0;
    this.ready = false;
    await this.database.end();
  }

  async withMutation<T>(fn: () => T | Promise<T>): Promise<T> {
    const nested = this.tx.getStore();
    if (nested) return await fn();
    const session = await this.database.session();
    const context: TxContext = { session, pending: new Map() };
    try {
      await session.begin();
      if (session.dialect === 'postgres') {
        await session.query(`SET LOCAL statement_timeout = ${this.transactionTimeoutMs}`);
        await session.query(
          `SET LOCAL idle_in_transaction_session_timeout = ${this.transactionTimeoutMs}`,
        );
      }
      const value = await this.tx.run(context, async () => {
        const result = await fn();
        for (const [ownerId, cursor] of context.pending)
          await this.publishCursor(session, ownerId, cursor);
        await session.commit();
        // PostgreSQL delivers the commit notification through its LISTEN
        // connection. MySQL has no NOTIFY, so the in-process observers are the
        // only fan-out and must fire after the commit succeeded.
        if (session.dialect !== 'postgres')
          for (const [ownerId, cursor] of context.pending) this.notify(ownerId, cursor);
        return result;
      });
      return value;
    } catch (error) {
      try {
        await session.rollback();
      } catch {
        /* Preserve the original error. */
      }
      if (error instanceof DomainError) throw error;
      throwSql(error, '数据库事务被拒绝', 'MUTATION_REJECTED');
    } finally {
      session.release();
    }
  }

  private async readSnapshot<T>(fn: () => T | Promise<T>): Promise<T> {
    const nested = this.tx.getStore();
    if (nested) return await fn();
    const session = await this.database.session();
    const context: TxContext = { session, pending: new Map() };
    try {
      await session.begin({ readOnly: true });
      const value = await this.tx.run(context, fn);
      await session.commit();
      return value;
    } catch (error) {
      try {
        await session.rollback();
      } catch {
        /* Preserve the original error. */
      }
      throw error;
    } finally {
      session.release();
    }
  }

  private async publishCursor(session: SqlSession, ownerId: string, cursor: string): Promise<void> {
    // MySQL has no NOTIFY; the in-process listener already fired through the
    // pending map, and multi-instance fan-out is Redis' job when configured.
    if (session.dialect !== 'postgres') return;
    await session.query('SELECT pg_notify($1, $2)', [
      SYNC_CHANNEL,
      JSON.stringify({ ownerId, cursor }),
    ]);
  }

  private async query(
    text: string,
    values: unknown[] = [],
  ): Promise<{ rows: Row[]; rowCount: number | null; insertId?: string }> {
    const session = this.tx.getStore()?.session;
    return session ? session.query(text, values) : this.database.query(text, values);
  }

  /**
   * Run a statement that ends with RETURNING.
   *
   * PostgreSQL answers in one round trip. MySQL has no RETURNING, so the
   * statement runs first and the row is read back by primary key. Inside a
   * transaction the read-back observes the write; outside one it is the only
   * way to return server-defaulted columns.
   */
  private async executeReturning(
    sql: string,
    values: unknown[] = [],
    key?: ReturningKey,
  ): Promise<{ rows: Row[]; rowCount: number | null }> {
    if (this.database.dialect === 'postgres') return this.query(sql, values);
    const match = /RETURNING\s+([\s\S]+)$/i.exec(sql);
    if (!match) throw new Error('executeReturning requires a RETURNING clause');
    const columns = match[1]!.trim();
    const statement = sql.slice(0, match.index).trimEnd();
    const written = await this.query(statement, values);
    const derived = key ?? deriveReturningKey(statement, values);
    if (!derived)
      throw new Error(`executeReturning cannot derive the row key: ${statement.slice(0, 70)}`);
    if (derived.deleted) {
      // A DELETEd row can never be read back; rowCount carries the outcome.
      const first = derived.where[0];
      return {
        rows: (written.rowCount ?? 0) > 0 && first ? [{ [first.column]: first.value }] : [],
        rowCount: written.rowCount,
      };
    }
    const predicate = derived.where.map((entry, index) => `${entry.column} = $${index + 1}`);
    const selected = await this.query(
      `SELECT ${columns} FROM ${derived.table} WHERE ${predicate.join(' AND ')}`,
      derived.where.map((entry) => entry.value),
    );
    return { rows: selected.rows, rowCount: selected.rowCount };
  }

  async v2LockOwner(ownerId: string): Promise<void> {
    if (this.database.dialect === 'postgres')
      await this.query(
        "SELECT pg_advisory_xact_lock(hashtextextended('devtodo:owner:' || $1, 0))",
        [ownerId],
      );
    await this.lockOwner(ownerId);
  }

  async v2ReadSnapshot<T>(fn: () => T | Promise<T>): Promise<T> {
    return this.readSnapshot(fn);
  }

  async appendV2Change(
    ownerId: string,
    entityType: SyncChange['entityType'],
    entityId: string,
    entityVersion: number,
    operation: SyncChange['operation'],
    snapshot: unknown,
  ): Promise<string> {
    return this.appendChange(ownerId, entityType, entityId, entityVersion, operation, snapshot, 2);
  }

  /**
   * Insert a whole mutation's change rows in one round trip. A single-row
   * batch deliberately goes through appendV2Change() so existing failure
   * injection and instrumentation keep working.
   */
  async appendV2Changes(ownerId: string, changes: V2ChangeWrite[]): Promise<string | undefined> {
    if (!changes.length) return undefined;
    const first = changes[0]!;
    if (changes.length === 1)
      return this.appendV2Change(
        ownerId,
        first.entityType,
        first.entityId,
        first.entityVersion,
        first.operation,
        first.snapshot,
      );
    let cursor = '0';
    if (this.database.dialect === 'mysql') {
      const tuples: string[] = [];
      const values: unknown[] = [];
      for (const change of changes) {
        const base = values.length;
        const at = (offset: number) => `$${base + offset}`;
        tuples.push(
          `(${at(1)}, ${at(2)}, ${at(3)}, ${at(4)}, ${at(5)}, CAST(${at(6)} AS JSON), ${at(7)}, 2)`,
        );
        values.push(
          ownerId,
          change.entityType,
          change.entityId,
          change.entityVersion,
          change.operation,
          JSON.stringify(change.snapshot ?? null),
          change.committedAt,
        );
      }
      const inserted = await this.query(
        `INSERT INTO sync_changes (owner_id, entity_type, entity_id, entity_version, operation, snapshot, committed_at, protocol_version) VALUES ${tuples.join(',')}`,
        values,
      );
      const start = BigInt(inserted.insertId ?? '0');
      const count = BigInt(inserted.rowCount ?? changes.length);
      if (start === 0n) return undefined;
      cursor = (start + count - 1n).toString();
    } else {
      const payload = changes.map((change) => ({
        entity_type: change.entityType,
        entity_id: change.entityId,
        entity_version: change.entityVersion,
        operation: change.operation,
        snapshot: change.snapshot,
        committed_at: change.committedAt,
      }));
      const result = await this.query(
        `INSERT INTO sync_changes (owner_id, entity_type, entity_id, entity_version, operation, snapshot, committed_at, protocol_version)
         SELECT $1, x.entity_type, x.entity_id, x.entity_version, x.operation, x.snapshot, x.committed_at, 2
         FROM jsonb_to_recordset($2::jsonb) AS x(
           entity_type text, entity_id uuid, entity_version integer, operation text,
           snapshot jsonb, committed_at timestamptz
         )
         RETURNING seq`,
        [ownerId, JSON.stringify(payload)],
      );
      for (const row of result.rows)
        if (BigInt(String(row['seq'])) > BigInt(cursor)) cursor = String(row['seq']);
      if (cursor === '0') return undefined;
    }
    const context = this.tx.getStore();
    if (context) context.pending.set(ownerId, cursor);
    else this.notify(ownerId, cursor);
    return cursor;
  }

  async createSavepoint(name: string): Promise<void> {
    await this.query(`SAVEPOINT ${savepointName(name)}`);
  }

  async releaseSavepoint(name: string): Promise<void> {
    await this.query(`RELEASE SAVEPOINT ${savepointName(name)}`);
  }

  async rollbackToSavepoint(name: string): Promise<void> {
    await this.query(`ROLLBACK TO SAVEPOINT ${savepointName(name)}`);
  }

  private now(): string {
    return this.clock().toISOString();
  }

  /**
   * Conflict handling for "insert only when the active row does not exist".
   * MySQL has no partial unique index, so the schema uses a generated column
   * that is NULL once deleted_at is set; `ON DUPLICATE KEY UPDATE id = id`
   * makes the duplicate a no-op while still reporting 0 affected rows.
   */
  private doNothingOnConflict(columns: string, predicate = 'deleted_at IS NULL'): string {
    return this.database.dialect === 'mysql'
      ? 'ON DUPLICATE KEY UPDATE id = id '
      : `ON CONFLICT (${columns}) WHERE ${predicate} DO NOTHING `;
  }

  private async appendChange(
    ownerId: string,
    entityType: SyncChange['entityType'],
    entityId: string,
    entityVersion: number,
    operation: SyncChange['operation'],
    snapshot: unknown,
    protocolVersion: 1 | 2 = 1,
  ): Promise<string> {
    let cursor: string;
    if (this.database.dialect === 'mysql') {
      const inserted = await this.query(
        'INSERT INTO sync_changes (owner_id, entity_type, entity_id, entity_version, operation, snapshot, committed_at, protocol_version) VALUES ($1, $2, $3, $4, $5, CAST($6 AS JSON), $7, $8)',
        [
          ownerId,
          entityType,
          entityId,
          entityVersion,
          operation,
          JSON.stringify(snapshot ?? null),
          this.now(),
          protocolVersion,
        ],
      );
      cursor = inserted.insertId ?? '0';
    } else {
      const result = await this.query(
        'INSERT INTO sync_changes (owner_id, entity_type, entity_id, entity_version, operation, snapshot, committed_at, protocol_version) ' +
          'VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8) RETURNING seq',
        [
          ownerId,
          entityType,
          entityId,
          entityVersion,
          operation,
          JSON.stringify(snapshot),
          this.now(),
          protocolVersion,
        ],
      );
      cursor = String(result.rows[0]!.seq);
    }
    const context = this.tx.getStore();
    if (context) context.pending.set(ownerId, cursor);
    else this.notify(ownerId, cursor);
    return cursor;
  }

  private async owner(ownerId: string, lock = false): Promise<UserRecord> {
    const result = await this.query(
      'SELECT id, username, password_hash, next_misc_task_number, created_at, updated_at, disabled_at ' +
        'FROM users WHERE id = $1' +
        (lock ? ' FOR UPDATE' : ''),
      [ownerId],
    );
    const row = result.rows[0];
    if (!row || row.disabled_at) throw new DomainError('AUTH_REQUIRED', '账户不可用');
    return userRecord(row);
  }

  private async lockOwner(ownerId: string): Promise<UserRecord> {
    return this.owner(ownerId, true);
  }

  async hasOwner(): Promise<boolean> {
    const result = await this.query('SELECT 1 FROM users WHERE disabled_at IS NULL LIMIT 1');
    return result.rowCount === 1;
  }

  async getUserRecord(ownerId: string): Promise<UserRecord> {
    return this.owner(ownerId);
  }

  async getUser(ownerId: string): Promise<UserDto> {
    return userDto(await this.owner(ownerId));
  }

  async findUserByUsername(username: string): Promise<UserRecord | undefined> {
    const result = await this.query(
      'SELECT id, username, password_hash, next_misc_task_number, created_at, updated_at, disabled_at ' +
        'FROM users WHERE username = $1',
      [normalizeUsername(username)],
    );
    return result.rows[0] ? userRecord(result.rows[0]) : undefined;
  }

  async createOwner(username: string, passwordHash: string): Promise<UserDto> {
    // PostgreSQL serialises concurrent bootstraps with an advisory lock; MySQL
    // relies on the unique username index (only one bootstrap can win).
    if (this.database.dialect === 'postgres')
      await this.query("SELECT pg_advisory_xact_lock(hashtextextended('devtodo:bootstrap', 0))");
    if (await this.hasOwner())
      throw new DomainError('BOOTSTRAP_ALREADY_COMPLETED', 'Owner 已初始化');
    const normalizedUsername = normalizeUsername(username);
    if (!normalizedUsername || normalizedUsername.length > 64)
      throw new DomainError('VALIDATION_FAILED', '用户名无效');
    const id = uuidv7();
    const now = this.now();
    try {
      const result = await this.executeReturning(
        'INSERT INTO users (id, username, password_hash, next_misc_task_number, created_at, updated_at) ' +
          'VALUES ($1, $2, $3, 1, $4, $4) ' +
          'RETURNING id, username, password_hash, next_misc_task_number, created_at, updated_at, disabled_at',
        [id, normalizedUsername, passwordHash, now],
      );
      await this.query(
        'INSERT INTO user_settings ' +
          '(owner_id, timezone, week_starts_on, default_capture_target, version, created_at, updated_at) ' +
          "VALUES ($1, 'Asia/Shanghai', 1, 'ROOT', 1, $2, $2)",
        [id, now],
      );
      await this.appendChange(id, 'settings', id, 1, 'upsert', {
        ownerId: id,
        timezone: 'Asia/Shanghai',
        weekStartsOn: 1,
        defaultCaptureTarget: 'GLOBAL_MISC',
        version: 1,
        updatedAt: now,
      });
      return userDto(userRecord(result.rows[0]!));
    } catch (error) {
      throwSql(error, '用户名已存在或 Owner 初始化失败');
    }
  }

  async getSettings(ownerId: string): Promise<SettingsDto> {
    await this.owner(ownerId);
    return settingsDto(await this.settingsRecord(ownerId));
  }

  async updateSettings(
    ownerId: string,
    patch: Partial<Pick<SettingsDto, 'timezone' | 'weekStartsOn' | 'defaultCaptureTarget'>>,
    baseVersion: number,
  ): Promise<SettingsDto> {
    await this.lockOwner(ownerId);
    const current = await this.settingsRecord(ownerId, true);
    assertVersion(current.version, baseVersion, settingsDto(current));
    const timezone = patch.timezone ?? current.timezone;
    if (!isValidTimezone(timezone)) throw new DomainError('VALIDATION_FAILED', '无效的 IANA 时区');
    const weekStartsOn = patch.weekStartsOn ?? current.weekStartsOn;
    if (weekStartsOn !== 0 && weekStartsOn !== 1)
      throw new DomainError('VALIDATION_FAILED', '每周起始日无效');
    const requestedCaptureTarget = patch.defaultCaptureTarget ?? current.defaultCaptureTarget;
    const defaultCaptureTarget =
      requestedCaptureTarget === 'GLOBAL_MISC'
        ? 'ROOT'
        : requestedCaptureTarget === 'RECENT_CONTEXT'
          ? 'RECENT_FOLDER'
          : requestedCaptureTarget;
    if (!['ROOT', 'RECENT_FOLDER'].includes(defaultCaptureTarget))
      throw new DomainError('VALIDATION_FAILED', '默认捕获位置无效');
    const result = await this.executeReturning(
      'UPDATE user_settings SET timezone = $2, week_starts_on = $3, default_capture_target = $4, ' +
        'version = version + 1, updated_at = $5 ' +
        'WHERE owner_id = $1 AND version = $6 ' +
        'RETURNING owner_id, timezone, week_starts_on, default_capture_target, version, created_at, updated_at, deleted_at',
      [ownerId, timezone, weekStartsOn, defaultCaptureTarget, this.now(), baseVersion],
      { table: 'user_settings', where: [{ column: 'owner_id', value: ownerId }] },
    );
    if (!result.rows[0])
      throw new DomainError('VERSION_CONFLICT', '实体版本已变化', {
        server: settingsDto(await this.settingsRecord(ownerId)),
      });
    const next = settingsRecord(result.rows[0]);
    const dto = settingsDto(next);
    await this.appendChange(ownerId, 'settings', ownerId, next.version, 'upsert', dto);
    return dto;
  }

  async createDevice(
    ownerId: string,
    id: string | undefined,
    name: string,
    platform: string,
  ): Promise<DeviceDto> {
    await this.lockOwner(ownerId);
    const existing = id ? await this.deviceById(id) : undefined;
    if (existing && existing.ownerId !== ownerId)
      throw new DomainError('MUTATION_REJECTED', '设备 ID 已属于其他 Owner');
    const now = this.now();
    if (existing) {
      const result = await this.executeReturning(
        'UPDATE devices SET name = $2, platform = $3, last_seen_at = $4, revoked_at = NULL ' +
          'WHERE id = $1 RETURNING id, owner_id, name, platform, last_seen_at, created_at, revoked_at',
        [id, name, platform, now],
      );
      return deviceDto(deviceRecord(requireUpdatedRow(result, '设备版本已变化')));
    }
    try {
      const result = await this.executeReturning(
        'INSERT INTO devices (id, owner_id, name, platform, last_seen_at, created_at) ' +
          'VALUES ($1, $2, $3, $4, $5, $5) ' +
          'RETURNING id, owner_id, name, platform, last_seen_at, created_at, revoked_at',
        [id ?? uuidv7(), ownerId, name, platform, now],
      );
      return deviceDto(deviceRecord(result.rows[0]!));
    } catch (error) {
      throwSql(error, '设备 ID 已存在');
    }
  }

  async getDevice(ownerId: string, id: string): Promise<DeviceRecord> {
    const device = await this.deviceById(id);
    if (!device || device.ownerId !== ownerId)
      throw new DomainError('AUTH_SESSION_REVOKED', '设备会话已撤销');
    return device;
  }

  async listDevices(ownerId: string): Promise<DeviceDto[]> {
    await this.owner(ownerId);
    const result = await this.query(
      'SELECT id, owner_id, name, platform, last_seen_at, created_at, revoked_at ' +
        'FROM devices WHERE owner_id = $1 ORDER BY last_seen_at DESC, id',
      [ownerId],
    );
    return result.rows.map((row) => deviceDto(deviceRecord(row)));
  }

  async revokeDevice(ownerId: string, id: string): Promise<void> {
    await this.lockOwner(ownerId);
    await this.getDevice(ownerId, id);
    const revokedAt = this.now();
    await this.query('UPDATE devices SET revoked_at = $3 WHERE owner_id = $1 AND id = $2', [
      ownerId,
      id,
      revokedAt,
    ]);
    await this.query(
      'UPDATE refresh_sessions SET revoked_at = $3 WHERE owner_id = $1 AND device_id = $2',
      [ownerId, id, revokedAt],
    );
  }

  async createSession(
    ownerId: string,
    deviceId: string,
    tokenHash: string,
    expiresAt: string,
  ): Promise<RefreshSessionRecord> {
    const device = await this.getDevice(ownerId, deviceId);
    if (device.revokedAt) throw new DomainError('AUTH_SESSION_REVOKED', '设备会话已撤销');
    const result = await this.executeReturning(
      'INSERT INTO refresh_sessions ' +
        '(id, owner_id, device_id, token_hash, expires_at, created_at) ' +
        'VALUES ($1, $2, $3, $4, $5, $6) ' +
        'RETURNING id, owner_id, device_id, token_hash, expires_at, replaced_by_id, used_at, revoked_at, created_at',
      [uuidv7(), ownerId, deviceId, tokenHash, expiresAt, this.now()],
    );
    return sessionRecord(result.rows[0]!);
  }

  async findSessionByHash(tokenHash: string): Promise<RefreshSessionRecord | undefined> {
    const result = await this.query(
      'SELECT id, owner_id, device_id, token_hash, expires_at, replaced_by_id, used_at, revoked_at, created_at ' +
        'FROM refresh_sessions WHERE token_hash = $1 FOR UPDATE',
      [tokenHash],
    );
    return result.rows[0] ? sessionRecord(result.rows[0]) : undefined;
  }

  async rotateSession(
    sessionId: string,
    nextTokenHash: string,
    expiresAt: string,
  ): Promise<{ session: RefreshSessionRecord; device: DeviceRecord }> {
    const result = await this.query(
      'SELECT id, owner_id, device_id, token_hash, expires_at, replaced_by_id, used_at, revoked_at, created_at ' +
        'FROM refresh_sessions WHERE id = $1 FOR UPDATE',
      [sessionId],
    );
    if (!result.rows[0]) throw new DomainError('AUTH_SESSION_REVOKED', '会话不存在或已撤销');
    const session = sessionRecord(result.rows[0]);
    const device = await this.getDevice(session.ownerId, session.deviceId);
    const next = await this.createSession(
      session.ownerId,
      session.deviceId,
      nextTokenHash,
      expiresAt,
    );
    const now = this.now();
    await this.query(
      'UPDATE refresh_sessions SET used_at = $2, replaced_by_id = $3 WHERE id = $1',
      [sessionId, now, next.id],
    );
    await this.query('UPDATE devices SET last_seen_at = $2 WHERE id = $1', [device.id, now]);
    return { session: next, device: { ...device, lastSeenAt: now } };
  }

  async revokeSessionChain(session: RefreshSessionRecord): Promise<void> {
    await this.query(
      'UPDATE refresh_sessions SET revoked_at = $3 ' +
        'WHERE owner_id = $1 AND device_id = $2 AND revoked_at IS NULL',
      [session.ownerId, session.deviceId, this.now()],
    );
  }

  async createMcpOAuthClient(client: McpOAuthClientRecord): Promise<McpOAuthClientRecord> {
    await this.query(
      'INSERT INTO mcp_oauth_clients ' +
        '(client_id, client_name, redirect_uris, application_type, token_endpoint_auth_method, client_secret_hash, created_at, updated_at) ' +
        'VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
      [
        client.clientId,
        client.clientName,
        JSON.stringify(client.redirectUris),
        client.applicationType,
        client.tokenEndpointAuthMethod,
        client.clientSecretHash,
        client.createdAt,
        client.updatedAt,
      ],
    );
    return client;
  }

  async findMcpOAuthClient(clientId: string): Promise<McpOAuthClientRecord | undefined> {
    const result = await this.query(
      'SELECT client_id, client_name, redirect_uris, application_type, token_endpoint_auth_method, client_secret_hash, created_at, updated_at ' +
        'FROM mcp_oauth_clients WHERE client_id = $1',
      [clientId],
    );
    return result.rows[0] ? mcpClientRecord(result.rows[0]) : undefined;
  }

  async createMcpConnection(connection: McpConnectionRecord): Promise<McpConnectionRecord> {
    await this.owner(connection.ownerId);
    await this.query(
      'INSERT INTO mcp_connections ' +
        '(id, owner_id, client_id, name, scopes, created_at, updated_at, last_used_at, revoked_at) ' +
        'VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)',
      [
        connection.id,
        connection.ownerId,
        connection.clientId,
        connection.name,
        JSON.stringify(connection.scopes),
        connection.createdAt,
        connection.updatedAt,
        connection.lastUsedAt,
        connection.revokedAt,
      ],
    );
    return connection;
  }

  async getMcpConnection(id: string): Promise<McpConnectionRecord | undefined> {
    const result = await this.query(
      'SELECT id, owner_id, client_id, name, scopes, created_at, updated_at, last_used_at, revoked_at ' +
        'FROM mcp_connections WHERE id = $1',
      [id],
    );
    return result.rows[0] ? mcpConnectionRecord(result.rows[0]) : undefined;
  }

  async listMcpConnections(ownerId: string): Promise<McpConnectionRecord[]> {
    await this.owner(ownerId);
    const result = await this.query(
      'SELECT id, owner_id, client_id, name, scopes, created_at, updated_at, last_used_at, revoked_at ' +
        'FROM mcp_connections WHERE owner_id = $1 ORDER BY created_at DESC, id ASC',
      [ownerId],
    );
    return result.rows.map((row) => mcpConnectionRecord(row));
  }

  async updateMcpConnectionLastUsed(id: string, at: string): Promise<void> {
    await this.query(
      'UPDATE mcp_connections SET last_used_at = $2, updated_at = $2 WHERE id = $1 AND revoked_at IS NULL',
      [id, at],
    );
  }

  async revokeMcpConnection(
    ownerId: string,
    id: string,
    revokedAt: string,
  ): Promise<McpConnectionRecord> {
    const existing = await this.getMcpConnection(id);
    if (!existing || existing.ownerId !== ownerId)
      throw new DomainError('ENTITY_NOT_FOUND', 'MCP 连接不存在');
    return (await this.revokeMcpConnectionById(id, revokedAt))!;
  }

  async revokeMcpConnectionById(
    id: string,
    revokedAt: string,
  ): Promise<McpConnectionRecord | undefined> {
    const existing = await this.getMcpConnection(id);
    if (!existing) return undefined;
    await this.query(
      'UPDATE mcp_connections SET revoked_at = COALESCE(revoked_at, $2), updated_at = COALESCE(revoked_at, $2) WHERE id = $1',
      [id, revokedAt],
    );
    await this.revokeMcpRefreshTokensByConnection(id, revokedAt);
    return this.getMcpConnection(id);
  }

  async createMcpAccessToken(token: McpAccessTokenRecord): Promise<McpAccessTokenRecord> {
    await this.owner(token.ownerId);
    await this.query(
      'INSERT INTO mcp_access_tokens ' +
        '(id, owner_id, name, scopes, token_hash, expires_at, last_used_at, revoked_at, created_at, updated_at) ' +
        'VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)',
      [
        token.id,
        token.ownerId,
        token.name,
        JSON.stringify(token.scopes),
        token.tokenHash,
        token.expiresAt,
        token.lastUsedAt,
        token.revokedAt,
        token.createdAt,
        token.updatedAt,
      ],
    );
    return token;
  }

  private async loadMcpAccessToken(id: string): Promise<McpAccessTokenRecord | undefined> {
    const result = await this.query(
      'SELECT id, owner_id, name, scopes, token_hash, expires_at, last_used_at, revoked_at, created_at, updated_at ' +
        'FROM mcp_access_tokens WHERE id = $1',
      [id],
    );
    return result.rows[0] ? mcpAccessTokenRecord(result.rows[0]) : undefined;
  }

  async findMcpAccessTokenByHash(tokenHash: string): Promise<McpAccessTokenRecord | undefined> {
    const result = await this.query(
      'SELECT id, owner_id, name, scopes, token_hash, expires_at, last_used_at, revoked_at, created_at, updated_at ' +
        'FROM mcp_access_tokens WHERE token_hash = $1',
      [tokenHash],
    );
    return result.rows[0] ? mcpAccessTokenRecord(result.rows[0]) : undefined;
  }

  async listMcpAccessTokens(ownerId: string): Promise<McpAccessTokenRecord[]> {
    await this.owner(ownerId);
    const result = await this.query(
      'SELECT id, owner_id, name, scopes, token_hash, expires_at, last_used_at, revoked_at, created_at, updated_at ' +
        'FROM mcp_access_tokens WHERE owner_id = $1 ORDER BY created_at DESC, id ASC',
      [ownerId],
    );
    return result.rows.map((row) => mcpAccessTokenRecord(row));
  }

  async updateMcpAccessTokenLastUsed(id: string, at: string): Promise<void> {
    await this.query(
      'UPDATE mcp_access_tokens SET last_used_at = $2, updated_at = $2 WHERE id = $1 AND revoked_at IS NULL',
      [id, at],
    );
  }

  async revokeMcpAccessToken(
    ownerId: string,
    id: string,
    revokedAt: string,
  ): Promise<McpAccessTokenRecord> {
    const existing = await this.loadMcpAccessToken(id);
    if (!existing || existing.ownerId !== ownerId)
      throw new DomainError('ENTITY_NOT_FOUND', 'MCP 令牌不存在');
    await this.query(
      'UPDATE mcp_access_tokens SET revoked_at = COALESCE(revoked_at, $2), updated_at = COALESCE(revoked_at, $2) WHERE id = $1',
      [id, revokedAt],
    );
    return (await this.loadMcpAccessToken(id))!;
  }

  async createMcpAuthCode(code: McpAuthCodeRecord): Promise<McpAuthCodeRecord> {
    await this.owner(code.ownerId);
    await this.query(
      'INSERT INTO mcp_auth_codes ' +
        '(id, code_hash, client_id, owner_id, redirect_uri, scopes, code_challenge, resource, connection_name, expires_at, used_at, created_at) ' +
        'VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)',
      [
        code.id,
        code.codeHash,
        code.clientId,
        code.ownerId,
        code.redirectUri,
        JSON.stringify(code.scopes),
        code.codeChallenge,
        code.resource,
        code.connectionName,
        code.expiresAt,
        code.usedAt,
        code.createdAt,
      ],
    );
    return code;
  }

  async findMcpAuthCodeByHash(codeHash: string): Promise<McpAuthCodeRecord | undefined> {
    const result = await this.query(
      'SELECT id, code_hash, client_id, owner_id, redirect_uri, scopes, code_challenge, resource, connection_name, expires_at, used_at, created_at ' +
        'FROM mcp_auth_codes WHERE code_hash = $1 FOR UPDATE',
      [codeHash],
    );
    return result.rows[0] ? mcpAuthCodeRecord(result.rows[0]) : undefined;
  }

  async markMcpAuthCodeUsed(id: string, usedAt: string): Promise<void> {
    await this.query('UPDATE mcp_auth_codes SET used_at = $2 WHERE id = $1 AND used_at IS NULL', [
      id,
      usedAt,
    ]);
  }

  async createMcpRefreshToken(token: McpRefreshTokenRecord): Promise<McpRefreshTokenRecord> {
    await this.owner(token.ownerId);
    await this.query(
      'INSERT INTO mcp_refresh_tokens ' +
        '(id, connection_id, owner_id, client_id, token_hash, expires_at, used_at, replaced_by_id, revoked_at, created_at) ' +
        'VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)',
      [
        token.id,
        token.connectionId,
        token.ownerId,
        token.clientId,
        token.tokenHash,
        token.expiresAt,
        token.usedAt,
        token.replacedById,
        token.revokedAt,
        token.createdAt,
      ],
    );
    return token;
  }

  async findMcpRefreshTokenByHash(tokenHash: string): Promise<McpRefreshTokenRecord | undefined> {
    const result = await this.query(
      'SELECT id, connection_id, owner_id, client_id, token_hash, expires_at, used_at, replaced_by_id, revoked_at, created_at ' +
        'FROM mcp_refresh_tokens WHERE token_hash = $1 FOR UPDATE',
      [tokenHash],
    );
    return result.rows[0] ? mcpRefreshTokenRecord(result.rows[0]) : undefined;
  }

  async markMcpRefreshTokenUsed(id: string, usedAt: string, replacedById: string): Promise<void> {
    await this.query(
      'UPDATE mcp_refresh_tokens SET used_at = $2, replaced_by_id = $3 WHERE id = $1',
      [id, usedAt, replacedById],
    );
  }

  async updateMcpRefreshTokenExpiry(id: string, expiresAt: string): Promise<void> {
    await this.query(
      'UPDATE mcp_refresh_tokens SET expires_at = $2 WHERE id = $1 AND revoked_at IS NULL',
      [id, expiresAt],
    );
  }

  async revokeMcpRefreshTokensByConnection(connectionId: string, revokedAt: string): Promise<void> {
    await this.query(
      'UPDATE mcp_refresh_tokens SET revoked_at = $2 WHERE connection_id = $1 AND revoked_at IS NULL',
      [connectionId, revokedAt],
    );
  }

  async appendMcpAuditEvent(event: McpAuditEventRecord): Promise<void> {
    await this.query(
      'INSERT INTO mcp_audit_events ' +
        '(id, owner_id, client_id, connection_id, event, tool_name, outcome, request_id, created_at) ' +
        'VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)',
      [
        event.id,
        event.ownerId,
        event.clientId,
        event.connectionId,
        event.event,
        event.toolName,
        event.outcome,
        event.requestId,
        event.createdAt,
      ],
    );
  }

  async listMcpAuditEvents(ownerId: string, limit = 100): Promise<McpAuditEventRecord[]> {
    const bounded = Math.max(1, Math.min(Math.trunc(limit), 500));
    const result = await this.query(
      'SELECT id, owner_id, client_id, connection_id, event, tool_name, outcome, request_id, created_at ' +
        'FROM mcp_audit_events WHERE owner_id = $1 ORDER BY created_at DESC, id DESC LIMIT $2',
      [ownerId, bounded],
    );
    return result.rows.map((row) => mcpAuditEventRecord(row));
  }

  async createProject(
    ownerId: string,
    name: string,
    taskPrefix: string,
    id?: string,
  ): Promise<ProjectDto> {
    await this.lockOwner(ownerId);
    const normalizedName = name.trim();
    const normalizedPrefix = taskPrefix.trim().toUpperCase();
    if (
      !normalizedName ||
      normalizedName.length > 160 ||
      !/^[A-Z][A-Z0-9]{1,9}$/.test(normalizedPrefix)
    )
      throw new DomainError('VALIDATION_FAILED', '项目名称或代号无效');
    const existing = await this.query(
      'SELECT 1 FROM projects WHERE owner_id = $1 AND task_prefix = $2 AND deleted_at IS NULL',
      [ownerId, normalizedPrefix],
    );
    if (existing.rowCount) throw new DomainError('VALIDATION_FAILED', '项目代号已存在');
    const result = await this.executeReturning(
      'INSERT INTO projects ' +
        '(id, owner_id, name, task_prefix, next_task_number, rank, version, created_at, updated_at) ' +
        'VALUES ($1, $2, $3, $4, 1, (SELECT COALESCE(MAX(project.rank), 0) + 1024 FROM projects project WHERE project.owner_id = $2 AND project.deleted_at IS NULL), 1, $5, $5) ' +
        'RETURNING id, owner_id, name, task_prefix, next_task_number, rank, version, created_at, updated_at, deleted_at',
      [newEntityId(id), ownerId, normalizedName, normalizedPrefix, this.now()],
    );
    const project = projectRecord(result.rows[0]!);
    const dto = projectDto(project);
    await this.appendChange(ownerId, 'project', project.id, 1, 'upsert', dto);
    return dto;
  }

  async listProjects(ownerId: string): Promise<ProjectDto[]> {
    await this.owner(ownerId);
    const result = await this.query(
      'SELECT id, owner_id, name, task_prefix, next_task_number, rank, version, created_at, updated_at, deleted_at ' +
        'FROM projects WHERE owner_id = $1 AND deleted_at IS NULL ORDER BY rank, id',
      [ownerId],
    );
    return result.rows.map((row) => projectDto(projectRecord(row)));
  }

  async listProjectTaskCounts(ownerId: string): Promise<ProjectTaskCountDto[]> {
    await this.owner(ownerId);
    const result = await this.query(
      'SELECT p.id AS project_id, ' +
        "SUM(CASE WHEN t.status <> 'DONE' THEN 1 ELSE 0 END)::int AS open_count, " +
        "SUM(CASE WHEN t.status = 'DONE' THEN 1 ELSE 0 END)::int AS done_count " +
        'FROM projects p ' +
        'LEFT JOIN tasks t ON t.owner_id = p.owner_id AND t.project_id = p.id ' +
        'AND t.deleted_at IS NULL ' +
        'WHERE p.owner_id = $1 AND p.deleted_at IS NULL GROUP BY p.id, p.rank ORDER BY p.rank, p.id',
      [ownerId],
    );
    return result.rows.map((row) => ({
      projectId: String(row.project_id),
      openCount: Number(row.open_count),
      doneCount: Number(row.done_count),
    }));
  }

  async listProjectsPage(
    ownerId: string,
    cursor?: string,
    limit = 100,
  ): Promise<PostgresPage<ProjectDto>> {
    const pageSize = checkedPageLimit(limit);
    await this.owner(ownerId);
    const values: unknown[] = [ownerId];
    const where = ['owner_id = $1', 'deleted_at IS NULL'];
    const after = cursor ? requirePageCursor(cursor, 'rank') : undefined;
    if (after) appendRankCursor(where, values, 'rank', 'id', after);
    values.push(pageSize + 1);
    const result = await this.query(
      'SELECT id, owner_id, name, task_prefix, next_task_number, rank, version, created_at, updated_at, deleted_at ' +
        'FROM projects WHERE ' +
        where.join(' AND ') +
        ' ORDER BY rank, id LIMIT $' +
        values.length,
      values,
    );
    return makePage(
      result.rows.map((row) => projectDto(projectRecord(row))),
      pageSize,
      (project) => rankPageCursor(project.rank, project.id),
    );
  }

  async getProject(ownerId: string, id: string): Promise<ProjectDto> {
    const project = await this.projectRecord(ownerId, id);
    return projectDto(project);
  }

  async updateProject(
    ownerId: string,
    id: string,
    patch: { name?: string; taskPrefix?: string },
    baseVersion: number,
  ): Promise<ProjectDto> {
    await this.lockOwner(ownerId);
    const project = await this.projectRecord(ownerId, id, true);
    assertVersion(project.version, baseVersion, projectDto(project));
    const name = patch.name === undefined ? project.name : patch.name.trim();
    const taskPrefix =
      patch.taskPrefix === undefined ? project.taskPrefix : patch.taskPrefix.trim().toUpperCase();
    if (!name || name.length > 160) throw new DomainError('VALIDATION_FAILED', '项目名称无效');
    if (!/^[A-Z][A-Z0-9]{1,9}$/.test(taskPrefix))
      throw new DomainError('VALIDATION_FAILED', '项目代号无效');
    if (taskPrefix !== project.taskPrefix) {
      const task = await this.query(
        'SELECT 1 FROM tasks WHERE owner_id = $1 AND project_id = $2 AND deleted_at IS NULL LIMIT 1',
        [ownerId, id],
      );
      if (task.rowCount) throw new DomainError('VALIDATION_FAILED', '项目已有任务后不能修改代号');
      const duplicate = await this.query(
        'SELECT 1 FROM projects WHERE owner_id = $1 AND task_prefix = $2 AND id <> $3 AND deleted_at IS NULL',
        [ownerId, taskPrefix, id],
      );
      if (duplicate.rowCount) throw new DomainError('VALIDATION_FAILED', '项目代号无效或已存在');
    }
    const result = await this.executeReturning(
      'UPDATE projects SET name = $3, task_prefix = $4, version = version + 1, updated_at = $5 ' +
        'WHERE owner_id = $1 AND id = $2 AND version = $6 ' +
        'RETURNING id, owner_id, name, task_prefix, next_task_number, rank, version, created_at, updated_at, deleted_at',
      [ownerId, id, name, taskPrefix, this.now(), baseVersion],
    );
    const next = projectRecord(requireUpdatedRow(result, '项目版本已变化'));
    const dto = projectDto(next);
    await this.appendChange(ownerId, 'project', id, next.version, 'upsert', dto);
    return dto;
  }

  async reorderProjects(ownerId: string, ids: string[]): Promise<ProjectDto[]> {
    await this.lockOwner(ownerId);
    ensureUnique(ids, '项目排序列表不能有重复项');
    const result = await this.query(
      'SELECT id, owner_id, name, task_prefix, next_task_number, rank, version, created_at, updated_at, deleted_at ' +
        'FROM projects WHERE owner_id = $1 AND deleted_at IS NULL',
      [ownerId],
    );
    const projects = result.rows.map((row) => projectRecord(row));
    if (projects.length !== ids.length || projects.some((project) => !ids.includes(project.id)))
      throw new DomainError('VALIDATION_FAILED', '项目排序列表必须包含整个活动列表');
    const byId = new Map(projects.map((project) => [project.id, project]));
    const ranks = ranksForIds(ids);
    for (const id of ids) {
      const next = await this.updateRankedProject(
        ownerId,
        byId.get(id)!,
        ranks.get(id)!.toString(),
      );
      byId.set(id, next);
    }
    return [...byId.values()].sort(rankSort).map(projectDto);
  }

  async createTask(
    ownerId: string,
    input: {
      id?: string;
      projectId?: string | null;
      category: TaskCategory;
      title: string;
      priority: TaskPriority;
    },
  ): Promise<TaskDto> {
    const user = await this.lockOwner(ownerId);
    const projectId = input.projectId ?? null;
    assertTaskPlacement(projectId, input.category);
    const project = projectId ? await this.projectRecord(ownerId, projectId, true) : null;
    const title = input.title.trim();
    if (!title || title.length > 500) throw new DomainError('VALIDATION_FAILED', '任务标题无效');
    const number = project ? project.nextTaskNumber : user.nextMiscTaskNumber;
    const referenceId = allocateReference(project?.taskPrefix ?? 'MISC', number);
    const taskId = newEntityId(input.id);
    const noteId = uuidv7();
    const result = await this.executeReturning(
      'INSERT INTO tasks ' +
        '(id, owner_id, project_id, category, reference_id, title, status, priority, rank, version, created_at, updated_at) ' +
        "VALUES ($1, $2, $3, $4, $5, $6, 'TODO', $7, " +
        '(SELECT COALESCE(MAX(sibling.rank), 0) + 1024 FROM tasks sibling WHERE sibling.owner_id = $2 AND sibling.project_id IS NOT DISTINCT FROM $3 AND sibling.category = $4 AND sibling.deleted_at IS NULL), ' +
        '1, $8, $8) ' +
        'RETURNING id, owner_id, project_id, category, reference_id, title, status, priority, rank, version, completed_at, created_at, updated_at, deleted_at',
      [taskId, ownerId, projectId, input.category, referenceId, title, input.priority, this.now()],
    );
    await this.query(
      'INSERT INTO notes (id, owner_id, task_id, content_markdown, version, created_at, updated_at) ' +
        "VALUES ($1, $2, $3, '', 1, $4, $4)",
      [noteId, ownerId, taskId, this.now()],
    );
    if (project)
      await this.query(
        'UPDATE projects SET next_task_number = next_task_number + 1 WHERE id = $1',
        [project.id],
      );
    else
      await this.query(
        'UPDATE users SET next_misc_task_number = next_misc_task_number + 1 WHERE id = $1',
        [ownerId],
      );
    const task = taskRecord(result.rows[0]!);
    await this.appendChange(ownerId, 'task', task.id, 1, 'upsert', taskDto(task));
    await this.appendChange(ownerId, 'note', noteId, 1, 'upsert', {
      id: noteId,
      taskId,
      contentMarkdown: '',
      version: 1,
      updatedAt: task.createdAt,
    });
    return taskDto(task);
  }

  async listTasks(ownerId: string, filters: TaskFilters = {}): Promise<TaskDto[]> {
    await this.owner(ownerId);
    const values: unknown[] = [ownerId];
    const where = ['t.owner_id = $1', 't.deleted_at IS NULL'];
    if (filters.projectId !== undefined) {
      if (filters.projectId === null) where.push('t.project_id IS NULL');
      else {
        values.push(filters.projectId);
        where.push('t.project_id = $' + values.length);
      }
    }
    if (filters.category) {
      values.push(filters.category);
      where.push('t.category = $' + values.length);
    }
    if (filters.status) {
      values.push(filters.status);
      where.push('t.status = $' + values.length);
    }
    if (filters.timePointId) {
      values.push(filters.timePointId);
      where.push(
        'EXISTS (SELECT 1 FROM placements p WHERE p.owner_id = t.owner_id AND p.task_id = t.id AND p.time_point_id = $' +
          values.length +
          ' AND p.deleted_at IS NULL)',
      );
    }
    const result = await this.query(
      'SELECT t.id, t.owner_id, t.project_id, t.category, t.reference_id, t.title, t.status, t.priority, ' +
        't.rank, t.version, t.completed_at, t.created_at, t.updated_at, t.deleted_at ' +
        'FROM tasks t WHERE ' +
        where.join(' AND ') +
        ' ORDER BY t.rank, t.id',
      values,
    );
    return result.rows.map((row) => taskDto(taskRecord(row)));
  }

  async listTasksPage(
    ownerId: string,
    filters: TaskFilters = {},
    cursor?: string,
    limit = 100,
  ): Promise<PostgresPage<TaskDto>> {
    const pageSize = checkedPageLimit(limit);
    await this.owner(ownerId);
    const values: unknown[] = [ownerId];
    const where = ['t.owner_id = $1', 't.deleted_at IS NULL'];
    if (filters.projectId !== undefined) {
      if (filters.projectId === null) where.push('t.project_id IS NULL');
      else {
        values.push(filters.projectId);
        where.push('t.project_id = $' + values.length);
      }
    }
    if (filters.category) {
      values.push(filters.category);
      where.push('t.category = $' + values.length);
    }
    if (filters.status) {
      values.push(filters.status);
      where.push('t.status = $' + values.length);
    }
    if (filters.timePointId) {
      values.push(filters.timePointId);
      where.push(
        'EXISTS (SELECT 1 FROM placements p WHERE p.owner_id = t.owner_id AND p.task_id = t.id AND p.time_point_id = $' +
          values.length +
          ' AND p.deleted_at IS NULL)',
      );
    }
    const after = cursor ? requirePageCursor(cursor, 'rank') : undefined;
    if (after) appendRankCursor(where, values, 't.rank', 't.id', after);
    values.push(pageSize + 1);
    const result = await this.query(
      'SELECT t.id, t.owner_id, t.project_id, t.category, t.reference_id, t.title, t.status, t.priority, ' +
        't.rank, t.version, t.completed_at, t.created_at, t.updated_at, t.deleted_at ' +
        'FROM tasks t WHERE ' +
        where.join(' AND ') +
        ' ORDER BY t.rank, t.id LIMIT $' +
        values.length,
      values,
    );
    return makePage(
      result.rows.map((row) => taskDto(taskRecord(row))),
      pageSize,
      (task) => rankPageCursor(task.rank, task.id),
    );
  }

  async getTask(ownerId: string, id: string): Promise<TaskDto> {
    const task = await this.taskRecord(ownerId, id);
    return taskDto(task);
  }

  async getTaskDetails(
    ownerId: string,
    id: string,
  ): Promise<{
    task: TaskDto;
    note: NoteDto;
    placements: PlacementDto[];
  }> {
    const task = await this.getTask(ownerId, id);
    const note = await this.getNote(ownerId, id);
    const result = await this.query(
      'SELECT id, owner_id, task_id, time_point_id, rank, version, created_at, updated_at, deleted_at ' +
        'FROM placements WHERE owner_id = $1 AND task_id = $2 AND deleted_at IS NULL ORDER BY rank, id',
      [ownerId, id],
    );
    return {
      task,
      note,
      placements: result.rows.map((row) => placementDto(placementRecord(row))),
    };
  }

  async updateTask(
    ownerId: string,
    id: string,
    patch: {
      title?: string;
      projectId?: string | null;
      category?: TaskCategory;
      status?: TaskStatus;
      priority?: TaskPriority;
      rank?: string;
    },
    baseVersion: number,
  ): Promise<TaskDto> {
    await this.lockOwner(ownerId);
    const task = await this.taskRecord(ownerId, id, true);
    assertVersion(task.version, baseVersion, taskDto(task));
    const projectId = patch.projectId === undefined ? task.projectId : patch.projectId;
    const category = patch.category ?? task.category;
    assertTaskPlacement(projectId, category);
    if (projectId) await this.projectRecord(ownerId, projectId, true);
    const title = patch.title === undefined ? task.title : patch.title.trim();
    if (!title || title.length > 500) throw new DomainError('VALIDATION_FAILED', '任务标题无效');
    const priority = patch.priority ?? task.priority;
    const rank = patch.rank ?? task.rank;
    if (!/^\d+$/.test(rank) || BigInt(rank) < 1n)
      throw new DomainError('VALIDATION_FAILED', 'rank 无效');
    let status = task.status;
    let completedAt = task.completedAt;
    if (patch.status !== undefined && patch.status !== task.status) {
      const transition = transitionTask(
        task.status,
        patch.status,
        new Date(this.now()),
        task.completedAt,
      );
      status = transition.status;
      completedAt = transition.completedAt?.toISOString() ?? null;
    }
    const result = await this.executeReturning(
      'UPDATE tasks SET project_id = $3, category = $4, title = $5, status = $6, priority = $7, ' +
        'rank = $8, completed_at = $9, version = version + 1, updated_at = $10 ' +
        'WHERE owner_id = $1 AND id = $2 AND version = $11 ' +
        'RETURNING id, owner_id, project_id, category, reference_id, title, status, priority, rank, version, completed_at, created_at, updated_at, deleted_at',
      [
        ownerId,
        id,
        projectId,
        category,
        title,
        status,
        priority,
        rank,
        completedAt,
        this.now(),
        baseVersion,
      ],
    );
    const next = taskRecord(requireUpdatedRow(result, '任务版本已变化'));
    const dto = taskDto(next);
    await this.appendChange(ownerId, 'task', id, next.version, 'upsert', dto);
    return dto;
  }

  async reorderTasks(ownerId: string, ids: string[]): Promise<TaskDto[]> {
    await this.lockOwner(ownerId);
    ensureUnique(ids, '任务排序列表不能有重复项');
    if (ids.length === 0) return [];
    const result = await this.query(
      'SELECT id, owner_id, project_id, category, reference_id, title, status, priority, rank, version, completed_at, created_at, updated_at, deleted_at ' +
        'FROM tasks WHERE owner_id = $1 AND deleted_at IS NULL',
      [ownerId],
    );
    const tasks = result.rows.map((row) => taskRecord(row));
    const byId = new Map(tasks.map((task) => [task.id, task]));
    const selected = ids.map((id) => byId.get(id));
    const first = selected[0];
    if (
      !first ||
      selected.some(
        (task) => !task || task.projectId !== first.projectId || task.category !== first.category,
      )
    )
      throw new DomainError('VALIDATION_FAILED', '只能在同一任务分组内排序');
    const expected = tasks.filter(
      (task) => task.projectId === first.projectId && task.category === first.category,
    );
    if (expected.length !== ids.length || expected.some((task) => !ids.includes(task.id)))
      throw new DomainError('VALIDATION_FAILED', '任务排序列表必须包含整个活动分组');
    const ranks = ranksForIds(ids);
    for (const id of ids) {
      const next = await this.updateRankedTask(ownerId, byId.get(id)!, ranks.get(id)!.toString());
      byId.set(id, next);
    }
    return [...byId.values()]
      .filter((task) => task.projectId === first.projectId && task.category === first.category)
      .sort(rankSort)
      .map(taskDto);
  }

  async duplicateTask(
    ownerId: string,
    id: string,
    requestedIds: { taskId?: string; noteId?: string } = {},
  ): Promise<{ task: TaskDto; note: NoteDto }> {
    const user = await this.lockOwner(ownerId);
    const source = await this.taskRecord(ownerId, id, true);
    const project = source.projectId
      ? await this.projectRecord(ownerId, source.projectId, true)
      : null;
    const number = project ? project.nextTaskNumber : user.nextMiscTaskNumber;
    const taskId = newEntityId(requestedIds.taskId);
    const noteId = newEntityId(requestedIds.noteId);
    const sourceNote = await this.findNoteRecord(ownerId, id);
    const result = await this.executeReturning(
      'INSERT INTO tasks ' +
        '(id, owner_id, project_id, category, reference_id, title, status, priority, rank, version, created_at, updated_at) ' +
        "VALUES ($1, $2, $3, $4, $5, $6, 'TODO', $7, " +
        '(SELECT COALESCE(MAX(sibling.rank), 0) + 1024 FROM tasks sibling WHERE sibling.owner_id = $2 AND sibling.project_id IS NOT DISTINCT FROM $3 AND sibling.category = $4 AND sibling.deleted_at IS NULL), ' +
        '1, $8, $8) ' +
        'RETURNING id, owner_id, project_id, category, reference_id, title, status, priority, rank, version, completed_at, created_at, updated_at, deleted_at',
      [
        taskId,
        ownerId,
        source.projectId,
        source.category,
        allocateReference(project?.taskPrefix ?? 'MISC', number),
        source.title,
        source.priority,
        this.now(),
      ],
    );
    const noteResult = await this.executeReturning(
      'INSERT INTO notes (id, owner_id, task_id, content_markdown, version, created_at, updated_at) ' +
        'VALUES ($1, $2, $3, $4, 1, $5, $5) ' +
        'RETURNING id, owner_id, task_id, content_markdown, version, created_at, updated_at, deleted_at',
      [noteId, ownerId, taskId, sourceNote?.contentMarkdown ?? '', this.now()],
    );
    if (project)
      await this.query(
        'UPDATE projects SET next_task_number = next_task_number + 1 WHERE id = $1',
        [project.id],
      );
    else
      await this.query(
        'UPDATE users SET next_misc_task_number = next_misc_task_number + 1 WHERE id = $1',
        [ownerId],
      );
    const task = taskRecord(result.rows[0]!);
    const note = noteRecord(noteResult.rows[0]!);
    await this.appendChange(ownerId, 'task', task.id, 1, 'upsert', taskDto(task));
    await this.appendChange(ownerId, 'note', note.id, 1, 'upsert', noteDto(note));
    return { task: taskDto(task), note: noteDto(note) };
  }

  async getNote(ownerId: string, taskId: string): Promise<NoteDto> {
    await this.taskRecord(ownerId, taskId);
    const note = await this.findNoteRecord(ownerId, taskId);
    if (!note) throw new DomainError('ENTITY_NOT_FOUND', '备注不存在');
    return noteDto(note);
  }

  async updateNote(
    ownerId: string,
    taskId: string,
    contentMarkdown: string,
    baseVersion: number,
  ): Promise<NoteDto> {
    await this.lockOwner(ownerId);
    await this.taskRecord(ownerId, taskId, true);
    const note = await this.findNoteRecord(ownerId, taskId, true);
    if (!note) throw new DomainError('ENTITY_NOT_FOUND', '备注不存在');
    assertVersion(note.version, baseVersion, noteDto(note));
    if (contentMarkdown.length > 1024 * 1024)
      throw new DomainError('VALIDATION_FAILED', '备注超过 1 MiB');
    const result = await this.executeReturning(
      'UPDATE notes SET content_markdown = $3, version = version + 1, updated_at = $4 ' +
        'WHERE owner_id = $1 AND task_id = $2 AND version = $5 AND deleted_at IS NULL ' +
        'RETURNING id, owner_id, task_id, content_markdown, version, created_at, updated_at, deleted_at',
      [ownerId, taskId, contentMarkdown, this.now(), baseVersion],
      {
        table: 'notes',
        where: [
          { column: 'owner_id', value: ownerId },
          { column: 'task_id', value: taskId },
        ],
      },
    );
    const next = noteRecord(requireUpdatedRow(result, '备注版本已变化'));
    const dto = noteDto(next);
    await this.appendChange(ownerId, 'note', next.id, next.version, 'upsert', dto);
    return dto;
  }

  async createDate(ownerId: string, localDate: string, id?: string): Promise<TimePointDto> {
    validateLocalDate(localDate);
    await this.lockOwner(ownerId);
    const existing = await this.query(
      'SELECT id, owner_id, type, local_date, title, rank, version, reached_at, created_at, updated_at, deleted_at ' +
        "FROM time_points WHERE owner_id = $1 AND type = 'DATE' AND local_date = $2 AND deleted_at IS NULL",
      [ownerId, localDate],
    );
    if (existing.rows[0]) return timePointDto(timePointRecord(existing.rows[0]));
    return this.createTimePoint(ownerId, { type: 'DATE', localDate, id });
  }

  async createEvent(ownerId: string, title: string, id?: string): Promise<TimePointDto> {
    return this.createTimePoint(ownerId, { type: 'EVENT', title, id });
  }

  private async createTimePoint(
    ownerId: string,
    input: { type: TimePointType; localDate?: string; title?: string; id?: string },
  ): Promise<TimePointDto> {
    await this.lockOwner(ownerId);
    if (input.type === 'DATE') {
      if (!input.localDate) throw new DomainError('VALIDATION_FAILED', '日期不能为空');
      validateLocalDate(input.localDate);
    }
    const title = input.title?.trim() ?? null;
    if (input.type === 'EVENT' && (!title || title.length > 200))
      throw new DomainError('VALIDATION_FAILED', '时间点名称无效');
    const result = await this.executeReturning(
      'INSERT INTO time_points (id, owner_id, type, local_date, title, rank, version, created_at, updated_at) ' +
        'VALUES ($1, $2, $3, $4, $5, ' +
        "(SELECT COALESCE(MAX(point.rank), 0) + 1024 FROM time_points point WHERE point.owner_id = $2 AND point.type = 'EVENT' AND point.deleted_at IS NULL), " +
        '1, $6, $6) ' +
        (input.type === 'DATE'
          ? this.doNothingOnConflict('owner_id, local_date', "type = 'DATE' AND deleted_at IS NULL")
          : '') +
        'RETURNING id, owner_id, type, local_date, title, rank, version, reached_at, created_at, updated_at, deleted_at',
      [newEntityId(input.id), ownerId, input.type, input.localDate ?? null, title, this.now()],
    );
    if (!result.rows[0] && input.type === 'DATE') {
      const existing = await this.query(
        'SELECT id, owner_id, type, local_date, title, rank, version, reached_at, created_at, updated_at, deleted_at ' +
          "FROM time_points WHERE owner_id = $1 AND type = 'DATE' AND local_date = $2 AND deleted_at IS NULL",
        [ownerId, input.localDate],
      );
      if (existing.rows[0]) return timePointDto(timePointRecord(existing.rows[0]));
    }
    const point = timePointRecord(requireInsertedRow(result, '时间点创建失败'));
    const dto = timePointDto(point);
    await this.appendChange(ownerId, 'timePoint', point.id, 1, 'upsert', dto);
    return dto;
  }

  async listTimePoints(ownerId: string, type?: TimePointType): Promise<TimePointDto[]> {
    await this.owner(ownerId);
    const values: unknown[] = [ownerId];
    const where = ['owner_id = $1', 'deleted_at IS NULL'];
    if (type) {
      values.push(type);
      where.push('type = $' + values.length);
    }
    const result = await this.query(
      'SELECT id, owner_id, type, local_date, title, rank, version, reached_at, created_at, updated_at, deleted_at ' +
        'FROM time_points WHERE ' +
        where.join(' AND ') +
        " ORDER BY CASE WHEN type = 'DATE' THEN 0 ELSE 1 END, (local_date IS NULL), local_date, rank, id",
      values,
    );
    return result.rows.map((row) => timePointDto(timePointRecord(row)));
  }

  async listTimePointPlacementCounts(
    ownerId: string,
    type: TimePointType,
    fromDate?: string,
    toDate?: string,
  ): Promise<TimePointPlacementCountDto[]> {
    await this.owner(ownerId);
    const values: unknown[] = [ownerId, type];
    const where = ['tp.owner_id = $1', 'tp.type = $2', 'tp.deleted_at IS NULL'];
    if (fromDate !== undefined) {
      values.push(fromDate);
      where.push('tp.local_date >= $' + values.length + '::date');
    }
    if (toDate !== undefined) {
      values.push(toDate);
      where.push('tp.local_date <= $' + values.length + '::date');
    }
    const result = await this.query(
      'SELECT tp.id AS time_point_id, tp.local_date, ' +
        'COUNT(t.id)::int AS total_count, ' +
        "SUM(CASE WHEN t.status <> 'DONE' THEN 1 ELSE 0 END)::int AS open_count, " +
        "SUM(CASE WHEN t.status = 'DONE' THEN 1 ELSE 0 END)::int AS done_count " +
        'FROM time_points tp ' +
        'LEFT JOIN placements p ON p.owner_id = tp.owner_id AND p.time_point_id = tp.id ' +
        'AND p.deleted_at IS NULL ' +
        'LEFT JOIN tasks t ON t.owner_id = p.owner_id AND t.id = p.task_id ' +
        'AND t.deleted_at IS NULL ' +
        'WHERE ' +
        where.join(' AND ') +
        ' GROUP BY tp.id, tp.local_date ' +
        "ORDER BY CASE WHEN tp.type = 'DATE' THEN 0 ELSE 1 END, (tp.local_date IS NULL), tp.local_date, tp.id",
      values,
    );
    return result.rows.map((row) => ({
      timePointId: String(row.time_point_id),
      localDate: localDateValue(row.local_date),
      totalCount: Number(row.total_count),
      openCount: Number(row.open_count),
      doneCount: Number(row.done_count),
    }));
  }

  async listTimePointsPage(
    ownerId: string,
    type?: TimePointType,
    cursor?: string,
    limit = 100,
  ): Promise<PostgresPage<TimePointDto>> {
    const pageSize = checkedPageLimit(limit);
    await this.owner(ownerId);
    const values: unknown[] = [ownerId];
    const where = ['owner_id = $1', 'deleted_at IS NULL'];
    if (type) {
      values.push(type);
      where.push('type = $' + values.length);
    }
    const after = cursor ? requirePageCursor(cursor) : undefined;
    if (after) {
      if (type) {
        if (type === 'DATE') appendDateCursor(where, values, after);
        else appendEventCursor(where, values, after);
      } else if (after.group === 'date') {
        const dateIndex = values.push(after.value);
        const idIndex = values.push(after.id);
        where.push(
          "(type = 'EVENT' OR (type = 'DATE' AND (local_date > $" +
            dateIndex +
            '::date OR (local_date = $' +
            dateIndex +
            '::date AND id > $' +
            idIndex +
            '))))',
        );
      } else {
        appendEventCursor(where, values, after);
      }
    }
    values.push(pageSize + 1);
    const result = await this.query(
      'SELECT id, owner_id, type, local_date, title, rank, version, reached_at, created_at, updated_at, deleted_at ' +
        'FROM time_points WHERE ' +
        where.join(' AND ') +
        " ORDER BY CASE WHEN type = 'DATE' THEN 0 ELSE 1 END, (local_date IS NULL), local_date, rank, id LIMIT $" +
        values.length,
      values,
    );
    return makePage(
      result.rows.map((row) => timePointDto(timePointRecord(row))),
      pageSize,
      (point) =>
        point.type === 'DATE'
          ? datePageCursor(point.localDate ?? '', point.id)
          : rankPageCursor(point.rank, point.id, 'event'),
    );
  }

  async getTimePoint(ownerId: string, id: string): Promise<TimePointDto> {
    return timePointDto(await this.timePointRecord(ownerId, id));
  }

  async updateTimePoint(
    ownerId: string,
    id: string,
    title: string,
    baseVersion: number,
  ): Promise<TimePointDto> {
    await this.lockOwner(ownerId);
    const point = await this.timePointRecord(ownerId, id, true);
    if (point.type !== 'EVENT') throw new DomainError('VALIDATION_FAILED', '日期不可改名');
    assertVersion(point.version, baseVersion, timePointDto(point));
    const normalized = title.trim();
    if (!normalized || normalized.length > 200)
      throw new DomainError('VALIDATION_FAILED', '时间点名称无效');
    return this.updateTimePointRow(ownerId, point, normalized);
  }

  async reachTimePoint(ownerId: string, id: string, baseVersion: number): Promise<TimePointDto> {
    await this.lockOwner(ownerId);
    const point = await this.timePointRecord(ownerId, id, true);
    if (point.type !== 'EVENT') throw new DomainError('VALIDATION_FAILED', '日期没有到达状态');
    assertVersion(point.version, baseVersion, timePointDto(point));
    const result = await this.executeReturning(
      'UPDATE time_points SET reached_at = COALESCE(reached_at, $3), version = version + 1, updated_at = $4 ' +
        'WHERE owner_id = $1 AND id = $2 AND version = $5 ' +
        'RETURNING id, owner_id, type, local_date, title, rank, version, reached_at, created_at, updated_at, deleted_at',
      [ownerId, id, this.now(), this.now(), baseVersion],
    );
    const next = timePointRecord(requireUpdatedRow(result, '时间点版本已变化'));
    const dto = timePointDto(next);
    await this.appendChange(ownerId, 'timePoint', id, next.version, 'upsert', dto);
    return dto;
  }

  /** Deleting an event keeps the task entities and only removes their placements here. */
  async deleteTimePoint(ownerId: string, id: string, baseVersion: number): Promise<TimePointDto> {
    await this.lockOwner(ownerId);
    const point = await this.timePointRecord(ownerId, id, true);
    if (point.type !== 'EVENT') throw new DomainError('VALIDATION_FAILED', '日期不能删除');
    assertVersion(point.version, baseVersion, timePointDto(point));
    const now = this.now();
    const placements = await this.executeReturning(
      'UPDATE placements SET deleted_at = $3, version = version + 1, updated_at = $3 ' +
        'WHERE owner_id = $1 AND time_point_id = $2 AND deleted_at IS NULL ' +
        'RETURNING id, version',
      [ownerId, id, now],
      // Soft delete keeps the rows, so the freshly written tombstone value is
      // exactly the set this statement touched.
      {
        table: 'placements',
        where: [
          { column: 'owner_id', value: ownerId },
          { column: 'time_point_id', value: id },
          { column: 'deleted_at', value: now },
        ],
      },
    );
    for (const row of placements.rows) {
      await this.appendChange(
        ownerId,
        'placement',
        String(row.id),
        Number(row.version),
        'delete',
        null,
      );
    }
    const result = await this.executeReturning(
      'UPDATE time_points SET deleted_at = $3, version = version + 1, updated_at = $3 ' +
        'WHERE owner_id = $1 AND id = $2 AND version = $4 ' +
        'RETURNING id, owner_id, type, local_date, title, rank, version, reached_at, created_at, updated_at, deleted_at',
      [ownerId, id, now, baseVersion],
    );
    const next = timePointRecord(requireUpdatedRow(result, '时间点版本已变化'));
    await this.appendChange(ownerId, 'timePoint', id, next.version, 'delete', null);
    return timePointDto(next);
  }

  async reorderEvents(ownerId: string, ids: string[]): Promise<TimePointDto[]> {
    await this.lockOwner(ownerId);
    ensureUnique(ids, '时间点排序列表不能有重复项');
    const result = await this.query(
      'SELECT id, owner_id, type, local_date, title, rank, version, reached_at, created_at, updated_at, deleted_at ' +
        "FROM time_points WHERE owner_id = $1 AND type = 'EVENT' AND deleted_at IS NULL",
      [ownerId],
    );
    const points = result.rows.map((row) => timePointRecord(row));
    if (points.length !== ids.length || points.some((point) => !ids.includes(point.id)))
      throw new DomainError('VALIDATION_FAILED', '时间点排序列表必须包含整个活动列表');
    const byId = new Map(points.map((point) => [point.id, point]));
    const ranks = ranksForIds(ids);
    for (const id of ids) {
      const next = await this.updateRankedTimePoint(
        ownerId,
        byId.get(id)!,
        ranks.get(id)!.toString(),
      );
      byId.set(id, next);
    }
    return [...byId.values()].sort(rankSort).map(timePointDto);
  }

  async addPlacement(
    ownerId: string,
    taskId: string,
    timePointId: string,
    id?: string,
  ): Promise<{ placement: PlacementDto; existed: boolean }> {
    await this.lockOwner(ownerId);
    return this.addPlacementInTransaction(ownerId, taskId, timePointId, id);
  }

  private async addPlacementInTransaction(
    ownerId: string,
    taskId: string,
    timePointId: string,
    id?: string,
  ): Promise<{ placement: PlacementDto; existed: boolean }> {
    // Both records must exist; the FK constraints plus these reads enforce it.
    await this.taskRecord(ownerId, taskId, true);
    await this.timePointRecord(ownerId, timePointId, true);
    const existing = await this.query(
      'SELECT id, owner_id, task_id, time_point_id, rank, version, created_at, updated_at, deleted_at ' +
        'FROM placements WHERE owner_id = $1 AND task_id = $2 AND time_point_id = $3 AND deleted_at IS NULL',
      [ownerId, taskId, timePointId],
    );
    if (existing.rows[0])
      return { placement: placementDto(placementRecord(existing.rows[0])), existed: true };
    const result = await this.executeReturning(
      'INSERT INTO placements (id, owner_id, task_id, time_point_id, rank, version, created_at, updated_at) ' +
        'VALUES ($1, $2, $3, $4, ' +
        '(SELECT COALESCE(MAX(placement.rank), 0) + 1024 FROM placements placement WHERE placement.owner_id = $2 AND placement.time_point_id = $4 AND placement.deleted_at IS NULL), ' +
        '1, $5, $5) ' +
        this.doNothingOnConflict('task_id, time_point_id') +
        'RETURNING id, owner_id, task_id, time_point_id, rank, version, created_at, updated_at, deleted_at',
      [newEntityId(id), ownerId, taskId, timePointId, this.now()],
    );
    if (!result.rows[0]) {
      const concurrent = await this.query(
        'SELECT id, owner_id, task_id, time_point_id, rank, version, created_at, updated_at, deleted_at ' +
          'FROM placements WHERE owner_id = $1 AND task_id = $2 AND time_point_id = $3 AND deleted_at IS NULL',
        [ownerId, taskId, timePointId],
      );
      if (concurrent.rows[0])
        return { placement: placementDto(placementRecord(concurrent.rows[0])), existed: true };
    }
    const placement = placementRecord(requireInsertedRow(result, '安排创建失败'));
    const dto = placementDto(placement);
    await this.appendChange(ownerId, 'placement', placement.id, 1, 'upsert', dto);
    return { placement: dto, existed: false };
  }

  async listPlacements(
    ownerId: string,
    timePointId: string,
  ): Promise<Array<PlacementDto & { task: TaskDto }>> {
    await this.timePointRecord(ownerId, timePointId);
    const result = await this.query(
      'SELECT p.id, p.owner_id, p.task_id, p.time_point_id, p.rank, p.version, p.created_at, p.updated_at, p.deleted_at, ' +
        't.id AS task_id_value, t.owner_id AS task_owner_id, t.project_id, t.category, t.reference_id, t.title, t.status, t.priority, ' +
        't.rank AS task_rank, t.version AS task_version, t.completed_at, t.created_at AS task_created_at, t.updated_at AS task_updated_at, t.deleted_at AS task_deleted_at ' +
        'FROM placements p JOIN tasks t ON t.owner_id = p.owner_id AND t.id = p.task_id ' +
        'WHERE p.owner_id = $1 AND p.time_point_id = $2 AND p.deleted_at IS NULL AND t.deleted_at IS NULL ORDER BY p.rank, p.id',
      [ownerId, timePointId],
    );
    return result.rows.map((row) => ({
      ...placementDto(placementRecord(row)),
      task: taskDto(taskRecordFromJoin(row)),
    }));
  }

  async listPlacementsPage(
    ownerId: string,
    timePointId: string,
    cursor?: string,
    limit = 100,
  ): Promise<PostgresPage<PlacementDto & { task: TaskDto }>> {
    const pageSize = checkedPageLimit(limit);
    await this.timePointRecord(ownerId, timePointId);
    const values: unknown[] = [ownerId, timePointId];
    const where = [
      'p.owner_id = $1',
      'p.time_point_id = $2',
      'p.deleted_at IS NULL',
      't.deleted_at IS NULL',
    ];
    const after = cursor ? requirePageCursor(cursor, 'rank') : undefined;
    if (after) appendRankCursor(where, values, 'p.rank', 'p.id', after);
    values.push(pageSize + 1);
    const result = await this.query(
      'SELECT p.id, p.owner_id, p.task_id, p.time_point_id, p.rank, p.version, p.created_at, p.updated_at, p.deleted_at, ' +
        't.id AS task_id_value, t.owner_id AS task_owner_id, t.project_id, t.category, t.reference_id, t.title, t.status, t.priority, ' +
        't.rank AS task_rank, t.version AS task_version, t.completed_at, t.created_at AS task_created_at, t.updated_at AS task_updated_at, t.deleted_at AS task_deleted_at ' +
        'FROM placements p JOIN tasks t ON t.owner_id = p.owner_id AND t.id = p.task_id ' +
        'WHERE ' +
        where.join(' AND ') +
        ' ORDER BY p.rank, p.id LIMIT $' +
        values.length,
      values,
    );
    return makePage(
      result.rows.map((row) => ({
        ...placementDto(placementRecord(row)),
        task: taskDto(taskRecordFromJoin(row)),
      })),
      pageSize,
      (placement) => rankPageCursor(placement.rank, placement.id),
    );
  }

  async removePlacement(ownerId: string, id: string, baseVersion: number): Promise<PlacementDto> {
    await this.lockOwner(ownerId);
    const placement = await this.placementRecord(ownerId, id);
    assertVersion(placement.version, baseVersion, placementDto(placement));
    const result = await this.executeReturning(
      'UPDATE placements SET deleted_at = $3, version = version + 1, updated_at = $4 ' +
        'WHERE owner_id = $1 AND id = $2 AND version = $5 AND deleted_at IS NULL ' +
        'RETURNING id, owner_id, task_id, time_point_id, rank, version, created_at, updated_at, deleted_at',
      [ownerId, id, this.now(), this.now(), baseVersion],
    );
    const next = placementRecord(requireUpdatedRow(result, '安排版本已变化'));
    await this.appendChange(ownerId, 'placement', id, next.version, 'delete', null);
    return placementDto(next);
  }

  async movePlacement(
    ownerId: string,
    id: string,
    targetTimePointId: string,
    baseVersion: number,
    targetPlacementId?: string,
  ): Promise<{ placement: PlacementDto; sourcePlacementId: string; existed: boolean }> {
    await this.lockOwner(ownerId);
    const source = await this.placementRecord(ownerId, id);
    assertVersion(source.version, baseVersion, placementDto(source));
    await this.timePointRecord(ownerId, targetTimePointId, true);
    if (source.timePointId === targetTimePointId)
      throw new DomainError('VALIDATION_FAILED', '安排已经位于目标时间点');
    const existing = await this.query(
      'SELECT id, owner_id, task_id, time_point_id, rank, version, created_at, updated_at, deleted_at ' +
        'FROM placements WHERE owner_id = $1 AND task_id = $2 AND time_point_id = $3 AND deleted_at IS NULL',
      [ownerId, source.taskId, targetTimePointId],
    );
    let placement: PlacementDto;
    let existed = false;
    if (existing.rows[0]) {
      placement = placementDto(placementRecord(existing.rows[0]));
      existed = true;
    } else {
      placement = (
        await this.addPlacementInTransaction(
          ownerId,
          source.taskId,
          targetTimePointId,
          targetPlacementId,
        )
      ).placement;
    }
    const result = await this.executeReturning(
      'UPDATE placements SET deleted_at = $3, version = version + 1, updated_at = $4 ' +
        'WHERE owner_id = $1 AND id = $2 AND version = $5 AND deleted_at IS NULL ' +
        'RETURNING id, owner_id, task_id, time_point_id, rank, version, created_at, updated_at, deleted_at',
      [ownerId, id, this.now(), this.now(), baseVersion],
    );
    const deleted = placementRecord(requireUpdatedRow(result, '安排版本已变化'));
    await this.appendChange(ownerId, 'placement', id, deleted.version, 'delete', null);
    return { placement, sourcePlacementId: id, existed };
  }

  async copyPlacement(
    ownerId: string,
    id: string,
    targetTimePointId: string,
    targetPlacementId?: string,
  ): Promise<{ placement: PlacementDto; existed: boolean }> {
    await this.lockOwner(ownerId);
    const source = await this.placementRecord(ownerId, id);
    return this.addPlacementInTransaction(
      ownerId,
      source.taskId,
      targetTimePointId,
      targetPlacementId,
    );
  }

  async reorderPlacements(
    ownerId: string,
    timePointId: string,
    ids: string[],
  ): Promise<PlacementDto[]> {
    await this.lockOwner(ownerId);
    await this.timePointRecord(ownerId, timePointId, true);
    ensureUnique(ids, '安排排序列表不能有重复项');
    const result = await this.query(
      'SELECT id, owner_id, task_id, time_point_id, rank, version, created_at, updated_at, deleted_at ' +
        'FROM placements WHERE owner_id = $1 AND time_point_id = $2 AND deleted_at IS NULL',
      [ownerId, timePointId],
    );
    const placements = result.rows.map((row) => placementRecord(row));
    if (
      placements.length !== ids.length ||
      placements.some((placement) => !ids.includes(placement.id))
    )
      throw new DomainError('VALIDATION_FAILED', '安排排序列表必须包含整个时间点列表');
    const byId = new Map(placements.map((placement) => [placement.id, placement]));
    const ranks = ranksForIds(ids);
    for (const id of ids) {
      const next = await this.updateRankedPlacement(
        ownerId,
        byId.get(id)!,
        ranks.get(id)!.toString(),
      );
      byId.set(id, next);
    }
    return [...byId.values()].sort(rankSort).map(placementDto);
  }

  async rollover(
    ownerId: string,
    sourceDate: string,
  ): Promise<{
    operationId: string;
    createdIds: string[];
    skippedTaskIds: string[];
    targetDate: string;
  }> {
    validateLocalDate(sourceDate);
    await this.lockOwner(ownerId);
    const targetDate = nextLocalDate(sourceDate);
    const source = await this.createDate(ownerId, sourceDate);
    const target = await this.createDate(ownerId, targetDate);
    const result = await this.query(
      'SELECT p.id, p.owner_id, p.task_id, p.time_point_id, p.rank, p.version, p.created_at, p.updated_at, p.deleted_at, ' +
        't.id AS task_id_value, t.owner_id AS task_owner_id, t.project_id, t.category, t.reference_id, t.title, t.status, t.priority, ' +
        't.rank AS task_rank, t.version AS task_version, t.completed_at, t.created_at AS task_created_at, t.updated_at AS task_updated_at, t.deleted_at AS task_deleted_at ' +
        'FROM placements p JOIN tasks t ON t.owner_id = p.owner_id AND t.id = p.task_id ' +
        'WHERE p.owner_id = $1 AND p.time_point_id = $2 AND p.deleted_at IS NULL ORDER BY p.rank, p.id',
      [ownerId, source.id],
    );
    const createdIds: string[] = [];
    const skippedTaskIds: string[] = [];
    for (const row of result.rows) {
      const task = taskRecordFromJoin(row);
      if (task.status === 'DONE' || task.deletedAt) {
        skippedTaskIds.push(task.id);
        continue;
      }
      const added = await this.addPlacementInTransaction(ownerId, task.id, target.id);
      if (added.existed) skippedTaskIds.push(task.id);
      else createdIds.push(added.placement.id);
    }
    const operationId = uuidv7();
    await this.query(
      'INSERT INTO rollover_operations (id, owner_id, source_date, target_date, placement_ids, created_at) ' +
        'VALUES ($1, $2, $3, $4, $5::jsonb, $6)',
      [operationId, ownerId, sourceDate, targetDate, JSON.stringify(createdIds), this.now()],
    );
    return { operationId, createdIds, skippedTaskIds, targetDate };
  }

  async undoRollover(
    ownerId: string,
    operationId: string,
  ): Promise<{ removedIds: string[]; skippedIds: string[] }> {
    await this.lockOwner(ownerId);
    const result = await this.query(
      'SELECT id, owner_id, source_date, target_date, placement_ids, created_at, undone_at ' +
        'FROM rollover_operations WHERE id = $1 AND owner_id = $2 FOR UPDATE',
      [operationId, ownerId],
    );
    const row = result.rows[0];
    if (!row) throw new DomainError('ENTITY_NOT_FOUND', '批量安排操作不存在');
    const operation = rolloverRecord(row);
    if (operation.undoneAt) return { removedIds: [], skippedIds: operation.placementIds };
    const removedIds: string[] = [];
    const skippedIds: string[] = [];
    for (const placementId of operation.placementIds) {
      const placement = await this.placementRecord(ownerId, placementId, true);
      if (placement.deletedAt || placement.version !== 1) {
        skippedIds.push(placementId);
        continue;
      }
      const deleteResult = await this.executeReturning(
        'UPDATE placements SET deleted_at = $3, version = version + 1, updated_at = $4 ' +
          'WHERE owner_id = $1 AND id = $2 AND version = 1 AND deleted_at IS NULL ' +
          'RETURNING id, owner_id, task_id, time_point_id, rank, version, created_at, updated_at, deleted_at',
        [ownerId, placementId, this.now(), this.now()],
      );
      if (!deleteResult.rows[0]) {
        skippedIds.push(placementId);
        continue;
      }
      const deleted = placementRecord(deleteResult.rows[0]);
      await this.appendChange(ownerId, 'placement', placementId, deleted.version, 'delete', null);
      removedIds.push(placementId);
    }
    await this.query('UPDATE rollover_operations SET undone_at = $2 WHERE id = $1', [
      operationId,
      this.now(),
    ]);
    return { removedIds, skippedIds };
  }

  async search(
    ownerId: string,
    query: string,
    limit = 100,
  ): Promise<Array<{ task: TaskDto; project: ProjectDto | null; note: NoteDto }>> {
    await this.owner(ownerId);
    const normalized = query.trim();
    if (!normalized) return [];
    const pattern = '%' + escapeLike(normalized) + '%';
    const boundedLimit = checkedPageLimit(limit);
    const result = await this.query(
      'SELECT t.id, t.owner_id, t.project_id, t.category, t.reference_id, t.title, t.status, t.priority, t.rank, t.version, t.completed_at, t.created_at, t.updated_at, t.deleted_at, ' +
        'p.id AS project_id_value, p.owner_id AS project_owner_id, p.name AS project_name, p.task_prefix AS project_task_prefix, p.next_task_number AS project_next_task_number, p.rank AS project_rank, p.version AS project_version, p.created_at AS project_created_at, p.updated_at AS project_updated_at, p.deleted_at AS project_deleted_at, ' +
        'n.id AS note_id_value, n.owner_id AS note_owner_id, n.task_id AS note_task_id, n.content_markdown, n.version AS note_version, n.created_at AS note_created_at, n.updated_at AS note_updated_at, n.deleted_at AS note_deleted_at ' +
        'FROM tasks t LEFT JOIN projects p ON p.owner_id = t.owner_id AND p.id = t.project_id ' +
        'LEFT JOIN notes n ON n.owner_id = t.owner_id AND n.task_id = t.id AND n.deleted_at IS NULL ' +
        'WHERE t.owner_id = $1 AND t.deleted_at IS NULL AND ' +
        "(t.title ILIKE $2 OR t.reference_id ILIKE $2 OR COALESCE(p.name, '') ILIKE $2 OR COALESCE(n.content_markdown, '') ILIKE $2) " +
        'ORDER BY t.updated_at DESC, t.id LIMIT $3',
      [ownerId, pattern, boundedLimit],
    );
    return result.rows.map((row) => ({
      task: taskDto(taskRecord(row)),
      project: row.project_id_value ? projectDto(projectRecordFromSearch(row)) : null,
      note: row.note_id_value
        ? noteDto(noteRecordFromSearch(row))
        : {
            id: '',
            taskId: String(row.id),
            contentMarkdown: '',
            version: 0,
            updatedAt: iso(row.updated_at),
          },
    }));
  }

  async withIdempotency<T>(
    ownerId: string,
    clientId: string,
    mutationId: string,
    input: unknown,
    action: () => T | Promise<T>,
  ): Promise<{ replayed: boolean; result: T }> {
    if (!this.tx.getStore())
      return this.withMutation(() =>
        this.withIdempotency(ownerId, clientId, mutationId, input, action),
      );
    const key = ownerId + ':' + clientId + ':' + mutationId;
    const requestHash = hash(input);
    const mysql = this.database.dialect === 'mysql';
    if (mysql) {
      // MySQL has no transaction-scoped advisory lock. Locking the owner row is
      // the narrowest lock that still serialises "check receipt then mutate",
      // and it is released by the same COMMIT that publishes the receipt.
      await this.query('SELECT id FROM users WHERE id = $1 FOR UPDATE', [ownerId]);
    } else {
      await this.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [key]);
    }
    // Expired receipts are removed by runMaintenance(). Treating them as
    // absent here avoids a DELETE round trip on every mutation.
    const existing = await this.query(
      'SELECT request_hash, result FROM client_mutations WHERE owner_id = $1 AND client_id = $2 AND mutation_id = $3 AND expires_at > now()' +
        (mysql ? ' FOR UPDATE' : ''),
      [ownerId, clientId, mutationId],
    );
    if (existing.rows[0]) {
      if (existing.rows[0].request_hash !== requestHash)
        throw new DomainError('MUTATION_REJECTED', '同一 mutationId 不能对应不同请求');
      return { replayed: true, result: existing.rows[0].result as T };
    }
    const result = await action();
    const now = this.now();
    await this.query(
      'INSERT INTO client_mutations (owner_id, client_id, mutation_id, request_hash, result, first_processed_at, expires_at) ' +
        'VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7) ' +
        // An expired receipt is logically absent; overwrite it so the primary
        // key does not reject a legitimate retry after the retention window.
        (this.database.dialect === 'mysql'
          ? 'AS new ON DUPLICATE KEY UPDATE request_hash = new.request_hash, result = new.result, ' +
            'first_processed_at = new.first_processed_at, expires_at = new.expires_at'
          : 'ON CONFLICT (owner_id, client_id, mutation_id) DO UPDATE SET ' +
            'request_hash = EXCLUDED.request_hash, result = EXCLUDED.result, ' +
            'first_processed_at = EXCLUDED.first_processed_at, expires_at = EXCLUDED.expires_at'),
      [
        ownerId,
        clientId,
        mutationId,
        requestHash,
        JSON.stringify(result),
        now,
        new Date(
          new Date(now).getTime() + this.mutationReceiptRetentionDays * 86_400_000,
        ).toISOString(),
      ],
    );
    return { replayed: false, result };
  }

  async applyMutationIdempotent(
    ownerId: string,
    clientId: string,
    mutation: Mutation,
  ): Promise<{ replayed: boolean; result: unknown }> {
    return this.withMutation(() =>
      this.withIdempotency(ownerId, clientId, mutation.mutationId, mutation, () =>
        this.dispatchMutation(ownerId, mutation),
      ),
    );
  }

  async applyMutation(ownerId: string, clientId: string, mutation: Mutation): Promise<unknown> {
    void clientId;
    return this.dispatchMutation(ownerId, mutation);
  }

  private async dispatchMutation(ownerId: string, mutation: Mutation): Promise<unknown> {
    const payload = mutation.payload;
    switch (mutation.command) {
      case 'project.create':
        return this.createProject(
          ownerId,
          stringValue(payload.name),
          stringValue(payload.taskPrefix),
          mutation.entityId,
        );
      case 'project.update':
        return this.updateProject(
          ownerId,
          mutation.entityId,
          {
            name: optionalString(payload.name),
            taskPrefix: optionalString(payload.taskPrefix),
          },
          numberValue(mutation.baseVersion),
        );
      case 'project.reorder':
        return this.reorderProjects(ownerId, stringArrayValue(payload.ids));
      case 'task.create': {
        const task = await this.createTask(ownerId, {
          id: mutation.entityId,
          projectId: optionalNullableString(payload.projectId),
          category: enumValue(payload.category, ['FEATURE', 'MISC']),
          title: stringValue(payload.title),
          priority: enumValue(payload.priority ?? 'NONE', ['NONE', 'LOW', 'MEDIUM', 'HIGH']),
        });
        return { task, note: await this.getNote(ownerId, task.id) };
      }
      case 'task.update':
        return this.updateTask(
          ownerId,
          mutation.entityId,
          {
            title: optionalString(payload.title),
            projectId: optionalNullableString(payload.projectId),
            category: optionalEnum(payload.category, ['FEATURE', 'MISC']),
            status: optionalEnum(payload.status, ['TODO', 'IN_PROGRESS', 'DONE']),
            priority: optionalEnum(payload.priority, ['NONE', 'LOW', 'MEDIUM', 'HIGH']),
            rank: optionalString(payload.rank),
          },
          numberValue(mutation.baseVersion),
        );
      case 'task.reorder':
        return this.reorderTasks(ownerId, stringArrayValue(payload.ids));
      case 'task.duplicate':
        return this.duplicateTask(ownerId, mutation.entityId, {
          taskId: optionalUuid(payload.__localTaskId),
          noteId: optionalUuid(payload.__localNoteId),
        });
      case 'note.update':
        return this.updateNote(
          ownerId,
          mutation.entityId,
          stringValue(payload.contentMarkdown),
          numberValue(mutation.baseVersion),
        );
      case 'timePoint.date.create':
        return this.createDate(ownerId, stringValue(payload.localDate), mutation.entityId);
      case 'timePoint.event.create':
        return this.createEvent(ownerId, stringValue(payload.title), mutation.entityId);
      case 'timePoint.update':
        return this.updateTimePoint(
          ownerId,
          mutation.entityId,
          stringValue(payload.title),
          numberValue(mutation.baseVersion),
        );
      case 'timePoint.reach':
        return this.reachTimePoint(ownerId, mutation.entityId, numberValue(mutation.baseVersion));
      case 'timePoint.reorder':
        return this.reorderEvents(ownerId, stringArrayValue(payload.ids));
      case 'placement.create':
        return this.addPlacement(
          ownerId,
          stringValue(payload.taskId),
          stringValue(payload.timePointId),
          optionalUuid(payload.__localId) ?? mutation.entityId,
        );
      case 'placement.remove':
        return this.removePlacement(ownerId, mutation.entityId, numberValue(mutation.baseVersion));
      case 'placement.move':
        return this.movePlacement(
          ownerId,
          mutation.entityId,
          stringValue(payload.timePointId),
          numberValue(mutation.baseVersion),
          optionalUuid(payload.__localId),
        );
      case 'placement.copy':
        return this.copyPlacement(
          ownerId,
          mutation.entityId,
          stringValue(payload.timePointId),
          optionalUuid(payload.__localId),
        );
      case 'placement.reorder':
        return this.reorderPlacements(ownerId, mutation.entityId, stringArrayValue(payload.ids));
      case 'settings.update': {
        const patch: Partial<
          Pick<SettingsDto, 'timezone' | 'weekStartsOn' | 'defaultCaptureTarget'>
        > = {};
        const timezone = optionalString(payload.timezone);
        const target = optionalString(payload.defaultCaptureTarget);
        if (timezone !== undefined) patch.timezone = timezone;
        if (payload.weekStartsOn === 0 || payload.weekStartsOn === 1)
          patch.weekStartsOn = payload.weekStartsOn;
        if (target !== undefined) patch.defaultCaptureTarget = target;
        return this.updateSettings(ownerId, patch, numberValue(mutation.baseVersion));
      }
      case 'rollover.create':
        return this.rollover(ownerId, stringValue(payload.localDate));
      case 'rollover.undo':
        return this.undoRollover(ownerId, mutation.entityId);
      default:
        throw new DomainError('MUTATION_REJECTED', '不支持的 mutation: ' + mutation.command);
    }
  }

  async syncSnapshot(ownerId: string): Promise<{
    projects: ProjectDto[];
    tasks: TaskDto[];
    notes: NoteDto[];
    timePoints: TimePointDto[];
    placements: PlacementDto[];
    settings: SettingsDto;
    cursor: string;
  }> {
    return this.readSnapshot(async () => {
      await this.owner(ownerId);
      const projects = await this.snapshotProjects(ownerId);
      const tasks = await this.snapshotTasks(ownerId);
      const notes = await this.snapshotNotes(ownerId);
      const timePoints = await this.snapshotTimePoints(ownerId);
      const placements = await this.snapshotPlacements(ownerId);
      const settings = await this.getSettings(ownerId);
      const status = await this.syncStatus(ownerId);
      return { projects, tasks, notes, timePoints, placements, settings, cursor: status.cursor };
    });
  }

  async syncPull(
    ownerId: string,
    cursor: string,
    limit: number,
  ): Promise<{ changes: SyncChange[]; nextCursor: string; hasMore: boolean }> {
    await this.owner(ownerId);
    if (!/^\d+$/.test(cursor)) throw new DomainError('VALIDATION_FAILED', 'cursor 无效');
    const requested = BigInt(cursor);
    // seq is global across owners. A client's cursor is also global, so the
    // retention boundary must be global; using the owner's first row would
    // incorrectly expire a new owner whose first change happened later.
    const oldest = await this.query('SELECT seq FROM sync_changes ORDER BY seq LIMIT 1');
    if (oldest.rows[0] && requested < BigInt(String(oldest.rows[0].seq)) - 1n)
      throw new DomainError('SYNC_CURSOR_EXPIRED', '同步游标已超过保留窗口');
    const result = await this.query(
      'SELECT seq, owner_id, entity_type, entity_id, entity_version, operation, snapshot, committed_at ' +
        'FROM sync_changes WHERE owner_id = $1 AND seq > $2 ORDER BY seq LIMIT $3',
      [ownerId, cursor, Math.min(limit, 500)],
    );
    const changes = result.rows.map((row) => syncChange(row));
    const nextCursor = changes.at(-1)?.seq ?? requested;
    const more = await this.query(
      'SELECT 1 FROM sync_changes WHERE owner_id = $1 AND seq > $2 LIMIT 1',
      [ownerId, nextCursor.toString()],
    );
    return { changes, nextCursor: nextCursor.toString(), hasMore: more.rowCount === 1 };
  }

  async syncStatus(
    ownerId: string,
  ): Promise<{ cursor: string; oldestCursor: string; protocolVersion: 1 }> {
    await this.owner(ownerId);
    const current = await this.query(
      'SELECT COALESCE(MAX(seq), 0)::text AS `cursor` FROM sync_changes WHERE owner_id = $1',
      [ownerId],
    );
    const first = await this.query('SELECT seq FROM sync_changes ORDER BY seq LIMIT 1');
    const cursor = String(current.rows[0]?.cursor ?? '0');
    const oldestCursor = first.rows[0]
      ? (BigInt(String(first.rows[0].seq)) - 1n).toString()
      : cursor;
    return { cursor, oldestCursor, protocolVersion: 1 };
  }

  async syncPullV2(
    ownerId: string,
    cursor: string,
    limit: number,
  ): Promise<{ changes: SyncChange[]; nextCursor: string; hasMore: boolean }> {
    if (!/^\d+$/.test(cursor)) throw new DomainError('VALIDATION_FAILED', 'cursor 无效');
    const requested = BigInt(cursor);
    // Compare against history from the same statement as the page. Neither
    // gaps in the global sequence nor retention on another owner imply loss.
    const pageLimit = Math.min(limit, 500);
    const mysql = this.database.dialect === 'mysql';
    if (requested > (mysql ? 18_446_744_073_709_551_615n : 9_223_372_036_854_775_807n))
      throw cursorOutsideHistory('cursor_ahead');
    // MySQL's JSON_ARRAYAGG cannot carry the page's ORDER BY, so it returns one
    // extra row and this method trims the page itself.
    const result = await this.query(SYNC_PULL_QUERY[this.database.dialect], [
      ownerId,
      cursor,
      mysql ? pageLimit + 1 : pageLimit,
    ]);
    const row = result.rows[0];
    if (!row || !truthy(row['owner_ok'])) throw new DomainError('AUTH_REQUIRED', '账户不可用');
    const floor = BigInt(String(row.floor_seq));
    const head = BigInt(String(row.head_seq));
    if (requested < floor) throw cursorOutsideHistory('history_expired');
    if (requested > head) throw cursorOutsideHistory('cursor_ahead');
    const parsed = Array.isArray(row['changes'])
      ? (row['changes'] as Row[]).map((change) => syncChange(change))
      : [];
    let changes = parsed;
    let hasMore = truthy(row['has_more']);
    if (mysql) {
      changes = parsed
        .slice()
        .sort((left, right) => compareCursor(left.seq, right.seq))
        .slice(0, pageLimit);
      hasMore = parsed.length > pageLimit;
    }
    if (!changes.length && requested < head) throw cursorOutsideHistory('history_expired');
    const nextCursor = changes.at(-1)?.seq ?? requested;
    return {
      changes,
      nextCursor: nextCursor.toString(),
      hasMore,
    };
  }

  async syncStatusV2(
    ownerId: string,
  ): Promise<{ cursor: string; oldestCursor: string; protocolVersion: 2 }> {
    const result = await this.query(
      `SELECT EXISTS(SELECT 1 FROM users WHERE id = $1 AND disabled_at IS NULL) AS owner_ok,
              ${V2_HEAD}::text AS \`cursor\`, ${V2_FLOOR}::text AS floor_seq`,
      [ownerId],
    );
    const row = result.rows[0];
    if (!row || !truthy(row['owner_ok'])) throw new DomainError('AUTH_REQUIRED', '账户不可用');
    const cursor = String(row['cursor'] ?? '0');
    const oldestCursor = String(row.floor_seq);
    return { cursor, oldestCursor, protocolVersion: 2 };
  }

  eventState(point: TimePointDto): string | null {
    if (point.type !== 'EVENT') return null;
    return point.reachedAt ? 'REACHED' : 'WAITING';
  }

  subscribeChanges(listener: (ownerId: string, cursor: string) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private notify(ownerId: string, cursor: string): void {
    for (const listener of this.listeners) {
      try {
        listener(ownerId, cursor);
      } catch {
        /* A WebSocket observer cannot roll back a committed transaction. */
      }
    }
  }

  private async settingsRecord(ownerId: string, lock = false): Promise<SettingsRecord> {
    const result = await this.query(
      'SELECT owner_id, timezone, week_starts_on, default_capture_target, version, created_at, updated_at, deleted_at ' +
        'FROM user_settings WHERE owner_id = $1 AND deleted_at IS NULL' +
        (lock ? ' FOR UPDATE' : ''),
      [ownerId],
    );
    if (!result.rows[0]) throw new DomainError('ENTITY_NOT_FOUND', '设置不存在');
    return settingsRecord(result.rows[0]);
  }

  private async deviceById(id: string): Promise<DeviceRecord | undefined> {
    const result = await this.query(
      'SELECT id, owner_id, name, platform, last_seen_at, created_at, revoked_at FROM devices WHERE id = $1',
      [id],
    );
    return result.rows[0] ? deviceRecord(result.rows[0]) : undefined;
  }

  private async projectRecord(ownerId: string, id: string, lock = false): Promise<ProjectRecord> {
    const result = await this.query(
      'SELECT id, owner_id, name, task_prefix, next_task_number, rank, version, created_at, updated_at, deleted_at ' +
        'FROM projects WHERE owner_id = $1 AND id = $2 AND deleted_at IS NULL' +
        (lock ? ' FOR UPDATE' : ''),
      [ownerId, id],
    );
    if (!result.rows[0]) throw new DomainError('ENTITY_NOT_FOUND', '项目不存在');
    return projectRecord(result.rows[0]);
  }

  private async taskRecord(ownerId: string, id: string, lock = false): Promise<TaskRecord> {
    const result = await this.query(
      'SELECT id, owner_id, project_id, category, reference_id, title, status, priority, rank, version, completed_at, created_at, updated_at, deleted_at ' +
        'FROM tasks WHERE owner_id = $1 AND id = $2 AND deleted_at IS NULL' +
        (lock ? ' FOR UPDATE' : ''),
      [ownerId, id],
    );
    if (!result.rows[0]) throw new DomainError('ENTITY_NOT_FOUND', '任务不存在');
    return taskRecord(result.rows[0]);
  }

  private async findNoteRecord(
    ownerId: string,
    taskId: string,
    lock = false,
  ): Promise<NoteRecord | undefined> {
    const result = await this.query(
      'SELECT id, owner_id, task_id, content_markdown, version, created_at, updated_at, deleted_at ' +
        'FROM notes WHERE owner_id = $1 AND task_id = $2 AND deleted_at IS NULL' +
        (lock ? ' FOR UPDATE' : ''),
      [ownerId, taskId],
    );
    return result.rows[0] ? noteRecord(result.rows[0]) : undefined;
  }

  private async timePointRecord(
    ownerId: string,
    id: string,
    lock = false,
  ): Promise<TimePointRecord> {
    const result = await this.query(
      'SELECT id, owner_id, type, local_date, title, rank, version, reached_at, created_at, updated_at, deleted_at ' +
        'FROM time_points WHERE owner_id = $1 AND id = $2 AND deleted_at IS NULL' +
        (lock ? ' FOR UPDATE' : ''),
      [ownerId, id],
    );
    if (!result.rows[0]) throw new DomainError('ENTITY_NOT_FOUND', '时间点不存在');
    return timePointRecord(result.rows[0]);
  }

  private async placementRecord(
    ownerId: string,
    id: string,
    includeDeleted = false,
  ): Promise<PlacementRecord> {
    const result = await this.query(
      'SELECT id, owner_id, task_id, time_point_id, rank, version, created_at, updated_at, deleted_at ' +
        'FROM placements WHERE owner_id = $1 AND id = $2' +
        (includeDeleted ? '' : ' AND deleted_at IS NULL'),
      [ownerId, id],
    );
    if (!result.rows[0]) throw new DomainError('ENTITY_NOT_FOUND', '安排不存在');
    return placementRecord(result.rows[0]);
  }

  private async updateRankedProject(
    ownerId: string,
    project: ProjectRecord,
    rank: string,
  ): Promise<ProjectRecord> {
    const result = await this.executeReturning(
      'UPDATE projects SET rank = $3, version = version + 1, updated_at = $4 ' +
        'WHERE owner_id = $1 AND id = $2 AND version = $5 ' +
        'RETURNING id, owner_id, name, task_prefix, next_task_number, rank, version, created_at, updated_at, deleted_at',
      [ownerId, project.id, rank, this.now(), project.version],
    );
    const next = projectRecord(requireUpdatedRow(result, '项目版本已变化'));
    await this.appendChange(ownerId, 'project', next.id, next.version, 'upsert', projectDto(next));
    return next;
  }

  private async updateRankedTask(
    ownerId: string,
    task: TaskRecord,
    rank: string,
  ): Promise<TaskRecord> {
    const result = await this.executeReturning(
      'UPDATE tasks SET rank = $3, version = version + 1, updated_at = $4 ' +
        'WHERE owner_id = $1 AND id = $2 AND version = $5 ' +
        'RETURNING id, owner_id, project_id, category, reference_id, title, status, priority, rank, version, completed_at, created_at, updated_at, deleted_at',
      [ownerId, task.id, rank, this.now(), task.version],
    );
    const next = taskRecord(requireUpdatedRow(result, '任务版本已变化'));
    await this.appendChange(ownerId, 'task', next.id, next.version, 'upsert', taskDto(next));
    return next;
  }

  private async updateTimePointRow(
    ownerId: string,
    point: TimePointRecord,
    title: string | null,
  ): Promise<TimePointDto> {
    const result = await this.executeReturning(
      'UPDATE time_points SET title = $3, version = version + 1, updated_at = $4 ' +
        'WHERE owner_id = $1 AND id = $2 AND version = $5 ' +
        'RETURNING id, owner_id, type, local_date, title, rank, version, reached_at, created_at, updated_at, deleted_at',
      [ownerId, point.id, title, this.now(), point.version],
    );
    const next = timePointRecord(requireUpdatedRow(result, '时间点版本已变化'));
    const dto = timePointDto(next);
    await this.appendChange(ownerId, 'timePoint', next.id, next.version, 'upsert', dto);
    return dto;
  }

  private async updateRankedTimePoint(
    ownerId: string,
    point: TimePointRecord,
    rank: string,
  ): Promise<TimePointRecord> {
    const result = await this.executeReturning(
      'UPDATE time_points SET rank = $3, version = version + 1, updated_at = $4 ' +
        'WHERE owner_id = $1 AND id = $2 AND version = $5 ' +
        'RETURNING id, owner_id, type, local_date, title, rank, version, reached_at, created_at, updated_at, deleted_at',
      [ownerId, point.id, rank, this.now(), point.version],
    );
    const next = timePointRecord(requireUpdatedRow(result, '时间点版本已变化'));
    await this.appendChange(
      ownerId,
      'timePoint',
      next.id,
      next.version,
      'upsert',
      timePointDto(next),
    );
    return next;
  }

  private async updateRankedPlacement(
    ownerId: string,
    placement: PlacementRecord,
    rank: string,
  ): Promise<PlacementRecord> {
    const result = await this.executeReturning(
      'UPDATE placements SET rank = $3, version = version + 1, updated_at = $4 ' +
        'WHERE owner_id = $1 AND id = $2 AND version = $5 ' +
        'RETURNING id, owner_id, task_id, time_point_id, rank, version, created_at, updated_at, deleted_at',
      [ownerId, placement.id, rank, this.now(), placement.version],
    );
    const next = placementRecord(requireUpdatedRow(result, '安排版本已变化'));
    await this.appendChange(
      ownerId,
      'placement',
      next.id,
      next.version,
      'upsert',
      placementDto(next),
    );
    return next;
  }

  private async snapshotProjects(ownerId: string): Promise<ProjectDto[]> {
    const result = await this.query(
      'SELECT id, owner_id, name, task_prefix, next_task_number, rank, version, created_at, updated_at, deleted_at ' +
        'FROM projects WHERE owner_id = $1 AND deleted_at IS NULL ORDER BY id',
      [ownerId],
    );
    return result.rows.map((row) => projectDto(projectRecord(row)));
  }

  private async snapshotTasks(ownerId: string): Promise<TaskDto[]> {
    const result = await this.query(
      'SELECT id, owner_id, project_id, category, reference_id, title, status, priority, rank, version, completed_at, created_at, updated_at, deleted_at ' +
        'FROM tasks WHERE owner_id = $1 AND deleted_at IS NULL ORDER BY id',
      [ownerId],
    );
    return result.rows.map((row) => taskDto(taskRecord(row)));
  }

  private async snapshotNotes(ownerId: string): Promise<NoteDto[]> {
    const result = await this.query(
      'SELECT id, owner_id, task_id, content_markdown, version, created_at, updated_at, deleted_at ' +
        'FROM notes WHERE owner_id = $1 AND deleted_at IS NULL ORDER BY id',
      [ownerId],
    );
    return result.rows.map((row) => noteDto(noteRecord(row)));
  }

  private async snapshotTimePoints(ownerId: string): Promise<TimePointDto[]> {
    const result = await this.query(
      'SELECT id, owner_id, type, local_date, title, rank, version, reached_at, created_at, updated_at, deleted_at ' +
        'FROM time_points WHERE owner_id = $1 AND deleted_at IS NULL ORDER BY id',
      [ownerId],
    );
    return result.rows.map((row) => timePointDto(timePointRecord(row)));
  }

  private async snapshotPlacements(ownerId: string): Promise<PlacementDto[]> {
    const result = await this.query(
      'SELECT id, owner_id, task_id, time_point_id, rank, version, created_at, updated_at, deleted_at ' +
        'FROM placements WHERE owner_id = $1 AND deleted_at IS NULL ORDER BY id',
      [ownerId],
    );
    return result.rows.map((row) => placementDto(placementRecord(row)));
  }
}

function normalizeUsername(value: string): string {
  return value.trim().toLocaleLowerCase('en-US');
}

/** MySQL reports booleans and EXISTS as 1/0; PostgreSQL reports true/false. */
function cursorOutsideHistory(reason: 'history_expired' | 'cursor_ahead'): DomainError {
  return new DomainError(
    'SYNC_CURSOR_EXPIRED',
    reason === 'cursor_ahead'
      ? '本地游标领先于中枢，请核对中枢及其恢复记录'
      : '同步历史已过期，请重新获取快照',
    { scope: 'sync', reason },
  );
}

function truthy(value: unknown): boolean {
  return value === true || value === 1 || value === '1';
}

function compareCursor(left: bigint, right: bigint): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function isSqlDatabase(value: unknown): value is SqlDatabase {
  const candidate = value as Partial<SqlDatabase> | undefined;
  return Boolean(
    candidate &&
    typeof candidate.dialect === 'string' &&
    typeof candidate.session === 'function' &&
    candidate.settings,
  );
}

interface ReturningKey {
  table: string;
  /** Equality conditions of the read-back, in binding order. */
  where: Array<{ column: string; value: unknown }>;
  deleted?: boolean;
}

/**
 * Derive the row a RETURNING clause refers to. Every INSERT lists `id` first
 * and every UPDATE/DELETE filters on `id = $n`, which is what makes the MySQL
 * read-back emulation possible without a per-statement key argument.
 */
function deriveReturningKey(statement: string, values: unknown[]): ReturningKey | undefined {
  const insert = /^\s*INSERT\s+INTO\s+([a-z_]+)\s*\(\s*([a-z_]+)/i.exec(statement);
  if (insert && insert[2] === 'id')
    return { table: insert[1]!, where: [{ column: 'id', value: values[0] }] };
  const where = /\bWHERE\b([\s\S]*)$/i.exec(statement);
  if (!where) return undefined;
  const predicate = /\bid\s*=\s*\$(\d+)/i.exec(where[1]!);
  if (!predicate) return undefined;
  const index = Number(predicate[1]) - 1;
  const update = /^\s*UPDATE\s+([a-z_]+)\s+SET/i.exec(statement);
  if (update) return { table: update[1]!, where: [{ column: 'id', value: values[index] }] };
  const remove = /^\s*DELETE\s+FROM\s+([a-z_]+)/i.exec(statement);
  if (remove)
    return {
      table: remove[1]!,
      where: [{ column: 'id', value: values[index] }],
      deleted: true,
    };
  return undefined;
}

function savepointName(value: string): string {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(value)) throw new Error('Invalid savepoint name');
  return value;
}

function iso(value: unknown): string {
  return value instanceof Date ? value.toISOString() : new Date(String(value)).toISOString();
}

function nullableIso(value: unknown): string | null {
  return value === null || value === undefined ? null : iso(value);
}

function userRecord(row: Row): UserRecord {
  return {
    id: String(row.id),
    username: String(row.username),
    passwordHash: String(row.password_hash),
    nextMiscTaskNumber: Number(row.next_misc_task_number),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    disabledAt: nullableIso(row.disabled_at),
  };
}

function userDto(value: UserRecord): UserDto {
  return { id: value.id, username: value.username, createdAt: value.createdAt };
}

function settingsRecord(row: Row): SettingsRecord {
  const target = String(row.default_capture_target);
  return {
    ownerId: String(row.owner_id),
    timezone: String(row.timezone),
    weekStartsOn: Number(row.week_starts_on) as 0 | 1,
    defaultCaptureTarget:
      target === 'ROOT' ? 'GLOBAL_MISC' : target === 'RECENT_FOLDER' ? 'RECENT_CONTEXT' : target,
    version: Number(row.version),
    updatedAt: iso(row.updated_at),
    createdAt: iso(row.created_at),
    deletedAt: nullableIso(row.deleted_at),
  };
}

function settingsDto(value: SettingsRecord): SettingsDto {
  return {
    ownerId: value.ownerId,
    timezone: value.timezone,
    weekStartsOn: value.weekStartsOn,
    defaultCaptureTarget: value.defaultCaptureTarget,
    version: value.version,
    updatedAt: value.updatedAt,
  };
}

function projectRecord(row: Row): ProjectRecord {
  return {
    id: String(row.id),
    ownerId: String(row.owner_id),
    name: String(row.name),
    taskPrefix: String(row.task_prefix),
    nextTaskNumber: Number(row.next_task_number),
    rank: String(row.rank),
    version: Number(row.version),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    deletedAt: nullableIso(row.deleted_at),
  };
}

function projectRecordFromSearch(row: Row): ProjectRecord {
  return {
    id: String(row.project_id_value),
    ownerId: String(row.project_owner_id),
    name: String(row.project_name),
    taskPrefix: String(row.project_task_prefix),
    nextTaskNumber: Number(row.project_next_task_number),
    rank: String(row.project_rank),
    version: Number(row.project_version),
    createdAt: iso(row.project_created_at),
    updatedAt: iso(row.project_updated_at),
    deletedAt: nullableIso(row.project_deleted_at),
  };
}

function projectDto(value: ProjectRecord): ProjectDto {
  return {
    id: value.id,
    name: value.name,
    taskPrefix: value.taskPrefix,
    rank: value.rank,
    version: value.version,
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
  };
}

function taskRecord(row: Row): TaskRecord {
  return {
    id: String(row.id),
    ownerId: String(row.owner_id),
    projectId: row.project_id === null ? null : String(row.project_id),
    category: row.category as TaskCategory,
    referenceId: String(row.reference_id),
    title: String(row.title),
    status: row.status as TaskStatus,
    priority: row.priority as TaskPriority,
    rank: String(row.rank),
    version: Number(row.version),
    completedAt: nullableIso(row.completed_at),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    deletedAt: nullableIso(row.deleted_at),
  };
}

function taskRecordFromJoin(row: Row): TaskRecord {
  return {
    id: String(row.task_id_value),
    ownerId: String(row.task_owner_id),
    projectId: row.project_id === null ? null : String(row.project_id),
    category: row.category as TaskCategory,
    referenceId: String(row.reference_id),
    title: String(row.title),
    status: row.status as TaskStatus,
    priority: row.priority as TaskPriority,
    rank: String(row.task_rank),
    version: Number(row.task_version),
    completedAt: nullableIso(row.completed_at),
    createdAt: iso(row.task_created_at),
    updatedAt: iso(row.task_updated_at),
    deletedAt: nullableIso(row.task_deleted_at),
  };
}

function taskDto(value: TaskRecord): TaskDto {
  return {
    id: value.id,
    referenceId: value.referenceId,
    projectId: value.projectId,
    category: value.category,
    title: value.title,
    status: value.status,
    priority: value.priority,
    rank: value.rank,
    version: value.version,
    completedAt: value.completedAt,
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
  };
}

function noteRecord(row: Row): NoteRecord {
  return {
    id: String(row.id),
    ownerId: String(row.owner_id),
    taskId: String(row.task_id),
    contentMarkdown: String(row.content_markdown),
    version: Number(row.version),
    updatedAt: iso(row.updated_at),
    createdAt: iso(row.created_at),
    deletedAt: nullableIso(row.deleted_at),
  };
}

function noteRecordFromSearch(row: Row): NoteRecord {
  return {
    id: String(row.note_id_value),
    ownerId: String(row.note_owner_id),
    taskId: String(row.note_task_id),
    contentMarkdown: String(row.content_markdown),
    version: Number(row.note_version),
    updatedAt: iso(row.note_updated_at),
    createdAt: iso(row.note_created_at),
    deletedAt: nullableIso(row.note_deleted_at),
  };
}

function noteDto(value: NoteRecord): NoteDto {
  return {
    id: value.id,
    taskId: value.taskId,
    contentMarkdown: value.contentMarkdown,
    version: value.version,
    updatedAt: value.updatedAt,
  };
}

function timePointRecord(row: Row): TimePointRecord {
  return {
    id: String(row.id),
    ownerId: String(row.owner_id),
    type: row.type as TimePointType,
    localDate: localDateValue(row.local_date),
    title: row.title === null ? null : String(row.title),
    rank: String(row.rank),
    version: Number(row.version),
    reachedAt: nullableIso(row.reached_at),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    deletedAt: nullableIso(row.deleted_at),
  };
}

/**
 * node-postgres parses PostgreSQL DATE values as JavaScript Date objects by
 * default. Formatting those objects with String() produces a locale-specific
 * timestamp and breaks the YYYY-MM-DD keyset cursor contract. The Date parser
 * constructs the value at local midnight, so the local calendar fields are
 * the stable representation of the original PostgreSQL date regardless of the
 * process timezone. Keep accepting strings as well for explicit ::text
 * queries and test doubles.
 */
function localDateValue(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) throw new Error('Invalid PostgreSQL date');
    return [value.getFullYear(), value.getMonth() + 1, value.getDate()]
      .map((part, index) =>
        index === 0 ? String(part).padStart(4, '0') : String(part).padStart(2, '0'),
      )
      .join('-');
  }
  const text = String(value);
  const match = /^(\d{4}-\d{2}-\d{2})(?:T|\s|$)/.exec(text);
  if (!match) throw new Error('Invalid PostgreSQL date');
  return match[1]!;
}

function timePointDto(value: TimePointRecord): TimePointDto {
  return {
    id: value.id,
    type: value.type,
    localDate: value.localDate,
    title: value.title,
    rank: value.rank,
    version: value.version,
    reachedAt: value.reachedAt,
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
  };
}

function placementRecord(row: Row): PlacementRecord {
  return {
    id: String(row.id),
    ownerId: String(row.owner_id),
    taskId: String(row.task_id),
    timePointId: String(row.time_point_id),
    rank: String(row.rank),
    version: Number(row.version),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    deletedAt: nullableIso(row.deleted_at),
  };
}

function placementDto(value: PlacementRecord): PlacementDto {
  return {
    id: value.id,
    taskId: value.taskId,
    timePointId: value.timePointId,
    rank: value.rank,
    version: value.version,
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
  };
}

function deviceRecord(row: Row): DeviceRecord {
  return {
    id: String(row.id),
    ownerId: String(row.owner_id),
    name: String(row.name),
    platform: String(row.platform),
    lastSeenAt: iso(row.last_seen_at),
    createdAt: iso(row.created_at),
    revokedAt: nullableIso(row.revoked_at),
  };
}

function deviceDto(value: DeviceRecord): DeviceDto {
  return {
    id: value.id,
    name: value.name,
    platform: value.platform,
    lastSeenAt: value.lastSeenAt,
    createdAt: value.createdAt,
    revokedAt: value.revokedAt,
  };
}

function checkedPageLimit(value: number): number {
  if (!Number.isInteger(value) || value < 1 || value > 500)
    throw new DomainError('VALIDATION_FAILED', '列表页大小无效');
  return value;
}

function makePage<T>(items: T[], limit: number, keyFor: (item: T) => PageCursor): PostgresPage<T> {
  const hasMore = items.length > limit;
  const pageItems = hasMore ? items.slice(0, limit) : items;
  const last = pageItems.at(-1);
  return {
    items: pageItems,
    nextCursor: hasMore && last ? encodePageCursor(keyFor(last)) : null,
  };
}

function appendRankCursor(
  where: string[],
  values: unknown[],
  rankColumn: string,
  idColumn: string,
  cursor: PageCursor,
): void {
  if (cursor.group !== 'rank' && cursor.group !== 'event')
    throw new DomainError('VALIDATION_FAILED', '列表游标类型无效');
  const rankIndex = values.push(cursor.value);
  const idIndex = values.push(cursor.id);
  where.push(
    `(${rankColumn} > $${rankIndex}::bigint OR (${rankColumn} = $${rankIndex}::bigint AND ${idColumn} > $${idIndex}))`,
  );
}

function appendDateCursor(where: string[], values: unknown[], cursor: PageCursor): void {
  if (cursor.group !== 'date') throw new DomainError('VALIDATION_FAILED', '列表游标类型无效');
  const dateIndex = values.push(cursor.value);
  const idIndex = values.push(cursor.id);
  where.push(
    `(local_date > $${dateIndex}::date OR (local_date = $${dateIndex}::date AND id > $${idIndex}))`,
  );
}

function appendEventCursor(where: string[], values: unknown[], cursor: PageCursor): void {
  if (cursor.group !== 'event') throw new DomainError('VALIDATION_FAILED', '列表游标类型无效');
  appendRankCursor(where, values, 'rank', 'id', cursor);
}

function rankPageCursor(rank: string, id: string, group: 'rank' | 'event' = 'rank'): PageCursor {
  return { group, value: rank, id };
}

function datePageCursor(localDate: string, id: string): PageCursor {
  return { group: 'date', value: localDate, id };
}

function encodePageCursor(cursor: PageCursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

function requirePageCursor(value: string, expected?: PageCursor['group']): PageCursor {
  try {
    const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as {
      group?: unknown;
      value?: unknown;
      id?: unknown;
    };
    if (
      (parsed.group !== 'rank' && parsed.group !== 'date' && parsed.group !== 'event') ||
      typeof parsed.value !== 'string' ||
      typeof parsed.id !== 'string' ||
      !uuidSchema.safeParse(parsed.id).success ||
      (parsed.group === 'date'
        ? !/^\d{4}-\d{2}-\d{2}$/.test(parsed.value)
        : !/^\d+$/.test(parsed.value)) ||
      (expected !== undefined && parsed.group !== expected)
    )
      throw new Error('invalid page cursor');
    return { group: parsed.group, value: parsed.value, id: parsed.id };
  } catch {
    throw new DomainError('VALIDATION_FAILED', '列表游标无效');
  }
}

function mcpJsonStringArray(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === 'string');
  if (typeof value === 'string') {
    try {
      const parsed: unknown = JSON.parse(value);
      if (Array.isArray(parsed))
        return parsed.filter((item): item is string => typeof item === 'string');
    } catch {
      return [];
    }
  }
  return [];
}

function mcpClientRecord(row: Row): McpOAuthClientRecord {
  const applicationType = String(row.application_type);
  const authMethod = String(row.token_endpoint_auth_method);
  return {
    clientId: String(row.client_id),
    clientName: String(row.client_name),
    redirectUris: mcpJsonStringArray(row.redirect_uris),
    applicationType: applicationType === 'native' ? 'native' : 'web',
    tokenEndpointAuthMethod:
      authMethod === 'none' || authMethod === 'client_secret_post'
        ? authMethod
        : 'client_secret_basic',
    clientSecretHash: row.client_secret_hash === null ? null : String(row.client_secret_hash),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

function mcpConnectionRecord(row: Row): McpConnectionRecord {
  return {
    id: String(row.id),
    ownerId: String(row.owner_id),
    clientId: String(row.client_id),
    name: String(row.name),
    scopes: mcpJsonStringArray(row.scopes),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    lastUsedAt: nullableIso(row.last_used_at),
    revokedAt: nullableIso(row.revoked_at),
  };
}

function mcpAccessTokenRecord(row: Row): McpAccessTokenRecord {
  return {
    id: String(row.id),
    ownerId: String(row.owner_id),
    name: String(row.name),
    scopes: mcpJsonStringArray(row.scopes),
    tokenHash: String(row.token_hash),
    expiresAt: iso(row.expires_at),
    lastUsedAt: nullableIso(row.last_used_at),
    revokedAt: nullableIso(row.revoked_at),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

function mcpAuthCodeRecord(row: Row): McpAuthCodeRecord {
  return {
    id: String(row.id),
    codeHash: String(row.code_hash),
    clientId: String(row.client_id),
    ownerId: String(row.owner_id),
    redirectUri: String(row.redirect_uri),
    scopes: mcpJsonStringArray(row.scopes),
    codeChallenge: String(row.code_challenge),
    resource: String(row.resource),
    connectionName: String(row.connection_name),
    expiresAt: iso(row.expires_at),
    usedAt: nullableIso(row.used_at),
    createdAt: iso(row.created_at),
  };
}

function mcpRefreshTokenRecord(row: Row): McpRefreshTokenRecord {
  return {
    id: String(row.id),
    connectionId: String(row.connection_id),
    ownerId: String(row.owner_id),
    clientId: String(row.client_id),
    tokenHash: String(row.token_hash),
    expiresAt: iso(row.expires_at),
    usedAt: nullableIso(row.used_at),
    replacedById: row.replaced_by_id === null ? null : String(row.replaced_by_id),
    revokedAt: nullableIso(row.revoked_at),
    createdAt: iso(row.created_at),
  };
}

function mcpAuditEventRecord(row: Row): McpAuditEventRecord {
  return {
    id: String(row.id),
    ownerId: row.owner_id === null ? null : String(row.owner_id),
    clientId: row.client_id === null ? null : String(row.client_id),
    connectionId: row.connection_id === null ? null : String(row.connection_id),
    event: String(row.event),
    toolName: row.tool_name === null ? null : String(row.tool_name),
    outcome: String(row.outcome),
    requestId: row.request_id === null ? null : String(row.request_id),
    createdAt: iso(row.created_at),
  };
}

function sessionRecord(row: Row): RefreshSessionRecord {
  return {
    id: String(row.id),
    ownerId: String(row.owner_id),
    deviceId: String(row.device_id),
    tokenHash: String(row.token_hash),
    expiresAt: iso(row.expires_at),
    replacedById: row.replaced_by_id === null ? null : String(row.replaced_by_id),
    usedAt: nullableIso(row.used_at),
    revokedAt: nullableIso(row.revoked_at),
    createdAt: iso(row.created_at),
  };
}

function rolloverRecord(row: Row): RolloverRecord {
  return {
    id: String(row.id),
    ownerId: String(row.owner_id),
    sourceDate: String(row.source_date),
    targetDate: String(row.target_date),
    placementIds: Array.isArray(row.placement_ids)
      ? row.placement_ids.filter((value): value is string => typeof value === 'string')
      : [],
    createdAt: iso(row.created_at),
    undoneAt: nullableIso(row.undone_at),
  };
}

function syncChange(row: Row): SyncChange {
  return {
    seq: BigInt(String(row.seq)),
    ownerId: String(row.owner_id),
    entityType: row.entity_type as SyncChange['entityType'],
    entityId: String(row.entity_id),
    entityVersion: Number(row.entity_version),
    operation: row.operation as SyncChange['operation'],
    snapshot: row.snapshot,
    committedAt: iso(row.committed_at),
  };
}

function rankSort(a: { rank: string; id: string }, b: { rank: string; id: string }): number {
  const left = BigInt(a.rank);
  const right = BigInt(b.rank);
  if (left !== right) return left < right ? -1 : 1;
  return a.id.localeCompare(b.id);
}

function assertVersion<T>(actual: number, expected: number, snapshot: T): void {
  if (actual !== expected)
    throw new DomainError('VERSION_CONFLICT', '实体版本已变化', { server: snapshot });
}

function requireUpdatedRow(result: { rows: Row[] }, message: string): Row {
  const row = result.rows[0];
  if (!row) throw new DomainError('VERSION_CONFLICT', message);
  return row;
}

function requireInsertedRow(result: { rows: Row[] }, message: string): Row {
  const row = result.rows[0];
  if (!row) throw new DomainError('MUTATION_REJECTED', message);
  return row;
}

function ensureUnique(ids: string[], message: string): void {
  if (new Set(ids).size !== ids.length) throw new DomainError('VALIDATION_FAILED', message);
}

function isValidTimezone(value: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value }).format();
    return true;
  } catch {
    return false;
  }
}

function escapeLike(value: string): string {
  return value.replace(/[\\\\%_]/g, (character) => '\\\\' + character);
}

function throwSql(
  error: unknown,
  message: string,
  duplicateCode: 'VALIDATION_FAILED' | 'MUTATION_REJECTED' = 'VALIDATION_FAILED',
): never {
  if (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof error.code === 'string'
  ) {
    // PostgreSQL reports SQLSTATE codes; MySQL reports symbolic ER_* codes.
    if (error.code === '23505' || error.code === 'ER_DUP_ENTRY')
      throw new DatabaseConstraintError(duplicateCode, message, error);
    if (
      error.code === '23503' ||
      error.code === '23514' ||
      error.code === 'ER_NO_REFERENCED_ROW_2' ||
      error.code === 'ER_ROW_IS_REFERENCED_2' ||
      error.code === 'ER_CHECK_CONSTRAINT_VIOLATED'
    )
      throw new DatabaseConstraintError('VALIDATION_FAILED', message, error);
  }
  throw error;
}

function databaseConstraintDiagnostic(error: unknown): DatabaseConstraintDiagnostic {
  const read = (key: string): string | undefined => {
    if (typeof error !== 'object' || error === null || !(key in error)) return undefined;
    const value = (error as Record<string, unknown>)[key];
    return typeof value === 'string' && value.length > 0 ? value.slice(0, 128) : undefined;
  };
  // MySQL names the violated key inside the message: "for key 'tbl.key_name'".
  const mysqlKey = /for key '([^']+)'/.exec(read('sqlMessage') ?? '');
  const constraint = read('constraint') ?? (mysqlKey ? mysqlKey[1] : undefined);
  const table = read('table');
  const schema = read('schema');
  return {
    sqlState: read('code') ?? 'unknown',
    ...(constraint ? { constraint } : {}),
    ...(table ? { table } : {}),
    ...(schema ? { schema } : {}),
  };
}

function hash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function newEntityId(value: string | undefined): string {
  const id = value ?? uuidv7();
  if (!uuidSchema.safeParse(id).success)
    throw new DomainError('VALIDATION_FAILED', 'UUID 参数无效');
  return id;
}

function stringValue(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0)
    throw new DomainError('VALIDATION_FAILED', '字符串参数无效');
  return value;
}

function optionalString(value: unknown): string | undefined {
  return value === undefined ? undefined : stringValue(value);
}

function optionalNullableString(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  return stringValue(value);
}

function optionalUuid(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  const parsed = uuidSchema.safeParse(value);
  if (!parsed.success) throw new DomainError('VALIDATION_FAILED', 'UUID 参数无效');
  return parsed.data;
}

function stringArrayValue(value: unknown): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || item.length === 0))
    throw new DomainError('VALIDATION_FAILED', '字符串数组参数无效');
  return value;
}

function numberValue(value: number | null): number {
  if (!Number.isInteger(value) || value === null || value < 1)
    throw new DomainError('VERSION_CONFLICT', '缺少有效 baseVersion');
  return value;
}

function enumValue<T extends string>(value: unknown, values: readonly T[]): T {
  if (typeof value !== 'string' || !values.includes(value as T))
    throw new DomainError('VALIDATION_FAILED', '枚举参数无效');
  return value as T;
}

function optionalEnum<T extends string>(value: unknown, values: readonly T[]): T | undefined {
  return value === undefined ? undefined : enumValue(value, values);
}
