import type {
  LocalTaskDto,
  NoteDto,
  PlacementDto,
  ProjectDto,
  SettingsDto,
  TaskDto,
  TimePointDto,
  V2SettingsDto,
  UserDto,
  TreeItemDto,
} from '@devtodo/contracts';
import { paginateDirectory, uuidSchema, uuidv7 } from '@devtodo/contracts';
import {
  deriveFolderAggregates,
  isValidIanaTimezone,
  planSiblingRankMove,
  sortTreeItems,
  validateLocalDate,
} from '@devtodo/domain';
import { ApiError } from './api.js';
import type { Table } from 'dexie';
import {
  replayV2Image,
  captureLocalStateImage,
  type DevTodoDatabase,
  type LocalFolder,
  type LocalImageIds,
  type LocalNote,
  type LocalPlacement,
  type LocalTaskStep,
  type LocalTimePoint,
  type LocalTreeTask,
  type LocalWorkflow,
  type LocalWorkflowStage,
  type LocalWorkflowTaskMembership,
  type OutboxItem,
} from '@devtodo/sync-client';

interface LocalContext {
  db: DevTodoDatabase;
  clientId: string;
}

interface OfflineResult {
  value: unknown;
}

let activeContext: LocalContext | null = null;
let cacheGeneration = 0;

/** Legacy cached folders may still carry removed lifecycle fields. */
function cleanFolder(folder: LocalFolder): LocalFolder {
  const next = { ...folder } as LocalFolder & Record<string, unknown>;
  delete next['status'];
  delete next['completedAt'];
  return next;
}
function cleanAggregate<
  T extends { todoCount: number; inProgressCount: number; doneCount: number; totalCount: number },
>(
  aggregate: T,
): { todoCount: number; inProgressCount: number; doneCount: number; totalCount: number } {
  return {
    todoCount: aggregate.todoCount,
    inProgressCount: aggregate.inProgressCount,
    doneCount: aggregate.doneCount,
    totalCount: aggregate.totalCount,
  };
}

function directoryPageKey(path: string): string | undefined {
  const [pathname, query] = path.split('?');
  if (pathname !== '/tree/children') return undefined;
  const params = new URLSearchParams(query);
  if ([...params.keys()].some((key) => !['parentFolderId', 'limit', 'cursor'].includes(key)))
    return undefined;
  const limit = Number(params.get('limit'));
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) return undefined;
  return `v2:directory-page:${params.get('parentFolderId') ?? 'root'}:${limit}:${params.get('cursor') ?? ''}`;
}

export function localCacheGeneration(): number {
  return cacheGeneration;
}

export function activeOwner() {
  return activeContext?.db.name.split(':').at(-1);
}

export async function cacheCursor(): Promise<string | undefined> {
  return (await activeContext?.db.syncMeta.get('v2:cursor'))?.value;
}

export async function isHistoryBlocked() {
  return Boolean(await activeContext?.db.syncMeta.get('v2:history-blocked'));
}

export async function pageSavedAt(db: DevTodoDatabase, path: string) {
  const key =
    directoryPageKey(path) ??
    `v2:today:${new URLSearchParams(path.split('?')[1]).get('localDate')}`;
  const row = await db.syncMeta.get(key);
  const stamp = row && JSON.parse(row.value)?.savedAt;
  return typeof stamp === 'number' && stamp <= Date.now() ? stamp : undefined;
}

export class SupersededRead extends Error {}

/** Compare versions inside the same transaction as both row and membership writes. */
async function putCurrent<T>(table: Table<T, string>, value: T) {
  if (!isRecord(value)) return;
  const id = value['id'] ?? value['ownerId'];
  if (typeof id !== 'string') return;
  const current = await table.get(id);
  if (
    isRecord(current) &&
    typeof current['version'] === 'number' &&
    (typeof value['version'] !== 'number' ||
      current['version'] > value['version'] ||
      (current['version'] === value['version'] && current['deletedAt'] && !value['deletedAt']))
  ) {
    throw new SupersededRead('本地已有更新的数据');
  }
  await table.put(value);
}

const entityTables = (db: DevTodoDatabase) =>
  [
    db.projects,
    db.tasks,
    db.notes,
    db.timePoints,
    db.placements,
    db.settings,
    db.folders,
    db.taskSteps,
    db.workflows,
    db.workflowStages,
    db.workflowTaskMemberships,
    db.syncMeta,
    db.outbox,
  ] as const;

export function activateLocalCache(db: DevTodoDatabase, clientId: string): void {
  cacheGeneration++;
  activeContext = { db, clientId };
}

export function deactivateLocalCache(db: DevTodoDatabase): void {
  if (activeContext?.db === db) {
    activeContext = null;
    cacheGeneration++;
  }
}

export async function cacheResponse(
  path: string,
  value: unknown,
  read?: { cursor?: string },
): Promise<void> {
  const context = activeContext;
  if (!context) return;
  try {
    await context.db.transaction('rw', entityTables(context.db), async () => {
      if (
        context !== activeContext ||
        (read && (await context.db.syncMeta.get('v2:cursor'))?.value !== read.cursor)
      )
        throw new SupersededRead('本地数据已更新');
      await cacheResponseInTransaction(context.db, path, value);
      for (const item of await context.db.outbox.toArray())
        if (item.afterImage) await replayV2Image(context.db, item.afterImage, item);
      const [pathname, query = ''] = path.split('?');
      const date = new URLSearchParams(query).get('localDate');
      const directoryKey = directoryPageKey(path.replace(/^\/v2/, ''));
      const pathKey = /^\/v2\/folders\/[^/]+\/path$/.test(pathname ?? '')
        ? `v2:directory-path:${pathname}`
        : undefined;
      const pageKey = directoryKey ?? pathKey;
      if (pageKey && isRecord(value) && Array.isArray(value['items'])) {
        const parent = new URLSearchParams(query).get('parentFolderId');
        const page = directoryKey
          ? {
              ...value,
              items: (value['items'] as TreeItemDto[]).map((item) =>
                item.kind === 'FOLDER'
                  ? {
                      ...item,
                      folder: cleanFolder(item.folder),
                      aggregate: cleanAggregate(item.aggregate),
                    }
                  : item,
              ),
              parentFolderId: parent === 'root' ? null : parent,
              nextCursor: value['nextCursor'] ?? null,
            }
          : value;
        await context.db.syncMeta.put({
          key: pageKey,
          value: JSON.stringify({ page, savedAt: Date.now() }),
        });
        const pages = await context.db.syncMeta.where('key').startsWith('v2:directory-').toArray();
        if (pages.length > 32) {
          pages.sort((a, b) => JSON.parse(a.value).savedAt - JSON.parse(b.value).savedAt);
          await context.db.syncMeta.bulkDelete(
            pages.slice(0, pages.length - 32).map((row) => row.key),
          );
        }
      }
      if (
        pathname === '/v2/today' &&
        date &&
        /^\d{4}-\d{2}-\d{2}$/.test(date) &&
        isRecord(value) &&
        (value['point'] === null || isRecord(value['point'])) &&
        Array.isArray(value['items'])
      ) {
        // Coverage is exact to this read, not the global snapshot. Retain IDs,
        // not stale copies of tasks: local edits continue to project from IDB.
        const key = `v2:today:${date}`;
        await context.db.syncMeta.put({
          key,
          value: JSON.stringify({
            savedAt: Date.now(),
            pointId: isRecord(value['point']) ? value['point']['id'] : null,
            placementIds: value['items'].map((item: { id: string }) => item.id),
          }),
        });
        const keys = await context.db.syncMeta.where('key').startsWith('v2:today:').primaryKeys();
        if (keys.length > 8)
          await context.db.syncMeta.bulkDelete(
            keys.filter((entry) => entry !== key).slice(0, keys.length - 8),
          );
      }
    });
  } catch (cause) {
    if (read && cause instanceof SupersededRead) throw cause;
    // A failed local cache write must not make an otherwise successful API call fail.
  }
}

export async function cacheMutationSideEffects(path: string, method: string): Promise<void> {
  const context = activeContext;
  if (!context) return;
  try {
    await context.db.transaction('rw', entityTables(context.db), async () => {
      const [pathname] = path.split('?');
      if (method === 'DELETE') {
        if (pathname?.startsWith('/v2/')) {
          const match =
            /^\/v2\/(tasks|folders|time-points|placements|workflows|workflow-stages|workflow-memberships|task-steps)\/([^/]+)$/.exec(
              pathname.replace(/^(\/v2\/folders\/[^/]+)\/tree$/, '$1'),
            );
          const tables = {
            tasks: context.db.tasks,
            folders: context.db.folders,
            'time-points': context.db.timePoints,
            placements: context.db.placements,
            workflows: context.db.workflows,
            'workflow-stages': context.db.workflowStages,
            'workflow-memberships': context.db.workflowTaskMemberships,
            'task-steps': context.db.taskSteps,
          };
          if (match) {
            const table = tables[match[1] as keyof typeof tables];
            const row = await table.get(match[2]!);
            if (row) await table.put({ ...row, deletedAt: new Date().toISOString() } as never);
          }
          // Until the authoritative feed applies cascades, derived projections
          // cannot claim a complete post-delete view. Keep the sync cursor.
          if (
            match &&
            ['folders', 'tasks', 'time-points', 'workflows', 'workflow-stages'].includes(match[1]!)
          )
            await context.db.syncMeta.put({ key: 'v2:read-invalidated', value: uuidv7() });
        }
        const placement = /^\/placements\/([^/]+)$/.exec(pathname ?? '');
        if (placement) await context.db.placements.delete(placement[1]!);
      }
    });
  } catch {
    // A failed local cache write must not make an otherwise successful API call fail.
  }
}

export async function readLocal(path: string): Promise<unknown | undefined> {
  const context = activeContext;
  if (!context) return undefined;
  return context.db.transaction('r', entityTables(context.db), () =>
    readLocalInTransaction(context.db, path),
  );
}

/** A missing row in a partial cache is not an authoritative empty response. */
export async function readCachedV2(path: string): Promise<unknown | undefined> {
  const context = activeContext;
  if (!context) return undefined;
  return context.db.transaction('r', entityTables(context.db), async () => {
    const complete = await context.db.syncMeta.get('v2:cursor');
    if (await context.db.syncMeta.get('v2:read-invalidated')) return undefined;
    const [pathname = '', query = ''] = path.split('?');
    const params = new URLSearchParams(query);
    // These query shapes are the ones the local projection implements. Search,
    // cursor paging and unknown filters must not silently become unfiltered lists.
    const allowed =
      pathname === '/tree/children'
        ? ['parentFolderId', 'limit', 'cursor']
        : pathname === '/time-points'
          ? ['type', 'from', 'to']
          : pathname === '/time-points/placement-counts'
            ? ['type', 'from', 'to']
            : pathname === '/today'
              ? ['localDate']
              : /^\/tasks\/[^/]+$/.test(pathname)
                ? ['view']
                : [];
    if ([...params.keys()].some((key) => !allowed.includes(key))) return undefined;
    if (params.has('view') && params.get('view') !== 'summary') return undefined;
    if (params.get('view') === 'summary' && /^\/tasks\/[^/]+$/.test(pathname)) {
      const task = await context.db.tasks.get(pathname.slice(7));
      return task && 'parentFolderId' in task && !task.deletedAt ? { task } : undefined;
    }
    if (!complete || (await context.db.syncMeta.get('v2:bootstrap'))) {
      const pageKey = directoryPageKey(path);
      if (pageKey) {
        // A cached d1 continuation belongs to the old folder sort order.
        // Let the Hub expire it even if an exact page is still on disk.
        if (/^(?:local\.)?d1\./.test(params.get('cursor') ?? '')) return undefined;
        const stored = await context.db.syncMeta.get(pageKey);
        if (!stored) return undefined;
        const { page } = JSON.parse(stored.value) as {
          page: { items: TreeItemDto[]; parentFolderId: string | null; nextCursor: string | null };
        };
        const items: TreeItemDto[] = [];
        for (const item of page.items) {
          const row =
            item.kind === 'FOLDER'
              ? await context.db.folders.get(item.folder.id)
              : await context.db.tasks.get(item.task.id);
          if (!row) return undefined;
          if (
            row.deletedAt ||
            !('parentFolderId' in row) ||
            row.parentFolderId !== page.parentFolderId
          )
            continue;
          items.push(
            item.kind === 'FOLDER'
              ? {
                  ...item,
                  folder: cleanFolder(row as LocalFolder),
                  aggregate: cleanAggregate(item.aggregate),
                }
              : { ...item, task: row as LocalTreeTask },
          );
        }
        // Only local writes extend membership; preview/bootstrap rows do not.
        if (!params.has('cursor')) {
          const local = (await readLocalInTransaction(
            context.db,
            `/v2/tree/children?parentFolderId=${page.parentFolderId ?? 'root'}`,
          )) as { items: TreeItemDto[] };
          const seen = new Set(
            items.map((item) => (item.kind === 'FOLDER' ? item.folder.id : item.task.id)),
          );
          for (const item of local.items) {
            const row = item.kind === 'FOLDER' ? item.folder : item.task;
            if ('pendingSync' in row && row.pendingSync && !seen.has(row.id)) items.push(item);
          }
        }
        return { ...page, items, cached: true };
      }
      if (/^\/folders\/[^/]+\/path$/.test(pathname)) {
        const stored = await context.db.syncMeta.get(`v2:directory-path:/v2${pathname}`);
        return stored ? JSON.parse(stored.value).page : undefined;
      }
      if (pathname !== '/today') return undefined;
      const date = params.get('localDate');
      const stored = date ? await context.db.syncMeta.get(`v2:today:${date}`) : undefined;
      if (!stored) return undefined;
      const coverage = JSON.parse(stored.value) as {
        pointId: string | null;
        placementIds: string[];
      };
      // A successful local date/placement creation extends the covered page.
      // An unrelated preview/snapshot row does not establish page membership.
      const pendingPoint = await context.db.timePoints
        .where('[type+localDate]')
        .equals(['DATE', date!])
        .filter((row) => row.pendingSync === true && !row.deletedAt)
        .first();
      const pointId = pendingPoint?.id ?? coverage.pointId;
      if (!pointId) return { point: null, items: [] };
      const point = pendingPoint ?? (await context.db.timePoints.get(pointId));
      if (!point || point.deletedAt) return undefined;
      const covered = new Set(coverage.placementIds);
      const placements = await context.db.placements.where('timePointId').equals(pointId).toArray();
      const present = new Set(placements.map((row) => row.id));
      if (coverage.placementIds.some((id) => !present.has(id))) return undefined;
      const items = [];
      for (const placement of sortByRank(
        placements.filter(
          (row) => !row.deletedAt && (covered.has(row.id) || row.pendingSync === true),
        ),
      )) {
        const task = await context.db.tasks.get(placement.taskId);
        if (!task) return undefined;
        if (!task.deletedAt) items.push({ ...placement, task });
      }
      return { point, items };
    }
    return readLocalInTransaction(context.db, `/v2${path}`);
  });
}

