import type {
  FolderDto,
  LocalTaskDto,
  Mutation,
  NoteDto,
  PlacementDto,
  ProjectDto,
  SettingsDto,
  TaskStepDto,
  TaskCategory,
  TaskPriority,
  TimePointDto,
  TreeTaskDto,
  V2Mutation,
  V2SettingsDto,
  WorkflowDto,
  WorkflowStageDto,
  WorkflowTaskMembershipDto,
} from '@devtodo/contracts';
import { uuidv7 } from '@devtodo/contracts';
import { Dexie, type Table } from 'dexie';

export interface LocalProject extends ProjectDto {
  pendingSync?: boolean;
}
export interface LocalFolder extends FolderDto {
  pendingSync?: boolean;
  deletedAt?: string | null;
}
export interface LocalTreeTask extends TreeTaskDto {
  pendingSync?: boolean;
  deletedAt?: string | null;
  /** Kept only while v1 local outbox conversion is in progress. */
  projectId?: string | null;
  category?: TaskCategory;
  priority?: TaskPriority;
}
export interface LocalTaskStep extends TaskStepDto {
  pendingSync?: boolean;
}
export interface LocalWorkflow extends WorkflowDto {
  pendingSync?: boolean;
}
export interface LocalWorkflowStage extends WorkflowStageDto {
  pendingSync?: boolean;
}
export interface LocalWorkflowTaskMembership extends WorkflowTaskMembershipDto {
  pendingSync?: boolean;
}
export interface LocalNote extends NoteDto {
  pendingSync?: boolean;
}
export interface LocalTimePoint extends TimePointDto {
  pendingSync?: boolean;
}
export interface LocalPlacement extends PlacementDto {
  pendingSync?: boolean;
}
export interface OutboxItem {
  id?: number;
  mutationId: string;
  clientId: string;
  command: string;
  entityId: string;
  baseVersion: number | null;
  occurredAt: string;
  payload: Record<string, unknown>;
  attempts: number;
  nextAttemptAt: number;
  lastError?: string;
  beforeImage?: LocalStateImage;
  afterImage?: LocalStateImage;
}

export type LocalImageTable =
  | 'projects'
  | 'folders'
  | 'tasks'
  | 'notes'
  | 'taskSteps'
  | 'timePoints'
  | 'placements'
  | 'workflows'
  | 'workflowStages'
  | 'workflowTaskMemberships'
  | 'settings';

export interface LocalImageRow {
  table: LocalImageTable;
  id: string;
  value: unknown | null;
}

export interface LocalStateImage {
  rows: LocalImageRow[];
}
export interface ConflictRecord {
  id?: number;
  mutationId: string;
  /** Optional for compatibility with conflict rows written before command was persisted. */
  command?: string;
  entityType: string;
  entityId: string;
  local: unknown;
  server: unknown;
  createdAt: string;
  resolvedAt?: string;
}
export interface SyncMeta {
  key: string;
  value: string;
}

export interface DeferredChange {
  id?: number;
  seq: string;
  entityType: string;
  entityId: string;
  entityVersion: number;
  operation: string;
  snapshot: unknown;
}

export class DevTodoDatabase extends Dexie {
  projects!: Table<LocalProject, string>;
  folders!: Table<LocalFolder, string>;
  tasks!: Table<LocalTaskDto | LocalTreeTask, string>;
  notes!: Table<LocalNote, string>;
  taskSteps!: Table<LocalTaskStep, string>;
  timePoints!: Table<LocalTimePoint, string>;
  placements!: Table<LocalPlacement, string>;
  workflows!: Table<LocalWorkflow, string>;
  workflowStages!: Table<LocalWorkflowStage, string>;
  workflowTaskMemberships!: Table<LocalWorkflowTaskMembership, string>;
  settings!: Table<SettingsDto, string>;
  outbox!: Table<OutboxItem, number>;
  conflicts!: Table<ConflictRecord, number>;
  deferredChanges!: Table<DeferredChange, number>;
  syncMeta!: Table<SyncMeta, string>;

  constructor(hubOrigin: string, ownerId: string) {
    const safeName = `devtodo:${new URL(hubOrigin).origin}:${ownerId}`.slice(0, 240);
    super(safeName);
    this.version(1).stores({
      projects: '&id, rank, archivedAt',
      tasks: '&id, [projectId+category], status, rank, referenceId, archivedAt',
      notes: '&id, taskId, updatedAt',
      timePoints: '&id, [type+localDate], type, rank, archivedAt',
      placements: '&id, [timePointId+rank], [taskId+timePointId]',
      settings: '&ownerId',
      outbox: '++id, mutationId, nextAttemptAt, clientId',
      conflicts: '++id, mutationId, entityId, createdAt',
      syncMeta: '&key',
    });
    this.version(2).stores({
      deferredChanges: '++id, seq, entityType, entityId',
    });
    this.version(3)
      .stores({
        folders: '&id, [parentFolderId+archivedAt], parentFolderId, rank, archivedAt',
        tasks:
          '&id, [parentFolderId+status], parentFolderId, status, rank, referenceId, archivedAt, projectId',
        taskSteps: '&id, taskId, [taskId+rank], status, deletedAt',
        workflows: '&id, rank, archivedAt',
        workflowStages: '&id, workflowId, [workflowId+rank], deletedAt',
        workflowTaskMemberships: '&id, workflowId, stageId, taskId, [workflowId+taskId], deletedAt',
        archiveOperations: '&id, rootFolderId, createdAt',
      })
      .upgrade(async (transaction) => {
        const projects = transaction.table<LocalProject>('projects');
        const folders = transaction.table<LocalFolder>('folders');
        const tasks = transaction.table<LocalTaskDto | LocalTreeTask>('tasks');
        const legacyProjects = await projects.toArray();
        if (legacyProjects.length) {
          await folders.bulkPut(
            legacyProjects.map((project) => ({
              id: project.id,
              parentFolderId: null,
              title: project.name,
              rank: project.rank,
              version: project.version,
              createdAt: project.createdAt,
              updatedAt: project.updatedAt,
              pendingSync: project.pendingSync,
            })),
          );
        }
        const legacyTasks = await tasks.toArray();
        for (const task of legacyTasks) {
          if ((task as LocalTreeTask).parentFolderId === undefined) {
            await tasks.put({
              ...task,
              parentFolderId: task.projectId ?? null,
            });
          }
        }
        await transaction.table<SyncMeta>('syncMeta').put({ key: 'protocolVersion', value: '2' });
        await transaction.table<SyncMeta>('syncMeta').put({ key: 'schemaVersion', value: '3' });
      });
    // The archive mechanism was removed; drop archivedAt indexes and the
    // archiveOperations table, and treat any archived rows as deleted.
    this.version(4)
      .stores({
        folders: '&id, [parentFolderId+deletedAt], parentFolderId, rank, deletedAt',
        tasks:
          '&id, [parentFolderId+status], parentFolderId, status, rank, referenceId, deletedAt, projectId',
        timePoints: '&id, [type+localDate], type, rank, deletedAt',
        workflows: '&id, rank, deletedAt',
        archiveOperations: null,
      })
      .upgrade(async (transaction) => {
        const migrate = async (tableName: 'folders' | 'tasks' | 'timePoints' | 'workflows') => {
          const table = transaction.table<Record<string, unknown>>(tableName);
          const rows = await table.toArray();
          const updates: Array<Record<string, unknown>> = [];
          const removals: string[] = [];
          for (const row of rows) {
            if (row['archivedAt']) {
              if (!row['deletedAt']) {
                updates.push({ ...row, deletedAt: row['archivedAt'] });
              } else {
                removals.push(String(row['id']));
              }
              continue;
            }
            if ('archivedAt' in row) {
              const { archivedAt: _archivedAt, ...rest } = row;
              void _archivedAt;
              updates.push(rest);
            }
          }
          if (updates.length) await table.bulkPut(updates as never[]);
          if (removals.length) await table.bulkDelete(removals);
        };
        await migrate('folders');
        await migrate('tasks');
        await migrate('timePoints');
        await migrate('workflows');
        await transaction.table('archiveOperations').clear();
        await transaction.table<SyncMeta>('syncMeta').put({ key: 'schemaVersion', value: '4' });
      });
  }
}

export interface SyncTransport {
  push(request: {
    protocolVersion: 1;
    clientId: string;
    mutations: Mutation[];
  }): Promise<PushResult>;
  pull(cursor: string, limit: number): Promise<PullResult>;
  snapshot(): Promise<SnapshotResult>;
}

export interface PushResult {
  protocolVersion?: number;
  results: Array<{
    mutationId: string;
    status: 'applied' | 'conflict' | 'rejected';
    result?: Record<string, unknown>;
    error?: { code: string; message: string; details?: unknown };
  }>;
}
export interface PullResult {
  protocolVersion?: number;
  changes: Array<{
    seq: string;
    entityType: string;
    entityId: string;
    entityVersion: number;
    operation: string;
    snapshot: unknown;
  }>;
  nextCursor: string;
  hasMore: boolean;
}
export interface SnapshotResult {
  projects: LocalProject[];
  tasks: LocalTaskDto[];
  notes: LocalNote[];
  timePoints: LocalTimePoint[];
  placements: LocalPlacement[];
  settings: SettingsDto | null;
  cursor: string;
}

export type SyncState = 'idle' | 'syncing' | 'offline' | 'error' | 'conflict';
export type ConflictStrategy = 'server' | 'local' | 'merged' | 'discard' | 'restore';

const MERGEABLE_CONFLICT_COMMANDS = new Set([
  'project.update',
  'folder.update',
  'task.update',
  'note.update',
  'timePoint.update',
  'settings.update',
]);

export interface V2SnapshotResult {
  folders: LocalFolder[];
  tasks: LocalTreeTask[];
  notes: LocalNote[];
  taskSteps: LocalTaskStep[];
  timePoints: LocalTimePoint[];
  placements: LocalPlacement[];
  workflows: LocalWorkflow[];
  workflowStages: LocalWorkflowStage[];
  workflowTaskMemberships: LocalWorkflowTaskMembership[];
  settings: V2SettingsDto;
  cursor: string;
}

export interface V2SyncTransport {
  /** Runs before reading or replaying a workspace, including conflict recovery. */
  verify?(): Promise<void>;
  push(request: {
    protocolVersion: 2;
    clientId: string;
    mutations: V2Mutation[];
  }): Promise<PushResult>;
  pull(cursor: string, limit: number): Promise<PullResult>;
  snapshot(): Promise<V2SnapshotResult>;
  preview?(): Promise<{ changes: PullResult['changes']; complete: false }>;
  beginBootstrap?(): Promise<V2BootstrapManifest>;
  bootstrapPage?(snapshotId: string, page: number): Promise<V2BootstrapPage>;
}

export interface V2BootstrapManifest {
  snapshotId: string;
  cursor: string;
  pageCount: number;
  expiresAt: string;
  protocolVersion: 2;
}

export interface V2BootstrapPage extends V2BootstrapManifest {
  page: number;
  nextPage: number | null;
  changes: PullResult['changes'];
}

export interface UpgradePendingMutation {
  mutationId: string;
  command: string;
  reason: string;
  payload: Record<string, unknown>;
}

function retiredFolderStatus(item: OutboxItem) {
  return (
    item.command === 'folder.update' &&
    item.payload['status'] !== undefined &&
    item.payload['title'] === undefined
  );
}

// An old UI incremented the local version for a status-only edit. The Hub
// emits no change for it. Undo only that exact optimistic revision, never
// insert an absent row or roll back an intervening rename, move or deletion.
async function retireFolderProjection(db: DevTodoDatabase, item: OutboxItem) {
  const image = (state?: LocalStateImage) =>
    state?.rows.find((row) => row.table === 'folders' && row.id === item.entityId)?.value;
  const before = image(item.beforeImage);
  const after = image(item.afterImage);
  if (
    !isRecord(before) ||
    !isRecord(after) ||
    before['id'] !== item.entityId ||
    typeof item.baseVersion !== 'number' ||
    before['version'] !== item.baseVersion ||
    typeof before['updatedAt'] !== 'string' ||
    before['deletedAt'] ||
    after['id'] !== item.entityId ||
    after['version'] !== item.baseVersion + 1
  )
    return;
  const current = await db.folders.get(item.entityId);
  if (
    !current?.pendingSync ||
    current.deletedAt ||
    current.version !== after['version'] ||
    current.updatedAt !== after['updatedAt'] ||
    current.title !== before['title'] ||
    current.rank !== before['rank'] ||
    current.parentFolderId !== before['parentFolderId']
  )
    return;
  await db.folders.put({
    ...withoutFolderLifecycle(current),
    version: item.baseVersion,
    updatedAt: before['updatedAt'],
    pendingSync: before['pendingSync'] === true,
  });
}

