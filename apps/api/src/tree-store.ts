import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type {
  FolderAggregateDto,
  FolderDto,
  NoteDto,
  PlacementDto,
  TaskDetailV2Dto,
  TaskStepDto,
  TaskStatus,
  TreeItemDto,
  TreeTaskDto,
  TimePointType,
  TimePointDto,
  V2Mutation,
  V2SettingsDto,
  WorkflowDto,
  WorkflowStageDto,
  WorkflowTaskMembershipDto,
} from '@devtodo/contracts';
import { uuidSchema, uuidv7 } from '@devtodo/contracts';
import {
  assertFolderMoveAllowed,
  assertTreeParentIsActiveFolder,
  deriveFolderAggregate,
  deriveFolderAggregates,
  DomainError,
  folderPath,
  nextLocalDate,
  planSiblingRankMove,
  sortTreeItems,
  stepTransition,
  transitionTask,
  validateLocalDate,
} from '@devtodo/domain';
import type { MemoryStore } from './store.js';

type NullableDate = string | null;

interface FolderRecord extends FolderDto {
  ownerId: string;
  deletedAt: NullableDate;
}
interface TreeTaskRecord extends TreeTaskDto {
  ownerId: string;
  deletedAt: NullableDate;
}
interface NoteRecord extends NoteDto {
  ownerId: string;
  createdAt: string;
  deletedAt: NullableDate;
}
interface StepRecord extends TaskStepDto {
  ownerId: string;
  deletedAt: NullableDate;
}
interface WorkflowRecord extends WorkflowDto {
  ownerId: string;
  deletedAt: NullableDate;
}
interface StageRecord extends WorkflowStageDto {
  ownerId: string;
  deletedAt: NullableDate;
}
interface MembershipRecord extends WorkflowTaskMembershipDto {
  ownerId: string;
  deletedAt: NullableDate;
}
interface PlacementRecord extends PlacementDto {
  ownerId: string;
  deletedAt: NullableDate;
}
interface TimePointRecord extends TimePointDto {
  ownerId: string;
  deletedAt: NullableDate;
}

export interface V2SyncChange {
  seq: bigint;
  ownerId: string;
  entityType:
    | 'folder'
    | 'task'
    | 'note'
    | 'taskStep'
    | 'timePoint'
    | 'placement'
    | 'workflow'
    | 'workflowStage'
    | 'workflowTaskMembership'
    | 'settings';
  entityId: string;
  entityVersion: number;
  operation: 'upsert' | 'delete';
  snapshot: unknown;
  committedAt: string;
}

export interface DeletePreviewDto {
  rootFolderId: string;
  title: string;
  folderCount: number;
  taskCount: number;
  noteCount: number;
  stepCount: number;
  placementCount: number;
  workflowMembershipCount: number;
  subtreeFingerprint: string;
  expiresAt: string;
  confirmationToken: string;
}

export interface V2MutationBatchResult {
  mutation: V2Mutation;
  status: 'applied' | 'conflict' | 'rejected';
  replayed?: boolean;
  result?: unknown;
  error?: { code: string; message: string; details?: unknown };
}

export interface V2Snapshot {
  folders: FolderDto[];
  tasks: TreeTaskDto[];
  notes: NoteDto[];
  taskSteps: TaskStepDto[];
  timePoints: TimePointDto[];
  placements: PlacementDto[];
  workflows: WorkflowDto[];
  workflowStages: WorkflowStageDto[];
  workflowTaskMemberships: WorkflowTaskMembershipDto[];
  settings: V2SettingsDto;
  cursor: string;
}

/**
 * The HTTP layer assigns occurredAt when it constructs a mutation. It is an
 * audit timestamp, not part of the caller's command identity, so retries must
 * hash the stable command fields only. Keeping this canonical input shared by
 * memory and PostgreSQL stores makes their idempotency semantics identical.
 */
export function v2MutationIdempotencyInput(
  mutation: V2Mutation,
): Pick<V2Mutation, 'mutationId' | 'command' | 'entityId' | 'baseVersion' | 'payload'> {
  return {
    mutationId: mutation.mutationId,
    command: mutation.command,
    entityId: mutation.entityId,
    baseVersion: mutation.baseVersion,
    payload: mutation.payload,
  };
}

export interface V2TreeStore {
  prepare?(ownerId: string): void | Promise<void>;
  withMutation<T>(fn: () => T | Promise<T>): Promise<T>;
  listTreeChildren(ownerId: string, parentFolderId: string | null): TreeItemDto[];
  listFolders(ownerId: string): FolderDto[];
  getFolder(ownerId: string, id: string): FolderDto;
  getFolderPath(ownerId: string, id: string): Array<Pick<FolderDto, 'id' | 'title'>>;
  createFolder(
    ownerId: string,
    input: { id?: string; parentFolderId: string | null; title: string },
  ): FolderDto;
  updateFolder(
    ownerId: string,
    id: string,
    patch: string | { title?: string },
    baseVersion: number,
  ): FolderDto;
  moveTree(
    ownerId: string,
    input: {
      item: { kind: 'FOLDER' | 'TASK'; id: string };
      parentFolderId: string | null;
      before?: { kind: 'FOLDER' | 'TASK'; id: string } | null;
      after?: { kind: 'FOLDER' | 'TASK'; id: string } | null;
      /** Required guard for TASK moves; ignored for legacy FOLDER moves. */
      expectedStatus?: TaskStatus;
      baseVersion: number;
    },
  ): TreeItemDto;
  previewDelete(ownerId: string, id: string): DeletePreviewDto;
  deleteTree(
    ownerId: string,
    id: string,
    confirmationToken: string,
  ): { folderCount: number; taskCount: number };
  createTask(
    ownerId: string,
    input: { id?: string; parentFolderId: string | null; title: string; noteId?: string },
  ): { task: TreeTaskDto; note: NoteDto };
  listTasks(ownerId: string, query?: string): TreeTaskDto[];
  getTask(ownerId: string, id: string): TreeTaskDto;
  updateTask(
    ownerId: string,
    id: string,
    patch: { title?: string; status?: TaskStatus },
    baseVersion: number,
  ): TreeTaskDto;
  updateNote(
    ownerId: string,
    taskId: string,
    contentMarkdown: string,
    baseVersion: number,
  ): NoteDto;
  deleteTask(ownerId: string, id: string, baseVersion: number): TreeTaskDto;
  duplicateTask(
    ownerId: string,
    id: string,
    requestedIds?: { taskId?: string; noteId?: string; stepIds?: string[] },
  ): { task: TreeTaskDto; note: NoteDto; steps: TaskStepDto[] };
  getTaskDetails(ownerId: string, id: string): TaskDetailV2Dto;
  createStep(
    ownerId: string,
    taskId: string,
    input: { id?: string; title: string; noteMarkdown: string },
  ): TaskStepDto;
  updateStep(
    ownerId: string,
    id: string,
    patch: { title?: string; noteMarkdown?: string; status?: TaskStatus },
    baseVersion: number,
  ): TaskStepDto;
  moveStep(
    ownerId: string,
    id: string,
    beforeId: string | null | undefined,
    afterId: string | null | undefined,
    baseVersion: number,
  ): TaskStepDto;
  deleteStep(ownerId: string, id: string, baseVersion: number): TaskStepDto;
  createDate(ownerId: string, localDate: string, id?: string): TimePointDto;
  createEvent(ownerId: string, title: string, id?: string): TimePointDto;
  listTimePoints(ownerId: string, type?: TimePointType): TimePointDto[];
  reorderTimePoints(ownerId: string, ids: string[]): TimePointDto[];
  getTimePoint(ownerId: string, id: string): TimePointDto;
  updateTimePoint(ownerId: string, id: string, title: string, baseVersion: number): TimePointDto;
  reachTimePoint(ownerId: string, id: string, baseVersion: number): TimePointDto;
  /** Clear a reached event back to waiting; only EVENT points have a reach state. */
  unreachTimePoint(ownerId: string, id: string, baseVersion: number): TimePointDto;
  deleteTimePoint(ownerId: string, id: string, baseVersion: number): TimePointDto;
  addPlacement(
    ownerId: string,
    taskId: string,
    timePointId: string,
    id?: string,
  ): { placement: PlacementDto; existed: boolean };
  listPlacements(ownerId: string, timePointId: string): Array<PlacementDto & { task: TreeTaskDto }>;
  removePlacement(ownerId: string, id: string, baseVersion: number): PlacementDto;
  movePlacement(
    ownerId: string,
    id: string,
    targetTimePointId: string,
    baseVersion: number,
    targetPlacementId?: string,
  ): { placement: PlacementDto; sourcePlacementId: string; existed: boolean };
  copyPlacement(
    ownerId: string,
    id: string,
    targetTimePointId: string,
    targetPlacementId?: string,
  ): { placement: PlacementDto; existed: boolean };
  reorderPlacements(ownerId: string, timePointId: string, ids: string[]): PlacementDto[];
  /**
   * Carry every active placement of `sourceDate` forward to the next day.
   * This is the v2 equivalent of the legacy v1 rollover. It only ever creates
   * Placements (never Tasks) and writes each one through the v2 change feed so
   * every v2 client converges. The returned `createdIds` are what `undoRollover`
   * needs; the operation itself is intentionally stateless so it survives a
   * process restart and works across API instances.
   */
  rollover(
    ownerId: string,
    sourceDate: string,
  ): { createdIds: string[]; skippedTaskIds: string[]; targetDate: string };
  /** Remove placements previously created by `rollover`. */
  undoRollover(
    ownerId: string,
    placementIds: string[],
  ): { removedIds: string[]; skippedIds: string[] };
  updateSettings(
    ownerId: string,
    patch: Partial<Pick<V2SettingsDto, 'timezone' | 'weekStartsOn' | 'defaultCaptureTarget'>>,
    baseVersion: number,
  ): V2SettingsDto;
  listWorkflows(ownerId: string): WorkflowDto[];
  getWorkflow(ownerId: string, id: string): WorkflowDto;
  createWorkflow(
    ownerId: string,
    input: { id?: string; name: string; defaultStageId?: string },
  ): WorkflowDto;
  updateWorkflow(ownerId: string, id: string, name: string, baseVersion: number): WorkflowDto;
  deleteWorkflow(ownerId: string, id: string, baseVersion: number): WorkflowDto;
  createStage(
    ownerId: string,
    workflowId: string,
    input: { id?: string; name: string },
  ): WorkflowStageDto;
  updateStage(ownerId: string, id: string, name: string, baseVersion: number): WorkflowStageDto;
  moveStage(
    ownerId: string,
    id: string,
    beforeId: string | null | undefined,
    afterId: string | null | undefined,
    baseVersion: number,
  ): WorkflowStageDto;
  deleteStage(ownerId: string, id: string, baseVersion: number): WorkflowStageDto;
  addWorkflowTask(
    ownerId: string,
    workflowId: string,
    stageId: string,
    taskId: string,
    id?: string,
  ): WorkflowTaskMembershipDto;
  moveWorkflowMembership(
    ownerId: string,
    id: string,
    stageId: string,
    beforeId: string | null | undefined,
    afterId: string | null | undefined,
    baseVersion: number,
  ): WorkflowTaskMembershipDto;
  removeWorkflowMembership(
    ownerId: string,
    id: string,
    baseVersion: number,
  ): WorkflowTaskMembershipDto;
  snapshot(ownerId: string): V2Snapshot | Promise<V2Snapshot>;
  pull(
    ownerId: string,
    cursor: string,
    limit: number,
  ):
    | { changes: V2SyncChange[]; nextCursor: string; hasMore: boolean }
    | Promise<{
        changes: V2SyncChange[];
        nextCursor: string;
        hasMore: boolean;
      }>;
  status(
    ownerId: string,
  ):
    | { cursor: string; oldestCursor: string; protocolVersion: 2 }
    | Promise<{ cursor: string; oldestCursor: string; protocolVersion: 2 }>;
  applyMutationIdempotent(
    ownerId: string,
    clientId: string,
    mutation: V2Mutation,
  ): Promise<{ replayed: boolean; result: unknown }>;
  applyMutationBatch?(
    ownerId: string,
    clientId: string,
    mutations: V2Mutation[],
  ): Promise<V2MutationBatchResult[]>;
  subscribeChanges?(listener: (ownerId: string, cursor: string) => void): () => void;
}

export class MemoryTreeStore implements V2TreeStore {
  private readonly folders = new Map<string, FolderRecord>();
  private readonly tasks = new Map<string, TreeTaskRecord>();
  private readonly notes = new Map<string, NoteRecord>();
  private readonly steps = new Map<string, StepRecord>();
  private readonly workflows = new Map<string, WorkflowRecord>();
  private readonly stages = new Map<string, StageRecord>();
  private readonly memberships = new Map<string, MembershipRecord>();
  private readonly timePoints = new Map<string, TimePointRecord>();
  private readonly placements = new Map<string, PlacementRecord>();
  private readonly settings = new Map<string, V2SettingsDto>();
  private readonly changes: V2SyncChange[] = [];
  private readonly receipts = new Map<
    string,
    { hash: string; result: unknown; expiresAt: number }
  >();
  private readonly migratedOwners = new Set<string>();
  private mutationLock: Promise<void> = Promise.resolve();
  private readonly ownerMutationLocks = new Map<string, Promise<void>>();
  private cursor = 0n;
  private nextTaskNumber = new Map<string, number>();
  private readonly changeListeners = new Set<(ownerId: string, cursor: string) => void>();