export async function applyOfflineWrite(
  path: string,
  method: string,
  init: RequestInit,
  headers: Headers,
): Promise<OfflineResult | undefined> {
  const context = activeContext;
  if (!context) return undefined;
  const body = parseBody(init.body);
  const mutationId = headers.get('Idempotency-Key');
  const clientId = headers.get('X-Client-Id') ?? context.clientId;
  if (!mutationId || !clientId) return undefined;
  const cleanPath = path.split('?')[0] ?? path;
  const now = new Date().toISOString();
  const timestamp = () => new Date().toISOString();

  if (cleanPath.startsWith('/v2/'))
    return applyOfflineV2Write(
      context,
      mutationId,
      clientId,
      cleanPath.slice(3),
      method,
      body,
      now,
    );

  if (method === 'POST' && cleanPath === '/projects') {
    const projectId = uuidv7();
    const name = boundedTrimmedString(body['name'], 160, '项目名称无效');
    const taskPrefix = boundedTrimmedString(body['taskPrefix'], 10, '项目代号无效').toUpperCase();
    if (!/^[A-Z][A-Z0-9]{1,9}$/.test(taskPrefix)) throw new Error('项目代号无效');
    const project: ProjectDto = {
      id: projectId,
      name,
      taskPrefix,
      rank: nextRank(await context.db.projects.toArray()),
      version: 1,
      createdAt: now,
      updatedAt: now,
    };
    return enqueue(
      context,
      mutationId,
      clientId,
      'project.create',
      projectId,
      null,
      { ...body, __localId: projectId },
      async () => {
        await context.db.projects.put({ ...project, pendingSync: true });
        return project;
      },
    );
  }

  if (method === 'POST' && cleanPath === '/tasks') {
    const taskId = uuidv7();
    const projectId =
      body['projectId'] === undefined ? null : optionalNullableString(body['projectId']);
    if (projectId) {
      const project = await context.db.projects.get(projectId);
      if (!project) throw new Error('本地项目不存在');
    }
    const task = createLocalTask(
      taskId,
      body,
      now,
      (await context.db.tasks.toArray()) as LocalTaskDto[],
    );
    const note: NoteDto = {
      id: uuidv7(),
      taskId,
      contentMarkdown: '',
      version: 1,
      updatedAt: now,
    };
    return enqueue(
      context,
      mutationId,
      clientId,
      'task.create',
      taskId,
      null,
      { ...body, __localId: taskId, __localNoteId: note.id },
      async () => {
        await context.db.tasks.put({ ...task, pendingSync: true });
        await context.db.notes.put({ ...note, pendingSync: true });
        return task;
      },
    );
  }

  if (method === 'POST' && cleanPath === '/time-points/date') {
    const localDate = requiredString(body['localDate']);
    validateLocalDate(localDate);
    const existing = (await context.db.timePoints.toArray()).find(
      (point) => point.type === 'DATE' && point.localDate === localDate && !point.deletedAt,
    );
    if (existing) return { value: existing };
    const point = createLocalTimePoint(uuidv7(), 'DATE', localDate, undefined, now);
    return enqueue(
      context,
      mutationId,
      clientId,
      'timePoint.date.create',
      point.id,
      null,
      { ...body, __localId: point.id },
      async () => {
        await context.db.timePoints.put({ ...point, pendingSync: true });
        return point;
      },
    );
  }

  if (method === 'POST' && cleanPath === '/time-points/events') {
    const title = boundedTrimmedString(body['title'], 200, '时间点名称无效');
    const point = createLocalTimePoint(uuidv7(), 'EVENT', undefined, title, now);
    return enqueue(
      context,
      mutationId,
      clientId,
      'timePoint.event.create',
      point.id,
      null,
      { ...body, __localId: point.id },
      async () => {
        await context.db.timePoints.put({ ...point, pendingSync: true });
        return point;
      },
    );
  }

  if (method === 'POST' && cleanPath === '/placements') {
    const taskId = requiredString(body['taskId']);
    const timePointId = requiredString(body['timePointId']);
    const task = await context.db.tasks.get(taskId);
    const point = await context.db.timePoints.get(timePointId);
    if (!task || task.deletedAt) throw new Error('任务不存在');
    if (!point || point.deletedAt) throw new Error('时间点不存在');
    const existing = (await context.db.placements.toArray()).find(
      (placement) => placement.taskId === taskId && placement.timePointId === timePointId,
    );
    if (existing) return { value: existing };
    const placement: PlacementDto = {
      id: uuidv7(),
      taskId,
      timePointId,
      rank: nextRank(
        (await context.db.placements.toArray()).filter(
          (candidate) => candidate.timePointId === timePointId,
        ),
      ),
      version: 1,
      createdAt: now,
      updatedAt: now,
    };
    return enqueue(
      context,
      mutationId,
      clientId,
      'placement.create',
      placement.id,
      null,
      { ...body, __localId: placement.id },
      async () => {
        await context.db.placements.put({ ...placement, pendingSync: true });
        return placement;
      },
    );
  }

  const taskUpdate = /^\/tasks\/([^/]+)$/.exec(cleanPath);
  if (method === 'PATCH' && taskUpdate) {
    const taskId = taskUpdate[1]!;
    const task = await getTask(context.db, taskId);
    assertBaseVersion(task.version, body['baseVersion']);
    const nextProjectId =
      body['projectId'] === null || typeof body['projectId'] === 'string'
        ? (body['projectId'] as string | null)
        : task.projectId;
    const nextCategory = typeof body['category'] === 'string' ? body['category'] : task.category;
    validateTaskFields(
      nextProjectId,
      nextCategory,
      body['title'],
      body['priority'],
      body['status'],
    );
    if (nextProjectId) {
      const project = await context.db.projects.get(nextProjectId);
      if (!project) throw new Error('本地项目不存在');
    }
    const next = updateLocalTask(task, body, timestamp());
    return enqueue(
      context,
      mutationId,
      clientId,
      'task.update',
      taskId,
      task.version,
      body,
      async () => {
        await context.db.tasks.put({ ...next, pendingSync: true });
        return next;
      },
    );
  }

  const taskNoteUpdate = /^\/tasks\/([^/]+)\/note$/.exec(cleanPath);
  if (method === 'PUT' && taskNoteUpdate) {
    const taskId = taskNoteUpdate[1]!;
    const note = await getNote(context.db, taskId);
    assertBaseVersion(note.version, body['baseVersion']);
    const next: NoteDto = {
      ...note,
      contentMarkdown: markdownString(body['contentMarkdown']),
      version: note.version + 1,
      updatedAt: timestamp(),
    };
    return enqueue(
      context,
      mutationId,
      clientId,
      'note.update',
      taskId,
      note.version,
      body,
      async () => {
        await context.db.notes.put({ ...next, pendingSync: true });
        return next;
      },
    );
  }

  const taskAction = /^\/tasks\/([^/]+)\/(duplicate)$/.exec(cleanPath);
  if (method === 'POST' && taskAction) {
    const taskId = taskAction[1]!;
    const action = taskAction[2]!;
    if (action === 'duplicate') {
      const source = await getTask(context.db, taskId);
      const sourceNote = await getNote(context.db, taskId);
      const duplicate: LocalTaskDto = {
        ...source,
        id: uuidv7(),
        referenceId: null,
        status: 'TODO',
        completedAt: null,
        rank: nextRank(
          (await context.db.tasks.toArray()).filter(
            (candidate) =>
              candidate.projectId === source.projectId && candidate.category === source.category,
          ),
        ),
        version: 1,
        createdAt: timestamp(),
        updatedAt: timestamp(),
        pendingSync: true,
      };
      const note: LocalNote = {
        ...sourceNote,
        id: uuidv7(),
        taskId: duplicate.id,
        version: 1,
        updatedAt: duplicate.createdAt,
        pendingSync: true,
      };
      return enqueue(
        context,
        mutationId,
        clientId,
        'task.duplicate',
        taskId,
        null,
        { __localTaskId: duplicate.id, __localNoteId: note.id },
        async () => {
          await context.db.tasks.put(duplicate);
          await context.db.notes.put(note);
          return { task: duplicate, note };
        },
      );
    }
    void action;
    throw new Error('v1 归档写入已关闭');
  }

  if (method === 'POST' && cleanPath === '/tasks/reorder') {
    const ids = requiredStringArray(body['ids']);
    if (new Set(ids).size !== ids.length) throw new Error('本地排序列表不能有重复项');
    const tasks = await context.db.tasks.toArray();
    const selected = ids.map((id) => tasks.find((task) => task.id === id));
    const first = selected[0];
    if (
      !first ||
      selected.some(
        (task) => !task || task.projectId !== first.projectId || task.category !== first.category,
      )
    )
      throw new Error('只能在同一任务分组内排序');
    const expected = tasks.filter(
      (task) => task.projectId === first.projectId && task.category === first.category,
    );
    if (expected.length !== ids.length || expected.some((task) => !ids.includes(task.id)))
      throw new Error('任务排序列表必须包含整个活动分组');
    return enqueue(
      context,
      mutationId,
      clientId,
      'task.reorder',
      clientId,
      null,
      { ...body, ids },
      async () => {
        const updated = selected.map((task, index) => ({
          ...task!,
          rank: String((index + 1) * 1024),
          version: task!.version + 1,
          updatedAt: timestamp(),
          pendingSync: true,
        }));
        await context.db.tasks.bulkPut(updated);
        return updated;
      },
    );
  }

  const projectUpdate = /^\/projects\/([^/]+)$/.exec(cleanPath);
  if (method === 'PATCH' && projectUpdate) {
    const projectId = projectUpdate[1]!;
    const project = await context.db.projects.get(projectId);
    if (!project) throw new Error('本地项目不存在');
    assertBaseVersion(project.version, body['baseVersion']);
    const name =
      typeof body['name'] === 'string'
        ? boundedTrimmedString(body['name'], 160, '项目名称无效')
        : project.name;
    const taskPrefix =
      typeof body['taskPrefix'] === 'string'
        ? boundedTrimmedString(body['taskPrefix'], 10, '项目代号无效').toUpperCase()
        : project.taskPrefix;
    if (!/^[A-Z][A-Z0-9]{1,9}$/.test(taskPrefix)) throw new Error('项目代号无效');
    if (
      taskPrefix !== project.taskPrefix &&
      (await context.db.tasks.toArray()).some((task) => task.projectId === projectId)
    )
      throw new Error('项目已有任务后不能修改代号');
    const next: ProjectDto = {
      ...project,
      name,
      taskPrefix,
      version: project.version + 1,
      updatedAt: timestamp(),
    };
    return enqueue(
      context,
      mutationId,
      clientId,
      'project.update',
      projectId,
      project.version,
      body,
      async () => {
        await context.db.projects.put({ ...next, pendingSync: true });
        return next;
      },
    );
  }

  if (method === 'POST' && /^\/projects\/[^/]+\/(archive|restore)$/.test(cleanPath)) {
    // The archive mechanism was removed; these v1 writes are closed.
    throw new Error('v1 归档写入已关闭');
  }

  if (method === 'POST' && cleanPath === '/projects/reorder') {
    const ids = requiredStringArray(body['ids']);
    if (new Set(ids).size !== ids.length) throw new Error('本地排序列表不能有重复项');
    const projects = await context.db.projects.toArray();
    const selected = ids.map((id) => projects.find((project) => project.id === id));
    if (selected.some((project) => !project)) throw new Error('本地项目不存在');
    const expected = projects;
    if (expected.length !== ids.length || expected.some((project) => !ids.includes(project.id)))
      throw new Error('项目排序列表必须包含整个活动列表');
    return enqueue(
      context,
      mutationId,
      clientId,
      'project.reorder',
      clientId,
      null,
      { ...body, ids },
      async () => {
        const updated = selected.map((project, index) => ({
          ...project!,
          rank: String((index + 1) * 1024),
          version: project!.version + 1,
          updatedAt: timestamp(),
          pendingSync: true,
        }));
        await context.db.projects.bulkPut(updated);
        return updated;
      },
    );
  }

  const pointUpdate = /^\/time-points\/([^/]+)$/.exec(cleanPath);
  if (method === 'PATCH' && pointUpdate) {
    const pointId = pointUpdate[1]!;
    const point = await context.db.timePoints.get(pointId);
    if (!point || point.type !== 'EVENT') throw new Error('本地事件不存在');
    assertBaseVersion(point.version, body['baseVersion']);
    const title = boundedTrimmedString(body['title'], 200, '时间点名称无效');
    const next: TimePointDto = {
      ...point,
      title,
      version: point.version + 1,
      updatedAt: timestamp(),
    };
    return enqueue(
      context,
      mutationId,
      clientId,
      'timePoint.update',
      pointId,
      point.version,
      body,
      async () => {
        await context.db.timePoints.put({ ...next, pendingSync: true });
        return next;
      },
    );
  }

  const pointAction = /^\/time-points\/([^/]+)\/(reach)$/.exec(cleanPath);
  if (method === 'POST' && pointAction) {
    const pointId = pointAction[1]!;
    const action = pointAction[2]!;
    const point = await context.db.timePoints.get(pointId);
    if (!point || point.type !== 'EVENT') throw new Error('本地事件不存在');
    assertBaseVersion(point.version, body['baseVersion']);
    const next: TimePointDto = {
      ...point,
      reachedAt: action === 'reach' ? (point.reachedAt ?? timestamp()) : point.reachedAt,
      version: point.version + 1,
      updatedAt: timestamp(),
    };
    return enqueue(
      context,
      mutationId,
      clientId,
      `timePoint.${action}`,
      pointId,
      point.version,
      body,
      async () => {
        await context.db.timePoints.put({ ...next, pendingSync: true });
        return next;
      },
    );
  }

  if (method === 'POST' && cleanPath === '/time-points/events/reorder') {
    const ids = requiredStringArray(body['ids']);
    if (new Set(ids).size !== ids.length) throw new Error('本地排序列表不能有重复项');
    const points = await context.db.timePoints.toArray();
    const selected = ids.map((id) => points.find((point) => point.id === id));
    if (selected.some((point) => !point || point.type !== 'EVENT'))
      throw new Error('本地事件不存在');
    const expected = points.filter((point) => point.type === 'EVENT' && !point.deletedAt);
    if (expected.length !== ids.length || expected.some((point) => !ids.includes(point.id)))
      throw new Error('时间点排序列表必须包含整个活动列表');
    return enqueue(
      context,
      mutationId,
      clientId,
      'timePoint.reorder',
      clientId,
      null,
      { ...body, ids },
      async () => {
        const updated = selected.map((point, index) => ({
          ...point!,
          rank: String((index + 1) * 1024),
          version: point!.version + 1,
          updatedAt: timestamp(),
          pendingSync: true,
        }));
        await context.db.timePoints.bulkPut(updated);
        return updated;
      },
    );
  }

  const placementDelete = /^\/placements\/([^/]+)$/.exec(cleanPath);
  if (method === 'DELETE' && placementDelete) {
    const placementId = placementDelete[1]!;
    const placement = await context.db.placements.get(placementId);
    if (!placement) throw new Error('本地安排不存在');
    assertBaseVersion(placement.version, body['baseVersion']);
    return enqueue(
      context,
      mutationId,
      clientId,
      'placement.remove',
      placementId,
      placement.version,
      body,
      async () => {
        await context.db.placements.delete(placementId);
        return undefined;
      },
    );
  }

  const placementAction = /^\/placements\/([^/]+)\/(copy|move)$/.exec(cleanPath);
  if (method === 'POST' && placementAction) {
    const placementId = placementAction[1]!;
    const action = placementAction[2]!;
    const source = await context.db.placements.get(placementId);
    if (!source) throw new Error('本地安排不存在');
    const targetTimePointId = requiredString(body['timePointId']);
    if (action === 'move' && targetTimePointId === source.timePointId)
      throw new Error('安排已经位于目标时间点');
    const target = await context.db.timePoints.get(targetTimePointId);
    if (!target || target.deletedAt) throw new Error('目标时间点不存在');
    const existing = (await context.db.placements.toArray()).find(
      (candidate) =>
        candidate.taskId === source.taskId && candidate.timePointId === targetTimePointId,
    );
    if (action === 'copy' && existing) return { value: existing };
    const next =
      existing ??
      createLocalPlacement(
        uuidv7(),
        source.taskId,
        targetTimePointId,
        nextRank(
          (await context.db.placements.toArray()).filter(
            (candidate) => candidate.timePointId === targetTimePointId,
          ),
        ),
        timestamp(),
      );
    return enqueue(
      context,
      mutationId,
      clientId,
      `placement.${action}`,
      placementId,
      action === 'move' ? source.version : null,
      { ...body, __localId: next.id },
      async () => {
        if (!existing) await context.db.placements.put({ ...next, pendingSync: true });
        if (action === 'move') await context.db.placements.delete(placementId);
        return {
          placement: next,
          ...(action === 'move'
            ? { sourcePlacementId: placementId, existed: Boolean(existing) }
            : {}),
        };
      },
    );
  }

  const placementReorder = /^\/time-points\/([^/]+)\/placements\/reorder$/.exec(cleanPath);
  if (method === 'POST' && placementReorder) {
    const ids = requiredStringArray(body['ids']);
    if (new Set(ids).size !== ids.length) throw new Error('本地排序列表不能有重复项');
    const placements = await context.db.placements.toArray();
    const selected = ids.map((id) => placements.find((placement) => placement.id === id));
    if (selected.some((placement) => !placement || placement.timePointId !== placementReorder[1]))
      throw new Error('本地安排不存在');
    const expected = placements.filter(
      (placement) => placement.timePointId === placementReorder[1],
    );
    if (expected.length !== ids.length || expected.some((placement) => !ids.includes(placement.id)))
      throw new Error('安排排序列表必须包含整个时间点列表');
    return enqueue(
      context,
      mutationId,
      clientId,
      'placement.reorder',
      placementReorder[1]!,
      null,
      { ...body, ids },
      async () => {
        const updated = selected.map((placement, index) => ({
          ...placement!,
          rank: String((index + 1) * 1024),
          version: placement!.version + 1,
          updatedAt: timestamp(),
          pendingSync: true,
        }));
        await context.db.placements.bulkPut(updated);
        return updated;
      },
    );
  }

  if (method === 'PATCH' && cleanPath === '/settings') {
    const settings = await context.db.settings.toCollection().first();
    if (!settings) throw new Error('本地设置不存在');
    assertBaseVersion(settings.version, body['baseVersion']);
    if (typeof body['timezone'] === 'string' && !isValidIanaTimezone(body['timezone']))
      throw new Error('无效的 IANA 时区');
    if (
      body['defaultCaptureTarget'] !== undefined &&
      body['defaultCaptureTarget'] !== 'GLOBAL_MISC' &&
      body['defaultCaptureTarget'] !== 'RECENT_CONTEXT'
    )
      throw new Error('默认捕获位置无效');
    const next: SettingsDto = {
      ...settings,
      ...(typeof body['timezone'] === 'string' ? { timezone: body['timezone'] } : {}),
      ...(body['weekStartsOn'] === 0 || body['weekStartsOn'] === 1
        ? { weekStartsOn: body['weekStartsOn'] }
        : {}),
      ...(typeof body['defaultCaptureTarget'] === 'string'
        ? { defaultCaptureTarget: body['defaultCaptureTarget'] }
        : {}),
      version: settings.version + 1,
      updatedAt: timestamp(),
    };
    return enqueue(
      context,
      mutationId,
      clientId,
      'settings.update',
      settings.ownerId,
      settings.version,
      body,
      async () => {
        await context.db.settings.put(next);
        return next;
      },
    );
  }

  return undefined;
}