/**
 * Converts every known v1 outbox command in-place. Commands that cannot be
 * represented safely as a relative v2 intent remain in the outbox and are
 * also returned for a visible/exportable upgrade queue.
 */
export async function convertV1OutboxForV2(db: DevTodoDatabase): Promise<UpgradePendingMutation[]> {
  const pending: UpgradePendingMutation[] = [];
  await db.transaction('rw', [db.outbox, db.syncMeta, db.folders], async () => {
    const items = await db.outbox.orderBy('id').toArray();
    for (const item of items.slice().reverse()) {
      if (retiredFolderStatus(item)) await retireFolderProjection(db, item);
    }
    for (const item of items) {
      let command = item.command;
      let payload = { ...item.payload };
      let reason: string | null = null;
      if (item.command === 'project.create') {
        command = 'folder.create';
        payload = { parentFolderId: null, title: String(item.payload['name'] ?? '') };
      } else if (item.command === 'project.update') {
        command = 'folder.update';
        payload = { title: item.payload['name'] };
      } else if (item.command === 'project.archive') {
        // The archive mechanism no longer exists; the closest safe intent is a
        // permanent delete of the folder subtree.
        command = 'folder.deleteTree';
        payload = { confirmationToken: '' };
        reason = 'v1 归档已移除，该操作被转换为待确认的目录删除，需要用户重新确认';
      } else if (item.command === 'project.restore') {
        reason = '归档机制已移除，v1 恢复操作不再可用';
      } else if (item.command === 'project.reorder' || item.command === 'task.reorder') {
        reason = 'v1 整组重排无法安全猜测 v2 混合状态锚点';
      } else if (item.command === 'task.create' && 'projectId' in item.payload) {
        command = 'task.create';
        payload = {
          parentFolderId: item.payload['projectId'] ?? null,
          title: item.payload['title'],
        };
      } else if (item.command === 'task.update' && 'projectId' in item.payload) {
        command = 'task.update';
        payload = {
          title: item.payload['title'],
          status: item.payload['status'],
        };
        if ('projectId' in item.payload) {
          payload['parentFolderId'] = item.payload['projectId'] ?? null;
          reason = 'task.update 的目录移动必须在 v2 通过 tree.move 重新确认锚点';
        }
      } else if (item.command === 'settings.update') {
        payload = {
          ...item.payload,
          defaultCaptureTarget:
            item.payload['defaultCaptureTarget'] === 'RECENT_CONTEXT'
              ? 'RECENT_FOLDER'
              : item.payload['defaultCaptureTarget'] === 'GLOBAL_MISC'
                ? 'ROOT'
                : item.payload['defaultCaptureTarget'],
        };
      } else if (
        item.command.startsWith('folder.') ||
        item.command === 'tree.move' ||
        item.command.startsWith('task.') ||
        item.command.startsWith('taskStep.') ||
        item.command.startsWith('workflow.') ||
        item.command.startsWith('workflowStage.') ||
        item.command.startsWith('workflowTask.')
      ) {
        // Already-v2 commands are intentionally kept byte-for-byte so retried
        // outbox rows preserve the server idempotency receipt hash. The server
        // tolerates or explicitly rejects legacy folder-status fields.
      } else if (item.command.startsWith('rollover.')) {
        reason = 'v1 rollover 操作不支持直接推送到 v2，已归档为升级待处理项';
      } else if (
        !item.command.startsWith('note.') &&
        !item.command.startsWith('timePoint.') &&
        !item.command.startsWith('placement.') &&
        !item.command.startsWith('settings.')
      ) {
        reason = '未知 v1 mutation，等待用户升级处理';
      }
      if (reason) {
        await db.outbox.update(item.id!, {
          lastError: `CLIENT_UPGRADE_REQUIRED: ${reason}`,
          nextAttemptAt: Number.MAX_SAFE_INTEGER,
        });
        pending.push({
          mutationId: item.mutationId,
          command: item.command,
          reason,
          payload: item.payload,
        });
        continue;
      }
      if (command !== item.command || JSON.stringify(payload) !== JSON.stringify(item.payload))
        await db.outbox.update(item.id!, { command, payload });
    }
    await db.syncMeta.put({ key: 'v1OutboxConverted', value: new Date().toISOString() });
    // Persist the typed upgrade queue so the settings UI can render the reason
    // and payload without re-deriving it from raw outbox rows.
    await db.syncMeta.put({
      key: UPGRADE_PENDING_KEY,
      value: JSON.stringify(pending),
    });
  });
  return pending;
}

/** syncMeta key holding the serialized `UpgradePendingMutation[]` queue. */
export const UPGRADE_PENDING_KEY = 'v1UpgradePending';

/** Read the persisted upgrade-pending queue written by convertV1OutboxForV2. */
export async function readUpgradePending(db: DevTodoDatabase): Promise<UpgradePendingMutation[]> {
  const row = await db.syncMeta.get(UPGRADE_PENDING_KEY);
  if (!row?.value) return [];
  try {
    const parsed = JSON.parse(row.value) as unknown;
    return Array.isArray(parsed) ? (parsed as UpgradePendingMutation[]) : [];
  } catch {
    return [];
  }
}

export function isMergeableConflictCommand(command: string): boolean {
  return MERGEABLE_CONFLICT_COMMANDS.has(command);
}

export class SyncEngine {
  private state: SyncState = 'idle';
  private readonly listeners = new Set<(state: SyncState) => void>();
  private syncPromise: Promise<void> | null = null;

  constructor(
    private readonly db: DevTodoDatabase,
    private readonly clientId: string,
    private readonly transport: SyncTransport,
  ) {}

  getStatus(): SyncState {
    return this.state;
  }