  constructor(private readonly legacy?: MemoryStore) {}

  prepare(ownerId?: string): void {
    void ownerId;
    // The in-memory projection is loaded lazily by ensureOwner.
  }

  /** Used by the PostgreSQL adapter to keep the domain implementation shared. */
  dumpOwnerState(ownerId: string): Record<string, unknown> {
    this.ensureOwner(ownerId);
    const own = <T extends { ownerId: string }>(rows: Iterable<T>) =>
      [...rows].filter((row) => row.ownerId === ownerId);
    // Drafts must never share mutable row objects with the live projection.
    // A shallow array copy lets an uncommitted update leak into readers and also
    // makes savepoint restoration mutate the very snapshot meant to undo it.
    return structuredClone({
      folders: own(this.folders.values()),
      tasks: own(this.tasks.values()),
      notes: own(this.notes.values()),
      steps: own(this.steps.values()),
      workflows: own(this.workflows.values()),
      stages: own(this.stages.values()),
      memberships: own(this.memberships.values()),
      timePoints: own(this.timePoints.values()),
      placements: own(this.placements.values()),
      settings: this.settings.get(ownerId) ?? this.defaultSettings(ownerId),
      nextTaskNumber: this.nextTaskNumber.get(ownerId) ?? 1,
    });
  }

  loadOwnerState(ownerId: string, state: Record<string, unknown>): void {
    this.migratedOwners.add(ownerId);
    const replace = <T extends { ownerId: string }>(target: Map<string, T>, value: unknown) => {
      for (const [id, row] of target) if (row.ownerId === ownerId) target.delete(id);
      if (!Array.isArray(value)) return;
      for (const row of value)
        if (row && typeof row === 'object' && (row as { ownerId?: string }).ownerId === ownerId)
          target.set(String((row as { id: string }).id), row as T);
    };
    replace(this.folders, state.folders);
    replace(this.tasks, state.tasks);
    replace(this.notes, state.notes);
    replace(this.steps, state.steps);
    replace(this.workflows, state.workflows);
    replace(this.stages, state.stages);
    replace(this.memberships, state.memberships);
    replace(this.timePoints, state.timePoints);
    replace(this.placements, state.placements);
    if (state.settings && typeof state.settings === 'object')
      this.settings.set(ownerId, state.settings as V2SettingsDto);
    if (typeof state.nextTaskNumber === 'number')
      this.nextTaskNumber.set(
        ownerId,
        Math.max(this.nextTaskNumber.get(ownerId) ?? 1, state.nextTaskNumber),
      );
  }

  getNextTaskNumber(ownerId: string): number {
    return this.nextTaskNumber.get(ownerId) ?? 1;
  }

  setNextTaskNumber(ownerId: string, value: number): void {
    if (Number.isInteger(value) && value > 0) this.nextTaskNumber.set(ownerId, value);
  }