async function applyOfflineV2Write(
  context: LocalContext,
  mutationId: string,
  clientId: string,
  path: string,
  method: string,
  body: Record<string, unknown>,
  now: string,
): Promise<OfflineResult | undefined> {
  const db = context.db;
  const timestamp = () => new Date().toISOString();
  const payload = Object.fromEntries(Object.entries(body).filter(([key]) => key !== 'baseVersion'));
  const task = async (id: string): Promise<LocalTreeTask> => {
    const row = await db.tasks.get(id);
    const treeRow = row as LocalTreeTask | undefined;
    if (!treeRow || treeRow.parentFolderId === undefined) throw new Error('本地 v2 任务不存在');
    return treeRow;
  };
  const folder = async (id: string): Promise<LocalFolder> => {
    const row = await db.folders.get(id);
    if (!row) throw new Error('本地 v2 文件夹不存在');
    return row as LocalFolder;
  };
  const baseVersion = typeof body['baseVersion'] === 'number' ? body['baseVersion'] : null;
  const enqueueV2 = (
    command: string,
    entityId: string,
    version: number | null,
    commandPayload: Record<string, unknown>,
    write: () => Promise<unknown>,
    additionalImageIds: LocalImageIds = {},
  ) =>
    enqueue(
      context,
      mutationId,
      clientId,
      command,
      entityId,
      version,
      commandPayload,
      write,
      additionalImageIds,
    );

  if (method === 'POST' && path === '/folders') {
    const id = typeof body['id'] === 'string' ? body['id'] : uuidv7();
    const parentFolderId =
      body['parentFolderId'] === null ? null : requiredString(body['parentFolderId']);
    if (parentFolderId) await folder(parentFolderId);
    const title = boundedTrimmedString(body['title'], 160, '文件夹名称无效');
    const folders = await db.folders.toArray();
    const created: LocalFolder = {
      id,
      parentFolderId,
      title,
      rank: nextRank(folders.filter((candidate) => candidate.parentFolderId === parentFolderId)),
      version: 1,
      createdAt: now,
      updatedAt: now,
      pendingSync: true,
    };
    return enqueueV2('folder.create', id, null, { parentFolderId, title }, async () => {
      await db.folders.put(created);
      return created;
    });
  }

  const folderUpdate = /^\/folders\/([^/]+)$/.exec(path);
  if (method === 'PATCH' && folderUpdate) {
    const current = cleanFolder(await folder(folderUpdate[1]!));
    if (body['title'] === undefined) {
      if (body['status'] !== undefined) return { value: current };
      throw new Error('文件夹更新内容无效');
    }
    assertBaseVersion(current.version, baseVersion);
    const next: LocalFolder = {
      ...current,
      title: boundedTrimmedString(body['title'], 160, '文件夹名称无效'),
      version: current.version + 1,
      updatedAt: timestamp(),
      pendingSync: true,
    };
    return enqueueV2(
      'folder.update',
      current.id,
      current.version,
      { title: next.title },
      async () => {
        await db.folders.put(next);
        return next;
      },
    );
  }

  const treeMove = path === '/tree/items/move' && method === 'POST';
  if (treeMove) {
    if (!isRecord(body['item'])) throw new Error('目录项无效');
    const item = body['item'];
    const kind = item['kind'] === 'FOLDER' || item['kind'] === 'TASK' ? item['kind'] : null;
    const id = typeof item['id'] === 'string' ? item['id'] : null;
    if (!kind || !id) throw new Error('目录项无效');
    const targetParent =
      body['parentFolderId'] === null ? null : requiredString(body['parentFolderId']);
    if (targetParent) await folder(targetParent);
    const current = kind === 'FOLDER' ? await folder(id) : await task(id);
    assertBaseVersion(current.version, baseVersion);
    const beforeId =
      isRecord(body['before']) && typeof body['before']['id'] === 'string'
        ? body['before']['id']
        : null;
    const afterId =
      isRecord(body['after']) && typeof body['after']['id'] === 'string'
        ? body['after']['id']
        : null;
    const rawExpectedStatus = body['expectedStatus'];
    const expectedStatus =
      rawExpectedStatus === 'TODO' ||
      rawExpectedStatus === 'IN_PROGRESS' ||
      rawExpectedStatus === 'DONE'
        ? rawExpectedStatus
        : undefined;
    if (kind === 'TASK' && expectedStatus === undefined) throw new Error('任务状态无效');
    const folderCandidates =
      kind === 'FOLDER'
        ? (await db.folders.toArray()).filter(
            (candidate) =>
              candidate.parentFolderId === targetParent &&
              candidate.id !== id &&
              !candidate.deletedAt,
          )
        : [];
    const taskCandidates =
      kind === 'TASK'
        ? (await db.tasks.toArray())
            .map((candidate) => candidate as LocalTreeTask)
            .filter(
              (candidate) =>
                candidate.parentFolderId === targetParent &&
                candidate.id !== id &&
                !candidate.deletedAt &&
                candidate.status === expectedStatus,
            )
        : [];
    const ordered = [
      ...folderCandidates.map((row) => ({ id: row.id, rank: row.rank, kind: 'FOLDER' as const })),
      ...taskCandidates.map((row) => ({ id: row.id, rank: row.rank, kind: 'TASK' as const })),
    ].sort(
      (left, right) =>
        compareRank(left, right) ||
        (left.kind === right.kind ? 0 : left.kind === 'FOLDER' ? -1 : 1) ||
        left.id.localeCompare(right.id),
    );
    const moved = { ...current, parentFolderId: targetParent };
    const plan = planSiblingRankMove(
      [...ordered, { id: current.id, rank: current.rank }],
      id,
      beforeId,
      afterId,
    );
    const allRows: Array<LocalFolder | LocalTreeTask> = [
      ...folderCandidates,
      ...taskCandidates,
      moved,
    ];
    const changed = withPlannedRanks(allRows, plan, timestamp());
    const next = changed.find((row) => row.id === id)!;
    const kindById = new Map(ordered.map((row) => [row.id, row.kind]));
    kindById.set(id, kind);
    const folderIds = changed
      .filter((row) => kindById.get(row.id) === 'FOLDER')
      .map((row) => row.id);
    const taskIds = changed.filter((row) => kindById.get(row.id) === 'TASK').map((row) => row.id);
    const commandPayload: Record<string, unknown> = {
      ...payload,
      item: { kind, id },
      parentFolderId: targetParent,
    };
    if (kind === 'FOLDER') delete commandPayload['expectedStatus'];
    return enqueueV2(
      'tree.move',
      id,
      current.version,
      commandPayload,
      async () => {
        for (const row of changed) {
          if (kindById.get(row.id) === 'FOLDER') await db.folders.put(row as LocalFolder);
          else await db.tasks.put(row as LocalTreeTask);
        }
        return next;
      },
      { folders: folderIds, tasks: taskIds },
    );
  }

  // Deleting a whole folder tree is online-only: it is irreversible and needs a
  // server-signed preview token. Fail closed here so the user sees clear
  // guidance instead of a generic network error. This must run before the
  // DELETE guard because the UI previews first.
  if (method === 'POST' && /^\/folders\/[^/]+\/delete-preview$/.test(path)) {
    throw new ApiError(
      'OFFLINE_TREE_DELETE_FORBIDDEN',
      '离线状态禁止删除整棵目录及其内容；请恢复网络并在线预览后再执行永久删除。',
      { suggestion: 'RETRY_ONLINE' },
      400,
    );
  }
  if (method === 'DELETE' && /^\/folders\/[^/]+\/tree$/.test(path)) {
    throw new ApiError(
      'OFFLINE_TREE_DELETE_FORBIDDEN',
      '离线状态禁止删除整棵目录及其内容；请恢复网络并在线预览后再执行永久删除。',
      { suggestion: 'RETRY_ONLINE' },
      400,
    );
  }

  // Batch rollover needs the authoritative set of the source date's active
  // placements, which offline cache cannot prove is current. Refuse rather than
  // create a divergent local batch that would later conflict on sync.
  if (method === 'POST' && /^\/dates\/[^/]+\/rollover$/.test(path)) {
    throw new ApiError(
      'OFFLINE_ROLLOVER_FORBIDDEN',
      '离线状态无法批量安排到明天；请恢复网络后重试。',
      { suggestion: 'RETRY_ONLINE' },
      400,
    );
  }
  if (method === 'POST' && path === '/rollovers/undo') {
    throw new ApiError(
      'OFFLINE_ROLLOVER_FORBIDDEN',
      '离线状态无法撤销批量安排；请恢复网络后重试。',
      { suggestion: 'RETRY_ONLINE' },
      400,
    );
  }

  if (method === 'POST' && path === '/tasks') {
    const id = typeof body['id'] === 'string' ? body['id'] : uuidv7();
    const parentFolderId =
      body['parentFolderId'] === null ? null : requiredString(body['parentFolderId']);
    const title = boundedTrimmedString(body['title'], 500, '任务标题无效');
    const tasks = (await db.tasks.toArray()).map((candidate) => candidate as LocalTreeTask);
    const created: LocalTreeTask = {
      id,
      referenceId: `TASK-LOCAL-${id.slice(-8)}`,
      parentFolderId,
      title,
      status: 'TODO',
      rank: nextRank(tasks.filter((candidate) => candidate.parentFolderId === parentFolderId)),
      version: 1,
      completedAt: null,
      createdAt: now,
      updatedAt: now,
      pendingSync: true,
    };
    const note: LocalNote = {
      id: typeof body['noteId'] === 'string' ? body['noteId'] : uuidv7(),
      taskId: id,
      contentMarkdown: '',
      version: 1,
      updatedAt: now,
      pendingSync: true,
    };
    const localDate =
      body['localDate'] === undefined ? undefined : requiredString(body['localDate']);
    if (localDate !== undefined) validateLocalDate(localDate);
    const existingPoint = localDate
      ? (await db.timePoints.toArray()).find(
          (candidate) =>
            candidate.type === 'DATE' && candidate.localDate === localDate && !candidate.deletedAt,
        )
      : undefined;
    const point = localDate
      ? (existingPoint ??
        createLocalTimePoint(
          typeof body['datePointId'] === 'string' ? body['datePointId'] : uuidv7(),
          'DATE',
          localDate,
          undefined,
          now,
        ))
      : undefined;
    const placement: LocalPlacement | undefined = point
      ? {
          id: typeof body['placementId'] === 'string' ? body['placementId'] : uuidv7(),
          taskId: id,
          timePointId: point.id,
          rank: nextRank(
            (await db.placements.toArray()).filter(
              (candidate) => candidate.timePointId === point.id && !candidate.deletedAt,
            ),
          ),
          version: 1,
          createdAt: now,
          updatedAt: now,
          pendingSync: true,
        }
      : undefined;
    return enqueueV2(
      'task.create',
      id,
      null,
      {
        parentFolderId,
        title,
        noteId: note.id,
        localDate,
        datePointId: body['datePointId'] ?? point?.id,
        placementId: placement?.id,
        __localNoteId: note.id,
        __localTimePointId: point?.id,
        __localPlacementId: placement?.id,
      },
      async () => {
        await db.tasks.put(created);
        await db.notes.put(note);
        if (point && !existingPoint) await db.timePoints.put({ ...point, pendingSync: true });
        if (placement) await db.placements.put(placement);
        return {
          task: created,
          note,
          ...(point ? { point } : {}),
          ...(placement ? { placement } : {}),
        };
      },
    );
  }

  const taskUpdate = /^\/tasks\/([^/]+)$/.exec(path);
  if (method === 'PATCH' && taskUpdate) {
    const current = await task(taskUpdate[1]!);
    assertBaseVersion(current.version, baseVersion);
    const nextStatus =
      body['status'] === 'TODO' || body['status'] === 'IN_PROGRESS' || body['status'] === 'DONE'
        ? body['status']
        : current.status;
    const next: LocalTreeTask = {
      ...current,
      title:
        body['title'] === undefined
          ? current.title
          : boundedTrimmedString(body['title'], 500, '任务标题无效'),
      status: nextStatus,
      completedAt: nextStatus === 'DONE' ? (current.completedAt ?? timestamp()) : null,
      version: current.version + 1,
      updatedAt: timestamp(),
      pendingSync: true,
    };
    return enqueueV2(
      'task.update',
      current.id,
      current.version,
      { title: next.title, status: next.status },
      async () => {
        await db.tasks.put(next);
        return next;
      },
    );
  }
  const taskNote = /^\/tasks\/([^/]+)\/note$/.exec(path);
  if (method === 'PATCH' && taskNote) {
    const note = await db.notes.where('taskId').equals(taskNote[1]!).first();
    if (!note) throw new Error('本地备注不存在');
    assertBaseVersion(note.version, baseVersion);
    const next: LocalNote = {
      ...note,
      contentMarkdown: markdownString(body['contentMarkdown']),
      version: note.version + 1,
      updatedAt: timestamp(),
      pendingSync: true,
    };
    return enqueueV2(
      'note.update',
      taskNote[1]!,
      note.version,
      { taskId: taskNote[1], contentMarkdown: next.contentMarkdown },
      async () => {
        await db.notes.put(next);
        return next;
      },
    );
  }
  const taskDelete = /^\/tasks\/([^/]+)$/.exec(path);
  if (method === 'DELETE' && taskDelete) {
    const current = await task(taskDelete[1]!);
    assertBaseVersion(current.version, baseVersion);
    const deletedAt = timestamp();
    const notes = (await db.notes.where('taskId').equals(current.id).toArray()) as LocalNote[];
    const steps = (await db.taskSteps.where('taskId').equals(current.id).toArray()).filter(
      (step) => !step.deletedAt,
    );
    const placements = (await db.placements.where('taskId').equals(current.id).toArray()).filter(
      (placement) => !placement.deletedAt,
    );
    const memberships = (await db.workflowTaskMemberships.toArray()).filter(
      (membership) => membership.taskId === current.id && !membership.deletedAt,
    );
    const next: LocalTreeTask = {
      ...current,
      deletedAt,
      version: current.version + 1,
      updatedAt: deletedAt,
      pendingSync: true,
    };
    return enqueueV2('task.delete', current.id, current.version, {}, async () => {
      await db.tasks.put(next);
      await db.notes.bulkPut(
        notes.map((note) => ({
          ...note,
          deletedAt,
          version: note.version + 1,
          updatedAt: deletedAt,
          pendingSync: true,
        })),
      );
      await db.taskSteps.bulkPut(
        steps.map((step) => ({
          ...step,
          deletedAt,
          version: step.version + 1,
          updatedAt: deletedAt,
          pendingSync: true,
        })),
      );
      await db.placements.bulkPut(
        placements.map((placement) => ({
          ...placement,
          deletedAt,
          version: placement.version + 1,
          updatedAt: deletedAt,
          pendingSync: true,
        })),
      );
      await db.workflowTaskMemberships.bulkPut(
        memberships.map((membership) => ({
          ...membership,
          deletedAt,
          version: membership.version + 1,
          updatedAt: deletedAt,
          pendingSync: true,
        })),
      );
      return next;
    });
  }
  const taskDuplicate = /^\/tasks\/([^/]+)\/duplicate$/.exec(path);
  if (method === 'POST' && taskDuplicate) {
    const source = await task(taskDuplicate[1]!);
    const sourceNote = await db.notes.where('taskId').equals(source.id).first();
    const copiedTaskId = uuidv7();
    const copiedNoteId = uuidv7();
    const sourceSteps = (await db.taskSteps.where('taskId').equals(source.id).toArray()).filter(
      (step) => !step.deletedAt,
    );
    const copiedStepIds = sourceSteps.map(() => uuidv7());
    const copiedTask: LocalTreeTask = {
      ...source,
      id: copiedTaskId,
      referenceId: `TASK-LOCAL-${copiedTaskId.slice(-8)}`,
      title: source.title,
      status: 'TODO',
      rank: nextRank(
        (await db.tasks.toArray())
          .map((candidate) => candidate as LocalTreeTask)
          .filter((candidate) => candidate.parentFolderId === source.parentFolderId),
      ),
      version: 1,
      completedAt: null,
      createdAt: now,
      updatedAt: now,
      pendingSync: true,
    };
    const copiedNote: LocalNote = {
      id: copiedNoteId,
      taskId: copiedTaskId,
      contentMarkdown: sourceNote?.contentMarkdown ?? '',
      version: 1,
      updatedAt: now,
      pendingSync: true,
    };
    const copiedSteps: LocalTaskStep[] = sourceSteps.map((step, index) => ({
      ...step,
      id: copiedStepIds[index]!,
      taskId: copiedTaskId,
      status: 'TODO',
      completedAt: null,
      rank: String((index + 1) * 1024),
      version: 1,
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
      pendingSync: true,
    }));
    return enqueueV2(
      'task.duplicate',
      source.id,
      null,
      {
        taskId: copiedTaskId,
        noteId: copiedNoteId,
        stepIds: copiedStepIds,
        __localTaskId: copiedTaskId,
        __localNoteId: copiedNoteId,
      },
      async () => {
        await db.tasks.put(copiedTask);
        await db.notes.put(copiedNote);
        await db.taskSteps.bulkPut(copiedSteps);
        return { task: copiedTask, note: copiedNote, steps: copiedSteps };
      },
    );
  }

  const taskSteps = /^\/tasks\/([^/]+)\/steps$/.exec(path);
  if (method === 'POST' && taskSteps) {
    const taskRow = await task(taskSteps[1]!);
    const id = typeof body['id'] === 'string' ? body['id'] : uuidv7();
    const title = boundedTrimmedString(body['title'], 500, '步骤标题无效');
    const noteMarkdown = markdownString(body['noteMarkdown'] ?? '');
    const step: LocalTaskStep = {
      id,
      taskId: taskRow.id,
      title,
      noteMarkdown,
      status: 'TODO',
      rank: nextRank(await db.taskSteps.where('taskId').equals(taskRow.id).toArray()),
      completedAt: null,
      version: 1,
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
      pendingSync: true,
    };
    return enqueueV2(
      'taskStep.create',
      id,
      null,
      { taskId: taskRow.id, title, noteMarkdown },
      async () => {
        await db.taskSteps.put(step);
        return step;
      },
    );
  }
  const stepUpdate = /^\/task-steps\/([^/]+)$/.exec(path);
  if (method === 'PATCH' && stepUpdate) {
    const current = await db.taskSteps.get(stepUpdate[1]!);
    if (!current || current.deletedAt) throw new Error('本地步骤不存在');
    assertBaseVersion(current.version, baseVersion);
    const nextStatus =
      body['status'] === 'TODO' || body['status'] === 'IN_PROGRESS' || body['status'] === 'DONE'
        ? body['status']
        : current.status;
    const next: LocalTaskStep = {
      ...current,
      title:
        body['title'] === undefined
          ? current.title
          : boundedTrimmedString(body['title'], 500, '步骤标题无效'),
      noteMarkdown:
        body['noteMarkdown'] === undefined
          ? current.noteMarkdown
          : markdownString(body['noteMarkdown']),
      status: nextStatus,
      completedAt: nextStatus === 'DONE' ? (current.completedAt ?? timestamp()) : null,
      version: current.version + 1,
      updatedAt: timestamp(),
      pendingSync: true,
    };
    return enqueueV2(
      'taskStep.update',
      current.id,
      current.version,
      { title: next.title, noteMarkdown: next.noteMarkdown, status: next.status },
      async () => {
        await db.taskSteps.put(next);
        return next;
      },
    );
  }
  const stepMove = /^\/task-steps\/([^/]+)\/move$/.exec(path);
  if (method === 'POST' && stepMove) {
    const current = await db.taskSteps.get(stepMove[1]!);
    if (!current || current.deletedAt) throw new Error('本地步骤不存在');
    assertBaseVersion(current.version, baseVersion);
    const beforeId =
      body['beforeId'] === null
        ? null
        : typeof body['beforeId'] === 'string'
          ? body['beforeId']
          : undefined;
    const afterId =
      body['afterId'] === null
        ? null
        : typeof body['afterId'] === 'string'
          ? body['afterId']
          : undefined;
    const siblings = (await db.taskSteps.where('taskId').equals(current.taskId).toArray()).filter(
      (step) => step.id !== current.id && !step.deletedAt,
    );
    const plan = planSiblingRankMove(
      [...siblings, current].sort(compareRank),
      current.id,
      beforeId,
      afterId,
    );
    const changed = withPlannedRanks([...siblings, current], plan, timestamp());
    const next = changed.find((step) => step.id === current.id)!;
    return enqueueV2(
      'taskStep.move',
      current.id,
      current.version,
      { beforeId, afterId },
      async () => {
        await db.taskSteps.bulkPut(changed);
        return next;
      },
      { taskSteps: [...plan.keys()] },
    );
  }
  const stepDelete = /^\/task-steps\/([^/]+)$/.exec(path);
  if (method === 'DELETE' && stepDelete) {
    const current = await db.taskSteps.get(stepDelete[1]!);
    if (!current || current.deletedAt) throw new Error('本地步骤不存在');
    assertBaseVersion(current.version, baseVersion);
    const next: LocalTaskStep = {
      ...current,
      deletedAt: timestamp(),
      version: current.version + 1,
      updatedAt: timestamp(),
      pendingSync: true,
    };
    return enqueueV2('taskStep.delete', current.id, current.version, {}, async () => {
      await db.taskSteps.put(next);
      return next;
    });
  }

  if (method === 'POST' && path === '/workflows') {
    const id = typeof body['id'] === 'string' ? body['id'] : uuidv7();
    const stageId = uuidv7();
    const name = boundedTrimmedString(body['name'], 200, '流程名称无效');
    const workflow: LocalWorkflow = {
      id,
      name,
      rank: nextRank(await db.workflows.toArray()),
      version: 1,
      createdAt: now,
      updatedAt: now,
      pendingSync: true,
    };
    const stage: LocalWorkflowStage = {
      id: stageId,
      workflowId: id,
      name: '阶段 1',
      rank: '1024',
      version: 1,
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
      pendingSync: true,
    };
    return enqueueV2('workflow.create', id, null, { name, defaultStageId: stageId }, async () => {
      await db.workflows.put(workflow);
      await db.workflowStages.put(stage);
      return { ...workflow, stages: [{ ...stage, tasks: [] }] };
    });
  }
  const workflowUpdate = /^\/workflows\/([^/]+)$/.exec(path);
  if (method === 'PATCH' && workflowUpdate) {
    const current = await db.workflows.get(workflowUpdate[1]!);
    if (!current || current.deletedAt) throw new Error('本地流程不存在');
    assertBaseVersion(current.version, baseVersion);
    const next: LocalWorkflow = {
      ...current,
      name: boundedTrimmedString(body['name'], 200, '流程名称无效'),
      version: current.version + 1,
      updatedAt: timestamp(),
      pendingSync: true,
    };
    return enqueueV2(
      'workflow.update',
      current.id,
      current.version,
      { name: next.name },
      async () => {
        await db.workflows.put(next);
        return next;
      },
    );
  }
  const workflowDelete = /^\/workflows\/([^/]+)$/.exec(path);
  if (method === 'DELETE' && workflowDelete) {
    const current = await db.workflows.get(workflowDelete[1]!);
    if (!current || current.deletedAt) throw new Error('本地流程不存在');
    assertBaseVersion(current.version, baseVersion);
    const at = timestamp();
    const next: LocalWorkflow = {
      ...current,
      deletedAt: at,
      version: current.version + 1,
      updatedAt: at,
      pendingSync: true,
    };
    return enqueueV2('workflow.delete', current.id, current.version, {}, async () => {
      await db.workflows.put(next);
      const stages = await db.workflowStages.where('workflowId').equals(current.id).toArray();
      const stageIds = new Set(stages.map((stage) => stage.id));
      await db.workflowStages.bulkPut(
        stages.map((stage) => ({
          ...stage,
          deletedAt: at,
          version: stage.version + 1,
          updatedAt: at,
          pendingSync: true,
        })),
      );
      const memberships = (
        await db.workflowTaskMemberships.where('workflowId').equals(current.id).toArray()
      ).filter((membership) => stageIds.has(membership.stageId));
      await db.workflowTaskMemberships.bulkPut(
        memberships.map((membership) => ({
          ...membership,
          deletedAt: at,
          version: membership.version + 1,
          updatedAt: at,
          pendingSync: true,
        })),
      );
      return next;
    });
  }
  const workflowStages = /^\/workflows\/([^/]+)\/stages$/.exec(path);
  if (method === 'POST' && workflowStages) {
    const workflow = await db.workflows.get(workflowStages[1]!);
    if (!workflow || workflow.deletedAt) throw new Error('本地流程不可用');
    const id = typeof body['id'] === 'string' ? body['id'] : uuidv7();
    const name = boundedTrimmedString(body['name'], 200, '阶段名称无效');
    const stage: LocalWorkflowStage = {
      id,
      workflowId: workflow.id,
      name,
      rank: nextRank(await db.workflowStages.where('workflowId').equals(workflow.id).toArray()),
      version: 1,
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
      pendingSync: true,
    };
    return enqueueV2(
      'workflowStage.create',
      id,
      null,
      { workflowId: workflow.id, name },
      async () => {
        await db.workflowStages.put(stage);
        return stage;
      },
    );
  }
  const stageUpdate = /^\/workflow-stages\/([^/]+)$/.exec(path);
  if (method === 'PATCH' && stageUpdate) {
    const current = await db.workflowStages.get(stageUpdate[1]!);
    if (!current || current.deletedAt) throw new Error('本地阶段不存在');
    assertBaseVersion(current.version, baseVersion);
    const next: LocalWorkflowStage = {
      ...current,
      name: boundedTrimmedString(body['name'], 200, '阶段名称无效'),
      version: current.version + 1,
      updatedAt: timestamp(),
      pendingSync: true,
    };
    return enqueueV2(
      'workflowStage.update',
      current.id,
      current.version,
      { name: next.name },
      async () => {
        await db.workflowStages.put(next);
        return next;
      },
    );
  }
  const stageMove = /^\/workflow-stages\/([^/]+)\/move$/.exec(path);
  if (method === 'POST' && stageMove) {
    const current = await db.workflowStages.get(stageMove[1]!);
    const beforeId =
      body['beforeId'] === null
        ? null
        : typeof body['beforeId'] === 'string'
          ? body['beforeId']
          : undefined;
    const afterId =
      body['afterId'] === null
        ? null
        : typeof body['afterId'] === 'string'
          ? body['afterId']
          : undefined;
    if (!current || current.deletedAt) throw new Error('本地阶段不存在');
    assertBaseVersion(current.version, baseVersion);
    const siblings = (
      await db.workflowStages.where('workflowId').equals(current.workflowId).toArray()
    ).filter((stage) => stage.id !== current.id && !stage.deletedAt);
    const plan = planSiblingRankMove(
      [...siblings, current].sort(compareRank),
      current.id,
      beforeId,
      afterId,
    );
    const changed = withPlannedRanks([...siblings, current], plan, timestamp());
    const next = changed.find((stage) => stage.id === current.id)!;
    return enqueueV2(
      'workflowStage.move',
      current.id,
      current.version,
      { beforeId, afterId },
      async () => {
        await db.workflowStages.bulkPut(changed);
        return next;
      },
      { workflowStages: [...plan.keys()] },
    );
  }
  const stageDelete = /^\/workflow-stages\/([^/]+)$/.exec(path);
  if (method === 'DELETE' && stageDelete) {
    const current = await db.workflowStages.get(stageDelete[1]!);
    if (!current || current.deletedAt) throw new Error('本地阶段不存在');
    assertBaseVersion(current.version, baseVersion);
    const at = timestamp();
    const next: LocalWorkflowStage = {
      ...current,
      deletedAt: at,
      version: current.version + 1,
      updatedAt: at,
      pendingSync: true,
    };
    return enqueueV2('workflowStage.delete', current.id, current.version, {}, async () => {
      await db.workflowStages.put(next);
      const memberships = await db.workflowTaskMemberships
        .where('stageId')
        .equals(current.id)
        .toArray();
      await db.workflowTaskMemberships.bulkPut(
        memberships.map((membership) => ({
          ...membership,
          deletedAt: at,
          version: membership.version + 1,
          updatedAt: at,
          pendingSync: true,
        })),
      );
      return next;
    });
  }
  const addWorkflowTask = /^\/workflow-stages\/([^/]+)\/tasks$/.exec(path);
  if (method === 'POST' && addWorkflowTask) {
    const stage = await db.workflowStages.get(addWorkflowTask[1]!);
    const taskRow = typeof body['taskId'] === 'string' ? await task(body['taskId']) : null;
    if (!stage || stage.deletedAt || !taskRow) throw new Error('流程阶段或任务不可用');
    const workflow = await db.workflows.get(stage.workflowId);
    if (!workflow || workflow.deletedAt) throw new Error('本地流程不可用');
    const duplicate = (
      await db.workflowTaskMemberships.where('workflowId').equals(workflow.id).toArray()
    ).find((membership) => membership.taskId === taskRow.id && !membership.deletedAt);
    if (duplicate) return { value: duplicate };
    const id = typeof body['id'] === 'string' ? body['id'] : uuidv7();
    const membership: LocalWorkflowTaskMembership = {
      id,
      workflowId: workflow.id,
      stageId: stage.id,
      taskId: taskRow.id,
      rank: nextRank(await db.workflowTaskMemberships.where('stageId').equals(stage.id).toArray()),
      version: 1,
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
      pendingSync: true,
    };
    return enqueueV2(
      'workflowTask.add',
      id,
      null,
      { workflowId: workflow.id, stageId: stage.id, taskId: taskRow.id },
      async () => {
        await db.workflowTaskMemberships.put(membership);
        return membership;
      },
    );
  }
  const membershipMove = /^\/workflow-memberships\/([^/]+)\/move$/.exec(path);
  if (method === 'POST' && membershipMove) {
    const current = await db.workflowTaskMemberships.get(membershipMove[1]!);
    const stageId = requiredString(body['stageId']);
    const stage = await db.workflowStages.get(stageId);
    if (
      !current ||
      current.deletedAt ||
      !stage ||
      stage.deletedAt ||
      stage.workflowId !== current.workflowId
    )
      throw new Error('目标流程阶段无效');
    assertBaseVersion(current.version, baseVersion);
    const beforeId =
      body['beforeId'] === null
        ? null
        : typeof body['beforeId'] === 'string'
          ? body['beforeId']
          : undefined;
    const afterId =
      body['afterId'] === null
        ? null
        : typeof body['afterId'] === 'string'
          ? body['afterId']
          : undefined;
    const siblings = (
      await db.workflowTaskMemberships.where('stageId').equals(stageId).toArray()
    ).filter((membership) => membership.id !== current.id && !membership.deletedAt);
    const moved = { ...current, stageId };
    const plan = planSiblingRankMove(
      [...siblings, moved].sort(compareRank),
      current.id,
      beforeId,
      afterId,
    );
    const changed = withPlannedRanks([...siblings, moved], plan, timestamp());
    const next = changed.find((membership) => membership.id === current.id)!;
    return enqueueV2(
      'workflowTask.move',
      current.id,
      current.version,
      { stageId, beforeId, afterId },
      async () => {
        await db.workflowTaskMemberships.bulkPut(changed);
        return next;
      },
      { workflowTaskMemberships: [...plan.keys()] },
    );
  }
  const membershipDelete = /^\/workflow-memberships\/([^/]+)$/.exec(path);
  if (method === 'DELETE' && membershipDelete) {
    const current = await db.workflowTaskMemberships.get(membershipDelete[1]!);
    if (!current || current.deletedAt) throw new Error('本地流程任务不存在');
    assertBaseVersion(current.version, baseVersion);
    const next: LocalWorkflowTaskMembership = {
      ...current,
      deletedAt: timestamp(),
      version: current.version + 1,
      updatedAt: timestamp(),
      pendingSync: true,
    };
    return enqueueV2('workflowTask.remove', current.id, current.version, {}, async () => {
      await db.workflowTaskMemberships.put(next);
      return next;
    });
  }

  if (method === 'POST' && path === '/time-points/date') {
    const localDate = requiredString(body['localDate']);
    validateLocalDate(localDate);
    const existing = (await db.timePoints.toArray()).find(
      (point) => point.type === 'DATE' && point.localDate === localDate && !point.deletedAt,
    );
    if (existing) return { value: existing };
    const point = createLocalTimePoint(uuidv7(), 'DATE', localDate, undefined, now);
    return enqueueV2('timePoint.date.create', point.id, null, { localDate }, async () => {
      await db.timePoints.put({ ...point, pendingSync: true });
      return point;
    });
  }
  if (method === 'POST' && path === '/time-points/events') {
    const point = createLocalTimePoint(
      uuidv7(),
      'EVENT',
      undefined,
      boundedTrimmedString(body['title'], 200, '时间点名称无效'),
      now,
    );
    return enqueueV2('timePoint.event.create', point.id, null, { title: point.title }, async () => {
      await db.timePoints.put({ ...point, pendingSync: true });
      return point;
    });
  }
  const pointUpdate = /^\/time-points\/([^/]+)$/.exec(path);
  if (method === 'PATCH' && pointUpdate) {
    const current = await db.timePoints.get(pointUpdate[1]!);
    if (!current || current.type !== 'EVENT') throw new Error('本地事件不存在');
    assertBaseVersion(current.version, baseVersion);
    const next: LocalTimePoint = {
      ...current,
      title: boundedTrimmedString(body['title'], 200, '时间点名称无效'),
      version: current.version + 1,
      updatedAt: timestamp(),
      pendingSync: true,
    };
    return enqueueV2(
      'timePoint.update',
      current.id,
      current.version,
      { title: next.title },
      async () => {
        await db.timePoints.put(next);
        return next;
      },
    );
  }
  const pointAction = /^\/time-points\/([^/]+)\/(reach|unreach)$/.exec(path);
  if (method === 'POST' && pointAction) {
    const current = await db.timePoints.get(pointAction[1]!);
    if (!current || current.type !== 'EVENT') throw new Error('本地事件不存在');
    assertBaseVersion(current.version, baseVersion);
    const action = pointAction[2]!;
    const next: LocalTimePoint = {
      ...current,
      reachedAt: action === 'reach' ? (current.reachedAt ?? timestamp()) : null,
      version: current.version + 1,
      updatedAt: timestamp(),
      pendingSync: true,
    };
    return enqueueV2(`timePoint.${action}`, current.id, current.version, {}, async () => {
      await db.timePoints.put(next);
      return next;
    });
  }
  const pointDelete = /^\/time-points\/([^/]+)$/.exec(path);
  if (method === 'DELETE' && pointDelete) {
    const current = await db.timePoints.get(pointDelete[1]!);
    if (!current || current.type !== 'EVENT') throw new Error('本地事件不存在');
    assertBaseVersion(current.version, baseVersion);
    const at = timestamp();
    const next: LocalTimePoint = {
      ...current,
      deletedAt: at,
      version: current.version + 1,
      updatedAt: at,
      pendingSync: true,
    };
    return enqueueV2('timePoint.delete', current.id, current.version, {}, async () => {
      await db.timePoints.put(next);
      const placements = await db.placements
        .where('timePointId')
        .equals(current.id)
        .toArray()
        .then((rows) => rows.filter((row) => !row.deletedAt));
      await db.placements.bulkPut(
        placements.map((placement) => ({
          ...placement,
          deletedAt: at,
          version: placement.version + 1,
          updatedAt: at,
          pendingSync: true,
        })),
      );
      return next;
    });
  }
  if (method === 'POST' && path === '/time-points/events/reorder') {
    const ids = requiredStringArray(body['ids']);
    const points = await db.timePoints.toArray();
    const selected = ids.map((id) => points.find((point) => point.id === id));
    if (selected.some((point) => !point || point.type !== 'EVENT'))
      throw new Error('本地事件不存在');
    return enqueueV2('timePoint.reorder', clientId, null, { ids }, async () => {
      const updated = selected.map((point, index) => ({
        ...point!,
        rank: String((index + 1) * 1024),
        version: point!.version + 1,
        updatedAt: timestamp(),
        pendingSync: true,
      }));
      await db.timePoints.bulkPut(updated);
      return updated;
    });
  }

  if (method === 'POST' && path === '/placements') {
    const taskId = requiredString(body['taskId']);
    const timePointId = requiredString(body['timePointId']);
    const taskRow = await task(taskId);
    const point = await db.timePoints.get(timePointId);
    if (taskRow.deletedAt || !point || point.deletedAt) throw new Error('任务或时间点不可安排');
    const existing = (await db.placements.toArray()).find(
      (candidate) => candidate.taskId === taskId && candidate.timePointId === timePointId,
    );
    if (existing) return { value: existing };
    const placement: LocalPlacement = {
      id: uuidv7(),
      taskId,
      timePointId,
      rank: nextRank(
        (await db.placements.toArray()).filter(
          (candidate) => candidate.timePointId === timePointId,
        ),
      ),
      version: 1,
      createdAt: now,
      updatedAt: now,
      pendingSync: true,
    };
    return enqueueV2('placement.create', placement.id, null, { taskId, timePointId }, async () => {
      await db.placements.put(placement);
      return { placement, existed: false };
    });
  }
  const placementDelete = /^\/placements\/([^/]+)$/.exec(path);
  if (method === 'DELETE' && placementDelete) {
    const current = await db.placements.get(placementDelete[1]!);
    if (!current) throw new Error('本地安排不存在');
    assertBaseVersion(current.version, baseVersion);
    const next = {
      ...current,
      deletedAt: timestamp(),
      version: current.version + 1,
      updatedAt: timestamp(),
      pendingSync: true,
    };
    return enqueueV2('placement.remove', current.id, current.version, {}, async () => {
      await db.placements.put(next);
      return next;
    });
  }
  const placementAction = /^\/placements\/([^/]+)\/(move|copy)$/.exec(path);
  if (method === 'POST' && placementAction) {
    const current = await db.placements.get(placementAction[1]!);
    const targetTimePointId = requiredString(body['timePointId']);
    if (!current) throw new Error('本地安排不存在');
    const target = await db.timePoints.get(targetTimePointId);
    if (!target || target.deletedAt) throw new Error('目标时间点不可用');
    if (placementAction[2] === 'move') assertBaseVersion(current.version, baseVersion);
    const duplicate = (await db.placements.toArray()).find(
      (candidate) =>
        candidate.taskId === current.taskId && candidate.timePointId === targetTimePointId,
    );
    if (duplicate && placementAction[2] === 'copy') return { value: duplicate };
    const next: LocalPlacement = duplicate ?? {
      id: uuidv7(),
      taskId: current.taskId,
      timePointId: targetTimePointId,
      rank: nextRank(
        (await db.placements.toArray()).filter(
          (candidate) => candidate.timePointId === targetTimePointId,
        ),
      ),
      version: 1,
      createdAt: timestamp(),
      updatedAt: timestamp(),
      pendingSync: true,
    };
    return enqueueV2(
      `placement.${placementAction[2]}`,
      current.id,
      placementAction[2] === 'move' ? current.version : null,
      { timePointId: targetTimePointId, __localId: next.id },
      async () => {
        if (!duplicate) await db.placements.put(next);
        if (placementAction[2] === 'move') await db.placements.delete(current.id);
        return { placement: next, existed: Boolean(duplicate) };
      },
    );
  }
  const placementReorder = /^\/time-points\/([^/]+)\/placements\/reorder$/.exec(path);
  if (method === 'POST' && placementReorder) {
    const ids = requiredStringArray(body['ids']);
    const placements = await db.placements.toArray();
    const selected = ids.map((id) => placements.find((placement) => placement.id === id));
    if (selected.some((placement) => !placement || placement.timePointId !== placementReorder[1]))
      throw new Error('本地安排不存在');
    return enqueueV2(
      'placement.reorder',
      placementReorder[1]!,
      null,
      { timePointId: placementReorder[1], ids },
      async () => {
        const updated = selected.map((placement, index) => ({
          ...placement!,
          rank: String((index + 1) * 1024),
          version: placement!.version + 1,
          updatedAt: timestamp(),
          pendingSync: true,
        }));
        await db.placements.bulkPut(updated);
        return updated;
      },
    );
  }

  if (method === 'PATCH' && path === '/settings') {
    const current = await db.settings.toCollection().first();
    if (!current) throw new Error('本地设置不存在');
    assertBaseVersion(current.version, baseVersion);
    const target = body['defaultCaptureTarget'];
    if (target !== undefined && target !== 'ROOT' && target !== 'RECENT_FOLDER')
      throw new Error('默认捕获位置无效');
    const next: V2SettingsDto = {
      ...current,
      timezone: typeof body['timezone'] === 'string' ? body['timezone'] : current.timezone,
      weekStartsOn:
        body['weekStartsOn'] === 0 || body['weekStartsOn'] === 1
          ? body['weekStartsOn']
          : current.weekStartsOn,
      defaultCaptureTarget:
        target === 'ROOT' || target === 'RECENT_FOLDER'
          ? target
          : (current.defaultCaptureTarget as V2SettingsDto['defaultCaptureTarget']),
      version: current.version + 1,
      updatedAt: timestamp(),
    };
    return enqueueV2(
      'settings.update',
      current.ownerId,
      current.version,
      {
        timezone: next.timezone,
        weekStartsOn: next.weekStartsOn,
        defaultCaptureTarget: next.defaultCaptureTarget,
      },
      async () => {
        await db.settings.put(next);
        return next;
      },
    );
  }
  return undefined;
}