  subscribe(listener: (state: SyncState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async queue(
    mutation: Omit<OutboxItem, 'id' | 'mutationId' | 'clientId' | 'attempts' | 'nextAttemptAt'>,
  ): Promise<string> {
    const mutationId = uuidv7();
    await this.db.outbox.add({
      ...mutation,
      mutationId,
      clientId: this.clientId,
      attempts: 0,
      nextAttemptAt: Date.now(),
    });
    return mutationId;
  }

  async sync(): Promise<void> {
    if (this.syncPromise) return this.syncPromise;
    this.syncPromise = this.runSync().finally(() => {
      this.syncPromise = null;
    });
    return this.syncPromise;
  }

  private async runSync(): Promise<void> {
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      this.setState('offline');
      return;
    }
    this.setState('syncing');
    try {
      await this.pushOutbox();
      await this.pullAll();
      const conflicts = (await this.db.conflicts.toArray()).filter(
        (conflict) => conflict.resolvedAt === undefined,
      ).length;
      const rejected = (await this.db.outbox.toArray()).filter(
        (item) => item.lastError && item.nextAttemptAt === Number.MAX_SAFE_INTEGER,
      ).length;
      this.setState(conflicts > 0 ? 'conflict' : rejected > 0 ? 'error' : 'idle');
    } catch (error) {
      if (
        error instanceof TypeError ||
        (error instanceof Error && /network|fetch/i.test(error.message))
      ) {
        this.setState('offline');
      } else {
        this.setState('error');
      }
      throw error;
    }
  }

  async resolveConflict(
    conflictId: number,
    strategy: ConflictStrategy,
    merged?: unknown,
  ): Promise<void> {
    const conflict = await this.db.conflicts.get(conflictId);
    if (!conflict || conflict.resolvedAt) return;
    const server = conflictServerSnapshot(conflict.server);
    const item = await this.db.outbox.where('mutationId').equals(conflict.mutationId).first();
    if (!item || item.id === undefined) throw new Error('冲突缺少可重试的 mutation');
    if (strategy !== 'server' && strategy !== 'discard') {
      if (!server || typeof server.version !== 'number' || !Number.isInteger(server.version))
        throw new Error('服务端实体已删除，请选择丢弃或重新创建');
      const baseVersion = server.version;
      const payload =
        strategy === 'merged'
          ? mergedConflictPayload(item, merged)
          : withoutBaseVersion(item.payload);
      const beforeImage = await captureLocalStateImage(
        this.db,
        item.command,
        item.entityId,
        item.payload,
      );
      await this.db.transaction(
        'rw',
        [
          this.db.projects,
          this.db.tasks,
          this.db.notes,
          this.db.timePoints,
          this.db.placements,
          this.db.settings,
          this.db.outbox,
          this.db.conflicts,
          this.db.deferredChanges,
        ],
        async () => {
          if (strategy === 'merged')
            await applyMergedOptimisticValue(this.db, item, server, payload);
          const afterImage = await captureLocalStateImage(
            this.db,
            item.command,
            item.entityId,
            payload,
          );
          const nextItem: OutboxItem = {
            ...item,
            id: undefined,
            mutationId: uuidv7(),
            baseVersion,
            occurredAt: new Date().toISOString(),
            payload,
            attempts: 0,
            nextAttemptAt: Date.now(),
            lastError: undefined,
            beforeImage,
            afterImage,
          };
          await this.db.outbox.delete(item.id!);
          await this.db.outbox.add(nextItem);
          await this.db.conflicts.update(conflictId, { resolvedAt: new Date().toISOString() });
        },
      );
      return;
    }
    const all = await this.db.outbox.orderBy('id').toArray();
    const discarded =
      strategy === 'discard' || !server
        ? !server
          ? await this.deletedConflictMutationClosure(
              conflict.entityType,
              conflict.entityId,
              item,
              all,
            )
          : conflictMutationClosure(item, all, false)
        : [item];
    await this.db.transaction(
      'rw',
      [
        this.db.projects,
        this.db.tasks,
        this.db.notes,
        this.db.timePoints,
        this.db.placements,
        this.db.settings,
        this.db.outbox,
        this.db.conflicts,
        this.db.deferredChanges,
      ],
      async () => {
        if (server) await this.putAuthoritativeConflict(conflict.entityType, server);
        else await this.deleteAuthoritativeConflict(conflict.entityType, conflict.entityId);
        for (const removed of discarded) {
          if (removed.id !== undefined) await this.db.outbox.delete(removed.id);
        }
        await this.db.conflicts.update(conflictId, { resolvedAt: new Date().toISOString() });
        await this.flushDeferredChanges();
        await this.reapplyPendingImages();
      },
    );
  }

  private async resolveArchivedConflict(conflict: ConflictRecord, item: OutboxItem): Promise<void> {
    void conflict;
    void item;
    throw new Error('归档机制已移除，恢复策略不再可用');
  }

  async retryRejectedMutation(mutationId: string): Promise<void> {
    const item = await this.db.outbox.where('mutationId').equals(mutationId).first();
    if (!item || item.id === undefined) return;
    await this.db.outbox.update(item.id, {
      attempts: 0,
      nextAttemptAt: Date.now(),
      lastError: undefined,
    });
  }

  async discardRejectedMutation(mutationId: string): Promise<void> {
    const item = await this.db.outbox.where('mutationId').equals(mutationId).first();
    if (!item || item.id === undefined) return;
    const all = await this.db.outbox.orderBy('id').toArray();
    const discarded = dependentMutationClosure(item, all);
    let snapshot: SnapshotResult | null = null;
    try {
      snapshot = await this.transport.snapshot();
    } catch {
      if (discarded.some((candidate) => !candidate.beforeImage))
        throw new Error('无法取得服务端权威状态，拒绝的 mutation 未被丢弃');
    }
    const discardedIds = new Set(discarded.map((candidate) => candidate.mutationId));
    await this.db.transaction(
      'rw',
      [
        this.db.projects,
        this.db.tasks,
        this.db.notes,
        this.db.timePoints,
        this.db.placements,
        this.db.settings,
        this.db.syncMeta,
        this.db.outbox,
        this.db.deferredChanges,
      ],
      async () => {
        if (snapshot) await replaceWithSnapshot(this.db, snapshot);
        else {
          const earliest = earliestBeforeImage(discarded);
          if (!earliest) throw new Error('拒绝的 mutation 缺少本地 before-image');
          await applyLocalStateImage(this.db, earliest);
        }
        for (const pending of all) {
          if (discardedIds.has(pending.mutationId) || !pending.afterImage) continue;
          await applyLocalStateImage(this.db, pending.afterImage);
        }
        for (const removed of discarded) await this.db.outbox.delete(removed.id!);
        if (snapshot) await this.db.syncMeta.put({ key: 'cursor', value: snapshot.cursor });
        else await this.db.syncMeta.put({ key: 'needs-full-resync', value: '1' });
        await this.flushDeferredChanges();
        await this.reapplyPendingImages();
      },
    );
  }

  private async pushOutbox(): Promise<void> {
    while (true) {
      const now = Date.now();
      const head = (await this.db.outbox.orderBy('id').first()) ?? null;
      if (head && head.nextAttemptAt > now) return;
      if (!head || head.id === undefined) return;
      const item = head;
      let response: PushResult;
      try {
        response = await this.transport.push({
          protocolVersion: 1,
          // Keep the receipt namespace stable when an app restarts before
          // localStorage can restore the current browser client ID.
          clientId: item.clientId,
          mutations: [
            {
              mutationId: item.mutationId,
              command: item.command,
              entityId: item.entityId,
              baseVersion: item.baseVersion,
              occurredAt: item.occurredAt,
              payload: item.payload,
            },
          ],
        });
      } catch (error) {
        await this.deferFailedTransport(item, error);
        throw error;
      }
      const result = response.results.find((candidate) => candidate.mutationId === item.mutationId);
      if (!result) throw new Error('同步响应缺少 mutation 结果');
      await this.db.transaction(
        'rw',
        [
          this.db.projects,
          this.db.tasks,
          this.db.notes,
          this.db.timePoints,
          this.db.placements,
          this.db.settings,
          this.db.outbox,
          this.db.conflicts,
          this.db.deferredChanges,
        ],
        async () => {
          if (result.status === 'applied') {
            await this.applyMutationResult(item, result.result);
            await this.db.outbox.delete(item.id!);
            await this.flushDeferredChanges();
            await this.reapplyPendingImages();
            return;
          }
          if (result.status === 'conflict') {
            await this.db.conflicts.add({
              mutationId: item.mutationId,
              command: item.command,
              entityType: entityTypeForCommand(item.command),
              entityId: item.entityId,
              local: item.payload,
              server: result.error?.details ?? result.result ?? null,
              createdAt: new Date().toISOString(),
            });
            await this.db.outbox.update(item.id!, {
              lastError: result.error?.code ?? 'VERSION_CONFLICT',
              nextAttemptAt: Number.MAX_SAFE_INTEGER,
            });
            return;
          }
          const attempts = item.attempts + 1;
          await this.db.outbox.update(item.id!, {
            attempts,
            nextAttemptAt: Number.MAX_SAFE_INTEGER,
            lastError: result.error?.code ?? 'MUTATION_REJECTED',
          });
        },
      );
    }
  }

  private async deferFailedTransport(item: OutboxItem, error: unknown): Promise<void> {
    if (item.id === undefined) return;
    const attempts = item.attempts + 1;
    const authenticationFailure = isAuthenticationError(error);
    await this.db.outbox.update(item.id, {
      attempts,
      nextAttemptAt: authenticationFailure
        ? Number.MAX_SAFE_INTEGER
        : Date.now() + retryDelayMs(item.attempts),
      lastError: authenticationFailure ? 'AUTH_REQUIRED' : 'NETWORK_ERROR',
    });
  }

  private async pullAll(): Promise<void> {
    let cursor = (await this.db.syncMeta.get('cursor'))?.value ?? '0';
    let more = true;
    let resynced = false;
    while (more) {
      try {
        const batch = await this.transport.pull(cursor, 500);
        await this.applyChanges(batch.changes, batch.nextCursor);
        cursor = batch.nextCursor;
        more = batch.hasMore;
      } catch (error) {
        if (isCursorExpired(error) && !resynced) {
          await this.fullResync();
          cursor = (await this.db.syncMeta.get('cursor'))?.value ?? '0';
          await this.pushOutbox();
          resynced = true;
          more = true;
          continue;
        }
        throw error;
      }
    }
  }

  private async fullResync(): Promise<void> {
    const snapshot = await this.transport.snapshot();
    await this.db.transaction(
      'rw',
      [
        this.db.projects,
        this.db.tasks,
        this.db.notes,
        this.db.timePoints,
        this.db.placements,
        this.db.settings,
        this.db.syncMeta,
        this.db.outbox,
        this.db.deferredChanges,
      ],
      async () => {
        const [
          pending,
          localProjects,
          localTasks,
          localNotes,
          localTimePoints,
          localPlacements,
          localSettings,
        ] = await Promise.all([
          this.db.outbox.toArray(),
          this.db.projects.toArray(),
          this.db.tasks.toArray(),
          this.db.notes.toArray(),
          this.db.timePoints.toArray(),
          this.db.placements.toArray(),
          this.db.settings.toCollection().first(),
        ]);
        const intent = pendingSyncIntent(pending, localNotes);
        const projects = mergePendingRows(snapshot.projects, localProjects, intent.projectIds);
        const tasks = mergePendingRows(snapshot.tasks, localTasks, intent.taskIds);
        const notes = mergePendingRows(snapshot.notes, localNotes, intent.noteIds);
        const timePoints = mergePendingRows(
          snapshot.timePoints,
          localTimePoints,
          intent.timePointIds,
        );
        const placements = mergePendingRows(
          snapshot.placements,
          localPlacements,
          intent.placementIds,
        ).filter((placement) => !intent.deletedPlacementIds.has(placement.id));
        const settings = intent.settings && localSettings ? localSettings : snapshot.settings;
        await Promise.all([
          this.db.projects.clear(),
          this.db.tasks.clear(),
          this.db.notes.clear(),
          this.db.timePoints.clear(),
          this.db.placements.clear(),
          this.db.settings.clear(),
          this.db.deferredChanges.clear(),
        ]);
        await this.db.projects.bulkPut(projects);
        await this.db.tasks.bulkPut(tasks);
        await this.db.notes.bulkPut(notes);
        await this.db.timePoints.bulkPut(timePoints);
        await this.db.placements.bulkPut(placements);
        if (settings) await this.db.settings.put(settings);
        await this.db.syncMeta.put({ key: 'cursor', value: snapshot.cursor });
      },
    );
  }

  private async applyChanges(changes: PullResult['changes'], nextCursor: string): Promise<void> {
    await this.db.transaction(
      'rw',
      [
        this.db.projects,
        this.db.tasks,
        this.db.notes,
        this.db.timePoints,
        this.db.placements,
        this.db.settings,
        this.db.syncMeta,
        this.db.outbox,
        this.db.deferredChanges,
      ],
      async () => {
        const [pending, notes] = await Promise.all([
          this.db.outbox.toArray(),
          this.db.notes.toArray(),
        ]);
        const intent = pendingSyncIntent(pending, notes);
        for (const change of changes) {
          if (protectsPendingIntent(change, intent)) {
            const previous = await this.db.deferredChanges.where('seq').equals(change.seq).first();
            if (previous?.id !== undefined)
              await this.db.deferredChanges.put({ ...change, id: previous.id });
            else await this.db.deferredChanges.add(change);
            continue;
          }
          await this.applyServerChange(change);
        }
        await this.db.syncMeta.put({ key: 'cursor', value: nextCursor });
        await this.flushDeferredChanges();
        await this.reapplyPendingImages();
      },
    );
  }

  private async applyServerChange(change: PullResult['changes'][number]): Promise<void> {
    const table = this.tableFor(change.entityType);
    const current = await table.get(change.entityId);
    const currentVersion =
      current && typeof current === 'object' && 'version' in current
        ? Number((current as { version?: unknown }).version)
        : 0;
    if (Number.isFinite(currentVersion) && currentVersion > change.entityVersion) return;
    if (change.operation === 'delete') {
      await table.delete(change.entityId);
      return;
    }
    if (!change.snapshot || !isRecord(change.snapshot)) return;
    await table.put(
      (change.entityType === 'folder'
        ? withoutFolderLifecycle(change.snapshot)
        : change.snapshot) as never,
    );
  }

  private async flushDeferredChanges(): Promise<void> {
    const [pending, notes] = await Promise.all([
      this.db.outbox.orderBy('id').toArray(),
      this.db.notes.toArray(),
    ]);
    const intent = pendingSyncIntent(pending, notes);
    const deferred = await this.db.deferredChanges.orderBy('seq').toArray();
    for (const change of deferred) {
      if (protectsPendingIntent(change, intent)) continue;
      await this.applyServerChange(change);
      if (change.id !== undefined) await this.db.deferredChanges.delete(change.id);
    }
  }

  private async reapplyPendingImages(): Promise<void> {
    const pending = await this.db.outbox.orderBy('id').toArray();
    for (const item of pending) {
      if (item.afterImage) await applyLocalStateImage(this.db, item.afterImage);
    }
  }

  private tableFor(entityType: string): Table<unknown, string> {
    switch (entityType) {
      case 'project':
        return this.db.projects as unknown as Table<unknown, string>;
      case 'task':
        return this.db.tasks as unknown as Table<unknown, string>;
      case 'note':
        return this.db.notes as unknown as Table<unknown, string>;
      case 'timePoint':
        return this.db.timePoints as unknown as Table<unknown, string>;
      case 'placement':
        return this.db.placements as unknown as Table<unknown, string>;
      case 'settings':
        return this.db.settings as unknown as Table<unknown, string>;
      default:
        throw new Error(`未知同步实体: ${entityType}`);
    }
  }

  private async applyMutationResult(item: OutboxItem, result: Record<string, unknown> | undefined) {
    if (!result) return;
    const put = async (table: Table<unknown, string>, value: unknown) => {
      if (!isRecord(value) || typeof value['id'] !== 'string') return;
      const next = { ...value };
      delete next['pendingSync'];
      await table.put(next as never);
    };
    const putMany = async (table: Table<unknown, string>, value: unknown) => {
      if (Array.isArray(value))
        await table.bulkPut(value.filter((item) => item && typeof item === 'object') as never[]);
    };
    const reconcileCreated = async (
      entityType: 'project' | 'task' | 'note' | 'timePoint' | 'placement',
      localId: unknown,
      value: unknown,
    ): Promise<Record<string, unknown> | null> => {
      if (typeof localId !== 'string' || !isRecord(value) || typeof value['id'] !== 'string')
        return null;
      await this.remapEntityId(entityType, localId, value['id']);
      return value;
    };
    switch (item.command) {
      case 'project.create': {
        const project = await reconcileCreated(
          'project',
          item.payload['__localId'] ?? item.entityId,
          result,
        );
        await put(this.db.projects as unknown as Table<unknown, string>, project);
        return;
      }
      case 'project.update':
        await put(this.db.projects as unknown as Table<unknown, string>, result);
        return;
      case 'project.reorder':
        await putMany(this.db.projects as unknown as Table<unknown, string>, result);
        return;
      case 'task.create': {
        const task = await reconcileCreated(
          'task',
          item.payload['__localId'] ?? item.entityId,
          'task' in result ? result['task'] : result,
        );
        await put(this.db.tasks as unknown as Table<unknown, string>, task);
        const note = await reconcileCreated('note', item.payload['__localNoteId'], result['note']);
        await put(this.db.notes as unknown as Table<unknown, string>, note);
        return;
      }
      case 'task.update':
        await put(this.db.tasks as unknown as Table<unknown, string>, result);
        return;
      case 'task.reorder':
        await putMany(this.db.tasks as unknown as Table<unknown, string>, result);
        return;
      case 'task.duplicate': {
        const task = await reconcileCreated('task', item.payload['__localTaskId'], result['task']);
        const note = await reconcileCreated('note', item.payload['__localNoteId'], result['note']);
        await put(this.db.tasks as unknown as Table<unknown, string>, task);
        await put(this.db.notes as unknown as Table<unknown, string>, note);
        return;
      }
      case 'note.update':
        await put(this.db.notes as unknown as Table<unknown, string>, result);
        return;
      case 'timePoint.date.create':
      case 'timePoint.event.create': {
        const point = await reconcileCreated(
          'timePoint',
          item.payload['__localId'] ?? item.entityId,
          result,
        );
        await put(this.db.timePoints as unknown as Table<unknown, string>, point);
        return;
      }
      case 'timePoint.update':
      case 'timePoint.reach':
      case 'timePoint.unreach':
      case 'timePoint.delete':
        await put(this.db.timePoints as unknown as Table<unknown, string>, result);
        return;
      case 'timePoint.reorder':
        await putMany(this.db.timePoints as unknown as Table<unknown, string>, result);
        return;
      case 'settings.update':
        await put(this.db.settings as unknown as Table<unknown, string>, result);
        return;
      case 'placement.create':
      case 'placement.copy': {
        const placement = await reconcileCreated(
          'placement',
          item.payload['__localId'] ?? item.entityId,
          result['placement'],
        );
        await put(this.db.placements as unknown as Table<unknown, string>, placement);
        return;
      }
      case 'placement.move': {
        const placement = await reconcileCreated(
          'placement',
          item.payload['__localId'] ?? item.entityId,
          result['placement'],
        );
        await put(this.db.placements as unknown as Table<unknown, string>, placement);
        const sourceId = result['sourcePlacementId'];
        if (typeof sourceId === 'string') await this.db.placements.delete(sourceId);
        return;
      }
      case 'placement.remove':
        await this.db.placements.delete(item.entityId);
        return;
      case 'placement.reorder':
        await putMany(this.db.placements as unknown as Table<unknown, string>, result);
        return;
      default:
        return;
    }
  }

  private async remapEntityId(
    entityType: 'project' | 'task' | 'note' | 'timePoint' | 'placement',
    fromId: string,
    toId: string,
  ): Promise<void> {
    if (fromId === toId) return;
    const outbox = await this.db.outbox.toArray();
    for (const item of outbox) {
      if (item.id === undefined) continue;
      const payload = remapPayload(item.payload, fromId, toId);
      const entityId = item.entityId === fromId ? toId : item.entityId;
      const beforeImage = remapStateImage(item.beforeImage, fromId, toId);
      const afterImage = remapStateImage(item.afterImage, fromId, toId);
      if (
        entityId !== item.entityId ||
        payload !== item.payload ||
        beforeImage !== item.beforeImage ||
        afterImage !== item.afterImage
      )
        await this.db.outbox.update(item.id, { entityId, payload, beforeImage, afterImage });
    }
    const tableName =
      entityType === 'project'
        ? 'projects'
        : entityType === 'task'
          ? 'tasks'
          : entityType === 'note'
            ? 'notes'
            : entityType === 'timePoint'
              ? 'timePoints'
              : 'placements';
    const table = imageTable(this.db, tableName);
    const source = await table.get(fromId);
    if (source && isRecord(source)) {
      const target = await table.get(toId);
      if (!target) await table.put({ ...source, id: toId } as never);
      await table.delete(fromId);
    }
    if (entityType === 'timePoint') {
      const placements = await this.db.placements.toArray();
      for (const placement of placements) {
        if (placement.timePointId === fromId)
          await this.db.placements.put({ ...placement, timePointId: toId });
      }
    }
    if (entityType === 'project') {
      const tasks = await this.db.tasks.toArray();
      for (const task of tasks) {
        if (task.projectId === fromId) await this.db.tasks.put({ ...task, projectId: toId });
      }
    }
    if (entityType === 'task') {
      const notes = await this.db.notes.toArray();
      const placements = await this.db.placements.toArray();
      for (const note of notes)
        if (note.taskId === fromId) await this.db.notes.put({ ...note, taskId: toId });
      for (const placement of placements)
        if (placement.taskId === fromId)
          await this.db.placements.put({ ...placement, taskId: toId });
    }
  }

  private async putAuthoritativeConflict(
    entityType: string,
    server: Record<string, unknown>,
  ): Promise<void> {
    const value = { ...server };
    delete value['pendingSync'];
    await this.tableFor(entityType).put(value as never);
  }

  private async deleteAuthoritativeConflict(entityType: string, entityId: string): Promise<void> {
    switch (entityType) {
      case 'project': {
        const tasks = await this.db.tasks.where('projectId').equals(entityId).toArray();
        for (const task of tasks) await this.deleteTaskGraph(task.id);
        await this.db.projects.delete(entityId);
        return;
      }
      case 'task':
        await this.deleteTaskGraph(entityId);
        return;
      case 'note': {
        const notes = await this.db.notes.where('taskId').equals(entityId).toArray();
        for (const note of notes) await this.db.notes.delete(note.id);
        await this.db.notes.delete(entityId);
        return;
      }
      case 'timePoint': {
        const placements = await this.db.placements.where('timePointId').equals(entityId).toArray();
        for (const placement of placements) await this.db.placements.delete(placement.id);
        await this.db.timePoints.delete(entityId);
        return;
      }
      case 'placement':
        await this.db.placements.delete(entityId);
        return;
      case 'settings':
        await this.db.settings.delete(entityId);
        return;
      default:
        throw new Error(`未知同步实体: ${entityType}`);
    }
  }

  private async deleteTaskGraph(taskId: string): Promise<void> {
    const [notes, placements] = await Promise.all([
      this.db.notes.where('taskId').equals(taskId).toArray(),
      this.db.placements.where('taskId').equals(taskId).toArray(),
    ]);
    for (const note of notes) await this.db.notes.delete(note.id);
    for (const placement of placements) await this.db.placements.delete(placement.id);
    await this.db.tasks.delete(taskId);
  }

  private async deletedConflictMutationClosure(
    entityType: string,
    entityId: string,
    root: OutboxItem,
    items: OutboxItem[],
  ): Promise<OutboxItem[]> {
    const graphIds = await this.deletedConflictGraphIds(entityType, entityId);
    return conflictMutationClosure(root, items, true, graphIds, entityType);
  }

  private async deletedConflictGraphIds(
    entityType: string,
    entityId: string,
  ): Promise<Set<string>> {
    const graphIds = new Set<string>([entityId]);
    if (entityType === 'project') {
      const tasks = await this.db.tasks.where('projectId').equals(entityId).toArray();
      const taskIds = tasks.map((task) => task.id);
      taskIds.forEach((id) => graphIds.add(id));
      const [notes, placements] = await Promise.all([
        this.db.notes.toArray(),
        this.db.placements.toArray(),
      ]);
      notes
        .filter((note) => taskIds.includes(note.taskId))
        .forEach((note) => graphIds.add(note.id));
      placements
        .filter((placement) => taskIds.includes(placement.taskId))
        .forEach((placement) => graphIds.add(placement.id));
    } else if (entityType === 'task') {
      const [notes, placements] = await Promise.all([
        this.db.notes.where('taskId').equals(entityId).toArray(),
        this.db.placements.where('taskId').equals(entityId).toArray(),
      ]);
      notes.forEach((note) => graphIds.add(note.id));
      placements.forEach((placement) => graphIds.add(placement.id));
    } else if (entityType === 'note') {
      const notes = await this.db.notes.where('taskId').equals(entityId).toArray();
      notes.forEach((note) => graphIds.add(note.id));
      graphIds.delete(entityId);
    } else if (entityType === 'timePoint') {
      const placements = await this.db.placements.where('timePointId').equals(entityId).toArray();
      placements.forEach((placement) => graphIds.add(placement.id));
    }
    return graphIds;
  }

  private setState(next: SyncState): void {
    this.state = next;
    for (const listener of this.listeners) listener(next);
  }
}

/** v2 sync engine. It deliberately uses the existing outbox table so an
 * upgrade never drops v1 records; callers can convert commands before handing
 * them to this engine and leave anything unsafe visible for export. */
export class V2SyncEngine {
  private phase: 'verify' | 'preview' | 'bootstrap' | 'pull' | 'push' = 'verify';
  private progress: { page: number; total: number } | null = null;
  private failure: unknown;
  private readonly timings = new Map<string, number>();

