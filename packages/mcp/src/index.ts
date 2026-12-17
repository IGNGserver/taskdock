import { createHash } from 'node:crypto';
import type {
  FolderDto,
  FolderStatus,
  PlacementDto,
  TaskDetailV2Dto,
  TaskStatus,
  TimePointDto,
  TimePointType,
  TreeTaskDto,
} from '@devtodo/contracts';
import { localDateSchema, uuidv7 } from '@devtodo/contracts';
import { DomainError } from '@devtodo/domain';
import {
  requireScopes,
  type CallToolResult,
  type McpServer,
  type ScopeChallengeHandler,
  type StandardSchemaWithJSON,
  type ToolAnnotations,
} from '@modelcontextprotocol/server';
import { z } from 'zod';

export const MCP_READ_SCOPE = 'tasks:read';
export const MCP_WRITE_SCOPE = 'tasks:write';
export const MCP_SCOPES = [MCP_READ_SCOPE, MCP_WRITE_SCOPE] as const;
export type McpScope = (typeof MCP_SCOPES)[number];

export interface TaskDockMutationInput {
  mutationId: string;
  command: string;
  entityId: string;
  baseVersion: number | null;
  payload: Record<string, unknown>;
}

/**
 * Port between the MCP tool layer and TaskDock's owner-scoped v2 tree store.
 * Every method receives the authenticated owner explicitly; implementations
 * must never widen that scope.
 */
export interface TaskDockMcpBackend {
  listFolders(ownerId: string): Promise<FolderDto[]>;
  listTasks(ownerId: string, query?: string): Promise<TreeTaskDto[]>;
  getTask(ownerId: string, id: string): Promise<TreeTaskDto>;
  getTaskDetails(ownerId: string, id: string): Promise<TaskDetailV2Dto>;
  listTimePoints(ownerId: string, type?: TimePointType): Promise<TimePointDto[]>;
  getTimePoint(ownerId: string, id: string): Promise<TimePointDto>;
  applyMutation(
    ownerId: string,
    clientId: string,
    mutation: TaskDockMutationInput,
  ): Promise<{ replayed: boolean; result: unknown }>;
}

export interface McpToolAuditEvent {
  tool: string;
  outcome: 'ok' | 'error';
  errorCode?: string;
  durationMs: number;
}

export interface TaskDockMcpRuntime {
  ownerId: string;
  /** Connection id, used as TaskDock's mutation client id for write receipts. */
  connectionId: string;
  scopes: readonly string[];
  backend: TaskDockMcpBackend;
  audit?: (event: McpToolAuditEvent) => void | Promise<void>;
}

const idempotencyKeySchema = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .optional()
  .describe(
    'Optional stable retry key chosen by the caller. Reuse the exact same value when retrying the same write; TaskDock returns the first result instead of creating a duplicate.',
  );

const taskIdSchema = z
  .string()
  .uuid()
  .describe('TaskDock task UUID (from search_tasks or get_task).');
const folderIdSchema = z.string().uuid().describe('TaskDock folder UUID (from list_folders).');
const timePointIdSchema = z
  .string()
  .uuid()
  .describe('TaskDock time point UUID (from list_time_points or create_time_point).');
const baseVersionSchema = z
  .number()
  .int()
  .positive()
  .describe('Current entity version from the latest read (optimistic concurrency guard).');

const readAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;
const writeAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
} as const;