async function enqueue(
  context: LocalContext,
  mutationId: string,
  clientId: string,
  command: string,
  entityId: string,
  baseVersion: number | null,
  payload: Record<string, unknown>,
  write: () => Promise<unknown>,
  additionalImageIds: LocalImageIds = {},
): Promise<OfflineResult> {
  const item: OutboxItem = {
    mutationId,
    clientId,
    command,
    entityId,
    baseVersion,
    occurredAt: new Date().toISOString(),
    payload,
    attempts: 0,
    nextAttemptAt: Date.now(),
  };
  const value = await context.db.transaction('rw', entityTables(context.db), async () => {
    if (activeContext !== context) throw new DOMException('会话已变化', 'AbortError');
    const beforeImage = await captureLocalStateImage(
      context.db,
      command,
      entityId,
      payload,
      additionalImageIds,
    );
    if (command === 'task.update' || command === 'note.update') {
      const table = command === 'task.update' ? 'tasks' : 'notes';
      const row = beforeImage.rows.find((candidate) => candidate.table === table);
      if (!isRecord(row?.value) || row.value['version'] !== baseVersion)
        throw new ApiError('VERSION_CONFLICT', '本地数据已变化，请重新打开后编辑', null, 409);
    }
    const result = await write();
    const afterImage = await captureLocalStateImage(
      context.db,
      command,
      entityId,
      payload,
      additionalImageIds,
    );
    item.beforeImage = beforeImage;
    item.afterImage = afterImage;
    await context.db.outbox.add(item);
    return result;
  });
  if (typeof window !== 'undefined') window.dispatchEvent(new Event('devtodo:outbox-changed'));
  return { value };
}