  getProgress() {
    return {
      phase: this.phase,
      pages: this.progress,
      failure: this.failure,
      milliseconds: Object.fromEntries(this.timings),
    };
  }

  private async measure<T>(
    phase: V2SyncEngine['phase'] | 'apply',
    operation: () => Promise<T>,
  ): Promise<T> {
    if (phase !== 'apply') {
      this.phase = phase;
      this.setState('syncing');
    }
    const start = performance.now();
    try {
      return await operation();
    } finally {
      this.timings.set(
        phase,
        Math.round((this.timings.get(phase) ?? 0) + performance.now() - start),
      );
    }
  }
  private state: SyncState = 'idle';
  private syncPromise: Promise<void> | null = null;
  private readonly listeners = new Set<(state: SyncState) => void>();
  private readonly dataListeners = new Set<() => void>();

  subscribeData(listener: () => void): () => void {
    this.dataListeners.add(listener);
    return () => this.dataListeners.delete(listener);
  }

  private dataChanged(): void {
    for (const listener of this.dataListeners) listener();
  }

  constructor(
    private readonly db: DevTodoDatabase,
    private readonly clientId: string,
    private readonly transport: V2SyncTransport,
  ) {}

  getStatus(): SyncState {
    return this.state;
  }

  subscribe(listener: (state: SyncState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async queue(
    mutation: Omit<OutboxItem, 'id' | 'mutationId' | 'clientId' | 'attempts' | 'nextAttemptAt'>,
  ): Promise<string> {
    const mutationId = uuidv7();
    await this.db.outbox.add({
      ...mutation,
      mutationId,
      clientId: this.clientId,
      attempts: 0,
      nextAttemptAt: Date.now(),
    });
    return mutationId;
  }

  async sync(): Promise<void> {
    if (this.syncPromise) return this.syncPromise;
    // Serialize immutable snapshot resumes across tabs sharing this IndexedDB.
    const run =
      typeof navigator !== 'undefined' && navigator.locks
        ? navigator.locks.request(`sync:${this.db.name}`, () => this.run())
        : this.run();
    this.syncPromise = Promise.resolve(run)
      .then(() => undefined)
      .finally(() => (this.syncPromise = null));
    return this.syncPromise;
  }

  private async run(): Promise<void> {
    this.timings.clear();
    this.progress = null;
    this.failure = undefined;
    this.phase = 'verify';
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      this.setState('offline');
      return;
    }
    this.setState('syncing');
    try {
      if (this.transport.verify) await this.measure('verify', () => this.transport.verify!());
      const upgradePending = await convertV1OutboxForV2(this.db);
      const readInvalidation = await this.db.syncMeta.get('v2:read-invalidated');
      if (upgradePending.length)
        console.warn(
          JSON.stringify({
            event: 'sync.v1_upgrade_pending',
            count: upgradePending.length,
            commands: upgradePending.map((item) => item.command),
          }),
        );
      const cursorKey = 'v2:cursor';
      const storedCursorMeta = await this.db.syncMeta.get(cursorKey);
      let cursor = storedCursorMeta?.value ?? '0';
      let resynced = false;

      // P0-5: If no v2 cursor exists yet (initial sync or clean state), actively fetch and apply snapshot first
      if (storedCursorMeta === undefined || (await this.db.syncMeta.get('v2:bootstrap'))) {
        cursor = await this.bootstrap();
      }

      let hasMore = true;
      let uploaded = false;
      while (hasMore) {
        try {
          const pulled = await this.measure('pull', () => this.transport.pull(cursor, 500));
          if (
            (pulled.protocolVersion !== undefined && pulled.protocolVersion !== 2) ||
            !Array.isArray(pulled.changes) ||
            typeof pulled.hasMore !== 'boolean' ||
            typeof pulled.nextCursor !== 'string' ||
            !/^\d+$/.test(pulled.nextCursor) ||
            BigInt(pulled.nextCursor) < BigInt(cursor) ||
            (pulled.hasMore && pulled.nextCursor === cursor)
          )
            throw new Error('增量游标未正确前进');
          await this.measure('apply', () => this.applyChanges(pulled.changes, pulled.nextCursor));
          cursor = pulled.nextCursor;
          hasMore = pulled.hasMore;
          if (!hasMore && readInvalidation) {
            await this.db.transaction('rw', this.db.syncMeta, async () => {
              if (
                (await this.db.syncMeta.get('v2:read-invalidated'))?.value ===
                readInvalidation.value
              )
                await this.db.syncMeta.delete('v2:read-invalidated');
            });
          }
          if (!hasMore && !uploaded) {
            uploaded = true;
            // Re-read acknowledged versions once so cached optimistic rows do
            // not stay pending until the next polling interval.
            hasMore = await this.pushPendingV2();
          }
        } catch (error) {
          if (!isCursorExpired(error) || resynced) throw error;
          cursor = await this.bootstrap();
          resynced = true;
          hasMore = true;
        }
      }
      // Let remote reads run before uploads. Each bounded batch gets a turn;
      // later rounds/polling continue any remaining Outbox without giant POSTs.
      const conflicts = (await this.db.conflicts.toArray()).filter((row) => !row.resolvedAt).length;
      await this.db.syncMeta.put({ key: 'v2:verified', value: String(Date.now()) });
      this.setState(conflicts ? 'conflict' : 'idle');
    } catch (error) {
      this.failure = error;
      this.setState(
        error instanceof TypeError ||
          (error instanceof Error && /network|fetch/i.test(error.message))
          ? 'offline'
          : 'error',
      );
      throw error;
    }
  }

  private async pushPendingV2(): Promise<boolean> {
    const ordered = (await this.db.outbox.orderBy('id').toArray()).filter(
      (item) => item.nextAttemptAt !== Number.MAX_SAFE_INTEGER,
    );
    const pending: OutboxItem[] = [];
    let bytes = 0;
    for (const item of ordered) {
      if (item.nextAttemptAt > Date.now()) break;
      // Receipts are keyed by owner + original client + mutation. A restored
      // outbox must not acquire the new tab's client id on replay.
      if (pending.length && item.clientId !== pending[0]!.clientId) break;
      const size = new TextEncoder().encode(JSON.stringify(item.payload)).byteLength + 512;
      if (pending.length && (pending.length >= 100 || bytes + size > 256_000)) break;
      pending.push(item);
      bytes += size;
    }
    if (!pending.length) return false;
    const response = await this.measure('push', () =>
      this.transport.push({
        protocolVersion: 2,
        clientId: pending[0]!.clientId,
        mutations: pending.map((item) => ({
          mutationId: item.mutationId,
          command: item.command,
          entityId: item.entityId,
          baseVersion: item.baseVersion,
          occurredAt: item.occurredAt,
          payload: Object.fromEntries(
            Object.entries(item.payload).filter(([key]) => !key.startsWith('__local')),
          ),
        })),
      }),
    );
    // Incomplete or duplicated receipts are ambiguous. Do not retire any intent.
    if (
      (response.protocolVersion !== undefined && response.protocolVersion !== 2) ||
      !Array.isArray(response.results) ||
      response.results.length !== pending.length ||
      new Set(response.results.map((result) => result.mutationId)).size !== pending.length ||
      response.results.some(
        (result) =>
          !['applied', 'rejected', 'conflict'].includes(result.status) ||
          !pending.some((item) => item.mutationId === result.mutationId),
      )
    ) {
      throw new Error('中枢回执不完整，已保留待同步操作');
    }
    await this.db.transaction('rw', this.db.outbox, this.db.conflicts, async () => {
      for (const result of response.results) {
        const item = pending.find((candidate) => candidate.mutationId === result.mutationId);
        if (!item?.id) continue;
        if ((await this.db.outbox.get(item.id))?.mutationId !== item.mutationId) continue;
        if (result.status === 'applied') await this.db.outbox.delete(item.id);
        else if (result.status === 'conflict') {
          await this.db.conflicts.add({
            mutationId: item.mutationId,
            command: item.command,
            entityType: entityTypeForV2Command(item.command, item.payload),
            entityId: item.entityId,
            local: item.payload,
            server: result.error?.details ?? null,
            createdAt: new Date().toISOString(),
          });
          await this.db.outbox.update(item.id, {
            attempts: item.attempts + 1,
            nextAttemptAt: Number.MAX_SAFE_INTEGER,
            lastError: result.error?.code ?? 'VERSION_CONFLICT',
          });
        } else
          await this.db.outbox.update(item.id, {
            attempts: item.attempts + 1,
            nextAttemptAt: Number.MAX_SAFE_INTEGER,
            lastError: result.error?.code ?? 'MUTATION_REJECTED',
          });
      }
    });
    this.dataChanged();
    return true;
  }

  private setState(next: SyncState): void {
    this.state = next;
    for (const listener of this.listeners) listener(next);
  }

  async retryRejectedMutation(mutationId: string): Promise<void> {
    const item = await this.db.outbox.where('mutationId').equals(mutationId).first();
    if (!item?.id) return;
    await this.db.outbox.update(item.id, {
      attempts: 0,
      nextAttemptAt: Date.now(),
      lastError: undefined,
    });
  }

  async discardRejectedMutation(mutationId: string): Promise<void> {
    const item = await this.db.outbox.where('mutationId').equals(mutationId).first();
    if (!item?.id) return;
    await this.discardWithAuthoritativeSnapshot(item, false);
  }

  async resolveConflict(
    conflictId: number,
    strategy: ConflictStrategy,
    merged?: unknown,
  ): Promise<void> {
    const conflict = await this.db.conflicts.get(conflictId);
    if (!conflict || conflict.resolvedAt) return;
    const item = await this.db.outbox.where('mutationId').equals(conflict.mutationId).first();
    if (!item?.id) throw new Error('冲突缺少可重试的 mutation');
    const server = conflictServerSnapshot(conflict.server);
    if (strategy === 'server' || strategy === 'discard') {
      // A before-image can pre-date changes already covered by the local pull
      // cursor. Always start from a fresh authoritative snapshot, then replay
      // only mutations that were not discarded.
      await this.discardWithAuthoritativeSnapshot(item, !server);
      return;
    }
    if (!server || typeof server['version'] !== 'number') throw new Error('服务端冲突版本无效');
    const nextPayload =
      strategy === 'merged'
        ? mergedConflictPayload(item, merged)
        : withoutBaseVersion(item.payload);
    await this.db.transaction(
      'rw',
      [
        this.db.projects,
        this.db.folders,
        this.db.tasks,
        this.db.notes,
        this.db.taskSteps,
        this.db.timePoints,
        this.db.placements,
        this.db.workflows,
        this.db.workflowStages,
        this.db.workflowTaskMemberships,
        this.db.settings,
        this.db.outbox,
        this.db.conflicts,
        this.db.syncMeta,
      ],
      async () => {
        const table = v2EntityTable(this.db, conflict.entityType);
        if (!table) throw new Error(`未知同步实体: ${conflict.entityType}`);
        if (server['deletedAt']) throw new Error('该记录已删除，请先导出本地改动');
        if ((await this.db.outbox.get(item.id!))?.mutationId !== item.mutationId)
          throw new Error('本地操作已变化，请重新核对');
        await table.put(
          (conflict.entityType === 'folder' ? withoutFolderLifecycle(server) : server) as never,
        );
        const beforeImage = await captureLocalStateImage(
          this.db,
          item.command,
          item.entityId,
          item.payload,
        );
        if (isMergeableConflictCommand(item.command))
          await applyMergedOptimisticValue(this.db, item, server, nextPayload);
        else if (item.afterImage) await applyLocalStateImage(this.db, item.afterImage);
        else throw new Error('本地冲突缺少可恢复的 after-image');
        const afterImage = await captureLocalStateImage(
          this.db,
          item.command,
          item.entityId,
          nextPayload,
        );
        const next: OutboxItem = {
          ...item,
          id: undefined,
          mutationId: uuidv7(),
          baseVersion: Number(server['version']),
          occurredAt: new Date().toISOString(),
          payload: nextPayload,
          attempts: 0,
          nextAttemptAt: Date.now(),
          lastError: undefined,
          beforeImage,
          afterImage,
        };
        // The replacement is intentionally inside the same Dexie transaction:
        // a crash cannot delete the old intent before the new one is durable.
        await this.db.outbox.delete(item.id!);
        await this.db.outbox.add(next);
        await this.db.conflicts.update(conflictId, { resolvedAt: new Date().toISOString() });
      },
    );
    this.dataChanged();
  }

  private async discardWithAuthoritativeSnapshot(
    item: OutboxItem,
    includeEntityDependents: boolean,
  ): Promise<void> {
    const all = await this.db.outbox.orderBy('id').toArray();
    const discarded = conflictMutationClosure(item, all, includeEntityDependents);
    const discardedIds = new Set(discarded.map((candidate) => candidate.mutationId));
    let snapshot: V2SnapshotResult;
    try {
      await this.transport.verify?.();
      snapshot = await this.transport.snapshot();
    } catch (error) {
      throw new Error('无法取得服务端权威快照；本地改动和待同步记录均未丢弃', {
        cause: error,
      });
    }
    await this.db.transaction(
      'rw',
      [
        this.db.projects,
        this.db.folders,
        this.db.tasks,
        this.db.notes,
        this.db.taskSteps,
        this.db.timePoints,
        this.db.placements,
        this.db.workflows,
        this.db.workflowStages,
        this.db.workflowTaskMemberships,
        this.db.settings,
        this.db.outbox,
        this.db.conflicts,
        this.db.deferredChanges,
        this.db.syncMeta,
      ],
      async () => {
        const current = await this.db.outbox.orderBy('id').toArray();
        if (JSON.stringify(current) !== JSON.stringify(all))
          throw new Error('待同步队列已变化，请核对后重试');
        await checkSnapshot(this.db, snapshot);
        await replaceV2Snapshot(this.db, snapshot);
        const remaining = current.filter((candidate) => !discardedIds.has(candidate.mutationId));
        await this.db.outbox.bulkDelete(discarded.map((candidate) => candidate.id!));
        for (const pending of remaining) {
          if (pending.afterImage) await replayV2Image(this.db, pending.afterImage, pending);
        }
        const now = new Date().toISOString();
        const conflicts = await this.db.conflicts.toArray();
        for (const conflict of conflicts) {
          if (discardedIds.has(conflict.mutationId) && conflict.id !== undefined)
            await this.db.conflicts.update(conflict.id, { resolvedAt: now });
        }
      },
    );
    this.dataChanged();
  }

  async applySnapshot(snapshot: V2SnapshotResult): Promise<void> {
    await this.db.transaction(
      'rw',
      [
        this.db.folders,
        this.db.tasks,
        this.db.notes,
        this.db.taskSteps,
        this.db.timePoints,
        this.db.placements,
        this.db.workflows,
        this.db.workflowStages,
        this.db.workflowTaskMemberships,
        this.db.settings,
        // v2 has no Project concept; the legacy table is cleared so stale rows
        // cannot leak back through v1 GET compatibility paths.
        this.db.projects,
        this.db.outbox,
        this.db.syncMeta,
      ],
      async () => {
        await checkSnapshot(this.db, snapshot);
        const pending = await this.db.outbox.orderBy('id').toArray();
        await Promise.all([
          this.db.folders.clear(),
          this.db.tasks.clear(),
          this.db.notes.clear(),
          this.db.taskSteps.clear(),
          this.db.timePoints.clear(),
          this.db.placements.clear(),
          this.db.workflows.clear(),
          this.db.workflowStages.clear(),
          this.db.workflowTaskMemberships.clear(),
          this.db.settings.clear(),
          // v2 has no Project concept. The legacy table is still declared by the
          // v1 schema, so clear it too: otherwise stale rows stay readable
          // through v1 GET compatibility paths after a v2 snapshot.
          this.db.projects.clear(),
        ]);
        await this.db.folders.bulkPut(snapshot.folders.map(withoutFolderLifecycle));
        await this.db.tasks.bulkPut(snapshot.tasks);
        await this.db.notes.bulkPut(snapshot.notes);
        await this.db.taskSteps.bulkPut(snapshot.taskSteps);
        await this.db.timePoints.bulkPut(snapshot.timePoints);
        await this.db.placements.bulkPut(snapshot.placements);
        await this.db.workflows.bulkPut(snapshot.workflows);
        await this.db.workflowStages.bulkPut(snapshot.workflowStages);
        await this.db.workflowTaskMemberships.bulkPut(snapshot.workflowTaskMemberships);
        await this.db.settings.put(snapshot.settings);
        await this.db.syncMeta.put({ key: 'v2:cursor', value: snapshot.cursor });
        const pageKeys = await this.db.syncMeta.where('key').startsWith('v2:seen:').primaryKeys();
        await this.db.syncMeta.bulkDelete(['v2:bootstrap', ...pageKeys]);
        for (const item of pending) {
          if (item.id !== undefined) await this.db.outbox.put(item);
          if (item.afterImage) await replayV2Image(this.db, item.afterImage, item);
        }
      },
    );
  }

  private async applyChanges(
    changes: PullResult['changes'],
    nextCursor?: string,
    notify = true,
  ): Promise<void> {
    await this.db.transaction(
      'rw',
      [
        this.db.folders,
        this.db.tasks,
        this.db.notes,
        this.db.taskSteps,
        this.db.timePoints,
        this.db.placements,
        this.db.workflows,
        this.db.workflowStages,
        this.db.workflowTaskMemberships,
        this.db.settings,
        this.db.outbox,
        this.db.syncMeta,
      ],
      async () => {
        const pending = await this.db.outbox.orderBy('id').toArray();
        if (nextCursor !== undefined) await checkCursor(this.db, nextCursor);
        const owner = (await this.db.syncMeta.get('ownerId'))?.value;
        for (const change of changes) {
          const table = v2EntityTable(this.db, change.entityType);
          if (
            !table ||
            !['delete', 'upsert'].includes(change.operation) ||
            !Number.isSafeInteger(change.entityVersion) ||
            !change.entityId ||
            (isRecord(change.snapshot) &&
              change.snapshot['version'] !== undefined &&
              change.snapshot['version'] !== change.entityVersion) ||
            (change.operation === 'upsert' && !isRecord(change.snapshot)) ||
            (isRecord(change.snapshot) &&
              owner &&
              change.snapshot['ownerId'] !== undefined &&
              change.snapshot['ownerId'] !== owner) ||
            (isRecord(change.snapshot) &&
              change.entityType !== 'settings' &&
              change.snapshot['id'] !== change.entityId)
          )
            throw new Error('无法识别中枢变更，已保留原同步位置');
          const current = await table.get(change.entityId);
          // Out-of-order or replayed changes must never roll a newer local row
          // back. The pull cursor normally prevents this, but a retried or
          // duplicated response can still deliver an older version.
          if (
            isRecord(current) &&
            typeof current['version'] === 'number' &&
            Number.isFinite(current['version']) &&
            !current['pendingSync'] &&
            (current['version'] > change.entityVersion ||
              (current['version'] === change.entityVersion &&
                current['deletedAt'] &&
                change.operation !== 'delete'))
          )
            continue;
          if (change.operation === 'delete') {
            const source = isRecord(change.snapshot) ? change.snapshot : current;
            if (isRecord(source)) {
              const tombstone = {
                ...source,
                deletedAt: source['deletedAt'] || new Date().toISOString(),
                version: change.entityVersion,
              };
              await table.put(
                (change.entityType === 'folder'
                  ? withoutFolderLifecycle(tombstone)
                  : tombstone) as never,
              );
            }
          } else if (isRecord(change.snapshot))
            await table.put(
              (change.entityType === 'folder'
                ? withoutFolderLifecycle(change.snapshot)
                : change.snapshot) as never,
            );
        }
        // P1-12: Protect unconfirmed local optimistic state by re-applying active after-images
        for (const item of pending) {
          if (item.afterImage) await replayV2Image(this.db, item.afterImage, item);
        }
        if (nextCursor !== undefined)
          await this.db.syncMeta.put({ key: 'v2:cursor', value: nextCursor });
      },
    );
    if (notify && changes.length) this.dataChanged();
  }

  private async bootstrap(restarted = false): Promise<string> {
    if (!this.transport.beginBootstrap || !this.transport.bootstrapPage) {
      const snapshot = await this.measure('bootstrap', () => this.transport.snapshot());
      await this.applySnapshot(snapshot);
      this.dataChanged();
      return snapshot.cursor;
    }
    const saved = await this.db.syncMeta.get('v2:bootstrap');
    let progress: { manifest: V2BootstrapManifest; page: number } | null = null;
    if (saved) {
      try {
        const stored = JSON.parse(saved.value);
        if (
          validManifest(stored?.manifest) &&
          Number.isInteger(stored.page) &&
          stored.page >= 0 &&
          stored.page <= stored.manifest.pageCount
        )
          progress = stored;
      } catch {
        // Discard only corrupt progress below. Never prune the only local copy based on it.
      }
    }
    if (!progress) {
      let manifest: V2BootstrapManifest;
      try {
        if (this.transport.preview) {
          const preview = await this.measure('preview', () => this.transport.preview!());
          if (preview.complete !== false) throw new Error('预览不能作为完整快照');
          await this.applyChanges(preview.changes);
        }
        manifest = await this.measure('bootstrap', () => this.transport.beginBootstrap!());
      } catch (error) {
        // Only a positively missing route permits the older full snapshot.
        // Network failures and malformed new-protocol replies keep their error.
        if (!isRecord(error) || error['status'] !== 404) throw error;
        const snapshot = await this.measure('bootstrap', () => this.transport.snapshot());
        await this.applySnapshot(snapshot);
        this.dataChanged();
        return snapshot.cursor;
      }
      if (!validManifest(manifest)) throw new Error('快照清单无效');
      await checkCursor(this.db, manifest.cursor);
      progress = { manifest, page: 0 };
      await this.db.transaction('rw', this.db.syncMeta, async () => {
        await this.db.syncMeta.where('key').startsWith('v2:seen:').delete();
        await this.db.syncMeta.put({ key: 'v2:bootstrap', value: JSON.stringify(progress) });
      });
    }
    const { manifest } = progress;
    try {
      for (let page = progress.page; page < manifest.pageCount; page++) {
        this.progress = { page: page + 1, total: manifest.pageCount };
        const batch = await this.measure('bootstrap', () =>
          this.transport.bootstrapPage!(manifest.snapshotId, page),
        );
        if (
          batch.snapshotId !== manifest.snapshotId ||
          batch.cursor !== manifest.cursor ||
          batch.page !== page ||
          batch.pageCount !== manifest.pageCount ||
          batch.protocolVersion !== 2 ||
          !Array.isArray(batch.changes) ||
          batch.nextPage !== (page + 1 < manifest.pageCount ? page + 1 : null) ||
          batch.changes.some(
            (change) =>
              change.operation !== 'upsert' ||
              !isRecord(change.snapshot) ||
              !v2EntityTable(this.db, change.entityType),
          )
        )
          throw new Error('快照页面无效，已保留加载进度');
        await this.measure('apply', () =>
          this.db.transaction('rw', this.db.tables, async () => {
            await checkCursor(this.db, manifest.cursor);
            await checkProgress(this.db, manifest, page);
            await this.applyChanges(batch.changes, undefined, false);
            await this.db.syncMeta.put({
              key: `v2:seen:${page}`,
              value: JSON.stringify(
                batch.changes.map((change) => `${change.entityType}:${change.entityId}`),
              ),
            });
            await this.db.syncMeta.put({
              key: 'v2:bootstrap',
              value: JSON.stringify({ manifest, page: page + 1 }),
            });
          }),
        );
        this.dataChanged();
      }
      await this.db.transaction('rw', this.db.tables, async () => {
        await checkCursor(this.db, manifest.cursor);
        await checkProgress(this.db, manifest, manifest.pageCount);
        const seen = new Set<string>();
        const pages = await this.db.syncMeta.where('key').startsWith('v2:seen:').toArray();
        const pageKeys = new Set(pages.map((row) => row.key));
        if (
          pages.length !== manifest.pageCount ||
          pages.some((_, i) => !pageKeys.has(`v2:seen:${i}`))
        ) {
          throw Object.assign(new Error('快照页记录不完整，需重新获取'), {
            code: 'SYNC_CURSOR_EXPIRED',
          });
        }
        for (const row of pages) for (const key of JSON.parse(row.value) as string[]) seen.add(key);
        for (const type of [
          'folder',
          'task',
          'note',
          'taskStep',
          'timePoint',
          'placement',
          'workflow',
          'workflowStage',
          'workflowTaskMembership',
        ]) {
          const table = v2EntityTable(this.db, type)!;
          const rows = await table.toArray();
          const removed = rows.filter((row) => !seen.has(`${type}:${(row as { id: string }).id}`));
          await table.bulkDelete(removed.map((row) => (row as { id: string }).id));
        }
        for (const item of await this.db.outbox.toArray())
          if (item.afterImage) await replayV2Image(this.db, item.afterImage, item);
        await this.db.projects.clear();
        await this.db.syncMeta.put({ key: 'v2:cursor', value: manifest.cursor });
        await this.db.syncMeta.bulkDelete(['v2:bootstrap', ...pages.map((row) => row.key)]);
      });
      this.dataChanged();
      return manifest.cursor;
    } catch (error) {
      if (!restarted && isCursorExpired(error)) {
        await this.db.transaction('rw', this.db.syncMeta, async () => {
          const latest = await this.db.syncMeta.get('v2:bootstrap');
          if (!latest || JSON.parse(latest.value).manifest.snapshotId !== manifest.snapshotId)
            throw new Error('另一窗口正在同步，请稍后重试');
          const keys = await this.db.syncMeta.where('key').startsWith('v2:seen:').primaryKeys();
          await this.db.syncMeta.bulkDelete(['v2:bootstrap', ...keys]);
        });
        return this.bootstrap(true);
      }
      throw error;
    }
  }

  /**
   * The archive mechanism was removed, so archived-row conflicts no longer have
   * a restore path. Kept as a stub for compatibility with persisted strategy
   * values.
   */
  private async resolveArchivedConflictV2(
    conflict: ConflictRecord,
    item: OutboxItem,
  ): Promise<void> {
    void conflict;
    void item;
    throw new Error('归档机制已移除，恢复策略不再可用');
  }
}

export type LocalImageIds = Partial<Record<LocalImageTable, readonly string[]>>;

export async function captureLocalStateImage(
  db: DevTodoDatabase,
  command: string,
  entityId: string,
  payload: Record<string, unknown>,
  additionalIds: LocalImageIds = {},
): Promise<LocalStateImage> {
  const keys = await mutationImageKeys(db, command, entityId, payload);
  const seen = new Set(keys.map((key) => `${key.table}:${key.id}`));
  for (const table of Object.keys(additionalIds) as LocalImageTable[]) {
    for (const id of additionalIds[table] ?? []) {
      if (!id || seen.has(`${table}:${id}`)) continue;
      seen.add(`${table}:${id}`);
      keys.push({ table, id });
    }
  }
  const rows: LocalImageRow[] = [];
  for (const key of keys) {
    const table = imageTable(db, key.table);
    const value = await table.get(key.id);
    rows.push({ table: key.table, id: key.id, value: value ?? null });
  }
  return { rows };
}

export async function applyLocalStateImage(
  db: DevTodoDatabase,
  image: LocalStateImage,
): Promise<void> {
  for (const row of image.rows) {
    const table = imageTable(db, row.table);
    if (row.value === null) await table.delete(row.id);
    else
      await table.put(
        (row.table === 'folders' ? withoutFolderLifecycle(row.value) : row.value) as never,
      );
  }
}

/** Keep the intent for conflict handling, but never overlay a live row on a tombstone. */
export async function replayV2Image(
  db: DevTodoDatabase,
  image: LocalStateImage,
  intent?: OutboxItem,
): Promise<void> {
  // Preserve the wire request for its receipt, without reapplying its obsolete image.
  if (intent && retiredFolderStatus(intent)) return;
  for (const row of image.rows) {
    const table = imageTable(db, row.table);
    const current = await table.get(row.id);
    if (isRecord(current) && current['deletedAt']) continue;
    if (row.value === null) await table.delete(row.id);
    else await table.put(row.table === 'folders' ? withoutFolderLifecycle(row.value) : row.value);
  }
}

interface ImageKey {
  table: LocalImageTable;
  id: string;
}

async function mutationImageKeys(
  db: DevTodoDatabase,
  command: string,
  entityId: string,
  payload: Record<string, unknown>,
): Promise<ImageKey[]> {
  const keys: ImageKey[] = [];
  const seen = new Set<string>();
  const add = (table: LocalImageTable, id: unknown) => {
    if (typeof id !== 'string' || !id) return;
    const key = `${table}:${id}`;
    if (seen.has(key)) return;
    seen.add(key);
    keys.push({ table, id });
  };
  const addIds = (table: LocalImageTable) => {
    if (Array.isArray(payload['ids'])) for (const id of payload['ids']) add(table, id);
  };
  if (command.startsWith('project.')) {
    add(command === 'project.reorder' ? 'projects' : 'projects', entityId);
    if (command === 'project.reorder') addIds('projects');
  } else if (command.startsWith('folder.')) {
    add('folders', entityId);
    if (
      command === 'folder.deleteTree' ||
      command === 'folder.archiveTree' ||
      command === 'folder.restoreTree'
    ) {
      const root = await db.folders.get(entityId);
      if (root) {
        const folders = await db.folders.toArray();
        const folderIds = new Set<string>([entityId]);
        let changed = true;
        while (changed) {
          changed = false;
          for (const folder of folders)
            if (
              folder.parentFolderId &&
              folderIds.has(folder.parentFolderId) &&
              !folderIds.has(folder.id)
            ) {
              folderIds.add(folder.id);
              changed = true;
            }
        }
        folders
          .filter((folder) => folderIds.has(folder.id))
          .forEach((folder) => add('folders', folder.id));
        const tasks = await db.tasks.toArray();
        const taskIds = new Set(
          tasks
            .filter((candidate) => {
              const treeTask = candidate as LocalTreeTask;
              return treeTask.parentFolderId && folderIds.has(treeTask.parentFolderId);
            })
            .map((task) => task.id),
        );
        taskIds.forEach((id) => add('tasks', id));
        if (taskIds.size) {
          const ids = [...taskIds];
          const [notes, steps, placements, memberships] = await Promise.all([
            db.notes.where('taskId').anyOf(ids).toArray(),
            db.taskSteps.where('taskId').anyOf(ids).toArray(),
            db.placements.where('taskId').anyOf(ids).toArray(),
            db.workflowTaskMemberships.where('taskId').anyOf(ids).toArray(),
          ]);
          notes.forEach((note) => add('notes', note.id));
          steps.forEach((step) => add('taskSteps', step.id));
          placements.forEach((placement) => add('placements', placement.id));
          memberships.forEach((membership) => add('workflowTaskMemberships', membership.id));
        }
      }
    }
  } else if (command === 'tree.move') {
    add('folders', entityId);
    add('tasks', entityId);
    if (isRecord(payload['before'])) add('folders', payload['before']['id']);
    if (isRecord(payload['after'])) add('folders', payload['after']['id']);
  } else if (command.startsWith('taskStep.')) {
    add('taskSteps', entityId);
    add('taskSteps', payload['__localId']);
  } else if (command.startsWith('workflowStage.')) {
    add('workflowStages', entityId);
    if (command === 'workflowStage.delete') {
      const memberships = await db.workflowTaskMemberships
        .where('stageId')
        .equals(entityId)
        .toArray();
      memberships.forEach((membership) => add('workflowTaskMemberships', membership.id));
    }
  } else if (command.startsWith('workflowTask.')) {
    add('workflowTaskMemberships', entityId);
  } else if (command.startsWith('workflow.')) {
    add('workflows', entityId);
    if (command === 'workflow.create') add('workflowStages', payload['defaultStageId']);
    if (command === 'workflow.delete') {
      const [stages, memberships] = await Promise.all([
        db.workflowStages.where('workflowId').equals(entityId).toArray(),
        db.workflowTaskMemberships.where('workflowId').equals(entityId).toArray(),
      ]);
      stages.forEach((stage) => add('workflowStages', stage.id));
      memberships.forEach((membership) => add('workflowTaskMemberships', membership.id));
    }
  } else if (command.startsWith('task.')) {
    if (command === 'task.reorder') addIds('tasks');
    else add('tasks', entityId);
    add('tasks', payload['__localTaskId']);
    add('notes', payload['__localNoteId']);
    if (command === 'task.create') {
      add('timePoints', payload['__localTimePointId']);
      add('placements', payload['__localPlacementId']);
    }
    if (command === 'task.delete') {
      const notes = await db.notes.where('taskId').equals(entityId).toArray();
      notes.forEach((note) => add('notes', note.id));
      const steps = await db.taskSteps.where('taskId').equals(entityId).toArray();
      steps.forEach((step) => add('taskSteps', step.id));
      const placements = await db.placements.where('taskId').equals(entityId).toArray();
      placements.forEach((placement) => add('placements', placement.id));
      const memberships = await db.workflowTaskMemberships.toArray();
      memberships
        .filter((membership) => membership.taskId === entityId)
        .forEach((membership) => add('workflowTaskMemberships', membership.id));
    }
    if (command === 'task.duplicate' && Array.isArray(payload['stepIds'])) {
      for (const id of payload['stepIds']) add('taskSteps', id);
    }
  } else if (command === 'note.update') {
    const note = await db.notes.where('taskId').equals(entityId).first();
    add('notes', note?.id);
  } else if (command.startsWith('timePoint.')) {
    if (command === 'timePoint.reorder') addIds('timePoints');
    else add('timePoints', entityId);
    if (command === 'timePoint.delete') {
      const placements = await db.placements.where('timePointId').equals(entityId).toArray();
      placements.forEach((placement) => add('placements', placement.id));
    }
  } else if (command.startsWith('placement.')) {
    if (command === 'placement.reorder') addIds('placements');
    else {
      add('placements', entityId);
      add('placements', payload['__localId']);
    }
  } else if (command === 'settings.update') {
    const settings = await db.settings.toCollection().first();
    add('settings', settings?.ownerId);
  }
  return keys;
}

function imageTable(db: DevTodoDatabase, table: LocalImageTable): Table<unknown, string> {
  switch (table) {
    case 'projects':
      return db.projects as unknown as Table<unknown, string>;
    case 'tasks':
      return db.tasks as unknown as Table<unknown, string>;
    case 'notes':
      return db.notes as unknown as Table<unknown, string>;
    case 'timePoints':
      return db.timePoints as unknown as Table<unknown, string>;
    case 'placements':
      return db.placements as unknown as Table<unknown, string>;
    case 'settings':
      return db.settings as unknown as Table<unknown, string>;
    case 'folders':
      return db.folders as unknown as Table<unknown, string>;
    case 'taskSteps':
      return db.taskSteps as unknown as Table<unknown, string>;
    case 'workflows':
      return db.workflows as unknown as Table<unknown, string>;
    case 'workflowStages':
      return db.workflowStages as unknown as Table<unknown, string>;
    case 'workflowTaskMemberships':
      return db.workflowTaskMemberships as unknown as Table<unknown, string>;
  }
}

function entityTypeForV2Command(command: string, payload?: unknown): string {
  if (command.startsWith('folder.')) return 'folder';
  if (command === 'tree.move') {
    if (payload && typeof payload === 'object' && 'item' in payload) {
      const item = (payload as { item?: { kind?: unknown } }).item;
      if (item?.kind === 'TASK') return 'task';
      if (item?.kind === 'FOLDER') return 'folder';
    }
    return 'folder';
  }
  if (command.startsWith('taskStep.')) return 'taskStep';
  if (command.startsWith('workflowStage.')) return 'workflowStage';
  if (command.startsWith('workflowTask.')) return 'workflowTaskMembership';
  if (command.startsWith('workflow.')) return 'workflow';
  if (command.startsWith('task.')) return 'task';
  if (command.startsWith('note.')) return 'note';
  if (command.startsWith('timePoint.')) return 'timePoint';
  if (command.startsWith('placement.')) return 'placement';
  if (command.startsWith('settings.')) return 'settings';
  return 'unknown';
}

function v2EntityTable(db: DevTodoDatabase, entityType: string): Table<unknown, string> | null {
  switch (entityType) {
    case 'folder':
      return db.folders as unknown as Table<unknown, string>;
    case 'task':
      return db.tasks as unknown as Table<unknown, string>;
    case 'note':
      return db.notes as unknown as Table<unknown, string>;
    case 'taskStep':
      return db.taskSteps as unknown as Table<unknown, string>;
    case 'timePoint':
      return db.timePoints as unknown as Table<unknown, string>;
    case 'placement':
      return db.placements as unknown as Table<unknown, string>;
    case 'workflow':
      return db.workflows as unknown as Table<unknown, string>;
    case 'workflowStage':
      return db.workflowStages as unknown as Table<unknown, string>;
    case 'workflowTaskMembership':
      return db.workflowTaskMemberships as unknown as Table<unknown, string>;
    case 'settings':
      return db.settings as unknown as Table<unknown, string>;
    default:
      return null;
  }
}

function withoutBaseVersion(payload: Record<string, unknown>): Record<string, unknown> {
  const next = { ...payload };
  delete next['baseVersion'];
  return next;
}

function mergedConflictPayload(item: OutboxItem, merged: unknown): Record<string, unknown> {
  if (item.command === 'note.update') {
    if (typeof merged !== 'string') throw new Error('合并后的备注内容无效');
    return { contentMarkdown: merged };
  }
  if (!isRecord(merged)) throw new Error('合并后的实体内容无效');
  const editableFields: Record<string, readonly string[]> = {
    'project.update': ['name', 'taskPrefix'],
    'folder.update': ['title'],
    'task.update': ['title', 'projectId', 'category', 'status', 'priority', 'rank'],
    'timePoint.update': ['title'],
    'settings.update': ['timezone', 'weekStartsOn', 'defaultCaptureTarget'],
  };
  const allowed = editableFields[item.command];
  if (!allowed) throw new Error('当前冲突类型不支持合并编辑');
  const payload = withoutBaseVersion(item.payload);
  for (const field of allowed) if (field in merged) payload[field] = merged[field];
  return payload;
}

async function applyMergedOptimisticValue(
  db: DevTodoDatabase,
  item: OutboxItem,
  server: Record<string, unknown>,
  payload: Record<string, unknown>,
): Promise<void> {
  const now = new Date().toISOString();
  const version = Number(server['version']);
  if (!Number.isInteger(version)) throw new Error('冲突服务端版本无效');
  if (item.command === 'note.update') {
    const note = await db.notes.where('taskId').equals(item.entityId).first();
    if (!note) throw new Error('本地备注不存在');
    await db.notes.put({
      ...note,
      contentMarkdown: String(payload['contentMarkdown'] ?? ''),
      version: version + 1,
      updatedAt: now,
      pendingSync: true,
    });
    return;
  }
  if (item.command === 'task.update') {
    const current = await db.tasks.get(item.entityId);
    if (!current) throw new Error('本地任务不存在');
    await db.tasks.put({
      ...current,
      ...(typeof payload['title'] === 'string' ? { title: payload['title'] } : {}),
      ...(payload['projectId'] === null || typeof payload['projectId'] === 'string'
        ? { projectId: payload['projectId'] as string | null }
        : {}),
      ...(typeof payload['category'] === 'string'
        ? { category: payload['category'] as LocalTaskDto['category'] }
        : {}),
      ...(typeof payload['status'] === 'string'
        ? { status: payload['status'] as LocalTaskDto['status'] }
        : {}),
      ...(typeof payload['priority'] === 'string'
        ? { priority: payload['priority'] as LocalTaskDto['priority'] }
        : {}),
      ...(typeof payload['rank'] === 'string' ? { rank: payload['rank'] } : {}),
      version: version + 1,
      updatedAt: now,
      pendingSync: true,
    });
    return;
  }
  if (item.command === 'folder.update') {
    const current = await db.folders.get(item.entityId);
    if (!current) throw new Error('本地文件夹不存在');
    if (retiredFolderStatus(item)) return;
    await db.folders.put({
      ...withoutFolderLifecycle(current),
      ...(typeof payload['title'] === 'string' ? { title: payload['title'] } : {}),
      version: version + 1,
      updatedAt: now,
      pendingSync: true,
    });
    return;
  }
  if (item.command === 'project.update') {
    const current = await db.projects.get(item.entityId);
    if (!current) throw new Error('本地项目不存在');
    await db.projects.put({
      ...current,
      ...(typeof payload['name'] === 'string' ? { name: payload['name'] } : {}),
      ...(typeof payload['taskPrefix'] === 'string' ? { taskPrefix: payload['taskPrefix'] } : {}),
      version: version + 1,
      updatedAt: now,
      pendingSync: true,
    });
    return;
  }
  if (item.command === 'timePoint.update') {
    const current = await db.timePoints.get(item.entityId);
    if (!current) throw new Error('本地时间点不存在');
    await db.timePoints.put({
      ...current,
      ...(typeof payload['title'] === 'string' ? { title: payload['title'] } : {}),
      version: version + 1,
      updatedAt: now,
      pendingSync: true,
    });
    return;
  }
  if (item.command === 'settings.update') {
    const current = await db.settings.get(item.entityId);
    if (!current) throw new Error('本地设置不存在');
    await db.settings.put({
      ...current,
      ...(typeof payload['timezone'] === 'string' ? { timezone: payload['timezone'] } : {}),
      ...(payload['weekStartsOn'] === 0 || payload['weekStartsOn'] === 1
        ? { weekStartsOn: payload['weekStartsOn'] }
        : {}),
      ...(payload['defaultCaptureTarget'] === 'GLOBAL_MISC' ||
      payload['defaultCaptureTarget'] === 'RECENT_CONTEXT'
        ? { defaultCaptureTarget: payload['defaultCaptureTarget'] }
        : {}),
      version: version + 1,
      updatedAt: now,
    });
    return;
  }
  throw new Error('当前冲突类型不支持合并编辑');
}

function entityTypeForCommand(command: string): string {
  if (command.startsWith('timePoint.')) return 'timePoint';
  if (command.startsWith('project.')) return 'project';
  if (command.startsWith('task.')) return 'task';
  if (command.startsWith('placement.')) return 'placement';
  if (command.startsWith('note.')) return 'note';
  if (command.startsWith('settings.')) return 'settings';
  return command.split('.')[0] ?? 'unknown';
}

function dependentMutationClosure(root: OutboxItem, items: OutboxItem[]): OutboxItem[] {
  return conflictMutationClosure(root, items, false);
}

function conflictMutationClosure(
  root: OutboxItem,
  items: OutboxItem[],
  includeEntityDependents: boolean,
  extraDependencyIds: Iterable<string> = [],
  rootEntityType?: string,
): OutboxItem[] {
  const discarded = new Map<string, OutboxItem>([[root.mutationId, root]]);
  const dependencyIds = new Set([
    ...(includeEntityDependents && rootEntityType !== 'note' ? [root.entityId] : []),
    ...createdIds(root),
    ...extraDependencyIds,
  ]);
  for (const candidate of items) {
    if (candidate.mutationId === root.mutationId || !candidate.id || !root.id) continue;
    if (candidate.id <= root.id) continue;
    const referencesDependency = [...dependencyIds].some((id) => mutationReferences(candidate, id));
    const isSameDeletedNote =
      includeEntityDependents &&
      rootEntityType === 'note' &&
      candidate.command === 'note.update' &&
      candidate.entityId === root.entityId;
    if (!referencesDependency && !isSameDeletedNote) continue;
    discarded.set(candidate.mutationId, candidate);
    for (const id of createdIds(candidate)) dependencyIds.add(id);
  }
  return items.filter((candidate) => discarded.has(candidate.mutationId));
}

function createdIds(item: OutboxItem): string[] {
  if (
    item.command === 'project.create' ||
    item.command === 'task.create' ||
    item.command === 'timePoint.date.create' ||
    item.command === 'timePoint.event.create' ||
    item.command === 'placement.create' ||
    item.command === 'placement.copy' ||
    item.command === 'placement.move'
  )
    return [
      item.entityId,
      ...['__localId', '__localTaskId', '__localNoteId']
        .map((key) => item.payload[key])
        .filter((value): value is string => typeof value === 'string'),
    ];
  if (item.command === 'task.duplicate')
    return ['__localTaskId', '__localNoteId']
      .map((key) => item.payload[key])
      .filter((value): value is string => typeof value === 'string');
  return [];
}

function mutationReferences(item: OutboxItem, id: string): boolean {
  if (item.entityId === id) return true;
  if (Object.values(item.payload).some((value) => valueReferencesId(value, id))) return true;
  return [...(item.beforeImage?.rows ?? []), ...(item.afterImage?.rows ?? [])].some((row) => {
    const value = row.value;
    return (
      row.id === id ||
      (isRecord(value) &&
        ['id', 'ownerId', 'projectId', 'taskId', 'timePointId'].some(
          (field) => value[field] === id,
        ))
    );
  });
}

function valueReferencesId(value: unknown, id: string): boolean {
  if (value === id) return true;
  if (Array.isArray(value)) return value.some((candidate) => valueReferencesId(candidate, id));
  if (isRecord(value))
    return Object.values(value).some((candidate) => valueReferencesId(candidate, id));
  return false;
}

function earliestBeforeImage(items: OutboxItem[]): LocalStateImage | null {
  const rows = new Map<string, LocalImageRow>();
  for (const item of items) {
    for (const row of item.beforeImage?.rows ?? []) {
      const key = `${row.table}:${row.id}`;
      if (!rows.has(key)) rows.set(key, row);
    }
  }
  return rows.size ? { rows: [...rows.values()] } : null;
}

/**
 * Legacy snapshots/change feeds may still carry removed folder lifecycle
 * fields. New clients ignore and strip them while preserving identity,
 * hierarchy, versions, timestamps and tombstones.
 */
function withoutFolderLifecycle<T>(value: T): T {
  if (!isRecord(value)) return value;
  if (!('status' in value || 'completedAt' in value)) return value;
  const next = { ...value };
  delete next['status'];
  delete next['completedAt'];
  return next as T;
}

async function replaceV2Snapshot(db: DevTodoDatabase, snapshot: V2SnapshotResult): Promise<void> {
  await Promise.all([
    db.projects.clear(),
    db.folders.clear(),
    db.tasks.clear(),
    db.notes.clear(),
    db.taskSteps.clear(),
    db.timePoints.clear(),
    db.placements.clear(),
    db.workflows.clear(),
    db.workflowStages.clear(),
    db.workflowTaskMemberships.clear(),
    db.settings.clear(),
    db.deferredChanges.clear(),
  ]);
  await db.folders.bulkPut(snapshot.folders.map(withoutFolderLifecycle));
  await db.tasks.bulkPut(snapshot.tasks);
  await db.notes.bulkPut(snapshot.notes);
  await db.taskSteps.bulkPut(snapshot.taskSteps);
  await db.timePoints.bulkPut(snapshot.timePoints);
  await db.placements.bulkPut(snapshot.placements);
  await db.workflows.bulkPut(snapshot.workflows);
  await db.workflowStages.bulkPut(snapshot.workflowStages);
  await db.workflowTaskMemberships.bulkPut(snapshot.workflowTaskMemberships);
  await db.settings.put(snapshot.settings);
  await db.syncMeta.put({ key: 'v2:cursor', value: snapshot.cursor });
  const pageKeys = await db.syncMeta.where('key').startsWith('v2:seen:').primaryKeys();
  await db.syncMeta.bulkDelete(['v2:bootstrap', ...pageKeys]);
}

async function replaceWithSnapshot(db: DevTodoDatabase, snapshot: SnapshotResult): Promise<void> {
  await Promise.all([
    db.projects.clear(),
    db.tasks.clear(),
    db.notes.clear(),
    db.timePoints.clear(),
    db.placements.clear(),
    db.settings.clear(),
    db.deferredChanges.clear(),
  ]);
  await Promise.all([
    db.projects.bulkPut(snapshot.projects),
    db.tasks.bulkPut(snapshot.tasks),
    db.notes.bulkPut(snapshot.notes),
    db.timePoints.bulkPut(snapshot.timePoints),
    db.placements.bulkPut(snapshot.placements),
    snapshot.settings ? db.settings.put(snapshot.settings) : Promise.resolve(),
  ]);
}

export function createBrowserSyncId(): string {
  const key = 'devtodo.client-id';
  try {
    const existing = globalThis.localStorage?.getItem(key);
    if (existing) return existing;
    const created = uuidv7();
    globalThis.localStorage?.setItem(key, created);
    return created;
  } catch {
    // IndexedDB remains usable when a private WebView blocks localStorage.
    return uuidv7();
  }
}

function conflictServerSnapshot(value: unknown): Record<string, unknown> | null {
  if (!isRecord(value)) return null;
  if ('server' in value) {
    const server = value['server'];
    return isRecord(server) ? server : null;
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

interface PendingSyncIntent {
  projectIds: Set<string>;
  taskIds: Set<string>;
  noteIds: Set<string>;
  timePointIds: Set<string>;
  placementIds: Set<string>;
  deletedPlacementIds: Set<string>;
  settings: boolean;
}

function pendingSyncIntent(items: OutboxItem[], notes: LocalNote[]): PendingSyncIntent {
  const intent: PendingSyncIntent = {
    projectIds: new Set(),
    taskIds: new Set(),
    noteIds: new Set(),
    timePointIds: new Set(),
    placementIds: new Set(),
    deletedPlacementIds: new Set(),
    settings: false,
  };
  const noteIdByTaskId = new Map(notes.map((note) => [note.taskId, note.id]));
  for (const item of items) {
    const ids = Array.isArray(item.payload['ids'])
      ? item.payload['ids'].filter((value): value is string => typeof value === 'string')
      : [];
    switch (item.command) {
      case 'project.create':
      case 'project.update':
        intent.projectIds.add(item.entityId);
        break;
      case 'project.reorder':
        ids.forEach((id) => intent.projectIds.add(id));
        break;
      case 'task.update':
        intent.taskIds.add(item.entityId);
        break;
      case 'task.create':
        intent.taskIds.add(item.entityId);
        if (typeof item.payload['__localNoteId'] === 'string')
          intent.noteIds.add(item.payload['__localNoteId']);
        break;
      case 'task.duplicate':
        if (typeof item.payload['__localTaskId'] === 'string')
          intent.taskIds.add(item.payload['__localTaskId']);
        if (typeof item.payload['__localNoteId'] === 'string')
          intent.noteIds.add(item.payload['__localNoteId']);
        break;
      case 'task.reorder':
        ids.forEach((id) => intent.taskIds.add(id));
        break;
      case 'note.update': {
        const noteId = noteIdByTaskId.get(item.entityId);
        if (noteId) intent.noteIds.add(noteId);
        break;
      }
      case 'timePoint.date.create':
      case 'timePoint.event.create':
      case 'timePoint.update':
      case 'timePoint.reach':
      case 'timePoint.unreach':
        intent.timePointIds.add(item.entityId);
        break;
      case 'timePoint.reorder':
        ids.forEach((id) => intent.timePointIds.add(id));
        break;
      case 'placement.create':
      case 'placement.copy':
        intent.placementIds.add(
          typeof item.payload['__localId'] === 'string' ? item.payload['__localId'] : item.entityId,
        );
        break;
      case 'placement.move':
        intent.deletedPlacementIds.add(item.entityId);
        if (typeof item.payload['__localId'] === 'string')
          intent.placementIds.add(item.payload['__localId']);
        break;
      case 'placement.remove':
        intent.deletedPlacementIds.add(item.entityId);
        break;
      case 'placement.reorder':
        ids.forEach((id) => intent.placementIds.add(id));
        break;
      case 'settings.update':
        intent.settings = true;
        break;
      default:
        break;
    }
  }
  return intent;
}

function protectsPendingIntent(
  change: PullResult['changes'][number],
  intent: PendingSyncIntent,
): boolean {
  const ids =
    change.entityType === 'project'
      ? intent.projectIds
      : change.entityType === 'task'
        ? intent.taskIds
        : change.entityType === 'note'
          ? intent.noteIds
          : change.entityType === 'timePoint'
            ? intent.timePointIds
            : change.entityType === 'placement'
              ? intent.placementIds
              : null;
  if (ids?.has(change.entityId)) return true;
  if (change.entityType === 'placement' && intent.deletedPlacementIds.has(change.entityId))
    return true;
  return change.entityType === 'settings' && intent.settings;
}

function mergePendingRows<T extends { id: string }>(
  serverRows: T[],
  localRows: T[],
  pendingIds: Set<string>,
): T[] {
  const rows = new Map(serverRows.map((row) => [row.id, row]));
  for (const row of localRows) {
    const pending = 'pendingSync' in row && row.pendingSync === true;
    if (pending || pendingIds.has(row.id)) rows.set(row.id, row);
  }
  return [...rows.values()];
}

function remapPayload(
  payload: Record<string, unknown>,
  fromId: string,
  toId: string,
): Record<string, unknown> {
  const remapped = remapNestedValue(payload, fromId, toId);
  return isRecord(remapped.value) && remapped.changed ? remapped.value : payload;
}

function remapStateImage(
  image: LocalStateImage | undefined,
  fromId: string,
  toId: string,
): LocalStateImage | undefined {
  if (!image) return undefined;
  let changed = false;
  const rows = image.rows.map((row) => {
    let rowChanged = row.id === fromId;
    const remapped = remapNestedValue(row.value, fromId, toId);
    rowChanged ||= remapped.changed;
    if (!rowChanged) return row;
    changed = true;
    return {
      ...row,
      id: row.id === fromId ? toId : row.id,
      value: remapped.value,
    };
  });
  return changed ? { rows } : image;
}

function remapNestedValue(
  value: unknown,
  fromId: string,
  toId: string,
): { value: unknown; changed: boolean } {
  if (value === fromId) return { value: toId, changed: true };
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((item) => {
      const remapped = remapNestedValue(item, fromId, toId);
      changed ||= remapped.changed;
      return remapped.value;
    });
    return { value: changed ? next : value, changed };
  }
  if (!isRecord(value)) return { value, changed: false };
  let changed = false;
  const next: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    const remapped = remapNestedValue(item, fromId, toId);
    changed ||= remapped.changed;
    next[key] = remapped.value;
  }
  return { value: changed ? next : value, changed };
}

function validManifest(value: V2BootstrapManifest | undefined): value is V2BootstrapManifest {
  return (
    value?.protocolVersion === 2 &&
    typeof value.snapshotId === 'string' &&
    value.snapshotId.length > 0 &&
    typeof value.cursor === 'string' &&
    /^\d+$/.test(value.cursor) &&
    Number.isSafeInteger(value.pageCount) &&
    value.pageCount > 0
  );
}

async function checkProgress(db: DevTodoDatabase, manifest: V2BootstrapManifest, page: number) {
  const current = await db.syncMeta.get('v2:bootstrap');
  const value = current && JSON.parse(current.value);
  if (!value || value.manifest?.snapshotId !== manifest.snapshotId || value.page !== page)
    throw new Error('本机同步进度已变化，请稍后重试');
}

async function checkCursor(db: DevTodoDatabase, cursor: string): Promise<void> {
  const previous = (await db.syncMeta.get('v2:cursor'))?.value;
  if (
    typeof cursor !== 'string' ||
    !/^\d+$/.test(cursor) ||
    (previous && BigInt(previous) > BigInt(cursor))
  ) {
    throw Object.assign(new Error('中枢历史回退，请核对中枢及备份。已暂停同步'), {
      details: { reason: 'cursor_ahead' },
    });
  }
}

async function checkSnapshot(db: DevTodoDatabase, snapshot: V2SnapshotResult) {
  await checkCursor(db, snapshot.cursor);
  const owner = (await db.syncMeta.get('ownerId'))?.value;
  if (!snapshot.settings || (owner && snapshot.settings.ownerId !== owner))
    throw new Error('快照与本地账户不匹配，已保留本地工作区');
}

function isCursorExpired(error: unknown): boolean {
  if (
    isRecord(error) &&
    isRecord(error['details']) &&
    (error['details']['reason'] === 'cursor_ahead' || error['details']['scope'] === 'directory')
  )
    return false;
  return (
    (typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      error['code'] === 'SYNC_CURSOR_EXPIRED') ||
    (error instanceof Error && error.message.includes('SYNC_CURSOR_EXPIRED'))
  );
}

function isAuthenticationError(error: unknown): boolean {
  if (!isRecord(error)) return false;
  return error['status'] === 401 || error['code'] === 'AUTH_REQUIRED';
}

function retryDelayMs(attempts: number): number {
  const exponent = Math.min(Math.max(attempts, 0), 8);
  const base = Math.min(5 * 60_000, 1_000 * 2 ** exponent);
  return Math.round(base * (0.75 + Math.random() * 0.5));
}