  /**
   * Apply one persisted v2 change snapshot to the projection. Used by the
   * PostgreSQL adapter to catch up from the change feed instead of reloading
   * every owner table after another replica writes.
   */
  applySyncChange(
    ownerId: string,
    entityType: V2SyncChange['entityType'],
    snapshot: unknown,
  ): boolean {
    if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) return false;
    const row = snapshot as Record<string, unknown>;
    if (typeof row['id'] !== 'string' && entityType !== 'settings') return false;
    if (row['ownerId'] !== undefined && row['ownerId'] !== ownerId) return false;
    // v2 mutation snapshots intentionally omit ownerId (the API never exposes
    // it), but the in-memory projection is owner-scoped. Add it before storing.
    const scoped: Record<string, unknown> = { ...row, ownerId };
    switch (entityType) {
      case 'folder':
        this.folders.set(String(scoped['id']), scoped as unknown as FolderRecord);
        return true;
      case 'task':
        this.tasks.set(String(scoped['id']), scoped as unknown as TreeTaskRecord);
        return true;
      case 'note':
        this.notes.set(String(scoped['id']), scoped as unknown as NoteRecord);
        return true;
      case 'taskStep':
        this.steps.set(String(scoped['id']), scoped as unknown as StepRecord);
        return true;
      case 'workflow':
        this.workflows.set(String(scoped['id']), scoped as unknown as WorkflowRecord);
        return true;
      case 'workflowStage':
        this.stages.set(String(scoped['id']), scoped as unknown as StageRecord);
        return true;
      case 'workflowTaskMembership':
        this.memberships.set(String(scoped['id']), scoped as unknown as MembershipRecord);
        return true;
      case 'timePoint':
        this.timePoints.set(String(scoped['id']), scoped as unknown as TimePointRecord);
        return true;
      case 'placement':
        this.placements.set(String(scoped['id']), scoped as unknown as PlacementRecord);
        return true;
      case 'settings':
        this.settings.set(ownerId, scoped as unknown as V2SettingsDto);
        return true;
      default:
        return false;
    }
  }

  changeCount(): number {
    return this.changes.length;
  }
  changesFrom(index: number): V2SyncChange[] {
    return this.changes.slice(index);
  }
  subscribeChanges(listener: (ownerId: string, cursor: string) => void): () => void {
    this.changeListeners.add(listener);
    return () => this.changeListeners.delete(listener);
  }

  /** Clear the local feed buffer after a PostgreSQL transaction is committed. */
  clearChangeBuffer(): void {
    this.changes.splice(0, this.changes.length);
  }

  async withMutation<T>(fn: () => T | Promise<T>): Promise<T> {
    const previous = this.mutationLock;
    let release!: () => void;
    this.mutationLock = new Promise<void>((resolve) => (release = resolve));
    await previous;
    const state = this.cloneState();
    try {
      const result = await fn();
      release();
      return result;
    } catch (error) {
      this.restoreState(state);
      release();
      throw error;
    }
  }

  /**
   * Serialize local mutations without cloning the projection. The PostgreSQL
   * adapter mutates a private draft and only publishes it after COMMIT, so it
   * needs the ordering guarantee but not the in-memory rollback snapshot.
   */
  async withMutationLock<T>(fn: () => T | Promise<T>): Promise<T> {
    const previous = this.mutationLock;
    let release!: () => void;
    this.mutationLock = new Promise<void>((resolve) => (release = resolve));
    await previous;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  /** PostgreSQL serializes one owner's projection, not unrelated accounts. */
  async withOwnerMutationLock<T>(ownerId: string, fn: () => T | Promise<T>): Promise<T> {
    const previous = this.ownerMutationLocks.get(ownerId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => (release = resolve));
    this.ownerMutationLocks.set(ownerId, current);
    await previous;
    try {
      return await fn();
    } finally {
      release();
      if (this.ownerMutationLocks.get(ownerId) === current) this.ownerMutationLocks.delete(ownerId);
    }
  }

  /**
   * Apply a mutation to a draft projection for the PostgreSQL adapter. The
   * caller persists the emitted change delta and publishes it to the shared
   * projection only after the database transaction commits.
   */
  applyMutationForPersistence(ownerId: string, mutation: V2Mutation): unknown {
    this.ensureOwner(ownerId);
    return this.dispatchMutation(ownerId, mutation);
  }

  /** Snapshot a draft before one mutation inside a batch transaction. */
  captureDraft(ownerId: string): {
    state: Record<string, unknown>;
    cursor: string;
    changeCount: number;
  } {
    return {
      state: this.dumpOwnerState(ownerId),
      cursor: this.cursor.toString(),
      changeCount: this.changes.length,
    };
  }

  restoreDraftFromChanges(
    ownerId: string,
    baseState: Record<string, unknown>,
    baseCursor: string,
    baseChangeCount: number,
    published: readonly V2SyncChange[],
  ): void {
    this.loadOwnerState(ownerId, structuredClone(baseState));
    if (typeof baseState['nextTaskNumber'] === 'number')
      this.nextTaskNumber.set(ownerId, baseState['nextTaskNumber']);
    this.cursor = BigInt(baseCursor);
    this.changes.splice(baseChangeCount);
    for (const change of published) {
      if (!this.applySyncChange(ownerId, change.entityType, change.snapshot))
        throw new Error('无法重建已提交的批量变更');
      this.changes.push(change);
      this.cursor = BigInt(change.seq);
    }
  }

  restoreDraft(
    ownerId: string,
    snapshot: { state: Record<string, unknown>; cursor: string; changeCount: number },
  ): void {
    this.loadOwnerState(ownerId, snapshot.state);
    this.cursor = BigInt(snapshot.cursor);
    this.changes.splice(snapshot.changeCount);
  }

  listTreeChildren(ownerId: string, parentFolderId: string | null): TreeItemDto[] {
    this.ensureOwner(ownerId);
    const items: TreeItemDto[] = [];
    const allFolders = this.ownerFolders(ownerId);
    const childFolders = allFolders.filter((folder) => folder.parentFolderId === parentFolderId);
    const aggregates = deriveFolderAggregates(
      childFolders.map((folder) => folder.id),
      allFolders,
      [...this.tasks.values()].filter((task) => task.ownerId === ownerId),
    );
    for (const folder of childFolders) {
      items.push({
        kind: 'FOLDER',
        folder: this.folderDto(folder),
        aggregate: aggregates.get(folder.id)!,
      });
    }
    for (const task of this.tasks.values()) {
      if (task.ownerId !== ownerId || task.deletedAt || task.parentFolderId !== parentFolderId)
        continue;
      items.push({ kind: 'TASK', task: this.taskDto(task) });
    }
    return sortTreeItems(items);
  }

  listFolders(ownerId: string): FolderDto[] {
    return this.ownerFolders(ownerId)
      .sort((left, right) => rankSort(left, right))
      .map((folder) => this.folderDto(folder));
  }

  getFolder(ownerId: string, id: string): FolderDto {
    const folder = this.folder(ownerId, id);
    return this.folderDto(folder);
  }

  getFolderPath(ownerId: string, id: string): Array<Pick<FolderDto, 'id' | 'title'>> {
    this.ensureOwner(ownerId);
    return folderPath(
      id,
      [...this.folders.values()].filter((row) => row.ownerId === ownerId && !row.deletedAt),
    );
  }

  createFolder(
    ownerId: string,
    input: { id?: string; parentFolderId: string | null; title: string },
  ): FolderDto {
    this.ensureOwner(ownerId);
    assertTreeParentIsActiveFolder(input.parentFolderId, this.ownerFolders(ownerId));
    const title = input.title.trim();
    if (!title || title.length > 160) throw new DomainError('VALIDATION_FAILED', '文件夹名称无效');
    const id = this.entityId(input.id);
    if (this.folders.has(id) || this.tasks.has(id))
      throw new DomainError('MUTATION_REJECTED', '目录实体 ID 已存在');
    const rank = this.nextSiblingRank(ownerId, input.parentFolderId, 'FOLDER');
    const now = this.now();
    const folder: FolderRecord = {
      id,
      ownerId,
      parentFolderId: input.parentFolderId,
      title,
      rank,
      version: 1,
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    };
    this.folders.set(id, folder);
    this.record(ownerId, 'folder', id, 1, 'upsert', this.folderDto(folder));
    return this.folderDto(folder);
  }

  updateFolder(
    ownerId: string,
    id: string,
    patch: string | { title?: string },
    baseVersion: number,
  ): FolderDto {
    const folder = this.folder(ownerId, id);
    this.assertVersion(folder.version, baseVersion, this.folderDto(folder));
    const input = typeof patch === 'string' ? { title: patch } : patch;
    if (input.title === undefined) throw new DomainError('VALIDATION_FAILED', '文件夹更新内容无效');
    const normalized = input.title.trim();
    if (!normalized || normalized.length > 160)
      throw new DomainError('VALIDATION_FAILED', '文件夹名称无效');
    folder.title = normalized;
    folder.version += 1;
    folder.updatedAt = this.now();
    this.record(ownerId, 'folder', id, folder.version, 'upsert', this.folderDto(folder));
    return this.folderDto(folder);
  }

  moveTree(
    ownerId: string,
    input: {
      item: { kind: 'FOLDER' | 'TASK'; id: string };
      parentFolderId: string | null;
      before?: { kind: 'FOLDER' | 'TASK'; id: string } | null;
      after?: { kind: 'FOLDER' | 'TASK'; id: string } | null;
      expectedStatus?: TaskStatus;
      baseVersion: number;
    },
  ): TreeItemDto {
    this.ensureOwner(ownerId);
    assertTreeParentIsActiveFolder(input.parentFolderId, this.ownerFolders(ownerId));
    const current =
      input.item.kind === 'FOLDER'
        ? this.folder(ownerId, input.item.id)
        : this.taskRecord(ownerId, input.item.id);
    this.assertVersion(
      current.version,
      input.baseVersion,
      input.item.kind === 'FOLDER'
        ? this.folderDto(current as FolderRecord)
        : this.taskDto(current as TreeTaskRecord),
    );
    if (input.item.kind === 'FOLDER')
      assertFolderMoveAllowed(input.item.id, input.parentFolderId, this.ownerFolders(ownerId));
    const expectedStatus =
      input.item.kind === 'TASK'
        ? (input.expectedStatus ??
          (() => {
            throw new DomainError('VALIDATION_FAILED', '移动任务必须提供当前状态');
          })())
        : undefined;
    if (input.item.kind === 'TASK') {
      const currentStatus = (current as TreeTaskRecord).status;
      if (currentStatus !== expectedStatus)
        throw new DomainError('VERSION_CONFLICT', '任务状态已变化', { server: currentStatus });
    }
    const anchor = input.before ?? input.after ?? null;
    if (anchor) {
      if (anchor.kind !== input.item.kind)
        throw new DomainError('VERSION_CONFLICT', '排序锚点已变化');
      const anchorItem = this.findTreeItem(ownerId, anchor);
      const anchorParent =
        anchor.kind === 'FOLDER'
          ? (anchorItem as FolderRecord).parentFolderId
          : (anchorItem as TreeTaskRecord).parentFolderId;
      const anchorStatus =
        anchor.kind === 'TASK' ? (anchorItem as TreeTaskRecord).status : undefined;
      if (
        anchorParent !== input.parentFolderId ||
        anchorStatus !== expectedStatus ||
        anchor.id === input.item.id
      )
        throw new DomainError('VERSION_CONFLICT', '排序锚点已变化');
    }
    const siblings = this.listTreeChildren(ownerId, input.parentFolderId)
      .filter((item) => item.kind === input.item.kind)
      .filter((item) =>
        input.item.kind === 'TASK'
          ? item.kind === 'TASK' && item.task.status === expectedStatus
          : item.kind === 'FOLDER',
      )
      .filter(
        (item) =>
          !(
            item.kind === input.item.kind &&
            (item.kind === 'FOLDER' ? item.folder.id : item.task.id) === input.item.id
          ),
      );
    const plan = planSiblingRankMove(
      [
        ...siblings.map((item) => ({
          id: item.kind === 'FOLDER' ? item.folder.id : item.task.id,
          rank: item.kind === 'FOLDER' ? item.folder.rank : item.task.rank,
        })),
        { id: current.id, rank: current.rank },
      ],
      current.id,
      input.before?.id,
      input.after?.id,
    );
    current.parentFolderId = input.parentFolderId;
    const now = this.now();
    for (const [changedId, rank] of plan) {
      const sibling = siblings.find((item) =>
        item.kind === 'FOLDER' ? item.folder.id === changedId : item.task.id === changedId,
      );
      const kind = changedId === current.id ? input.item.kind : sibling?.kind;
      const changed =
        changedId === current.id
          ? current
          : kind === 'FOLDER'
            ? this.folder(ownerId, changedId)
            : this.taskRecord(ownerId, changedId);
      changed.rank = rank;
      changed.version += 1;
      changed.updatedAt = now;
      if (kind === 'FOLDER')
        this.record(
          ownerId,
          'folder',
          changed.id,
          changed.version,
          'upsert',
          this.folderDto(changed as FolderRecord),
        );
      else
        this.record(
          ownerId,
          'task',
          changed.id,
          changed.version,
          'upsert',
          this.taskDto(changed as TreeTaskRecord),
        );
    }
    if (input.item.kind === 'FOLDER') {
      const folder = current as FolderRecord;
      return {
        kind: 'FOLDER',
        folder: this.folderDto(folder),
        aggregate: this.aggregate(ownerId, folder.id),
      };
    }
    return { kind: 'TASK', task: this.taskDto(current as TreeTaskRecord) };
  }

  previewDelete(ownerId: string, id: string): DeletePreviewDto {
    this.ensureOwner(ownerId);
    const root = this.folder(ownerId, id);
    const folders = this.subtreeFolders(ownerId, id);
    const ids = new Set(folders.map((row) => row.id));
    const tasks = [...this.tasks.values()].filter(
      (row) =>
        row.ownerId === ownerId &&
        !row.deletedAt &&
        row.parentFolderId &&
        ids.has(row.parentFolderId),
    );
    const taskIds = new Set(tasks.map((row) => row.id));
    const notes = [...this.notes.values()].filter(
      (row) => row.ownerId === ownerId && !row.deletedAt && taskIds.has(row.taskId),
    );
    const steps = [...this.steps.values()].filter(
      (row) => row.ownerId === ownerId && !row.deletedAt && taskIds.has(row.taskId),
    );
    const placements = [...this.placements.values()].filter(
      (row) => row.ownerId === ownerId && !row.deletedAt && taskIds.has(row.taskId),
    );
    const memberships = [...this.memberships.values()].filter(
      (row) => row.ownerId === ownerId && !row.deletedAt && taskIds.has(row.taskId),
    );
    const fingerprint = this.subtreeFingerprint(
      folders,
      tasks,
      notes,
      steps,
      placements,
      memberships,
    );
    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    const token = this.generateDeleteToken(ownerId, id, fingerprint, Date.parse(expiresAt));
    return {
      rootFolderId: id,
      title: root.title,
      folderCount: folders.length,
      taskCount: tasks.length,
      noteCount: notes.length,
      stepCount: steps.length,
      placementCount: placements.length,
      workflowMembershipCount: memberships.length,
      subtreeFingerprint: fingerprint,
      expiresAt,
      confirmationToken: token,
    };
  }

  deleteTree(
    ownerId: string,
    id: string,
    confirmationToken: string,
  ): { folderCount: number; taskCount: number } {
    this.ensureOwner(ownerId);
    const token = this.verifyDeleteToken(confirmationToken, ownerId, id);
    if (!token) throw new DomainError('DELETE_CONFIRMATION_REQUIRED', '删除确认令牌无效或已过期');
    const folders = this.subtreeFolders(ownerId, id);
    const folderIds = new Set(folders.map((row) => row.id));
    const tasks = [...this.tasks.values()].filter(
      (row) =>
        row.ownerId === ownerId &&
        !row.deletedAt &&
        row.parentFolderId &&
        folderIds.has(row.parentFolderId),
    );
    const taskIds = new Set(tasks.map((row) => row.id));
    const notes = [...this.notes.values()].filter(
      (row) => row.ownerId === ownerId && !row.deletedAt && taskIds.has(row.taskId),
    );
    const steps = [...this.steps.values()].filter(
      (row) => row.ownerId === ownerId && !row.deletedAt && taskIds.has(row.taskId),
    );
    const placements = [...this.placements.values()].filter(
      (row) => row.ownerId === ownerId && !row.deletedAt && taskIds.has(row.taskId),
    );
    const memberships = [...this.memberships.values()].filter(
      (row) => row.ownerId === ownerId && !row.deletedAt && taskIds.has(row.taskId),
    );
    const current = this.subtreeFingerprint(folders, tasks, notes, steps, placements, memberships);
    if (current !== token.fingerprint)
      throw new DomainError('SUBTREE_CHANGED', '预览后的目录内容已变化');
    const now = this.now();
    for (const membership of memberships)
      this.tombstone(ownerId, 'workflowTaskMembership', membership, now);
    for (const placement of placements) this.tombstone(ownerId, 'placement', placement, now);
    for (const step of steps) this.tombstone(ownerId, 'taskStep', step, now);
    for (const note of notes) this.tombstone(ownerId, 'note', note, now);
    for (const task of tasks) this.tombstone(ownerId, 'task', task, now);
    for (const folder of folders.sort(
      (a, b) => this.depth(ownerId, b.id) - this.depth(ownerId, a.id),
    ))
      this.tombstone(ownerId, 'folder', folder, now);
    return { folderCount: folders.length, taskCount: tasks.length };
  }

  createTask(
    ownerId: string,
    input: { id?: string; parentFolderId: string | null; title: string; noteId?: string },
  ): { task: TreeTaskDto; note: NoteDto } {
    this.ensureOwner(ownerId);
    assertTreeParentIsActiveFolder(input.parentFolderId, this.ownerFolders(ownerId));
    const title = input.title.trim();
    if (!title || title.length > 500) throw new DomainError('VALIDATION_FAILED', '任务标题无效');
    const id = this.entityId(input.id);
    if (this.tasks.has(id) || this.folders.has(id))
      throw new DomainError('MUTATION_REJECTED', '任务 ID 已存在');
    const number = this.nextTaskNumber.get(ownerId) ?? 1;
    this.nextTaskNumber.set(ownerId, number + 1);
    const now = this.now();
    const task: TreeTaskRecord = {
      id,
      ownerId,
      referenceId: `TASK-${number}`,
      parentFolderId: input.parentFolderId,
      title,
      status: 'TODO',
      rank: this.nextSiblingRank(ownerId, input.parentFolderId, 'TASK'),
      version: 1,
      completedAt: null,
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    };
    const note: NoteRecord = {
      id: this.entityId(input.noteId),
      ownerId,
      taskId: id,
      contentMarkdown: '',
      version: 1,
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    };
    if (this.notes.has(note.id)) throw new DomainError('MUTATION_REJECTED', '备注 ID 已存在');
    this.tasks.set(id, task);
    this.notes.set(note.id, note);
    this.record(ownerId, 'task', id, task.version, 'upsert', this.taskDto(task));
    this.record(ownerId, 'note', note.id, note.version, 'upsert', this.noteDto(note));
    return { task: this.taskDto(task), note: this.noteDto(note) };
  }

  listTasks(ownerId: string, query = ''): TreeTaskDto[] {
    this.ensureOwner(ownerId);
    const needle = query.trim().toLocaleLowerCase();
    const notesByTask = new Map<string, NoteRecord>();
    if (needle)
      for (const note of this.notes.values())
        if (note.ownerId === ownerId && !note.deletedAt && !notesByTask.has(note.taskId))
          notesByTask.set(note.taskId, note);
    return [...this.tasks.values()]
      .filter((row) => row.ownerId === ownerId && !row.deletedAt)
      .filter((row) => {
        if (!needle) return true;
        const note = notesByTask.get(row.id);
        return [row.title, row.referenceId, note?.contentMarkdown ?? ''].some((value) =>
          value.toLocaleLowerCase().includes(needle),
        );
      })
      .sort((a, b) =>
        BigInt(a.rank) < BigInt(b.rank)
          ? -1
          : BigInt(a.rank) > BigInt(b.rank)
            ? 1
            : a.id.localeCompare(b.id),
      )
      .map((row) => this.taskDto(row));
  }

  getTask(ownerId: string, id: string): TreeTaskDto {
    const task = this.taskRecord(ownerId, id);
    return this.taskDto(task);
  }

  updateTask(
    ownerId: string,
    id: string,
    patch: { title?: string; status?: TaskStatus },
    baseVersion: number,
  ): TreeTaskDto {
    const task = this.taskRecord(ownerId, id);
    this.assertVersion(task.version, baseVersion, this.taskDto(task));
    if (patch.title !== undefined) {
      const title = patch.title.trim();
      if (!title || title.length > 500) throw new DomainError('VALIDATION_FAILED', '任务标题无效');
      task.title = title;
    }
    if (patch.status !== undefined) {
      const next = transitionTask(
        task.status,
        patch.status,
        new Date(this.now()),
        task.completedAt,
      );
      task.status = next.status;
      task.completedAt = next.completedAt?.toISOString() ?? null;
    }
    task.version += 1;
    task.updatedAt = this.now();
    this.record(ownerId, 'task', id, task.version, 'upsert', this.taskDto(task));
    return this.taskDto(task);
  }

  updateNote(
    ownerId: string,
    taskId: string,
    contentMarkdown: string,
    baseVersion: number,
  ): NoteDto {
    this.taskRecord(ownerId, taskId);
    const note = this.noteForTask(ownerId, taskId);
    this.assertVersion(note.version, baseVersion, this.noteDto(note));
    if (contentMarkdown.length > 1024 * 1024)
      throw new DomainError('VALIDATION_FAILED', '备注超过 1 MiB');
    note.contentMarkdown = contentMarkdown;
    note.version += 1;
    note.updatedAt = this.now();
    this.record(ownerId, 'note', note.id, note.version, 'upsert', this.noteDto(note));
    return this.noteDto(note);
  }

  deleteTask(ownerId: string, id: string, baseVersion: number): TreeTaskDto {
    const task = this.taskRecord(ownerId, id);
    this.assertVersion(task.version, baseVersion, this.taskDto(task));
    const now = this.now();
    for (const membership of this.memberships.values()) {
      if (membership.ownerId === ownerId && membership.taskId === id && !membership.deletedAt)
        this.tombstone(ownerId, 'workflowTaskMembership', membership, now);
    }
    for (const placement of this.placements.values()) {
      if (placement.ownerId === ownerId && placement.taskId === id && !placement.deletedAt)
        this.tombstone(ownerId, 'placement', placement, now);
    }
    for (const step of this.steps.values()) {
      if (step.ownerId === ownerId && step.taskId === id && !step.deletedAt)
        this.tombstone(ownerId, 'taskStep', step, now);
    }
    for (const note of this.notes.values()) {
      if (note.ownerId === ownerId && note.taskId === id && !note.deletedAt)
        this.tombstone(ownerId, 'note', note, now);
    }
    this.tombstone(ownerId, 'task', task, now);
    return this.taskDto(task);
  }

  duplicateTask(
    ownerId: string,
    id: string,
    requestedIds: { taskId?: string; noteId?: string; stepIds?: string[] } = {},
  ): { task: TreeTaskDto; note: NoteDto; steps: TaskStepDto[] } {
    const source = this.taskRecord(ownerId, id);
    const sourceNote = this.noteForTask(ownerId, id);
    const created = this.createTask(ownerId, {
      id: requestedIds.taskId,
      parentFolderId: source.parentFolderId,
      title: source.title,
      noteId: requestedIds.noteId,
    });
    const task = this.tasks.get(created.task.id)!;
    task.rank = this.nextSiblingRank(ownerId, source.parentFolderId, 'TASK');
    const note = this.notes.get(created.note.id)!;
    note.contentMarkdown = sourceNote.contentMarkdown;
    note.version += 1;
    note.updatedAt = this.now();
    this.record(ownerId, 'note', note.id, note.version, 'upsert', this.noteDto(note));
    const copiedSteps: TaskStepDto[] = [];
    for (const [index, step] of this.stepsForTask(ownerId, id).entries()) {
      const copy: StepRecord = {
        ...step,
        id: requestedIds.stepIds?.[index] ?? uuidv7(),
        taskId: task.id,
        status: 'TODO',
        completedAt: null,
        version: 1,
        createdAt: this.now(),
        updatedAt: this.now(),
        deletedAt: null,
      };
      this.steps.set(copy.id, copy);
      copiedSteps.push(this.stepDto(copy));
      this.record(ownerId, 'taskStep', copy.id, 1, 'upsert', this.stepDto(copy));
    }
    return { task: this.taskDto(task), note: this.noteDto(note), steps: copiedSteps };
  }

  getTaskDetails(ownerId: string, id: string): TaskDetailV2Dto {
    const task = this.taskRecord(ownerId, id);
    const memberships = [...this.memberships.values()].filter(
      (membership) =>
        membership.ownerId === ownerId && membership.taskId === id && !membership.deletedAt,
    );
    return {
      task: this.taskDto(task),
      note: this.noteDto(this.noteForTask(ownerId, id)),
      steps: this.stepsForTask(ownerId, id).map((row) => this.stepDto(row)),
      placements: [...this.placements.values()]
        .filter((row) => row.ownerId === ownerId && row.taskId === id && !row.deletedAt)
        .map((row) => ({
          ...this.placementDto(row),
          timePoint: this.timePointDto(this.timePoint(ownerId, row.timePointId)),
        })),
      workflowMemberships: memberships.map((membership) => {
        const workflow = this.workflow(ownerId, membership.workflowId);
        const stage = this.stage(ownerId, membership.stageId);
        return {
          ...this.membershipDto(membership),
          workflow: { id: workflow.id, name: workflow.name },
          stage: { id: stage.id, name: stage.name },
        };
      }),
      folderPath: folderPath(task.parentFolderId, this.ownerFolders(ownerId)).map((row) => ({
        id: row.id,
        title: row.title,
      })),
    };
  }

  createStep(
    ownerId: string,
    taskId: string,
    input: { id?: string; title: string; noteMarkdown: string },
  ): TaskStepDto {
    this.taskRecord(ownerId, taskId);
    const title = input.title.trim();
    if (!title || title.length > 500) throw new DomainError('VALIDATION_FAILED', '步骤标题无效');
    if (input.noteMarkdown.length > 1024 * 1024)
      throw new DomainError('VALIDATION_FAILED', '步骤备注过大');
    const id = this.entityId(input.id);
    if (this.steps.has(id)) throw new DomainError('MUTATION_REJECTED', '步骤 ID 已存在');
    const now = this.now();
    const step: StepRecord = {
      id,
      ownerId,
      taskId,
      title,
      noteMarkdown: input.noteMarkdown,
      status: 'TODO',
      rank: this.nextStepRank(ownerId, taskId),
      completedAt: null,
      version: 1,
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    };
    this.steps.set(id, step);
    this.record(ownerId, 'taskStep', id, 1, 'upsert', this.stepDto(step));
    return this.stepDto(step);
  }

  updateStep(
    ownerId: string,
    id: string,
    patch: { title?: string; noteMarkdown?: string; status?: TaskStatus },
    baseVersion: number,
  ): TaskStepDto {
    const step = this.step(ownerId, id);
    this.assertVersion(step.version, baseVersion, this.stepDto(step));
    if (patch.title !== undefined) {
      const title = patch.title.trim();
      if (!title || title.length > 500) throw new DomainError('VALIDATION_FAILED', '步骤标题无效');
      step.title = title;
    }
    if (patch.noteMarkdown !== undefined) {
      if (patch.noteMarkdown.length > 1024 * 1024)
        throw new DomainError('VALIDATION_FAILED', '步骤备注过大');
      step.noteMarkdown = patch.noteMarkdown;
    }
    if (patch.status !== undefined) {
      const next = stepTransition(
        step.status,
        patch.status,
        new Date(this.now()),
        step.completedAt,
      );
      step.status = next.status;
      step.completedAt = next.completedAt?.toISOString() ?? null;
    }
    step.version += 1;
    step.updatedAt = this.now();
    this.record(ownerId, 'taskStep', id, step.version, 'upsert', this.stepDto(step));
    return this.stepDto(step);
  }

  moveStep(
    ownerId: string,
    id: string,
    beforeId: string | null | undefined,
    afterId: string | null | undefined,
    baseVersion: number,
  ): TaskStepDto {
    const step = this.step(ownerId, id);
    this.assertVersion(step.version, baseVersion, this.stepDto(step));
    const siblings = this.stepsForTask(ownerId, step.taskId).filter((row) => row.id !== id);
    if (beforeId && !siblings.some((row) => row.id === beforeId))
      throw new DomainError('VERSION_CONFLICT', '步骤锚点已变化');
    if (afterId && !siblings.some((row) => row.id === afterId))
      throw new DomainError('VERSION_CONFLICT', '步骤锚点已变化');
    const plan = planSiblingRankMove([...siblings, step], id, beforeId, afterId);
    const now = this.now();
    for (const [changedId, rank] of plan) {
      const changed = changedId === id ? step : siblings.find((row) => row.id === changedId)!;
      changed.rank = rank;
      changed.version += 1;
      changed.updatedAt = now;
      this.record(
        ownerId,
        'taskStep',
        changed.id,
        changed.version,
        'upsert',
        this.stepDto(changed),
      );
    }
    return this.stepDto(step);
  }

  deleteStep(ownerId: string, id: string, baseVersion: number): TaskStepDto {
    const step = this.step(ownerId, id);
    this.assertVersion(step.version, baseVersion, this.stepDto(step));
    step.deletedAt = this.now();
    step.version += 1;
    step.updatedAt = this.now();
    this.record(ownerId, 'taskStep', id, step.version, 'delete', this.stepDto(step));
    return this.stepDto(step);
  }

  createDate(ownerId: string, localDate: string, id?: string): TimePointDto {
    validateLocalDate(localDate);
    this.ensureOwner(ownerId);
    const existing = [...this.timePoints.values()].find(
      (point) =>
        point.ownerId === ownerId &&
        point.type === 'DATE' &&
        point.localDate === localDate &&
        !point.deletedAt,
    );
    if (existing) return this.timePointDto(existing);
    return this.createTimePoint(ownerId, { type: 'DATE', localDate, id });
  }

  createEvent(ownerId: string, title: string, id?: string): TimePointDto {
    return this.createTimePoint(ownerId, { type: 'EVENT', title, id });
  }

  listTimePoints(ownerId: string, type?: TimePointType): TimePointDto[] {
    this.ensureOwner(ownerId);
    return [...this.timePoints.values()]
      .filter(
        (point) => point.ownerId === ownerId && !point.deletedAt && (!type || point.type === type),
      )
      .sort((left, right) =>
        left.type === 'DATE' && right.type === 'DATE'
          ? (left.localDate ?? '').localeCompare(right.localDate ?? '')
          : rankSort(left, right),
      )
      .map((point) => this.timePointDto(point));
  }

  reorderTimePoints(ownerId: string, ids: string[]): TimePointDto[] {
    this.ensureOwner(ownerId);
    if (new Set(ids).size !== ids.length)
      throw new DomainError('VALIDATION_FAILED', '时间点排序列表不能有重复项');
    const points = ids.map((id) => this.timePoint(ownerId, id));
    if (points.some((point) => point.type !== 'EVENT'))
      throw new DomainError('VALIDATION_FAILED', '只能排序事件');
    const expected = [...this.timePoints.values()].filter(
      (point) => point.ownerId === ownerId && point.type === 'EVENT' && !point.deletedAt,
    );
    if (expected.length !== ids.length || expected.some((point) => !ids.includes(point.id)))
      throw new DomainError('VALIDATION_FAILED', '时间点排序列表必须包含整个活动列表');
    for (const [index, id] of ids.entries()) {
      const point = this.timePoint(ownerId, id);
      point.rank = ((index + 1) * 1024).toString();
      point.version += 1;
      point.updatedAt = this.now();
      this.record(ownerId, 'timePoint', id, point.version, 'upsert', this.timePointDto(point));
    }
    return this.listTimePoints(ownerId, 'EVENT');
  }

  getTimePoint(ownerId: string, id: string): TimePointDto {
    const point = this.timePoints.get(id);
    if (!point || point.ownerId !== ownerId || point.deletedAt)
      throw new DomainError('ENTITY_NOT_FOUND', '时间点不存在');
    return this.timePointDto(point);
  }

  updateTimePoint(ownerId: string, id: string, title: string, baseVersion: number): TimePointDto {
    const point = this.timePoint(ownerId, id);
    if (point.type !== 'EVENT') throw new DomainError('VALIDATION_FAILED', '日期不可改名');
    this.assertVersion(point.version, baseVersion, this.timePointDto(point));
    const normalized = title.trim();
    if (!normalized || normalized.length > 200)
      throw new DomainError('VALIDATION_FAILED', '时间点名称无效');
    point.title = normalized;
    point.version += 1;
    point.updatedAt = this.now();
    this.record(ownerId, 'timePoint', id, point.version, 'upsert', this.timePointDto(point));
    return this.timePointDto(point);
  }

  reachTimePoint(ownerId: string, id: string, baseVersion: number): TimePointDto {
    const point = this.timePoint(ownerId, id);
    if (point.type !== 'EVENT') throw new DomainError('VALIDATION_FAILED', '日期没有到达状态');
    this.assertVersion(point.version, baseVersion, this.timePointDto(point));
    point.reachedAt ??= this.now();
    point.version += 1;
    point.updatedAt = this.now();
    this.record(ownerId, 'timePoint', id, point.version, 'upsert', this.timePointDto(point));
    return this.timePointDto(point);
  }

  unreachTimePoint(ownerId: string, id: string, baseVersion: number): TimePointDto {
    const point = this.timePoint(ownerId, id);
    if (point.type !== 'EVENT') throw new DomainError('VALIDATION_FAILED', '日期没有到达状态');
    this.assertVersion(point.version, baseVersion, this.timePointDto(point));
    point.reachedAt = null;
    point.version += 1;
    point.updatedAt = this.now();
    this.record(ownerId, 'timePoint', id, point.version, 'upsert', this.timePointDto(point));
    return this.timePointDto(point);
  }

  /** Deleting an event keeps the task entities and only removes their placements here. */
  deleteTimePoint(ownerId: string, id: string, baseVersion: number): TimePointDto {
    const point = this.timePoint(ownerId, id);
    if (point.type !== 'EVENT') throw new DomainError('VALIDATION_FAILED', '日期不能删除');
    this.assertVersion(point.version, baseVersion, this.timePointDto(point));
    const now = this.now();
    for (const placement of this.placements.values()) {
      if (placement.ownerId === ownerId && placement.timePointId === id && !placement.deletedAt)
        this.tombstone(ownerId, 'placement', placement, now);
    }
    this.tombstone(ownerId, 'timePoint', point, now);
    return this.timePointDto(point);
  }

  addPlacement(
    ownerId: string,
    taskId: string,
    timePointId: string,
    id?: string,
  ): { placement: PlacementDto; existed: boolean } {
    // Both records must exist even though only their ids feed the placement.
    this.taskRecord(ownerId, taskId);
    this.timePoint(ownerId, timePointId);
    const existing = [...this.placements.values()].find(
      (placement) =>
        placement.ownerId === ownerId &&
        placement.taskId === taskId &&
        placement.timePointId === timePointId &&
        !placement.deletedAt,
    );
    if (existing) return { placement: this.placementDto(existing), existed: true };
    const placementId = this.entityId(id);
    if (this.placements.has(placementId))
      throw new DomainError('MUTATION_REJECTED', '安排 ID 已存在');
    const siblings = [...this.placements.values()].filter(
      (placement) =>
        placement.ownerId === ownerId &&
        placement.timePointId === timePointId &&
        !placement.deletedAt,
    );
    const now = this.now();
    const placement: PlacementRecord = {
      id: placementId,
      ownerId,
      taskId,
      timePointId,
      rank: (
        (siblings.length
          ? siblings
              .map((row) => BigInt(row.rank))
              .reduce((max, value) => (value > max ? value : max), 0n)
          : 0n) + 1024n
      ).toString(),
      version: 1,
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    };
    this.placements.set(placementId, placement);
    this.record(ownerId, 'placement', placementId, 1, 'upsert', this.placementDto(placement));
    return { placement: this.placementDto(placement), existed: false };
  }

  listPlacements(
    ownerId: string,
    timePointId: string,
  ): Array<PlacementDto & { task: TreeTaskDto }> {
    this.timePoint(ownerId, timePointId);
    return [...this.placements.values()]
      .filter(
        (placement) =>
          placement.ownerId === ownerId &&
          placement.timePointId === timePointId &&
          !placement.deletedAt,
      )
      .sort(rankSort)
      .flatMap((placement) => {
        const task = this.tasks.get(placement.taskId);
        return task && task.ownerId === ownerId && !task.deletedAt
          ? [{ ...this.placementDto(placement), task: this.taskDto(task) }]
          : [];
      });
  }

  removePlacement(ownerId: string, id: string, baseVersion: number): PlacementDto {
    const placement = this.placement(ownerId, id);
    this.assertVersion(placement.version, baseVersion, this.placementDto(placement));
    placement.deletedAt = this.now();
    placement.version += 1;
    placement.updatedAt = this.now();
    this.record(ownerId, 'placement', id, placement.version, 'delete', { ...placement });
    return this.placementDto(placement);
  }

  movePlacement(
    ownerId: string,
    id: string,
    targetTimePointId: string,
    baseVersion: number,
    targetPlacementId?: string,
  ): { placement: PlacementDto; sourcePlacementId: string; existed: boolean } {
    const source = this.placement(ownerId, id);
    this.assertVersion(source.version, baseVersion, this.placementDto(source));
    this.timePoint(ownerId, targetTimePointId);
    if (source.timePointId === targetTimePointId)
      throw new DomainError('VALIDATION_FAILED', '安排已经位于目标时间点');
    const existing = [...this.placements.values()].find(
      (placement) =>
        placement.ownerId === ownerId &&
        placement.taskId === source.taskId &&
        placement.timePointId === targetTimePointId &&
        !placement.deletedAt,
    );
    if (existing) {
      source.deletedAt = this.now();
      source.version += 1;
      source.updatedAt = this.now();
      this.record(ownerId, 'placement', source.id, source.version, 'delete', { ...source });
      return {
        placement: this.placementDto(existing),
        sourcePlacementId: source.id,
        existed: true,
      };
    }
    const result = this.addPlacement(ownerId, source.taskId, targetTimePointId, targetPlacementId);
    source.deletedAt = this.now();
    source.version += 1;
    source.updatedAt = this.now();
    this.record(ownerId, 'placement', source.id, source.version, 'delete', { ...source });
    return { placement: result.placement, sourcePlacementId: source.id, existed: false };
  }

  copyPlacement(
    ownerId: string,
    id: string,
    targetTimePointId: string,
    targetPlacementId?: string,
  ): { placement: PlacementDto; existed: boolean } {
    const source = this.placement(ownerId, id);
    return this.addPlacement(ownerId, source.taskId, targetTimePointId, targetPlacementId);
  }

  reorderPlacements(ownerId: string, timePointId: string, ids: string[]): PlacementDto[] {
    this.timePoint(ownerId, timePointId);
    if (new Set(ids).size !== ids.length)
      throw new DomainError('VALIDATION_FAILED', '安排排序列表不能有重复项');
    const expected = [...this.placements.values()].filter(
      (row) => row.ownerId === ownerId && row.timePointId === timePointId && !row.deletedAt,
    );
    if (expected.length !== ids.length || expected.some((row) => !ids.includes(row.id)))
      throw new DomainError('VALIDATION_FAILED', '安排排序列表必须包含整个时间点列表');
    for (const [index, id] of ids.entries()) {
      const placement = this.placement(ownerId, id);
      placement.rank = ((index + 1) * 1024).toString();
      placement.version += 1;
      placement.updatedAt = this.now();
      this.record(
        ownerId,
        'placement',
        id,
        placement.version,
        'upsert',
        this.placementDto(placement),
      );
    }
    return expected.sort(rankSort).map((row) => this.placementDto(row));
  }

  rollover(
    ownerId: string,
    sourceDate: string,
  ): { createdIds: string[]; skippedTaskIds: string[]; targetDate: string } {
    validateLocalDate(sourceDate);
    this.ensureOwner(ownerId);
    const targetDate = nextLocalDate(sourceDate);
    const source = this.createDate(ownerId, sourceDate);
    const target = this.createDate(ownerId, targetDate);
    const createdIds: string[] = [];
    const skippedTaskIds: string[] = [];
    const sourcePlacements = [...this.placements.values()]
      .filter((row) => row.ownerId === ownerId && row.timePointId === source.id && !row.deletedAt)
      .sort(rankSort);
    for (const placement of sourcePlacements) {
      const task = this.tasks.get(placement.taskId);
      if (!task || task.deletedAt || task.status === 'DONE') {
        skippedTaskIds.push(placement.taskId);
        continue;
      }
      const added = this.addPlacement(ownerId, placement.taskId, target.id);
      if (added.existed) skippedTaskIds.push(placement.taskId);
      else createdIds.push(added.placement.id);
    }
    return { createdIds, skippedTaskIds, targetDate };
  }

  undoRollover(
    ownerId: string,
    placementIds: string[],
  ): { removedIds: string[]; skippedIds: string[] } {
    this.ensureOwner(ownerId);
    const removedIds: string[] = [];
    const skippedIds: string[] = [];
    for (const placementId of placementIds) {
      const placement = this.placements.get(placementId);
      if (!placement || placement.ownerId !== ownerId || placement.deletedAt) {
        skippedIds.push(placementId);
        continue;
      }
      this.removePlacement(ownerId, placementId, placement.version);
      removedIds.push(placementId);
    }
    return { removedIds, skippedIds };
  }

  listWorkflows(ownerId: string): WorkflowDto[] {
    this.ensureOwner(ownerId);
    return [...this.workflows.values()]
      .filter((row) => row.ownerId === ownerId && !row.deletedAt)
      .sort(rankSort)
      .map((row) => this.workflowDtoWithChildren(ownerId, row));
  }

  getWorkflow(ownerId: string, id: string): WorkflowDto {
    return this.workflowDtoWithChildren(ownerId, this.workflow(ownerId, id));
  }

  createWorkflow(
    ownerId: string,
    input: { id?: string; name: string; defaultStageId?: string },
  ): WorkflowDto {
    this.ensureOwner(ownerId);
    const name = input.name.trim();
    if (!name || name.length > 200) throw new DomainError('VALIDATION_FAILED', '流程名称无效');
    const id = this.entityId(input.id);
    if (this.workflows.has(id)) throw new DomainError('MUTATION_REJECTED', '流程 ID 已存在');
    const now = this.now();
    const workflow: WorkflowRecord = {
      id,
      ownerId,
      name,
      rank: this.nextWorkflowRank(ownerId),
      version: 1,
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    };
    this.workflows.set(id, workflow);
    this.record(ownerId, 'workflow', id, 1, 'upsert', this.workflowDto(workflow));
    this.createStage(ownerId, id, { id: input.defaultStageId, name: '阶段 1' });
    return this.workflowDtoWithChildren(ownerId, workflow);
  }

  updateWorkflow(ownerId: string, id: string, name: string, baseVersion: number): WorkflowDto {
    const workflow = this.workflow(ownerId, id);
    this.assertVersion(workflow.version, baseVersion, this.workflowDto(workflow));
    const normalized = name.trim();
    if (!normalized || normalized.length > 200)
      throw new DomainError('VALIDATION_FAILED', '流程名称无效');
    workflow.name = normalized;
    workflow.version += 1;
    workflow.updatedAt = this.now();
    this.record(ownerId, 'workflow', id, workflow.version, 'upsert', this.workflowDto(workflow));
    return this.workflowDtoWithChildren(ownerId, workflow);
  }

  deleteWorkflow(ownerId: string, id: string, baseVersion: number): WorkflowDto {
    const workflow = this.workflow(ownerId, id);
    this.assertVersion(workflow.version, baseVersion, this.workflowDto(workflow));
    const now = this.now();
    for (const stage of this.stages.values())
      if (stage.workflowId === id && !stage.deletedAt)
        this.tombstone(ownerId, 'workflowStage', stage, now);
    for (const membership of this.memberships.values())
      if (membership.workflowId === id && !membership.deletedAt)
        this.tombstone(ownerId, 'workflowTaskMembership', membership, now);
    this.tombstone(ownerId, 'workflow', workflow, now);
    return this.workflowDto(workflow);
  }

  createStage(
    ownerId: string,
    workflowId: string,
    input: { id?: string; name: string },
  ): WorkflowStageDto {
    this.workflow(ownerId, workflowId);
    const name = input.name.trim();
    if (!name || name.length > 200) throw new DomainError('VALIDATION_FAILED', '阶段名称无效');
    const id = this.entityId(input.id);
    if (this.stages.has(id)) throw new DomainError('MUTATION_REJECTED', '阶段 ID 已存在');
    const now = this.now();
    const stage: StageRecord = {
      id,
      ownerId,
      workflowId,
      name,
      rank: this.nextStageRank(ownerId, workflowId),
      version: 1,
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    };
    this.stages.set(id, stage);
    this.record(ownerId, 'workflowStage', id, 1, 'upsert', this.stageDto(stage));
    return this.stageDto(stage);
  }

  updateStage(ownerId: string, id: string, name: string, baseVersion: number): WorkflowStageDto {
    const stage = this.stage(ownerId, id);
    this.assertVersion(stage.version, baseVersion, this.stageDto(stage));
    const normalized = name.trim();
    if (!normalized || normalized.length > 200)
      throw new DomainError('VALIDATION_FAILED', '阶段名称无效');
    stage.name = normalized;
    stage.version += 1;
    stage.updatedAt = this.now();
    this.record(ownerId, 'workflowStage', id, stage.version, 'upsert', this.stageDto(stage));
    return this.stageDto(stage);
  }

  moveStage(
    ownerId: string,
    id: string,
    beforeId: string | null | undefined,
    afterId: string | null | undefined,
    baseVersion: number,
  ): WorkflowStageDto {
    const stage = this.stage(ownerId, id);
    this.assertVersion(stage.version, baseVersion, this.stageDto(stage));
    const siblings = [...this.stages.values()].filter(
      (row) =>
        row.ownerId === ownerId &&
        row.workflowId === stage.workflowId &&
        !row.deletedAt &&
        row.id !== id,
    );
    if (beforeId && !siblings.some((row) => row.id === beforeId))
      throw new DomainError('VERSION_CONFLICT', '阶段锚点已变化');
    if (afterId && !siblings.some((row) => row.id === afterId))
      throw new DomainError('VERSION_CONFLICT', '阶段锚点已变化');
    const ordered = siblings.sort(rankSort);
    const plan = planSiblingRankMove([...ordered, stage], id, beforeId, afterId);
    const now = this.now();
    for (const [changedId, rank] of plan) {
      const changed = changedId === id ? stage : ordered.find((row) => row.id === changedId)!;
      changed.rank = rank;
      changed.version += 1;
      changed.updatedAt = now;
      this.record(
        ownerId,
        'workflowStage',
        changed.id,
        changed.version,
        'upsert',
        this.stageDto(changed),
      );
    }
    return this.stageDto(stage);
  }

  deleteStage(ownerId: string, id: string, baseVersion: number): WorkflowStageDto {
    const stage = this.stage(ownerId, id);
    this.assertVersion(stage.version, baseVersion, this.stageDto(stage));
    const activeStageCount = [...this.stages.values()].filter(
      (candidate) =>
        candidate.ownerId === ownerId &&
        candidate.workflowId === stage.workflowId &&
        !candidate.deletedAt,
    ).length;
    if (activeStageCount <= 1)
      throw new DomainError('VALIDATION_FAILED', '流程至少需要保留一个阶段');
    const now = this.now();
    for (const membership of this.memberships.values())
      if (membership.stageId === id && !membership.deletedAt)
        this.tombstone(ownerId, 'workflowTaskMembership', membership, now);
    this.tombstone(ownerId, 'workflowStage', stage, now);
    return this.stageDto(stage);
  }

  addWorkflowTask(
    ownerId: string,
    workflowId: string,
    stageId: string,
    taskId: string,
    id?: string,
  ): WorkflowTaskMembershipDto {
    const workflow = this.workflow(ownerId, workflowId);
    const stage = this.stage(ownerId, stageId);
    this.taskRecord(ownerId, taskId);
    if (stage.workflowId !== workflow.id)
      throw new DomainError('STAGE_WORKFLOW_MISMATCH', '阶段不属于该流程');
    if (
      [...this.memberships.values()].some(
        (row) =>
          row.ownerId === ownerId &&
          row.workflowId === workflowId &&
          row.taskId === taskId &&
          !row.deletedAt,
      )
    )
      throw new DomainError('WORKFLOW_TASK_ALREADY_EXISTS', '任务已在该流程中');
    const membershipId = this.entityId(id);
    const now = this.now();
    const membership: MembershipRecord = {
      id: membershipId,
      ownerId,
      workflowId,
      stageId,
      taskId,
      rank: this.nextMembershipRank(ownerId, stageId),
      version: 1,
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    };
    this.memberships.set(membershipId, membership);
    this.record(
      ownerId,
      'workflowTaskMembership',
      membershipId,
      1,
      'upsert',
      this.membershipDto(membership),
    );
    return this.membershipDto(membership);
  }

  moveWorkflowMembership(
    ownerId: string,
    id: string,
    stageId: string,
    beforeId: string | null | undefined,
    afterId: string | null | undefined,
    baseVersion: number,
  ): WorkflowTaskMembershipDto {
    const membership = this.membership(ownerId, id);
    const stage = this.stage(ownerId, stageId);
    this.assertVersion(membership.version, baseVersion, this.membershipDto(membership));
    if (stage.workflowId !== membership.workflowId)
      throw new DomainError('STAGE_WORKFLOW_MISMATCH', '阶段不属于该流程');
    if (
      [...this.memberships.values()].some(
        (row) =>
          row.id !== id &&
          row.ownerId === ownerId &&
          row.workflowId === membership.workflowId &&
          row.taskId === membership.taskId &&
          !row.deletedAt,
      )
    )
      throw new DomainError('WORKFLOW_TASK_ALREADY_EXISTS', '任务已在该流程中');
    const siblings = [...this.memberships.values()]
      .filter(
        (row) =>
          row.ownerId === ownerId && row.stageId === stageId && !row.deletedAt && row.id !== id,
      )
      .sort(rankSort);
    if (beforeId && !siblings.some((row) => row.id === beforeId))
      throw new DomainError('VERSION_CONFLICT', '流程任务排序锚点已变化');
    if (afterId && !siblings.some((row) => row.id === afterId))
      throw new DomainError('VERSION_CONFLICT', '流程任务排序锚点已变化');
    membership.stageId = stageId;
    const plan = planSiblingRankMove([...siblings, membership], id, beforeId, afterId);
    const now = this.now();
    for (const [changedId, rank] of plan) {
      const changed = changedId === id ? membership : siblings.find((row) => row.id === changedId)!;
      changed.rank = rank;
      changed.version += 1;
      changed.updatedAt = now;
      this.record(
        ownerId,
        'workflowTaskMembership',
        changed.id,
        changed.version,
        'upsert',
        this.membershipDto(changed),
      );
    }
    return this.membershipDto(membership);
  }

  removeWorkflowMembership(
    ownerId: string,
    id: string,
    baseVersion: number,
  ): WorkflowTaskMembershipDto {
    const membership = this.membership(ownerId, id);
    this.assertVersion(membership.version, baseVersion, this.membershipDto(membership));
    this.tombstone(ownerId, 'workflowTaskMembership', membership, this.now());
    return this.membershipDto(membership);
  }

  snapshot(ownerId: string): V2Snapshot | Promise<V2Snapshot> {
    this.ensureOwner(ownerId);
    return {
      folders: [...this.folders.values()]
        .filter((row) => row.ownerId === ownerId && !row.deletedAt)
        .map((row) => this.folderDto(row)),
      tasks: [...this.tasks.values()]
        .filter((row) => row.ownerId === ownerId && !row.deletedAt)
        .map((row) => this.taskDto(row)),
      notes: [...this.notes.values()]
        .filter((row) => row.ownerId === ownerId && !row.deletedAt)
        .map((row) => this.noteDto(row)),
      taskSteps: [...this.steps.values()]
        .filter((row) => row.ownerId === ownerId && !row.deletedAt)
        .map((row) => this.stepDto(row)),
      timePoints: [...this.timePoints.values()]
        .filter((row) => row.ownerId === ownerId)
        .map((row) => this.timePointDto(row)),
      placements: [...this.placements.values()]
        .filter((row) => row.ownerId === ownerId && !row.deletedAt)
        .map((row) => this.placementDto(row)),
      workflows: [...this.workflows.values()]
        .filter((row) => row.ownerId === ownerId && !row.deletedAt)
        .map((row) => this.workflowDto(row)),
      workflowStages: [...this.stages.values()]
        .filter((row) => row.ownerId === ownerId && !row.deletedAt)
        .map((row) => this.stageDto(row)),
      workflowTaskMemberships: [...this.memberships.values()]
        .filter((row) => row.ownerId === ownerId && !row.deletedAt)
        .map((row) => this.membershipDto(row)),
      settings: this.settings.get(ownerId) ?? this.defaultSettings(ownerId),
      cursor: this.cursor.toString(),
    };
  }

  pull(
    ownerId: string,
    cursor: string,
    limit: number,
  ):
    | { changes: V2SyncChange[]; nextCursor: string; hasMore: boolean }
    | Promise<{
        changes: V2SyncChange[];
        nextCursor: string;
        hasMore: boolean;
      }> {
    this.ensureOwner(ownerId);
    if (!/^\d+$/.test(cursor)) throw new DomainError('VALIDATION_FAILED', 'cursor 无效');
    const requested = BigInt(cursor);
    const first = this.changes[0];
    if (requested > this.cursor)
      throw new DomainError('SYNC_CURSOR_EXPIRED', '本地游标领先于中枢，请核对中枢及其恢复记录', {
        scope: 'sync',
        reason: 'cursor_ahead',
      });
    if (first && requested < first.seq - 1n)
      throw new DomainError('SYNC_CURSOR_EXPIRED', '同步游标已超过保留窗口', {
        scope: 'sync',
        reason: 'history_expired',
      });
    const selected = this.changes
      .filter((change) => change.ownerId === ownerId && change.seq > requested)
      .slice(0, Math.min(limit, 500));
    const next = selected.at(-1)?.seq ?? requested;
    return {
      changes: selected,
      nextCursor: next.toString(),
      hasMore: this.changes.some((change) => change.ownerId === ownerId && change.seq > next),
    };
  }

  status(
    ownerId: string,
  ):
    | { cursor: string; oldestCursor: string; protocolVersion: 2 }
    | Promise<{ cursor: string; oldestCursor: string; protocolVersion: 2 }> {
    this.ensureOwner(ownerId);
    return {
      cursor: this.cursor.toString(),
      oldestCursor: this.changes[0]
        ? (this.changes[0].seq - 1n).toString()
        : this.cursor.toString(),
      protocolVersion: 2,
    };
  }

  async applyMutationIdempotent(
    ownerId: string,
    clientId: string,
    mutation: V2Mutation,
  ): Promise<{ replayed: boolean; result: unknown }> {
    this.ensureOwner(ownerId);
    const key = `${ownerId}:${clientId}:${mutation.mutationId}`;
    const requestHash = hash(v2MutationIdempotencyInput(mutation));
    const existing = this.receipts.get(key);
    if (existing && existing.expiresAt > Date.now()) {
      if (existing.hash !== requestHash)
        throw new DomainError('MUTATION_REJECTED', '相同 mutationId 的内容不同');
      return { replayed: true, result: existing.result };
    }
    const result = await this.withMutation(() => this.dispatchMutation(ownerId, mutation));
    this.receipts.set(key, { hash: requestHash, result, expiresAt: Date.now() + 90 * 86_400_000 });
    return { replayed: false, result };
  }

  async applyMutationBatch(
    ownerId: string,
    clientId: string,
    mutations: V2Mutation[],
  ): Promise<V2MutationBatchResult[]> {
    const results: V2MutationBatchResult[] = [];
    for (const mutation of mutations) {
      try {
        const result = await this.applyMutationIdempotent(ownerId, clientId, mutation);
        results.push({
          mutation,
          status: 'applied',
          replayed: result.replayed,
          result: result.result,
        });
      } catch (error) {
        const domain =
          error instanceof DomainError
            ? error
            : new DomainError('MUTATION_REJECTED', 'mutation 被拒绝');
        results.push({
          mutation,
          status: domain.code === 'VERSION_CONFLICT' ? 'conflict' : 'rejected',
          error: { code: domain.code, message: domain.message, details: domain.details },
        });
      }
    }
    return results;
  }

  /**
   * Applies a v2 command to the owner-scoped projection. The PostgreSQL
   * adapter uses this protected primitive inside its database transaction so
   * the projection can be persisted from the emitted delta without relying
   * on an in-memory receipt or cursor as an authority.
   */
  protected dispatchMutation(ownerId: string, mutation: V2Mutation): unknown {
    const p = mutation.payload;
    const base = mutation.baseVersion;
    switch (mutation.command) {
      case 'folder.create':
        // Legacy clients may still include a folder status; createFolder only
        // consumes the organizational fields and never persists a lifecycle.
        return this.createFolder(ownerId, {
          id: mutation.entityId,
          parentFolderId: nullableUuid(p.parentFolderId),
          title: stringValue(p.title),
        });
      case 'folder.update': {
        const title = optionalString(p.title);
        if (title === undefined) {
          // Legacy queues may still carry a removed folder status-only update.
          // Acknowledge it idempotently without touching rows, versions,
          // change feed or the sync cursor so the same batch keeps flowing.
          if (p.status !== undefined) {
            const existing = this.folders.get(mutation.entityId);
            return existing && existing.ownerId === ownerId && !existing.deletedAt
              ? this.folderDto(existing)
              : null;
          }
          throw new DomainError('VALIDATION_FAILED', '文件夹更新内容无效');
        }
        return this.updateFolder(ownerId, mutation.entityId, { title }, numberValue(base));
      }
      case 'folder.deleteTree':
        return this.deleteTree(ownerId, mutation.entityId, stringValue(p.confirmationToken));
      case 'tree.move': {
        const item = isRecord(p.item)
          ? {
              kind: enumValue(p.item.kind, ['FOLDER', 'TASK'] as const),
              id: mutation.entityId,
            }
          : { kind: enumValue(undefined, ['FOLDER', 'TASK'] as const), id: mutation.entityId };
        // Tasks keep the status-group optimistic guard. Folder moves ignore
        // legacy expectedStatus payloads because folders have no status.
        const expectedStatus =
          item.kind === 'TASK'
            ? enumValue(p.expectedStatus, ['TODO', 'IN_PROGRESS', 'DONE'])
            : undefined;
        return this.moveTree(ownerId, {
          item,
          parentFolderId: nullableUuid(p.parentFolderId),
          before:
            p.before && typeof p.before === 'object'
              ? (p.before as { kind: 'FOLDER' | 'TASK'; id: string })
              : null,
          after:
            p.after && typeof p.after === 'object'
              ? (p.after as { kind: 'FOLDER' | 'TASK'; id: string })
              : null,
          expectedStatus,
          baseVersion: numberValue(base),
        });
      }
      case 'task.create': {
        const created = this.createTask(ownerId, {
          id: mutation.entityId,
          parentFolderId: nullableUuid(p.parentFolderId),
          title: stringValue(p.title),
          noteId: optionalString(p.noteId),
        });
        const localDate = optionalString(p.localDate);
        const timePointId = optionalString(p.timePointId);
        if (localDate === undefined && timePointId === undefined) return created;
        if (localDate !== undefined && timePointId !== undefined)
          throw new DomainError('VALIDATION_FAILED', '快速收集只能指定一个目标时间点');
        const point =
          localDate !== undefined
            ? this.createDate(ownerId, localDate, optionalString(p.datePointId))
            : this.getTimePoint(ownerId, timePointId!);
        const { placement } = this.addPlacement(
          ownerId,
          created.task.id,
          point.id,
          optionalString(p.placementId),
        );
        return { ...created, point, placement };
      }
      case 'task.update':
        return this.updateTask(
          ownerId,
          mutation.entityId,
          {
            title: optionalString(p.title),
            status: optionalEnum(p.status, ['TODO', 'IN_PROGRESS', 'DONE']),
          },
          numberValue(base),
        );
      case 'note.update':
        return this.updateNote(
          ownerId,
          stringValue(p.taskId ?? mutation.entityId),
          stringValueAllowEmpty(p.contentMarkdown),
          numberValue(base),
        );
      case 'task.delete':
        return this.deleteTask(ownerId, mutation.entityId, numberValue(base));
      case 'task.duplicate':
        return this.duplicateTask(ownerId, mutation.entityId, {
          taskId: optionalString(p.taskId),
          noteId: optionalString(p.noteId),
          stepIds: Array.isArray(p.stepIds) ? stringArrayValue(p.stepIds) : undefined,
        });
      case 'taskStep.create':
        return this.createStep(ownerId, stringValue(p.taskId), {
          id: mutation.entityId,
          title: stringValue(p.title),
          noteMarkdown: typeof p.noteMarkdown === 'string' ? p.noteMarkdown : '',
        });
      case 'taskStep.update':
        return this.updateStep(
          ownerId,
          mutation.entityId,
          {
            title: optionalString(p.title),
            noteMarkdown: optionalString(p.noteMarkdown),
            status: optionalEnum(p.status, ['TODO', 'IN_PROGRESS', 'DONE']),
          },
          numberValue(base),
        );
      case 'taskStep.move':
        return this.moveStep(
          ownerId,
          mutation.entityId,
          nullableUuid(p.beforeId),
          nullableUuid(p.afterId),
          numberValue(base),
        );
      case 'taskStep.delete':
        return this.deleteStep(ownerId, mutation.entityId, numberValue(base));
      case 'timePoint.date.create':
        return this.createDate(ownerId, stringValue(p.localDate), mutation.entityId);
      case 'timePoint.event.create':
        return this.createEvent(ownerId, stringValue(p.title), mutation.entityId);
      case 'timePoint.update':
        return this.updateTimePoint(
          ownerId,
          mutation.entityId,
          stringValue(p.title),
          numberValue(base),
        );
      case 'timePoint.reach':
        return this.reachTimePoint(ownerId, mutation.entityId, numberValue(base));
      case 'timePoint.unreach':
        return this.unreachTimePoint(ownerId, mutation.entityId, numberValue(base));
      case 'timePoint.delete':
        return this.deleteTimePoint(ownerId, mutation.entityId, numberValue(base));
      case 'timePoint.reorder':
        return this.reorderTimePoints(ownerId, stringArrayValue(p.ids));
      case 'placement.create':
        return this.addPlacement(
          ownerId,
          stringValue(p.taskId),
          stringValue(p.timePointId),
          mutation.entityId,
        );
      case 'placement.remove':
        return this.removePlacement(ownerId, mutation.entityId, numberValue(base));
      case 'placement.move':
        return this.movePlacement(
          ownerId,
          mutation.entityId,
          stringValue(p.timePointId),
          numberValue(base),
          optionalString(p.targetPlacementId),
        );
      case 'placement.copy':
        return this.copyPlacement(
          ownerId,
          mutation.entityId,
          stringValue(p.timePointId),
          optionalString(p.targetPlacementId),
        );
      case 'placement.reorder':
        return this.reorderPlacements(ownerId, stringValue(p.timePointId), stringArrayValue(p.ids));
      case 'rollover.create':
        return this.rollover(ownerId, stringValue(p.localDate));
      case 'rollover.undo':
        return this.undoRollover(ownerId, stringArrayValue(p.placementIds));
      case 'settings.update':
        return this.updateSettings(
          ownerId,
          {
            timezone: optionalString(p.timezone),
            weekStartsOn: p.weekStartsOn === 0 || p.weekStartsOn === 1 ? p.weekStartsOn : undefined,
            defaultCaptureTarget: optionalEnum(p.defaultCaptureTarget, ['ROOT', 'RECENT_FOLDER']),
          },
          numberValue(base),
        );
      case 'workflow.create':
        return this.createWorkflow(ownerId, {
          id: mutation.entityId,
          name: stringValue(p.name),
          defaultStageId: optionalString(p.defaultStageId),
        });
      case 'workflow.update':
        return this.updateWorkflow(
          ownerId,
          mutation.entityId,
          stringValue(p.name),
          numberValue(base),
        );
      case 'workflow.delete':
        return this.deleteWorkflow(ownerId, mutation.entityId, numberValue(base));
      case 'workflowStage.create':
        return this.createStage(ownerId, stringValue(p.workflowId), {
          id: mutation.entityId,
          name: stringValue(p.name),
        });
      case 'workflowStage.update':
        return this.updateStage(ownerId, mutation.entityId, stringValue(p.name), numberValue(base));
      case 'workflowStage.move':
        return this.moveStage(
          ownerId,
          mutation.entityId,
          nullableUuid(p.beforeId),
          nullableUuid(p.afterId),
          numberValue(base),
        );
      case 'workflowStage.delete':
        return this.deleteStage(ownerId, mutation.entityId, numberValue(base));
      case 'workflowTask.add':
        return this.addWorkflowTask(
          ownerId,
          stringValue(p.workflowId),
          stringValue(p.stageId),
          stringValue(p.taskId),
          mutation.entityId,
        );
      case 'workflowTask.move':
        return this.moveWorkflowMembership(
          ownerId,
          mutation.entityId,
          stringValue(p.stageId),
          nullableUuid(p.beforeId),
          nullableUuid(p.afterId),
          numberValue(base),
        );
      case 'workflowTask.remove':
        return this.removeWorkflowMembership(ownerId, mutation.entityId, numberValue(base));
      default:
        throw new DomainError('MUTATION_REJECTED', `不支持的 v2 mutation: ${mutation.command}`);
    }
  }

  private ensureOwner(ownerId: string): void {
    if (this.legacy) this.legacy.getUser(ownerId);
    if (this.migratedOwners.has(ownerId)) return;
    this.migratedOwners.add(ownerId);
    if (this.legacy) {
      const now = this.now();
      const legacyProjects = [...this.legacy.state.projects.values()].filter(
        (row) => row.ownerId === ownerId && !row.deletedAt,
      );
      for (const project of legacyProjects) {
        this.folders.set(project.id, {
          id: project.id,
          ownerId,
          parentFolderId: null,
          title: project.name,
          rank: project.rank,
          version: project.version,
          createdAt: project.createdAt,
          updatedAt: project.updatedAt,
          // Legacy archived projects surface as deleted now that the archive
          // mechanism no longer exists.
          deletedAt: this.legacy?.legacyArchivedAt(project) ?? null,
        });
      }
      for (const task of this.legacy.state.tasks.values()) {
        if (task.ownerId !== ownerId || task.deletedAt) continue;
        const parent = task.projectId && this.folders.has(task.projectId) ? task.projectId : null;
        this.tasks.set(task.id, {
          id: task.id,
          ownerId,
          referenceId: task.referenceId,
          parentFolderId: parent,
          title: task.title,
          status: task.status,
          rank: task.rank,
          version: task.version,
          completedAt: task.completedAt,
          createdAt: task.createdAt,
          updatedAt: task.updatedAt,
          // Same policy as folders: legacy archived tasks become deleted.
          deletedAt: this.legacy?.legacyArchivedAt(task) ?? null,
        });
      }
      for (const note of this.legacy.state.notes.values()) {
        if (note.ownerId !== ownerId || note.deletedAt) continue;
        this.notes.set(note.id, { ...note });
      }
      for (const point of this.legacy.state.timePoints.values())
        if (point.ownerId === ownerId && !point.deletedAt)
          this.timePoints.set(point.id, {
            ...point,
            // Legacy archived events become deleted.
            deletedAt: this.legacy.legacyArchivedAt(point) ?? point.deletedAt ?? null,
          });
      for (const placement of this.legacy.state.placements.values())
        if (placement.ownerId === ownerId && !placement.deletedAt)
          this.placements.set(placement.id, { ...placement });
      const settings = this.legacy.state.settings.get(ownerId);
      this.settings.set(ownerId, {
        ownerId,
        timezone: settings?.timezone ?? 'Asia/Shanghai',
        weekStartsOn: settings?.weekStartsOn ?? 1,
        defaultCaptureTarget:
          settings?.defaultCaptureTarget === 'RECENT_CONTEXT' ? 'RECENT_FOLDER' : 'ROOT',
        version: settings?.version ?? 1,
        updatedAt: settings?.updatedAt ?? now,
      });
      const max = [...this.tasks.values()]
        .filter((row) => row.ownerId === ownerId)
        .map((row) => /^TASK-(\d+)$/.exec(row.referenceId)?.[1])
        .filter((value): value is string => Boolean(value))
        .reduce((value, current) => Math.max(value, Number(current) + 1), 1);
      this.nextTaskNumber.set(ownerId, max);
    }
  }

  private defaultSettings(ownerId: string): V2SettingsDto {
    const settings: V2SettingsDto = {
      ownerId,
      timezone: 'Asia/Shanghai',
      weekStartsOn: 1,
      defaultCaptureTarget: 'ROOT',
      version: 1,
      updatedAt: this.now(),
    };
    this.settings.set(ownerId, settings);
    return settings;
  }

  updateSettings(
    ownerId: string,
    patch: Partial<Pick<V2SettingsDto, 'timezone' | 'weekStartsOn' | 'defaultCaptureTarget'>>,
    baseVersion: number,
  ): V2SettingsDto {
    const current = this.settings.get(ownerId) ?? this.defaultSettings(ownerId);
    this.assertVersion(current.version, baseVersion, current);
    const timezone = patch.timezone?.trim() || current.timezone;
    if (timezone.length > 80) throw new DomainError('VALIDATION_FAILED', '时区无效');
    const next: V2SettingsDto = {
      ...current,
      timezone,
      weekStartsOn: patch.weekStartsOn ?? current.weekStartsOn,
      defaultCaptureTarget: patch.defaultCaptureTarget ?? current.defaultCaptureTarget,
      version: current.version + 1,
      updatedAt: this.now(),
    };
    this.settings.set(ownerId, next);
    this.record(ownerId, 'settings', ownerId, next.version, 'upsert', next);
    return next;
  }

  private ownerFolders(ownerId: string): FolderRecord[] {
    this.ensureOwner(ownerId);
    return [...this.folders.values()].filter((row) => row.ownerId === ownerId && !row.deletedAt);
  }
  private folder(ownerId: string, id: string): FolderRecord {
    this.ensureOwner(ownerId);
    const row = this.folders.get(id);
    if (!row || row.ownerId !== ownerId || row.deletedAt)
      throw new DomainError('ENTITY_NOT_FOUND', '文件夹不存在');
    return row;
  }
  private taskRecord(ownerId: string, id: string): TreeTaskRecord {
    this.ensureOwner(ownerId);
    const row = this.tasks.get(id);
    if (!row || row.ownerId !== ownerId || row.deletedAt)
      throw new DomainError('ENTITY_NOT_FOUND', '任务不存在');
    return row;
  }
  private step(ownerId: string, id: string): StepRecord {
    this.ensureOwner(ownerId);
    const row = this.steps.get(id);
    if (!row || row.ownerId !== ownerId || row.deletedAt)
      throw new DomainError('ENTITY_NOT_FOUND', '步骤不存在');
    return row;
  }
  private workflow(ownerId: string, id: string): WorkflowRecord {
    this.ensureOwner(ownerId);
    const row = this.workflows.get(id);
    if (!row || row.ownerId !== ownerId || row.deletedAt)
      throw new DomainError('ENTITY_NOT_FOUND', '流程不存在');
    return row;
  }
  private stage(ownerId: string, id: string): StageRecord {
    this.ensureOwner(ownerId);
    const row = this.stages.get(id);
    if (!row || row.ownerId !== ownerId || row.deletedAt)
      throw new DomainError('ENTITY_NOT_FOUND', '阶段不存在');
    return row;
  }
  private membership(ownerId: string, id: string): MembershipRecord {
    this.ensureOwner(ownerId);
    const row = this.memberships.get(id);
    if (!row || row.ownerId !== ownerId || row.deletedAt)
      throw new DomainError('ENTITY_NOT_FOUND', '流程成员不存在');
    return row;
  }
  private timePoint(ownerId: string, id: string): TimePointRecord {
    this.ensureOwner(ownerId);
    const row = this.timePoints.get(id);
    if (!row || row.ownerId !== ownerId || row.deletedAt)
      throw new DomainError('ENTITY_NOT_FOUND', '时间点不存在');
    return row;
  }
  private placement(ownerId: string, id: string): PlacementRecord {
    this.ensureOwner(ownerId);
    const row = this.placements.get(id);
    if (!row || row.ownerId !== ownerId || row.deletedAt)
      throw new DomainError('ENTITY_NOT_FOUND', '安排不存在');
    return row;
  }
  private noteForTask(ownerId: string, taskId: string): NoteRecord {
    const row = [...this.notes.values()].find(
      (candidate) =>
        candidate.ownerId === ownerId && candidate.taskId === taskId && !candidate.deletedAt,
    );
    if (!row) throw new DomainError('ENTITY_NOT_FOUND', '任务备注不存在');
    return row;
  }
  private stepsForTask(ownerId: string, taskId: string): StepRecord[] {
    return [...this.steps.values()]
      .filter((row) => row.ownerId === ownerId && row.taskId === taskId && !row.deletedAt)
      .sort(rankSort);
  }
  private subtreeFolders(ownerId: string, rootId: string): FolderRecord[] {
    const all = this.ownerFolders(ownerId);
    const children = new Map<string, string[]>();
    for (const row of all)
      if (row.parentFolderId)
        children.set(row.parentFolderId, [...(children.get(row.parentFolderId) ?? []), row.id]);
    const result: FolderRecord[] = [];
    const seen = new Set<string>();
    const stack = [rootId];
    while (stack.length) {
      const id = stack.pop()!;
      if (seen.has(id)) throw new DomainError('TREE_CYCLE', '目录树存在循环');
      seen.add(id);
      const row = all.find((candidate) => candidate.id === id);
      if (!row) throw new DomainError('ENTITY_NOT_FOUND', '目录树不完整');
      result.push(row);
      for (const child of children.get(id) ?? []) stack.push(child);
    }
    return result;
  }
  private findTreeItem(
    ownerId: string,
    item: { kind: 'FOLDER' | 'TASK'; id: string },
  ): FolderRecord | TreeTaskRecord {
    return item.kind === 'FOLDER'
      ? this.folder(ownerId, item.id)
      : this.taskRecord(ownerId, item.id);
  }
  private aggregate(ownerId: string, folderId: string): FolderAggregateDto {
    return deriveFolderAggregate(
      folderId,
      this.ownerFolders(ownerId),
      [...this.tasks.values()].filter((row) => row.ownerId === ownerId),
    );
  }
  private nextSiblingRank(
    ownerId: string,
    parentFolderId: string | null,
    kind: 'FOLDER' | 'TASK',
  ): string {
    if (kind === 'FOLDER') {
      const folderValues = [...this.folders.values()]
        .filter(
          (row) =>
            row.ownerId === ownerId && !row.deletedAt && row.parentFolderId === parentFolderId,
        )
        .map((row) => BigInt(row.rank));
      return (
        folderValues.length
          ? folderValues.reduce((max, value) => (value > max ? value : max), 0n) + 1024n
          : 1024n
      ).toString();
    }
    const taskValues = [...this.tasks.values()]
      .filter(
        (row) => row.ownerId === ownerId && !row.deletedAt && row.parentFolderId === parentFolderId,
      )
      .map((row) => BigInt(row.rank));
    const folderValues = [...this.folders.values()]
      .filter(
        (row) => row.ownerId === ownerId && !row.deletedAt && row.parentFolderId === parentFolderId,
      )
      .map((row) => BigInt(row.rank));
    const minTaskBase =
      (folderValues.length ? folderValues.reduce((max, v) => (v > max ? v : max), 0n) : 0n) + 1024n;
    const maxTask = taskValues.length
      ? taskValues.reduce((max, value) => (value > max ? value : max), 0n) + 1024n
      : 0n;
    return (maxTask > minTaskBase ? maxTask : minTaskBase).toString();
  }
  private nextStepRank(ownerId: string, taskId: string): string {
    const values = this.stepsForTask(ownerId, taskId).map((row) => BigInt(row.rank));
    return (
      values.length ? values.reduce((max, value) => (value > max ? value : max), 0n) + 1024n : 1024n
    ).toString();
  }
  private nextWorkflowRank(ownerId: string): string {
    const values = [...this.workflows.values()]
      .filter((row) => row.ownerId === ownerId && !row.deletedAt)
      .map((row) => BigInt(row.rank));
    return (
      values.length ? values.reduce((max, value) => (value > max ? value : max), 0n) + 1024n : 1024n
    ).toString();
  }
  private nextStageRank(ownerId: string, workflowId: string): string {
    const values = [...this.stages.values()]
      .filter((row) => row.ownerId === ownerId && row.workflowId === workflowId && !row.deletedAt)
      .map((row) => BigInt(row.rank));
    return (
      values.length ? values.reduce((max, value) => (value > max ? value : max), 0n) + 1024n : 1024n
    ).toString();
  }
  private nextMembershipRank(ownerId: string, stageId: string): string {
    const values = [...this.memberships.values()]
      .filter((row) => row.ownerId === ownerId && row.stageId === stageId && !row.deletedAt)
      .map((row) => BigInt(row.rank));
    return (
      values.length ? values.reduce((max, value) => (value > max ? value : max), 0n) + 1024n : 1024n
    ).toString();
  }
  private createTimePoint(
    ownerId: string,
    input: { type: TimePointType; localDate?: string; title?: string; id?: string },
  ): TimePointDto {
    this.ensureOwner(ownerId);
    const id = this.entityId(input.id);
    if (this.timePoints.has(id)) throw new DomainError('MUTATION_REJECTED', '时间点 ID 已存在');
    if (input.type === 'DATE') {
      if (!input.localDate) throw new DomainError('VALIDATION_FAILED', '日期不能为空');
      validateLocalDate(input.localDate);
    }
    const title = input.title?.trim() ?? null;
    if (input.type === 'EVENT' && (!title || title.length > 200))
      throw new DomainError('VALIDATION_FAILED', '时间点名称无效');
    const list = [...this.timePoints.values()].filter(
      (point) => point.ownerId === ownerId && point.type === 'EVENT' && !point.deletedAt,
    );
    const now = this.now();
    const point: TimePointRecord = {
      id,
      ownerId,
      type: input.type,
      localDate: input.localDate ?? null,
      title,
      rank: (
        (list.length
          ? list
              .map((row) => BigInt(row.rank))
              .reduce((max, value) => (value > max ? value : max), 0n)
          : 0n) + 1024n
      ).toString(),
      version: 1,
      reachedAt: null,
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
    };
    this.timePoints.set(id, point);
    this.record(ownerId, 'timePoint', id, 1, 'upsert', this.timePointDto(point));
    return this.timePointDto(point);
  }
  private depth(ownerId: string, id: string): number {
    let depth = 0;
    let current = this.folder(ownerId, id).parentFolderId;
    const seen = new Set<string>();
    while (current) {
      if (seen.has(current)) throw new DomainError('TREE_CYCLE', '目录树存在循环');
      seen.add(current);
      depth += 1;
      current = this.folder(ownerId, current).parentFolderId;
    }
    return depth;
  }
  private subtreeFingerprint(
    ...groups: Array<Array<{ id: string; version: number; deletedAt?: string | null }>>
  ): string {
    return createHash('sha256')
      .update(
        groups
          .flat()
          .sort((a, b) => a.id.localeCompare(b.id))
          .map((row) => `${row.id}:${row.version}:${row.deletedAt ?? ''}`)
          .join('|'),
      )
      .digest('hex');
  }
  private tombstone(
    ownerId: string,
    entityType: V2SyncChange['entityType'],
    row: { id: string; version: number; updatedAt: string; deletedAt?: string | null },
    now: string,
  ): void {
    row.deletedAt = now;
    row.version += 1;
    row.updatedAt = now;
    this.record(ownerId, entityType, row.id, row.version, 'delete', { ...row });
  }
  private record(
    ownerId: string,
    entityType: V2SyncChange['entityType'],
    entityId: string,
    entityVersion: number,
    operation: V2SyncChange['operation'],
    snapshot: unknown,
  ): void {
    this.cursor += 1n;
    this.changes.push({
      seq: this.cursor,
      ownerId,
      entityType,
      entityId,
      entityVersion,
      operation,
      snapshot,
      committedAt: this.now(),
    });
    for (const listener of this.changeListeners) listener(ownerId, this.cursor.toString());
  }
  private cloneState(): Record<string, unknown> {
    return structuredClone({
      folders: this.folders,
      tasks: this.tasks,
      notes: this.notes,
      steps: this.steps,
      workflows: this.workflows,
      stages: this.stages,
      memberships: this.memberships,
      timePoints: this.timePoints,
      placements: this.placements,
      settings: this.settings,
      changes: this.changes,
      cursor: this.cursor,
      nextTaskNumber: this.nextTaskNumber,
      receipts: this.receipts,
      migratedOwners: this.migratedOwners,
    });
  }
  private restoreState(snapshot: Record<string, unknown>): void {
    for (const [key, value] of Object.entries(snapshot)) {
      const target = (this as unknown as Record<string, unknown>)[key];
      if (target instanceof Map && value instanceof Map) {
        target.clear();
        for (const [id, row] of value.entries()) target.set(id, row);
      } else if (target instanceof Set && value instanceof Set) {
        target.clear();
        for (const id of value.values()) target.add(id);
      } else if (Array.isArray(target) && Array.isArray(value)) {
        target.splice(0, target.length, ...value);
      } else if (key === 'cursor' && typeof value === 'bigint') {
        this.cursor = value;
      }
    }
  }
  private get tokenSecret(): string {
    return process.env['ACCESS_TOKEN_SECRET'] ?? 'devtodo-local-access-secret-change-me-now';
  }

  private generateDeleteToken(
    ownerId: string,
    rootFolderId: string,
    fingerprint: string,
    expiresAt: number,
  ): string {
    const payload = `${ownerId}:${rootFolderId}:${fingerprint}:${expiresAt}`;
    const sig = createHmac('sha256', this.tokenSecret).update(payload).digest('base64url');
    return `${Buffer.from(payload).toString('base64url')}.${sig}`;
  }

  private verifyDeleteToken(
    token: string,
    ownerId: string,
    rootFolderId: string,
  ): { ownerId: string; rootFolderId: string; fingerprint: string; expiresAt: number } | null {
    // The signed, expiring token is self-contained so previews work across
    // replicas and do not accumulate an unbounded process-local token map.
    const parts = token.split('.');
    if (parts.length !== 2) return null;
    const payloadStr = Buffer.from(parts[0]!, 'base64url').toString('utf8');
    const expectedSig = createHmac('sha256', this.tokenSecret)
      .update(payloadStr)
      .digest('base64url');
    const providedSig = parts[1]!;
    if (expectedSig.length !== providedSig.length) return null;
    if (!timingSafeEqual(Buffer.from(expectedSig), Buffer.from(providedSig))) return null;

    const [tOwner, tRoot, fingerprint, expiresAtStr] = payloadStr.split(':');
    if (!tOwner || !tRoot || !fingerprint || !expiresAtStr) return null;
    const expiresAt = Number(expiresAtStr);
    if (Number.isNaN(expiresAt) || expiresAt <= Date.now()) return null;
    if (tOwner !== ownerId || tRoot !== rootFolderId) return null;

    return {
      ownerId: tOwner,
      rootFolderId: tRoot,
      fingerprint,
      expiresAt,
    };
  }

  private entityId(value?: string): string {
    const id = value ?? uuidv7();
    if (!uuidSchema.safeParse(id).success)
      throw new DomainError('VALIDATION_FAILED', 'UUID 参数无效');
    return id;
  }
  private assertVersion(actual: number, expected: number, server: unknown): void {
    if (actual !== expected)
      throw new DomainError('VERSION_CONFLICT', '实体版本已变化', { server });
  }
  private now(): string {
    return new Date().toISOString();
  }
  private folderDto(row: FolderRecord): FolderDto {
    const { id, parentFolderId, title, rank, version, deletedAt, createdAt, updatedAt } = row;
    return {
      id,
      parentFolderId,
      title,
      rank,
      version,
      deletedAt,
      createdAt,
      updatedAt,
    };
  }
  private taskDto(row: TreeTaskRecord): TreeTaskDto {
    const {
      id,
      referenceId,
      parentFolderId,
      title,
      status,
      rank,
      version,
      completedAt,
      createdAt,
      updatedAt,
      deletedAt,
    } = row;
    return {
      id,
      referenceId,
      parentFolderId,
      title,
      status,
      rank,
      version,
      completedAt,
      deletedAt,
      createdAt,
      updatedAt,
    };
  }
  private noteDto(row: NoteRecord): NoteDto {
    const { id, taskId, contentMarkdown, version, createdAt, updatedAt, deletedAt } = row;
    return { id, taskId, contentMarkdown, version, createdAt, updatedAt, deletedAt };
  }
  private stepDto(row: StepRecord): TaskStepDto {
    const {
      id,
      taskId,
      title,
      noteMarkdown,
      status,
      rank,
      completedAt,
      version,
      createdAt,
      updatedAt,
      deletedAt,
    } = row;
    return {
      id,
      taskId,
      title,
      noteMarkdown,
      status,
      rank,
      completedAt,
      version,
      createdAt,
      updatedAt,
      deletedAt,
    };
  }
  private workflowDto(row: WorkflowRecord): WorkflowDto {
    const { id, name, rank, version, createdAt, updatedAt, deletedAt } = row;
    return { id, name, rank, version, createdAt, updatedAt, deletedAt };
  }
  private workflowDtoWithChildren(ownerId: string, row: WorkflowRecord): WorkflowDto {
    const dto = this.workflowDto(row);
    dto.stages = [...this.stages.values()]
      .filter(
        (stage) => stage.ownerId === ownerId && stage.workflowId === row.id && !stage.deletedAt,
      )
      .sort(rankSort)
      .map((stage) => {
        const memberships = [...this.memberships.values()]
          .filter(
            (membership) =>
              membership.ownerId === ownerId &&
              membership.stageId === stage.id &&
              !membership.deletedAt,
          )
          .sort(rankSort);
        const visibleMemberships = memberships.filter((membership) => {
          const task = this.tasks.get(membership.taskId);
          return task && !task.deletedAt;
        });
        return {
          ...this.stageDto(stage),
          memberships: memberships.map((membership) => this.membershipDto(membership)),
          hiddenTaskCount: memberships.length - visibleMemberships.length,
          tasks: visibleMemberships.map((membership) =>
            this.taskDto(this.tasks.get(membership.taskId)!),
          ),
        };
      });
    return dto;
  }
  private stageDto(row: StageRecord): WorkflowStageDto {
    const { id, workflowId, name, rank, version, createdAt, updatedAt, deletedAt } = row;
    return { id, workflowId, name, rank, version, createdAt, updatedAt, deletedAt };
  }
  private membershipDto(row: MembershipRecord): WorkflowTaskMembershipDto {
    const { id, workflowId, stageId, taskId, rank, version, createdAt, updatedAt, deletedAt } = row;
    return { id, workflowId, stageId, taskId, rank, version, createdAt, updatedAt, deletedAt };
  }
  private placementDto(row: PlacementRecord): PlacementDto {
    const { id, taskId, timePointId, rank, version, createdAt, updatedAt, deletedAt } = row;
    return { id, taskId, timePointId, rank, version, createdAt, updatedAt, deletedAt };
  }
  private timePointDto(row: TimePointRecord): TimePointDto {
    const {
      id,
      type,
      localDate,
      title,
      rank,
      version,
      reachedAt,
      deletedAt,
      createdAt,
      updatedAt,
    } = row;
    return {
      id,
      type,
      localDate,
      title,
      rank,
      version,
      reachedAt,
      createdAt,
      updatedAt,
      deletedAt,
    };
  }
}