async function cacheResponseInTransaction(
  db: DevTodoDatabase,
  path: string,
  value: unknown,
): Promise<void> {
  const [pathname = ''] = path.split('?');
  if (pathname.startsWith('/v2/')) {
    await cacheV2ResponseInTransaction(db, pathname, value);
    return;
  }
  if (pathname === '/me' && isRecord(value)) {
    const settings = value['settings'];
    const user = value['user'];
    if (isRecord(settings)) await db.settings.put(settings as unknown as SettingsDto);
    if (isRecord(user)) await db.syncMeta.put({ key: 'user', value: JSON.stringify(user) });
    return;
  }
  if (pathname === '/settings' && isRecord(value)) {
    await db.settings.put(value as unknown as SettingsDto);
    return;
  }
  if (pathname === '/sync/snapshot' && isRecord(value)) {
    await putSnapshot(db, value);
    return;
  }
  if (pathname === '/projects' && isProjectDto(value)) {
    await db.projects.put(value as ProjectDto);
    return;
  }
  if (pathname === '/projects' && isRecord(value) && Array.isArray(value['items'])) {
    await db.projects.bulkPut(value['items'] as ProjectDto[]);
    return;
  }
  if (pathname === '/tasks' && isTaskDto(value)) {
    await db.tasks.put(value as TaskDto);
    return;
  }
  if (pathname === '/tasks' && isRecord(value) && Array.isArray(value['items'])) {
    await db.tasks.bulkPut(value['items'] as TaskDto[]);
    return;
  }
  if (pathname === '/time-points' && isRecord(value) && Array.isArray(value['items'])) {
    await db.timePoints.bulkPut(value['items'] as TimePointDto[]);
    return;
  }
  if (pathname === '/projects/reorder' && Array.isArray(value)) {
    await db.projects.bulkPut(value as ProjectDto[]);
    return;
  }
  if (pathname === '/tasks/reorder' && Array.isArray(value)) {
    await db.tasks.bulkPut(value as TaskDto[]);
    return;
  }
  if (pathname === '/time-points/events/reorder' && Array.isArray(value)) {
    await db.timePoints.bulkPut(value as TimePointDto[]);
    return;
  }
  if (pathname === '/placements' && isPlacementDto(value)) {
    await db.placements.put(value as PlacementDto);
    return;
  }
  if (pathname?.endsWith('/placements') && isRecord(value) && Array.isArray(value['items'])) {
    const items = value['items'];
    await db.placements.bulkPut(
      items.filter(isRecord).map((item) => stripTask(item) as unknown as PlacementDto),
    );
    for (const item of items) {
      if (isRecord(item) && isRecord(item['task']))
        await db.tasks.put(item['task'] as unknown as TaskDto);
    }
    return;
  }
  if (/^\/time-points\/[^/]+\/placements\/reorder$/.test(pathname ?? '') && Array.isArray(value)) {
    await db.placements.bulkPut(value as PlacementDto[]);
    return;
  }
  if (/^\/tasks\/[^/]+$/.test(pathname ?? '') && isRecord(value) && isTaskDto(value)) {
    await db.tasks.put(value as TaskDto);
    return;
  }
  const taskDuplicate = /^\/tasks\/([^/]+)\/duplicate$/.exec(pathname ?? '');
  if (taskDuplicate && isRecord(value)) {
    if (isRecord(value['task'])) await db.tasks.put(value['task'] as unknown as TaskDto);
    if (isRecord(value['note'])) await db.notes.put(value['note'] as unknown as NoteDto);
    return;
  }
  const placementAction = /^\/placements\/([^/]+)\/(move|copy)$/.exec(pathname ?? '');
  if (placementAction && isRecord(value) && isRecord(value['placement'])) {
    await db.placements.put(value['placement'] as unknown as PlacementDto);
    if (placementAction[2] === 'move' && typeof value['sourcePlacementId'] === 'string')
      await db.placements.delete(value['sourcePlacementId']);
    return;
  }
  const taskDetails = /^\/tasks\/[^/]+$/.test(pathname ?? '');
  if (taskDetails && isRecord(value)) {
    if (isTaskDto(value)) {
      await db.tasks.put(value as TaskDto);
      return;
    }
    if (isRecord(value['task'])) await db.tasks.put(value['task'] as unknown as TaskDto);
    if (isRecord(value['note'])) await db.notes.put(value['note'] as unknown as NoteDto);
    if (Array.isArray(value['placements']))
      await db.placements.bulkPut(value['placements'] as PlacementDto[]);
    return;
  }
  if (/^\/tasks\/[^/]+\/note$/.test(pathname ?? '') && isRecord(value)) {
    await db.notes.put(value as unknown as NoteDto);
    return;
  }
  if (/^\/projects\/[^/]+$/.test(pathname ?? '') && isRecord(value)) {
    await db.projects.put(value as unknown as ProjectDto);
    return;
  }
  const timePointAction = /^\/time-points\/[^/]+\/(reach)$/.exec(pathname ?? '');
  if (timePointAction && isTimePointDto(value)) {
    await db.timePoints.put(value as TimePointDto);
    return;
  }
  if (/^\/time-points\/[^/]+$/.test(pathname ?? '') && isRecord(value)) {
    await db.timePoints.put(value as unknown as TimePointDto);
  }
}