function stableUuid(seed: string): string {
  const bytes = createHash('sha256').update(seed).digest().subarray(0, 16);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = Buffer.from(bytes).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function mutationIdFor(
  runtime: TaskDockMcpRuntime,
  tool: string,
  idempotencyKey: string | undefined,
  entityId?: string,
): string {
  if (idempotencyKey)
    return stableUuid(
      `taskdock-mcp:${runtime.connectionId}:${tool}:${entityId ?? 'operation'}:mutation:${idempotencyKey}`,
    );
  void entityId;
  return uuidv7();
}

function createdEntityId(
  runtime: TaskDockMcpRuntime,
  tool: string,
  idempotencyKey: string | undefined,
  entityKind: string,
): string {
  if (!idempotencyKey) return uuidv7();
  return stableUuid(`taskdock-mcp:${runtime.connectionId}:${tool}:${entityKind}:${idempotencyKey}`);
}

function folderPathOf(folders: readonly FolderDto[], folderId: string | null): string[] {
  if (!folderId) return [];
  const byId = new Map(folders.map((folder) => [folder.id, folder]));
  const path: string[] = [];
  const seen = new Set<string>();
  let current: string | null = folderId;
  while (current && !seen.has(current)) {
    seen.add(current);
    const folder = byId.get(current);
    if (!folder) break;
    path.unshift(folder.title);
    current = folder.parentFolderId;
  }
  return path;
}

function descendantFolderIds(folders: readonly FolderDto[], rootId: string): Set<string> {
  const children = new Map<string, string[]>();
  for (const folder of folders) {
    if (!folder.parentFolderId) continue;
    const list = children.get(folder.parentFolderId) ?? [];
    list.push(folder.id);
    children.set(folder.parentFolderId, list);
  }
  const result = new Set<string>();
  const stack = [rootId];
  while (stack.length) {
    const id = stack.pop()!;
    if (result.has(id)) continue;
    result.add(id);
    for (const child of children.get(id) ?? []) stack.push(child);
  }
  return result;
}

function taskSummary(
  task: TreeTaskDto,
  folders: readonly FolderDto[],
): {
  id: string;
  referenceId: string;
  title: string;
  status: TaskStatus;
  parentFolderId: string | null;
  folderPath: string[];
  version: number;
  completedAt: string | null;
  updatedAt: string;
} {
  return {
    id: task.id,
    referenceId: task.referenceId,
    title: task.title,
    status: task.status,
    parentFolderId: task.parentFolderId,
    folderPath: folderPathOf(folders, task.parentFolderId),
    version: task.version,
    completedAt: task.completedAt,
    updatedAt: task.updatedAt,
  };
}

function ok(value: unknown): CallToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(value) }],
  };
}

function fail(code: string, message: string, details?: unknown): CallToolResult {
  return {
    isError: true,
    content: [
      {
        type: 'text',
        text: JSON.stringify({
          error: { code, message, ...(details === undefined ? {} : { details }) },
        }),
      },
    ],
  };
}

export const TASKDOCK_MCP_INSTRUCTIONS = [
  "TaskDock is the signed-in user's personal task workbench.",
  'Tasks live in a single folder tree (folders are the project grouping), have exactly one status (TODO, IN_PROGRESS, DONE), one Markdown note, ordered steps, and can be placed on DATE or EVENT time points (placements).',
  'TaskDock v2 has no priority, due reminders, recurrence, tags, assignees, or batch operations. Never invent or pass those fields; schemas are strict. Priority/reminder/recurrence are not available as tools.',
  'There is no permanent delete or folder tree delete tool in this MCP server. To complete a task use update_task with status DONE; to reopen use TODO or IN_PROGRESS.',
  'Read first: call list_folders, list_time_points, search_tasks, or get_task to obtain exact UUIDs and baseVersion values. Writes that edit existing entities require the current baseVersion (task.version, note.version, step.version, placement.version).',
  'For every write, pass an idempotencyKey (any short stable string) and reuse the same key if you retry the same call; TaskDock deduplicates by that key so retries cannot create duplicates. Generate a fresh key for a new intentional write.',
  "Only the authenticated user's data is in scope. Never guess IDs or reuse IDs from another user or conversation.",
].join('\n');