function rankSort(a: { rank: string }, b: { rank: string }): number {
  const left = BigInt(a.rank);
  const right = BigInt(b.rank);
  return left === right ? 0 : left < right ? -1 : 1;
}
function stringValue(value: unknown): string {
  if (typeof value !== 'string' || !value.trim())
    throw new DomainError('VALIDATION_FAILED', '字符串参数无效');
  return value;
}
function stringValueAllowEmpty(value: unknown): string {
  if (typeof value !== 'string') throw new DomainError('VALIDATION_FAILED', '字符串参数无效');
  return value;
}
function optionalString(value: unknown): string | undefined {
  return value === undefined ? undefined : stringValue(value);
}
function stringArrayValue(value: unknown): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string'))
    throw new DomainError('VALIDATION_FAILED', '字符串数组参数无效');
  return value;
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}
function nullableUuid(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || !uuidSchema.safeParse(value).success)
    throw new DomainError('VALIDATION_FAILED', 'UUID 参数无效');
  return value;
}
function numberValue(value: number | null): number {
  if (!Number.isInteger(value) || value === null || value < 1)
    throw new DomainError('VERSION_CONFLICT', '缺少有效 baseVersion');
  return value;
}
function enumValue<T extends string>(value: unknown, values: readonly T[]): T {
  if (typeof value !== 'string' || !values.includes(value as T))
    throw new DomainError('VALIDATION_FAILED', '枚举值无效');
  return value as T;
}
function optionalEnum<T extends string>(value: unknown, values: readonly T[]): T | undefined {
  return value === undefined ? undefined : enumValue(value, values);
}
function hash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}