async function cacheV2ResponseInTransaction(
  db: DevTodoDatabase,
  pathname: string,
  value: unknown,
): Promise<void> {
  if (!isRecord(value)) return;
  if (pathname === '/v2/settings') {
    await putCurrent(db.settings, value as unknown as SettingsDto);
    return;
  }
  if (pathname === '/v2/sync/snapshot') {
    await putV2Snapshot(db, value);
    return;
  }
  const items = value['items'];
  if (Array.isArray(items)) {
    for (const item of items) {
      if (!isRecord(item)) continue;
      if (item['kind'] === 'FOLDER' && isRecord(item['folder']))
        await putCurrent(db.folders, cleanFolder(item['folder'] as unknown as LocalFolder));
      else if (item['kind'] === 'TASK' && isRecord(item['task']))
        await putCurrent(db.tasks, item['task'] as unknown as LocalTreeTask);
      else if (typeof item['taskId'] === 'string' && typeof item['timePointId'] === 'string') {
        await putCurrent(db.placements, stripTask(item) as unknown as LocalPlacement);
        if (isRecord(item['task']))
          await putCurrent(db.tasks, item['task'] as unknown as LocalTreeTask);
      } else if (typeof item['id'] === 'string' && typeof item['type'] === 'string')
        await putCurrent(db.timePoints, item as unknown as LocalTimePoint);
      else if (
        pathname === '/v2/folders' &&
        typeof item['parentFolderId'] !== 'undefined' &&
        typeof item['title'] === 'string' &&
        typeof item['rank'] === 'string'
      )
        await putCurrent(db.folders, cleanFolder(item as unknown as LocalFolder));
      else if (
        typeof item['parentFolderId'] !== 'undefined' &&
        typeof item['status'] === 'string' &&
        typeof item['title'] === 'string'
      )
        await putCurrent(db.tasks, item as unknown as LocalTreeTask);
      else if (
        typeof item['parentFolderId'] !== 'undefined' &&
        typeof item['title'] === 'string' &&
        typeof item['rank'] === 'string'
      )
        await putCurrent(db.folders, cleanFolder(item as unknown as LocalFolder));
      else if (typeof item['workflowId'] === 'string' && typeof item['taskId'] === 'string')
        await putCurrent(
          db.workflowTaskMemberships,
          item as unknown as LocalWorkflowTaskMembership,
        );
      else if (typeof item['workflowId'] === 'string' && typeof item['name'] === 'string')
        await putCurrent(db.workflowStages, item as unknown as LocalWorkflowStage);
      else if (typeof item['name'] === 'string' && typeof item['rank'] === 'string')
        await putCurrent(db.workflows, item as unknown as LocalWorkflow);
    }
  }
  if (isRecord(value['task']))
    await putCurrent(db.tasks, value['task'] as unknown as LocalTreeTask);
  if (isRecord(value['point']))
    await putCurrent(db.timePoints, value['point'] as unknown as LocalTimePoint);
  if (isRecord(value['note'])) await putCurrent(db.notes, value['note'] as unknown as LocalNote);
  if (Array.isArray(value['steps']))
    for (const step of value['steps']) await putCurrent(db.taskSteps, step);
  if (Array.isArray(value['placements']))
    for (const placement of value['placements']) await putCurrent(db.placements, placement);
  if (isRecord(value['folder']))
    await putCurrent(db.folders, cleanFolder(value['folder'] as unknown as LocalFolder));
  if (isRecord(value['placement']))
    await putCurrent(db.placements, value['placement'] as unknown as LocalPlacement);
  if (isRecord(value['workflow']))
    await putCurrent(db.workflows, value['workflow'] as unknown as LocalWorkflow);
  if (isRecord(value['stage']))
    await putCurrent(db.workflowStages, value['stage'] as unknown as LocalWorkflowStage);
  if (isRecord(value['membership']))
    await putCurrent(
      db.workflowTaskMemberships,
      value['membership'] as unknown as LocalWorkflowTaskMembership,
    );
  if (typeof value['id'] === 'string' && typeof value['type'] === 'string' && 'localDate' in value)
    await putCurrent(db.timePoints, value as unknown as LocalTimePoint);
  if (
    pathname.startsWith('/v2/folders') &&
    typeof value['id'] === 'string' &&
    typeof value['parentFolderId'] !== 'undefined' &&
    typeof value['title'] === 'string'
  )
    await putCurrent(db.folders, cleanFolder(value as unknown as LocalFolder));
  else if (
    typeof value['id'] === 'string' &&
    typeof value['parentFolderId'] !== 'undefined' &&
    typeof value['title'] === 'string' &&
    typeof value['status'] === 'string'
  )
    await putCurrent(db.tasks, value as unknown as LocalTreeTask);
}