export function registerTaskDockTools(server: McpServer, runtime: TaskDockMcpRuntime): void {
  const register = <S extends StandardSchemaWithJSON>(
    name: string,
    config: {
      title: string;
      description: string;
      inputSchema: S;
      scope: McpScope;
    },
    handler: (args: StandardSchemaWithJSON.InferOutput<S>) => Promise<unknown>,
  ): void => {
    const executed = async (
      args: StandardSchemaWithJSON.InferOutput<S>,
    ): Promise<CallToolResult> => {
      const started = performance.now();
      try {
        const value = await handler(args);
        await safeAudit(runtime, {
          tool: name,
          outcome: 'ok',
          durationMs: Math.round(performance.now() - started),
        });
        return ok(value);
      } catch (error) {
        const domain = error instanceof DomainError ? error : undefined;
        const code = domain?.code ?? 'INTERNAL_ERROR';
        await safeAudit(runtime, {
          tool: name,
          outcome: 'error',
          errorCode: code,
          durationMs: Math.round(performance.now() - started),
        });
        if (domain) return fail(domain.code, domain.message, domain.details);
        return fail('INTERNAL_ERROR', 'TaskDock request failed');
      }
    };
    type Register = (
      name: string,
      regConfig: {
        title: string;
        description: string;
        inputSchema: StandardSchemaWithJSON;
        annotations: ToolAnnotations;
        scopeChallenge: ScopeChallengeHandler;
      },
      cb: (args: unknown) => Promise<CallToolResult>,
    ) => unknown;
    (server.registerTool.bind(server) as unknown as Register)(
      name,
      {
        title: config.title,
        description: config.description,
        inputSchema: config.inputSchema,
        annotations: config.scope === MCP_READ_SCOPE ? readAnnotations : writeAnnotations,
        scopeChallenge: requireScopes(config.scope),
      },
      (args) => executed(args as StandardSchemaWithJSON.InferOutput<S>),
    );
  };

  register(
    'list_folders',
    {
      title: 'List TaskDock folders',
      description:
        "List the user's TaskDock folders (project-like containers in the folder tree). Use folder ids as folderId/parentFolderId in task and folder tools.",
      inputSchema: z.object({}).strict(),
      scope: MCP_READ_SCOPE,
    },
    async () => {
      const folders = await runtime.backend.listFolders(runtime.ownerId);
      const items = folders
        .filter((folder) => !folder.deletedAt)
        .sort((left, right) => {
          const pathCompare = folderPathOf(folders, left.id)
            .join(' / ')
            .localeCompare(folderPathOf(folders, right.id).join(' / '));
          return pathCompare || left.id.localeCompare(right.id);
        })
        .map((folder) => ({
          id: folder.id,
          parentFolderId: folder.parentFolderId,
          title: folder.title,
          status: folder.status ?? 'TODO',
          path: folderPathOf(folders, folder.id),
          version: folder.version,
        }));
      return { items };
    },
  );

  register(
    'search_tasks',
    {
      title: 'Search TaskDock tasks',
      description:
        'Find tasks by title, reference id (for example TASK-12), or Markdown note content, optionally filtered by folder subtree and status. Returns summaries; call get_task for note/steps/placements.',
      inputSchema: z
        .object({
          query: z
            .string()
            .trim()
            .max(500)
            .optional()
            .describe(
              'Case-insensitive text matched against title, reference id, and note content.',
            ),
          folderId: folderIdSchema
            .optional()
            .describe('Optional folder filter. Omit to search all folders.'),
          includeSubfolders: z
            .boolean()
            .optional()
            .describe('When folderId is given, include descendant folders (default true).'),
          status: z
            .enum(['TODO', 'IN_PROGRESS', 'DONE'])
            .optional()
            .describe('Optional TaskDock status filter.'),
          limit: z
            .number()
            .int()
            .min(1)
            .max(100)
            .optional()
            .describe('Maximum tasks to return (1-100, default 20).'),
        })
        .strict(),
      scope: MCP_READ_SCOPE,
    },
    async ({ query, folderId, includeSubfolders, status, limit }) => {
      const [tasks, folders] = await Promise.all([
        runtime.backend.listTasks(runtime.ownerId, query ?? ''),
        runtime.backend.listFolders(runtime.ownerId),
      ]);
      const allowedFolders =
        folderId && (includeSubfolders ?? true)
          ? descendantFolderIds(folders, folderId)
          : folderId
            ? new Set([folderId])
            : null;
      const filtered = tasks.filter((task) => {
        if (status && task.status !== status) return false;
        if (allowedFolders) {
          if (!task.parentFolderId || !allowedFolders.has(task.parentFolderId)) return false;
        }
        return true;
      });
      const capped = Math.min(limit ?? 20, 100);
      return {
        items: filtered.slice(0, capped).map((task) => taskSummary(task, folders)),
        total: filtered.length,
        truncated: filtered.length > capped,
      };
    },
  );

  register(
    'get_task',
    {
      title: 'Get TaskDock task details',
      description:
        'Read one task with its Markdown note, ordered steps, date/event placements (with time point details), workflow memberships, and folder path. Use returned versions for baseVersion on later edits.',
      inputSchema: z.object({ taskId: taskIdSchema }).strict(),
      scope: MCP_READ_SCOPE,
    },
    async ({ taskId }) => runtime.backend.getTaskDetails(runtime.ownerId, taskId),
  );

  register(
    'list_time_points',
    {
      title: 'List TaskDock dates and events',
      description:
        'List TaskDock time points. DATE points are calendar dates (localDate); EVENT points are named milestones such as "before launch". Use their ids with schedule_task.',
      inputSchema: z
        .object({
          type: z.enum(['DATE', 'EVENT']).optional().describe('Optional filter for DATE or EVENT.'),
        })
        .strict(),
      scope: MCP_READ_SCOPE,
    },
    async ({ type }) => {
      const items = await runtime.backend.listTimePoints(runtime.ownerId, type);
      return {
        items: items
          .filter((point) => !point.deletedAt)
          .map((point) => ({
            id: point.id,
            type: point.type,
            localDate: point.localDate,
            title: point.title,
            reachedAt: point.reachedAt,
            version: point.version,
          })),
      };
    },
  );

  register(
    'create_task',
    {
      title: 'Create TaskDock task',
      description:
        'Create a new task (always starts in TODO) in a folder (or root) and optionally schedule it on a date or existing time point in the same atomic write. Does not set priority, reminders, or recurrence because TaskDock v2 has no such fields. Starts with an empty note; use update_task_note to write note content.',
      inputSchema: z
        .object({
          title: z.string().trim().min(1).max(500).describe('Task title (1-500 characters).'),
          folderId: folderIdSchema
            .nullable()
            .optional()
            .describe('Parent folder UUID, or null/omitted for the root.'),
          localDate: localDateSchema
            .optional()
            .describe(
              'Optional YYYY-MM-DD schedule date in the account timezone. Cannot be combined with timePointId.',
            ),
          timePointId: timePointIdSchema
            .optional()
            .describe(
              'Optional existing DATE/EVENT time point UUID. Cannot be combined with localDate.',
            ),
          idempotencyKey: idempotencyKeySchema,
        })
        .strict()
        .refine((value) => !(value.localDate !== undefined && value.timePointId !== undefined), {
          message: 'localDate and timePointId cannot both be set',
        }),
      scope: MCP_WRITE_SCOPE,
    },
    async ({ title, folderId, localDate, timePointId, idempotencyKey }) => {
      const entityId = createdEntityId(runtime, 'create_task', idempotencyKey, 'task');
      const mutationId = mutationIdFor(runtime, 'create_task', idempotencyKey, entityId);
      const result = await runtime.backend.applyMutation(runtime.ownerId, runtime.connectionId, {
        mutationId,
        command: 'task.create',
        entityId,
        baseVersion: null,
        payload: {
          parentFolderId: folderId ?? null,
          title,
          ...(localDate === undefined ? {} : { localDate }),
          ...(timePointId === undefined ? {} : { timePointId }),
        },
      });
      return result.result;
    },
  );

  register(
    'update_task',
    {
      title: 'Edit or complete/reopen a TaskDock task',
      description:
        'Edit a task title and/or status. Set status DONE to complete; set TODO or IN_PROGRESS to reopen or start it. Requires the current task baseVersion from get_task/search_tasks. Does not change schedules or note contents.',
      inputSchema: z
        .object({
          taskId: taskIdSchema,
          baseVersion: baseVersionSchema,
          title: z.string().trim().min(1).max(500).optional().describe('New title.'),
          status: z
            .enum(['TODO', 'IN_PROGRESS', 'DONE'])
            .optional()
            .describe('New status (DONE completes; TODO/IN_PROGRESS reopens).'),
          idempotencyKey: idempotencyKeySchema,
        })
        .strict()
        .refine((value) => value.title !== undefined || value.status !== undefined, {
          message: 'Provide title and/or status to update',
        }),
      scope: MCP_WRITE_SCOPE,
    },
    async ({ taskId, baseVersion, title, status, idempotencyKey }) => {
      const result = await runtime.backend.applyMutation(runtime.ownerId, runtime.connectionId, {
        mutationId: mutationIdFor(runtime, 'update_task', idempotencyKey, taskId),
        command: 'task.update',
        entityId: taskId,
        baseVersion,
        payload: {
          ...(title === undefined ? {} : { title }),
          ...(status === undefined ? {} : { status }),
        },
      });
      return result.result;
    },
  );

  register(
    'update_task_note',
    {
      title: 'Update TaskDock task note',
      description:
        "Replace the task's Markdown note content. Requires the current note baseVersion from get_task (note.version), not the task version. Markdown only; HTML is not executed.",
      inputSchema: z
        .object({
          taskId: taskIdSchema,
          contentMarkdown: z
            .string()
            .max(1024 * 1024)
            .describe('Full Markdown note content (replaces existing note).'),
          baseVersion: baseVersionSchema,
          idempotencyKey: idempotencyKeySchema,
        })
        .strict(),
      scope: MCP_WRITE_SCOPE,
    },
    async ({ taskId, contentMarkdown, baseVersion, idempotencyKey }) => {
      const result = await runtime.backend.applyMutation(runtime.ownerId, runtime.connectionId, {
        mutationId: mutationIdFor(runtime, 'update_task_note', idempotencyKey, taskId),
        command: 'note.update',
        entityId: taskId,
        baseVersion,
        payload: { taskId, contentMarkdown },
      });
      return result.result;
    },
  );

  register(
    'add_task_step',
    {
      title: 'Add step to TaskDock task',
      description:
        'Add a step to a task. Steps are ordered, have their own status, and do not change task status.',
      inputSchema: z
        .object({
          taskId: taskIdSchema,
          title: z.string().trim().min(1).max(500).describe('Step title.'),
          noteMarkdown: z
            .string()
            .max(1024 * 1024)
            .optional()
            .describe('Optional Markdown note for this step (default empty).'),
          idempotencyKey: idempotencyKeySchema,
        })
        .strict(),
      scope: MCP_WRITE_SCOPE,
    },
    async ({ taskId, title, noteMarkdown, idempotencyKey }) => {
      const id = createdEntityId(runtime, 'add_task_step', idempotencyKey, 'step');
      const result = await runtime.backend.applyMutation(runtime.ownerId, runtime.connectionId, {
        mutationId: mutationIdFor(runtime, 'add_task_step', idempotencyKey, id),
        command: 'taskStep.create',
        entityId: id,
        baseVersion: null,
        payload: { taskId, title, noteMarkdown: noteMarkdown ?? '' },
      });
      return result.result;
    },
  );

  register(
    'update_task_step',
    {
      title: 'Edit TaskDock task step',
      description:
        'Edit a step title, Markdown note, and/or status (TODO, IN_PROGRESS, DONE). Requires the step baseVersion from get_task.',
      inputSchema: z
        .object({
          stepId: z.string().uuid().describe('TaskDock step UUID from get_task.'),
          baseVersion: baseVersionSchema,
          title: z.string().trim().min(1).max(500).optional(),
          noteMarkdown: z
            .string()
            .max(1024 * 1024)
            .optional(),
          status: z.enum(['TODO', 'IN_PROGRESS', 'DONE']).optional(),
          idempotencyKey: idempotencyKeySchema,
        })
        .strict()
        .refine(
          (value) =>
            value.title !== undefined ||
            value.noteMarkdown !== undefined ||
            value.status !== undefined,
          { message: 'Provide title, noteMarkdown, or status to update' },
        ),
      scope: MCP_WRITE_SCOPE,
    },
    async ({ stepId, baseVersion, title, noteMarkdown, status, idempotencyKey }) => {
      const result = await runtime.backend.applyMutation(runtime.ownerId, runtime.connectionId, {
        mutationId: mutationIdFor(runtime, 'update_task_step', idempotencyKey, stepId),
        command: 'taskStep.update',
        entityId: stepId,
        baseVersion,
        payload: {
          ...(title === undefined ? {} : { title }),
          ...(noteMarkdown === undefined ? {} : { noteMarkdown }),
          ...(status === undefined ? {} : { status }),
        },
      });
      return result.result;
    },
  );

  register(
    'create_folder',
    {
      title: 'Create TaskDock folder',
      description:
        'Create a folder (project-like group) in the folder tree. Folders have an explicit status (TODO default) independent of tasks inside them.',
      inputSchema: z
        .object({
          title: z.string().trim().min(1).max(160).describe('Folder title.'),
          parentFolderId: folderIdSchema
            .nullable()
            .optional()
            .describe('Parent folder UUID, or null/omitted for the root.'),
          status: z
            .enum(['TODO', 'IN_PROGRESS', 'DONE'])
            .optional()
            .describe('Optional explicit folder status (default TODO).'),
          idempotencyKey: idempotencyKeySchema,
        })
        .strict(),
      scope: MCP_WRITE_SCOPE,
    },
    async ({ title, parentFolderId, status, idempotencyKey }) => {
      const id = createdEntityId(runtime, 'create_folder', idempotencyKey, 'folder');
      const result = await runtime.backend.applyMutation(runtime.ownerId, runtime.connectionId, {
        mutationId: mutationIdFor(runtime, 'create_folder', idempotencyKey, id),
        command: 'folder.create',
        entityId: id,
        baseVersion: null,
        payload: {
          parentFolderId: parentFolderId ?? null,
          title,
          ...(status === undefined ? {} : { status }),
        },
      });
      return result.result;
    },
  );

  register(
    'move_task',
    {
      title: 'Move TaskDock task to another folder',
      description:
        "Move a task to a different folder or the root (targetFolderId null). Requires the current task baseVersion and reads the current status for TaskDock's tree-move guard. Ordering anchors are not exposed; the task is appended in the target status group.",
      inputSchema: z
        .object({
          taskId: taskIdSchema,
          targetFolderId: folderIdSchema
            .nullable()
            .describe('Destination folder UUID, or null for the root.'),
          baseVersion: baseVersionSchema,
          idempotencyKey: idempotencyKeySchema,
        })
        .strict(),
      scope: MCP_WRITE_SCOPE,
    },
    async ({ taskId, targetFolderId, baseVersion, idempotencyKey }) => {
      const task = await runtime.backend.getTask(runtime.ownerId, taskId);
      const result = await runtime.backend.applyMutation(runtime.ownerId, runtime.connectionId, {
        mutationId: mutationIdFor(runtime, 'move_task', idempotencyKey, taskId),
        command: 'tree.move',
        entityId: taskId,
        baseVersion,
        payload: {
          item: { kind: 'TASK', id: taskId },
          parentFolderId: targetFolderId,
          before: null,
          after: null,
          expectedStatus: task.status,
        },
      });
      return result.result;
    },
  );

  register(
    'create_time_point',
    {
      title: 'Create TaskDock date or event time point',
      description:
        'Create a schedule anchor: either a DATE (localDate YYYY-MM-DD; creating an existing date returns the same date) or a named EVENT (title) such as "before launch". Provide exactly one of localDate or title.',
      inputSchema: z
        .object({
          localDate: localDateSchema
            .optional()
            .describe('YYYY-MM-DD for a DATE time point. Mutually exclusive with title.'),
          title: z
            .string()
            .trim()
            .min(1)
            .max(200)
            .optional()
            .describe('Name for an EVENT time point. Mutually exclusive with localDate.'),
          idempotencyKey: idempotencyKeySchema,
        })
        .strict()
        .refine((value) => (value.localDate !== undefined) !== (value.title !== undefined), {
          message: 'Provide exactly one of localDate or title',
        }),
      scope: MCP_WRITE_SCOPE,
    },
    async ({ localDate, title, idempotencyKey }) => {
      const id = createdEntityId(runtime, 'create_time_point', idempotencyKey, 'timepoint');
      const isDate = localDate !== undefined;
      const result = await runtime.backend.applyMutation(runtime.ownerId, runtime.connectionId, {
        mutationId: mutationIdFor(runtime, 'create_time_point', idempotencyKey, id),
        command: isDate ? 'timePoint.date.create' : 'timePoint.event.create',
        entityId: id,
        baseVersion: null,
        payload: isDate ? { localDate: localDate! } : { title: title! },
      });
      return result.result;
    },
  );

  register(
    'schedule_task',
    {
      title: 'Schedule TaskDock task on a date or event',
      description:
        'Add a placement so a task appears on a date or existing time point. Provide either localDate (creates/reuses that DATE time point atomically) or timePointId (DATE/EVENT). Placement creation is idempotent for the same task and time point. Does not change task status or create reminders because TaskDock has no reminders.',
      inputSchema: z
        .object({
          taskId: taskIdSchema,
          localDate: localDateSchema
            .optional()
            .describe('Target date YYYY-MM-DD. Mutually exclusive with timePointId.'),
          timePointId: timePointIdSchema
            .optional()
            .describe('Existing time point UUID. Mutually exclusive with localDate.'),
          idempotencyKey: idempotencyKeySchema,
        })
        .strict()
        .refine((value) => (value.localDate !== undefined) !== (value.timePointId !== undefined), {
          message: 'Provide exactly one of localDate or timePointId',
        }),
      scope: MCP_WRITE_SCOPE,
    },
    async ({ taskId, localDate, timePointId, idempotencyKey }) => {
      let pointId = timePointId;
      if (localDate !== undefined) {
        const dateEntityId = createdEntityId(
          runtime,
          'schedule_task',
          idempotencyKey,
          `date:${localDate}`,
        );
        const point = (
          await runtime.backend.applyMutation(runtime.ownerId, runtime.connectionId, {
            mutationId: mutationIdFor(runtime, 'schedule_task', idempotencyKey, dateEntityId),
            command: 'timePoint.date.create',
            entityId: dateEntityId,
            baseVersion: null,
            payload: { localDate },
          })
        ).result as TimePointDto;
        pointId = point.id;
      }
      const placementEntityId = createdEntityId(
        runtime,
        'schedule_task',
        idempotencyKey,
        `placement:${taskId}:${pointId}`,
      );
      const placementResult = await runtime.backend.applyMutation(
        runtime.ownerId,
        runtime.connectionId,
        {
          mutationId: mutationIdFor(runtime, 'schedule_task', idempotencyKey, placementEntityId),
          command: 'placement.create',
          entityId: placementEntityId,
          baseVersion: null,
          payload: { taskId, timePointId: pointId },
        },
      );
      const placement = placementResult.result as {
        placement: PlacementDto;
        existed: boolean;
      };
      const resolvedPointId = pointId!;
      const [timePoint, task] = await Promise.all([
        runtime.backend.getTimePoint(runtime.ownerId, resolvedPointId),
        runtime.backend.getTask(runtime.ownerId, taskId),
      ]);
      return {
        placement: placement.placement,
        existed: placement.existed,
        timePoint,
        task: {
          id: task.id,
          referenceId: task.referenceId,
          title: task.title,
          status: task.status,
          version: task.version,
        },
      };
    },
  );

  register(
    'unschedule_task',
    {
      title: 'Remove a TaskDock task placement',
      description:
        'Remove one task placement (schedule entry) without deleting the task, its note, or other placements. Requires placementId and its baseVersion from get_task. Reversible with schedule_task.',
      inputSchema: z
        .object({
          placementId: z
            .string()
            .uuid()
            .describe('Placement UUID from get_task().placements[].id.'),
          baseVersion: baseVersionSchema,
          idempotencyKey: idempotencyKeySchema,
        })
        .strict(),
      scope: MCP_WRITE_SCOPE,
    },
    async ({ placementId, baseVersion, idempotencyKey }) => {
      const result = await runtime.backend.applyMutation(runtime.ownerId, runtime.connectionId, {
        mutationId: mutationIdFor(runtime, 'unschedule_task', idempotencyKey, placementId),
        command: 'placement.remove',
        entityId: placementId,
        baseVersion,
        payload: {},
      });
      return result.result;
    },
  );
}

async function safeAudit(runtime: TaskDockMcpRuntime, event: McpToolAuditEvent): Promise<void> {
  if (!runtime.audit) return;
  try {
    await runtime.audit(event);
  } catch {
    /* Audit failures must never alter or expose tool execution. */
  }
}

export const TASKDOCK_MCP_TOOL_NAMES = [
  'list_folders',
  'search_tasks',
  'get_task',
  'list_time_points',
  'create_task',
  'update_task',
  'update_task_note',
  'add_task_step',
  'update_task_step',
  'create_folder',
  'move_task',
  'create_time_point',
  'schedule_task',
  'unschedule_task',
] as const;

export function expectedScopesForTool(tool: string): readonly McpScope[] {
  return tool === 'list_folders' ||
    tool === 'search_tasks' ||
    tool === 'get_task' ||
    tool === 'list_time_points'
    ? [MCP_READ_SCOPE]
    : [MCP_WRITE_SCOPE];
}

// Exported type guards keep API adapters aligned with the contract enums.
export type { FolderStatus, TaskStatus };