async function putV2Snapshot(db: DevTodoDatabase, value: Record<string, unknown>): Promise<void> {
  const folders = Array.isArray(value['folders'])
    ? (value['folders'] as LocalFolder[]).map(cleanFolder)
    : [];
  const tasks = Array.isArray(value['tasks']) ? (value['tasks'] as LocalTreeTask[]) : [];
  const notes = Array.isArray(value['notes']) ? (value['notes'] as LocalNote[]) : [];
  const taskSteps = Array.isArray(value['taskSteps'])
    ? (value['taskSteps'] as LocalTaskStep[])
    : [];
  const timePoints = Array.isArray(value['timePoints'])
    ? (value['timePoints'] as LocalTimePoint[])
    : [];
  const placements = Array.isArray(value['placements'])
    ? (value['placements'] as LocalPlacement[])
    : [];
  const workflows = Array.isArray(value['workflows'])
    ? (value['workflows'] as LocalWorkflow[])
    : [];
  const workflowStages = Array.isArray(value['workflowStages'])
    ? (value['workflowStages'] as LocalWorkflowStage[])
    : [];
  const workflowTaskMemberships = Array.isArray(value['workflowTaskMemberships'])
    ? (value['workflowTaskMemberships'] as LocalWorkflowTaskMembership[])
    : [];
  await db.folders.bulkPut(folders);
  await db.tasks.bulkPut(tasks);
  await db.notes.bulkPut(notes);
  await db.taskSteps.bulkPut(taskSteps);
  await db.timePoints.bulkPut(timePoints);
  await db.placements.bulkPut(placements);
  await db.workflows.bulkPut(workflows);
  await db.workflowStages.bulkPut(workflowStages);
  await db.workflowTaskMemberships.bulkPut(workflowTaskMemberships);
  if (isRecord(value['settings']))
    await db.settings.put(value['settings'] as unknown as SettingsDto);
  if (typeof value['cursor'] === 'string')
    await db.syncMeta.put({ key: 'v2:cursor', value: value['cursor'] });
}

async function readLocalInTransaction(db: DevTodoDatabase, path: string): Promise<unknown> {
  const [pathname = '', query = ''] = path.split('?');
  const params = new URLSearchParams(query);
  if (pathname.startsWith('/v2/')) return readV2LocalInTransaction(db, pathname.slice(3), params);
  if (pathname === '/me') {
    const userMeta = await db.syncMeta.get('user');
    const settings = await db.settings.toCollection().first();
    if (!userMeta || !settings) return undefined;
    return {
      user: JSON.parse(userMeta.value) as UserDto,
      settings,
      capabilities: { syncProtocolVersion: 1, websocket: true, offline: true },
    };
  }
  if (pathname === '/settings') return db.settings.toCollection().first();
  if (pathname === '/projects/task-counts') {
    const projects = (await db.projects.toArray()).filter((project) => !project.deletedAt);
    const counts = new Map(
      projects.map((project) => [
        project.id,
        { projectId: project.id, openCount: 0, doneCount: 0 },
      ]),
    );
    for (const task of await db.tasks.toArray()) {
      if (task.deletedAt || !task.projectId) continue;
      const count = counts.get(task.projectId);
      if (!count) continue;
      if (task.status === 'DONE') count.doneCount += 1;
      else count.openCount += 1;
    }
    return { items: projects.map((project) => counts.get(project.id)) };
  }
  if (pathname === '/projects') {
    const items = (await db.projects.toArray()).filter((project) => !project.deletedAt);
    return { items: sortByRank(items), nextCursor: null };
  }
  if (pathname === '/tasks') {
    let items = await db.tasks.toArray();
    if (params.has('projectId')) {
      const projectId = params.get('projectId');
      items = items.filter((task) => task.projectId === (projectId === 'null' ? null : projectId));
    }
    if (params.has('category'))
      items = items.filter((task) => task.category === params.get('category'));
    if (params.has('status')) items = items.filter((task) => task.status === params.get('status'));
    items = items.filter((task) => !task.deletedAt);
    const timePointId = params.get('timePointId');
    if (timePointId) {
      const taskIds = new Set(
        (await db.placements.toArray())
          .filter((placement) => placement.timePointId === timePointId)
          .map((placement) => placement.taskId),
      );
      items = items.filter((task) => taskIds.has(task.id));
    }
    return { items: sortByRank(items), nextCursor: null };
  }
  if (pathname === '/search/tasks') {
    const q = (params.get('q') ?? '').trim().toLocaleLowerCase();
    if (!q) return { items: [] };
    const [tasks, projects, notes] = await Promise.all([
      db.tasks.toArray(),
      db.projects.toArray(),
      db.notes.toArray(),
    ]);
    const projectMap = new Map(projects.map((project) => [project.id, project]));
    const noteMap = new Map(notes.map((note) => [note.taskId, note]));
    return {
      items: tasks
        .filter((task) => !task.deletedAt)
        .filter((task) => {
          const project = task.projectId ? projectMap.get(task.projectId) : undefined;
          const note = noteMap.get(task.id);
          return [
            task.title,
            task.referenceId ?? '',
            project?.name ?? '',
            note?.contentMarkdown ?? '',
          ]
            .join('\n')
            .toLocaleLowerCase()
            .includes(q);
        })
        .map((task) => ({
          task,
          project: task.projectId ? (projectMap.get(task.projectId) ?? null) : null,
          note: noteMap.get(task.id) ?? {
            id: '',
            taskId: task.id,
            contentMarkdown: '',
            version: 0,
            updatedAt: task.updatedAt,
          },
        })),
    };
  }
  if (pathname === '/time-points') {
    let items = await db.timePoints.toArray();
    const type = params.get('type');
    if (type) items = items.filter((point) => point.type === type);
    items = items.filter((point) => !point.deletedAt);
    return { items: items.sort(timePointSort), nextCursor: null };
  }
  if (pathname === '/time-points/placement-counts') {
    const type = params.get('type');
    const from = params.get('from');
    const to = params.get('to');
    const points = (await db.timePoints.toArray()).filter(
      (point) =>
        point.type === type &&
        !point.deletedAt &&
        (from === null || (point.localDate ?? '') >= from) &&
        (to === null || (point.localDate ?? '') <= to),
    );
    const tasks = new Map((await db.tasks.toArray()).map((task) => [task.id, task]));
    const counts = new Map(
      points.map((point) => [
        point.id,
        {
          timePointId: point.id,
          localDate: point.localDate,
          totalCount: 0,
          openCount: 0,
          doneCount: 0,
        },
      ]),
    );
    for (const placement of await db.placements.toArray()) {
      const count = counts.get(placement.timePointId);
      const task = tasks.get(placement.taskId);
      if (!count || !task || task.deletedAt) continue;
      count.totalCount += 1;
      if (task.status === 'DONE') count.doneCount += 1;
      else count.openCount += 1;
    }
    return { items: points.map((point) => counts.get(point.id)) };
  }
  if (pathname === '/sync/status') {
    const cursor = (await db.syncMeta.get('cursor'))?.value ?? '0';
    return { cursor, oldestCursor: '0', protocolVersion: 1 };
  }
  const taskDetail = /^\/tasks\/([^/]+)$/.exec(pathname ?? '');
  if (taskDetail) {
    const task = await db.tasks.get(taskDetail[1]!);
    if (!task) return undefined;
    return {
      task,
      note: await getNote(db, task.id),
      placements: (await db.placements.toArray()).filter(
        (placement) => placement.taskId === task.id,
      ),
    };
  }
  const taskNote = /^\/tasks\/([^/]+)\/note$/.exec(pathname ?? '');
  if (taskNote) return getNote(db, taskNote[1]!);
  const projectDetail = /^\/projects\/([^/]+)$/.exec(pathname ?? '');
  if (projectDetail) return db.projects.get(projectDetail[1]!);
  const pointPlacements = /^\/time-points\/([^/]+)\/placements$/.exec(pathname ?? '');
  if (pointPlacements) {
    const tasks = new Map(
      (await db.tasks.toArray()).filter((task) => !task.deletedAt).map((task) => [task.id, task]),
    );
    const items = sortByRank(
      (await db.placements.where('timePointId').equals(pointPlacements[1]!).toArray()).filter(
        (placement) => !placement.deletedAt && tasks.has(placement.taskId),
      ),
    ).map((placement) => ({ ...placement, task: tasks.get(placement.taskId)! }));
    return { items };
  }
  const pointDetail = /^\/time-points\/([^/]+)$/.exec(pathname ?? '');
  if (pointDetail) return db.timePoints.get(pointDetail[1]!);
  if (pathname === '/sync/snapshot') {
    const [projects, tasks, notes, timePoints, placements, settings, cursor] = await Promise.all([
      db.projects.toArray(),
      db.tasks.toArray(),
      db.notes.toArray(),
      db.timePoints.toArray(),
      db.placements.toArray(),
      db.settings.toCollection().first(),
      db.syncMeta.get('cursor'),
    ]);
    if (!settings) return undefined;
    return {
      projects,
      tasks,
      notes,
      timePoints,
      placements,
      settings,
      cursor: cursor?.value ?? '0',
    };
  }
  return undefined;
}

async function readV2LocalInTransaction(
  db: DevTodoDatabase,
  pathname: string,
  params: URLSearchParams,
): Promise<unknown> {
  if (pathname === '/settings') return db.settings.toCollection().first();
  if (pathname === '/today') {
    const date = params.get('localDate');
    if (!date) return undefined;
    const point = await db.timePoints
      .where('[type+localDate]')
      .equals(['DATE', date])
      .filter((row) => !row.deletedAt)
      .first();
    if (!point) return { point: null, items: [] };
    const placements = sortByRank(
      (await db.placements.where('timePointId').equals(point.id).toArray()).filter(
        (row) => !row.deletedAt,
      ),
    );
    const rows = await db.tasks.bulkGet(placements.map((row) => row.taskId));
    const items = placements.flatMap((placement, index) => {
      const task = rows[index];
      return !task || !('parentFolderId' in task) || task.deletedAt ? [] : [{ ...placement, task }];
    });
    return { point, items };
  }
  const folders = (await db.folders.toArray()) as LocalFolder[];
  const tasks = (await db.tasks.toArray())
    .map((row) => row as LocalTreeTask)
    .filter((row) => row.parentFolderId !== undefined);
  const visibleFolder = (folder: LocalFolder) => !folder.deletedAt;
  const visibleTask = (task: LocalTreeTask) => !task.deletedAt;
  const folderById = new Map(folders.map((folder) => [folder.id, folder]));
  const taskById = new Map(tasks.map((task) => [task.id, task]));
  if (pathname === '/folders')
    return {
      items: sortByRank(folders.filter(visibleFolder).map(cleanFolder)),
      nextCursor: null,
    };
  const folderPath = /^\/folders\/([^/]+)\/path$/.exec(pathname);
  if (folderPath) {
    const pathItems: Array<{ id: string; title: string }> = [];
    let current = folderById.get(folderPath[1]!);
    const seen = new Set<string>();
    while (current && !seen.has(current.id)) {
      seen.add(current.id);
      pathItems.unshift({ id: current.id, title: current.title });
      current = current.parentFolderId ? folderById.get(current!.parentFolderId) : undefined;
    }
    return { items: pathItems };
  }
  if (pathname === '/tree/children') {
    const parentFolderId =
      params.get('parentFolderId') === 'root' ? null : params.get('parentFolderId');
    const activeFolders = folders.filter(visibleFolder);
    const childFolders = activeFolders.filter((folder) => folder.parentFolderId === parentFolderId);
    const aggregates = deriveFolderAggregates(
      childFolders.map((folder) => folder.id),
      activeFolders,
      tasks,
    );
    const items = [
      ...childFolders.map((folder) => ({
        kind: 'FOLDER' as const,
        folder: cleanFolder(folder),
        aggregate: cleanAggregate(aggregates.get(folder.id)!),
      })),
      ...tasks
        .filter((task) => visibleTask(task) && task.parentFolderId === parentFolderId)
        .map((task) => ({ kind: 'TASK' as const, task })),
    ];
    if (params.has('limit')) {
      const limit = Number(params.get('limit'));
      if (!Number.isInteger(limit) || limit < 1 || limit > 200) return undefined;
      // Local and server cursors must never cross authorities. Include the
      // projected rows, so pending edits invalidate an in-progress local walk.
      const signature = JSON.stringify(
        items.map((item) => {
          const row = item.kind === 'FOLDER' ? item.folder : item.task;
          return [
            row.id,
            row.version,
            row.rank,
            item.kind === 'FOLDER' ? item.aggregate : item.task.status,
          ];
        }),
      );
      let first = 2166136261;
      let second = 5381;
      for (let index = 0; index < signature.length; index++) {
        const code = signature.charCodeAt(index);
        first = Math.imul(first ^ code, 16777619);
        second = Math.imul(second, 33) ^ code;
      }
      const token = params.get('cursor');
      if (token && !token.startsWith('local.')) return undefined;
      const page = paginateDirectory(
        items as TreeItemDto[],
        {
          owner: db.name.split(':').slice(-1)[0]!,
          parent: parentFolderId,
          revision: `${first >>> 0}:${second >>> 0}`,
        },
        limit,
        token?.slice(6),
      );
      return { ...page, nextCursor: page.nextCursor ? `local.${page.nextCursor}` : null };
    }
    return {
      items: sortTreeItems(items as TreeItemDto[]),
      parentFolderId,
    };
  }
  if (pathname === '/tasks')
    return { items: sortByRank(tasks.filter(visibleTask)), nextCursor: null };
  const taskDetail = /^\/tasks\/([^/]+)$/.exec(pathname);
  if (taskDetail) {
    const task = taskById.get(taskDetail[1]!);
    if (!task || task.deletedAt) return undefined;
    const note = await db.notes.where('taskId').equals(task.id).first();
    const placements = await db.placements
      .where('taskId')
      .equals(task.id)
      .filter((row) => !row.deletedAt)
      .toArray();
    const steps = sortByRank(
      (await db.taskSteps.where('taskId').equals(task.id).toArray()).filter(
        (step) => !step.deletedAt,
      ),
    );
    const folderItems: Array<{ id: string; title: string }> = [];
    let current = task.parentFolderId ? folderById.get(task.parentFolderId) : undefined;
    while (current) {
      folderItems.unshift({ id: current.id, title: current.title });
      current = current.parentFolderId ? folderById.get(current!.parentFolderId) : undefined;
    }
    const workflowRows = await db.workflows.toArray();
    const stageRows = await db.workflowStages.toArray();
    const workflowMemberships = (await db.workflowTaskMemberships.toArray())
      .filter((membership) => membership.taskId === task.id && !membership.deletedAt)
      .flatMap((membership) => {
        const workflow = workflowRows.find((candidate) => candidate.id === membership.workflowId);
        const stage = stageRows.find((candidate) => candidate.id === membership.stageId);
        return workflow && stage
          ? [
              {
                ...membership,
                workflow: { id: workflow.id, name: workflow.name },
                stage: { id: stage.id, name: stage.name },
              },
            ]
          : [];
      });
    return {
      task,
      note: note ?? {
        id: `local-note-${task.id}`,
        taskId: task.id,
        contentMarkdown: '',
        version: 0,
        updatedAt: task.updatedAt,
      },
      steps,
      placements,
      workflowMemberships,
      folderPath: folderItems,
    };
  }
  if (pathname === '/time-points')
    return {
      items: (await db.timePoints.toArray())
        .filter((point) => params.get('type') === null || point.type === params.get('type'))
        .filter((point) => !point.deletedAt)
        .filter(
          (point) =>
            (!params.get('from') || (point.localDate ?? '') >= params.get('from')!) &&
            (!params.get('to') || (point.localDate ?? '') <= params.get('to')!),
        )
        .sort(timePointSort),
    };
  if (pathname === '/time-points/placement-counts') {
    const points = (await db.timePoints.toArray()).filter(
      (point) =>
        (params.get('type') === null || point.type === params.get('type')) &&
        !point.deletedAt &&
        (!params.get('from') || (point.localDate ?? '') >= params.get('from')!) &&
        (!params.get('to') || (point.localDate ?? '') <= params.get('to')!),
    );
    const taskMap = new Map(tasks.filter(visibleTask).map((task) => [task.id, task]));
    const pointIds = new Set(points.map((point) => point.id));
    const counts = new Map<string, { total: number; done: number }>();
    for (const placement of await db.placements.toArray()) {
      if (placement.deletedAt || !pointIds.has(placement.timePointId)) continue;
      const task = taskMap.get(placement.taskId);
      if (!task) continue;
      const count = counts.get(placement.timePointId) ?? { total: 0, done: 0 };
      count.total += 1;
      if (task.status === 'DONE') count.done += 1;
      counts.set(placement.timePointId, count);
    }
    return {
      items: points.map((point) => {
        const count = counts.get(point.id) ?? { total: 0, done: 0 };
        return {
          timePointId: point.id,
          localDate: point.localDate,
          totalCount: count.total,
          openCount: count.total - count.done,
          doneCount: count.done,
        };
      }),
    };
  }
  const pointPlacements = /^\/time-points\/([^/]+)\/placements$/.exec(pathname);
  if (pointPlacements) {
    const taskMap = new Map(tasks.filter(visibleTask).map((task) => [task.id, task]));
    const items = sortByRank(
      (await db.placements.where('timePointId').equals(pointPlacements[1]!).toArray()).filter(
        (placement) => !placement.deletedAt && taskMap.has(placement.taskId),
      ),
    ).map((placement) => ({ ...placement, task: taskMap.get(placement.taskId)! }));
    return { items };
  }
  const pointDetail = /^\/time-points\/([^/]+)$/.exec(pathname);
  if (pointDetail) return db.timePoints.get(pointDetail[1]!);
  if (pathname === '/workflows') {
    const workflows = (await db.workflows.toArray()).filter((workflow) => !workflow.deletedAt);
    const stages = (await db.workflowStages.toArray()).filter((stage) => !stage.deletedAt);
    const memberships = (await db.workflowTaskMemberships.toArray()).filter(
      (membership) => !membership.deletedAt,
    );
    const taskMap = new Map(tasks.filter(visibleTask).map((task) => [task.id, task]));
    const stagesByWorkflow = new Map<string, typeof stages>();
    for (const stage of stages) {
      const group = stagesByWorkflow.get(stage.workflowId);
      if (group) group.push(stage);
      else stagesByWorkflow.set(stage.workflowId, [stage]);
    }
    const membershipsByStage = new Map<string, typeof memberships>();
    for (const membership of memberships) {
      const group = membershipsByStage.get(membership.stageId);
      if (group) group.push(membership);
      else membershipsByStage.set(membership.stageId, [membership]);
    }
    return {
      items: sortByRank(workflows).map((workflow) => ({
        ...workflow,
        stages: sortByRank(stagesByWorkflow.get(workflow.id) ?? []).map((stage) => {
          const stageMemberships = sortByRank(membershipsByStage.get(stage.id) ?? []);
          const stageTasks = stageMemberships.flatMap((membership) => {
            const task = taskMap.get(membership.taskId);
            return task ? [task] : [];
          });
          return {
            ...stage,
            memberships: stageMemberships,
            hiddenTaskCount: stageMemberships.length - stageTasks.length,
            tasks: stageTasks,
          };
        }),
      })),
    };
  }
  if (pathname === '/sync/status')
    return {
      cursor: (await db.syncMeta.get('v2:cursor'))?.value ?? '0',
      oldestCursor: '0',
      protocolVersion: 2,
    };
  if (pathname === '/sync/snapshot') {
    const [
      notes,
      taskSteps,
      timePoints,
      placements,
      workflows,
      workflowStages,
      workflowTaskMemberships,
      settings,
      cursor,
    ] = await Promise.all([
      db.notes.toArray(),
      db.taskSteps.toArray(),
      db.timePoints.toArray(),
      db.placements.toArray(),
      db.workflows.toArray(),
      db.workflowStages.toArray(),
      db.workflowTaskMemberships.toArray(),
      db.settings.toCollection().first(),
      db.syncMeta.get('v2:cursor'),
    ]);
    if (!settings) return undefined;
    return {
      folders,
      tasks,
      notes,
      taskSteps,
      timePoints,
      placements,
      workflows,
      workflowStages,
      workflowTaskMemberships,
      settings: settings as V2SettingsDto,
      cursor: cursor?.value ?? '0',
    };
  }
  return undefined;
}

async function putSnapshot(db: DevTodoDatabase, value: Record<string, unknown>): Promise<void> {
  const projects = Array.isArray(value['projects']) ? (value['projects'] as ProjectDto[]) : [];
  const tasks = Array.isArray(value['tasks']) ? (value['tasks'] as TaskDto[]) : [];
  const notes = Array.isArray(value['notes']) ? (value['notes'] as NoteDto[]) : [];
  const timePoints = Array.isArray(value['timePoints'])
    ? (value['timePoints'] as TimePointDto[])
    : [];
  const placements = Array.isArray(value['placements'])
    ? (value['placements'] as PlacementDto[])
    : [];
  await Promise.all([
    db.projects.bulkPut(projects),
    db.tasks.bulkPut(tasks),
    db.notes.bulkPut(notes),
    db.timePoints.bulkPut(timePoints),
    db.placements.bulkPut(placements),
    isRecord(value['settings'])
      ? db.settings.put(value['settings'] as unknown as SettingsDto)
      : Promise.resolve(),
  ]);
  if (typeof value['cursor'] === 'string')
    await db.syncMeta.put({ key: 'cursor', value: value['cursor'] });
}

function createLocalTask(
  id: string,
  body: Record<string, unknown>,
  now: string,
  existing: LocalTaskDto[],
): LocalTaskDto {
  const projectId =
    body['projectId'] === undefined || body['projectId'] === null
      ? null
      : optionalNullableString(body['projectId']);
  const category = body['category'];
  const priority = body['priority'] ?? 'NONE';
  validateTaskFields(projectId, category, body['title'], priority, undefined);
  const normalizedCategory = category as LocalTaskDto['category'];
  return {
    id,
    referenceId: null,
    projectId,
    category: normalizedCategory,
    title: boundedTrimmedString(body['title'], 500, '任务标题无效'),
    status: 'TODO',
    priority: priority as LocalTaskDto['priority'],
    rank: nextRank(
      existing.filter((task) => task.projectId === projectId && task.category === category),
    ),
    version: 1,
    completedAt: null,
    createdAt: now,
    updatedAt: now,
  };
}

function createLocalTimePoint(
  id: string,
  type: TimePointDto['type'],
  localDate: string | undefined,
  title: string | undefined,
  now: string,
): TimePointDto {
  return {
    id,
    type,
    localDate: localDate ?? null,
    title: title?.trim() ?? null,
    rank: '1024',
    version: 1,
    reachedAt: null,
    createdAt: now,
    updatedAt: now,
  };
}

function createLocalPlacement(
  id: string,
  taskId: string,
  timePointId: string,
  rank: string,
  now: string,
): PlacementDto {
  return { id, taskId, timePointId, rank, version: 1, createdAt: now, updatedAt: now };
}

function updateLocalTask(
  task: LocalTaskDto,
  body: Record<string, unknown>,
  now: string,
): LocalTaskDto {
  const projectId =
    body['projectId'] === null || typeof body['projectId'] === 'string'
      ? (body['projectId'] as string | null)
      : task.projectId;
  const category = typeof body['category'] === 'string' ? body['category'] : task.category;
  const status = (
    typeof body['status'] === 'string' ? body['status'] : task.status
  ) as LocalTaskDto['status'];
  const priority = typeof body['priority'] === 'string' ? body['priority'] : task.priority;
  validateTaskFields(projectId, category, body['title'], priority, status);
  if (body['rank'] !== undefined && !/^[1-9]\d*$/.test(String(body['rank'])))
    throw new Error('rank 无效');
  return {
    ...task,
    ...(typeof body['title'] === 'string' ? { title: body['title'].trim() } : {}),
    ...(body['projectId'] === null || typeof body['projectId'] === 'string'
      ? { projectId: body['projectId'] as string | null }
      : {}),
    ...(typeof body['category'] === 'string'
      ? { category: body['category'] as LocalTaskDto['category'] }
      : {}),
    ...(typeof body['priority'] === 'string'
      ? { priority: body['priority'] as LocalTaskDto['priority'] }
      : {}),
    ...(typeof body['rank'] === 'string' ? { rank: body['rank'] } : {}),
    status,
    completedAt: status === 'DONE' ? (task.completedAt ?? now) : null,
    version: task.version + 1,
    updatedAt: now,
  };
}

async function getTask(db: DevTodoDatabase, id: string): Promise<LocalTaskDto> {
  const task = await db.tasks.get(id);
  if (!task) throw new Error('本地任务不存在');
  return task as LocalTaskDto;
}

async function getNote(db: DevTodoDatabase, taskId: string): Promise<NoteDto> {
  const note = await db.notes.where('taskId').equals(taskId).first();
  if (!note) throw new Error('本地备注不存在');
  return note;
}

function assertBaseVersion(actual: number, expected: unknown): void {
  if (actual !== expected) throw new Error('本地实体版本已变化，请刷新后重试');
}

function boundedTrimmedString(value: unknown, maxLength: number, message: string): string {
  if (typeof value !== 'string') throw new Error(message);
  const normalized = value.trim();
  if (!normalized || normalized.length > maxLength) throw new Error(message);
  return normalized;
}

function markdownString(value: unknown): string {
  if (typeof value !== 'string' || value.length > 1024 * 1024)
    throw new Error('备注超过 1 MiB 或格式无效');
  return value;
}

function optionalNullableString(value: unknown): string | null {
  if (value === null) return null;
  if (typeof value !== 'string' || !uuidSchema.safeParse(value).success)
    throw new Error('本地请求参数无效');
  return value;
}

function validateTaskFields(
  projectId: string | null,
  category: unknown,
  title: unknown,
  priority: unknown,
  status: unknown,
): void {
  if (projectId !== null && !uuidSchema.safeParse(projectId).success)
    throw new Error('本地项目 ID 无效');
  if (category !== 'FEATURE' && category !== 'MISC') throw new Error('任务分类无效');
  if (projectId === null && category !== 'MISC') throw new Error('全局任务只能属于杂项分类');
  if (title !== undefined) boundedTrimmedString(title, 500, '任务标题无效');
  if (priority !== 'NONE' && priority !== 'LOW' && priority !== 'MEDIUM' && priority !== 'HIGH')
    throw new Error('任务优先级无效');
  if (status !== undefined && status !== 'TODO' && status !== 'IN_PROGRESS' && status !== 'DONE')
    throw new Error('任务状态无效');
}

function parseBody(body: BodyInit | null | undefined): Record<string, unknown> {
  if (typeof body !== 'string' || !body) return {};
  const value: unknown = JSON.parse(body);
  return isRecord(value) ? value : {};
}

function requiredString(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error('本地请求参数无效');
  return value;
}

function requiredStringArray(value: unknown): string[] {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || !item.trim()))
    throw new Error('本地请求参数无效');
  return value;
}

function nextRank(rows: Array<{ rank: string }>): string {
  const max = rows.reduce((current, row) => {
    const rank = BigInt(row.rank);
    return rank > current ? rank : current;
  }, 0n);
  return (max + 1024n).toString();
}

function sortByRank<T extends { rank: string }>(rows: T[]): T[] {
  return rows.sort(compareRank);
}

function compareRank(left: { rank: string }, right: { rank: string }): number {
  const a = BigInt(left.rank);
  const b = BigInt(right.rank);
  return a < b ? -1 : a > b ? 1 : 0;
}

function withPlannedRanks<
  T extends {
    id: string;
    rank: string;
    version: number;
    updatedAt: string;
    pendingSync?: boolean;
  },
>(rows: readonly T[], plan: ReadonlyMap<string, string>, updatedAt: string): T[] {
  return rows.flatMap((row) => {
    const rank = plan.get(row.id);
    if (rank === undefined) return [];
    return [
      {
        ...row,
        rank,
        version: row.version + 1,
        updatedAt,
        pendingSync: true,
      },
    ];
  });
}

function timePointSort(left: TimePointDto, right: TimePointDto): number {
  if (left.type === 'DATE' && right.type === 'DATE')
    return (left.localDate ?? '').localeCompare(right.localDate ?? '');
  return sortByRank([left, right]).indexOf(left) === 0 ? -1 : 1;
}

function stripTask(item: Record<string, unknown>): Record<string, unknown> {
  const placement = { ...item };
  delete placement['task'];
  return placement;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isTaskDto(value: unknown): value is TaskDto {
  return (
    isRecord(value) &&
    typeof value['id'] === 'string' &&
    typeof value['title'] === 'string' &&
    typeof value['category'] === 'string' &&
    typeof value['status'] === 'string' &&
    typeof value['version'] === 'number'
  );
}

function isProjectDto(value: unknown): value is ProjectDto {
  return (
    isRecord(value) &&
    typeof value['id'] === 'string' &&
    typeof value['name'] === 'string' &&
    typeof value['taskPrefix'] === 'string' &&
    typeof value['version'] === 'number'
  );
}

function isTimePointDto(value: unknown): value is TimePointDto {
  return (
    isRecord(value) &&
    typeof value['id'] === 'string' &&
    (value['type'] === 'DATE' || value['type'] === 'EVENT') &&
    typeof value['version'] === 'number'
  );
}

function isPlacementDto(value: unknown): value is PlacementDto {
  return (
    isRecord(value) &&
    typeof value['id'] === 'string' &&
    typeof value['taskId'] === 'string' &&
    typeof value['timePointId'] === 'string' &&
    typeof value['version'] === 'number'
  );
}
