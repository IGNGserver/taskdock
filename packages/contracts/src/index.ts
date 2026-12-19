import { z } from 'zod';
export * from './directory-pagination.js';

export const taskStatuses = ['TODO', 'IN_PROGRESS', 'DONE'] as const;
export const taskCategories = ['FEATURE', 'MISC'] as const;
export const taskPriorities = ['NONE', 'LOW', 'MEDIUM', 'HIGH'] as const;
export const timePointTypes = ['DATE', 'EVENT'] as const;

export const TaskStatusSchema = z.enum(taskStatuses);
export const TaskCategorySchema = z.enum(taskCategories);
export const TaskPrioritySchema = z.enum(taskPriorities);
export const TimePointTypeSchema = z.enum(timePointTypes);
export const uuidSchema = z.string().uuid();
export const localDateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, '必须是 YYYY-MM-DD');
export const rankSchema = z.string().regex(/^\d+$/, 'rank 必须是十进制整数字符串');

export type TaskStatus = z.infer<typeof TaskStatusSchema>;
export type TaskCategory = z.infer<typeof TaskCategorySchema>;
export type TaskPriority = z.infer<typeof TaskPrioritySchema>;
export type TimePointType = z.infer<typeof TimePointTypeSchema>;

/** v2 keeps the legacy contracts above only for the migration/compatibility API. */
export const folderKinds = ['FOLDER', 'TASK'] as const;
export const workflowStageKind = z.literal('WORKFLOW_STAGE');

/** Derived task-progress counts for a folder; folders have no own status. */
export interface FolderAggregateDto {
  todoCount: number;
  inProgressCount: number;
  doneCount: number;
  totalCount: number;
}

export interface FolderDto {
  id: string;
  parentFolderId: string | null;
  title: string;
  rank: string;
  version: number;
  deletedAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface TreeTaskDto {
  id: string;
  referenceId: string;
  parentFolderId: string | null;
  title: string;
  status: TaskStatus;
  rank: string;
  version: number;
  completedAt: string | null;
  deletedAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

export type TreeItemDto =
  | { kind: 'FOLDER'; folder: FolderDto; aggregate: FolderAggregateDto }
  | { kind: 'TASK'; task: TreeTaskDto };

export interface TaskStepDto {
  id: string;
  ownerId?: string;
  taskId: string;
  title: string;
  noteMarkdown: string;
  status: TaskStatus;
  rank: string;
  completedAt: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
  deletedAt?: string | null;
}

export interface WorkflowStageDto {
  id: string;
  workflowId: string;
  name: string;
  rank: string;
  version: number;
  createdAt: string;
  updatedAt: string;
  deletedAt?: string | null;
  hiddenTaskCount?: number;
}

export interface WorkflowTaskMembershipDto {
  id: string;
  workflowId: string;
  stageId: string;
  taskId: string;
  rank: string;
  version: number;
  createdAt: string;
  updatedAt: string;
  deletedAt?: string | null;
}

export interface WorkflowDto {
  id: string;
  name: string;
  rank: string;
  version: number;
  createdAt: string;
  updatedAt: string;
  deletedAt?: string | null;
  stages?: Array<
    WorkflowStageDto & { tasks: TreeTaskDto[]; memberships?: WorkflowTaskMembershipDto[] }
  >;
}

export interface TaskDetailV2Dto {
  task: TreeTaskDto;
  note: NoteDto;
  steps: TaskStepDto[];
  placements: Array<PlacementDto & { timePoint: TimePointDto }>;
  workflowMemberships: Array<
    WorkflowTaskMembershipDto & {
      workflow: Pick<WorkflowDto, 'id' | 'name'>;
      stage: Pick<WorkflowStageDto, 'id' | 'name'>;
    }
  >;
  folderPath: Array<Pick<FolderDto, 'id' | 'title'>>;
}

export interface V2SettingsDto extends Omit<SettingsDto, 'defaultCaptureTarget'> {
  defaultCaptureTarget: 'ROOT' | 'RECENT_FOLDER';
}

export interface UserDto {
  id: string;
  username: string;
  createdAt: string;
}

export interface SettingsDto {
  ownerId: string;
  timezone: string;
  weekStartsOn: 0 | 1;
  defaultCaptureTarget: string;
  version: number;
  updatedAt: string;
}

export const captureTargets = ['GLOBAL_MISC', 'RECENT_CONTEXT'] as const;
export type CaptureTarget = (typeof captureTargets)[number];

export interface ProjectDto {
  id: string;
  name: string;
  taskPrefix: string;
  rank: string;
  version: number;
  createdAt: string;
  updatedAt: string;
  deletedAt?: string | null;
}

export interface ProjectTaskCountDto {
  projectId: string;
  openCount: number;
  doneCount: number;
}

export interface TaskDto {
  id: string;
  referenceId: string;
  projectId: string | null;
  category: TaskCategory;
  title: string;
  status: TaskStatus;
  priority: TaskPriority;
  rank: string;
  version: number;
  completedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface LocalTaskDto extends Omit<TaskDto, 'referenceId'> {
  referenceId: string | null;
  pendingSync?: boolean;
  deletedAt?: string | null;
}

export interface NoteDto {
  id: string;
  taskId: string;
  contentMarkdown: string;
  version: number;
  createdAt?: string;
  updatedAt: string;
  deletedAt?: string | null;
}

export interface TimePointDto {
  id: string;
  type: TimePointType;
  localDate: string | null;
  title: string | null;
  rank: string;
  version: number;
  reachedAt: string | null;
  deletedAt?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface TimePointPlacementCountDto {
  timePointId: string;
  localDate: string | null;
  totalCount: number;
  openCount: number;
  doneCount: number;
}

export interface PlacementDto {
  id: string;
  taskId: string;
  timePointId: string;
  rank: string;
  version: number;
  createdAt: string;
  updatedAt: string;
  deletedAt?: string | null;
}

export interface McpConnectionDto {
  id: string;
  clientId: string;
  clientName: string;
  name: string;
  scopes: string[];
  createdAt: string;
  updatedAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

export interface McpTokenDto {
  id: string;
  name: string;
  scopes: string[];
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

export interface DeviceDto {
  id: string;
  name: string;
  platform: string;
  lastSeenAt: string;
  createdAt: string;
  revokedAt: string | null;
}

export const errorCodes = [
  'AUTH_REQUIRED',
  'AUTH_INVALID_CREDENTIALS',
  'AUTH_SESSION_REVOKED',
  'AUTH_CHALLENGE_INVALID',
  'BOOTSTRAP_ALREADY_COMPLETED',
  'BOOTSTRAP_TOKEN_INVALID',
  'VALIDATION_FAILED',
  'ENTITY_NOT_FOUND',
  'VERSION_CONFLICT',
  'TREE_CYCLE',
  'PARENT_NOT_FOLDER',
  'SUBTREE_CHANGED',
  'DELETE_CONFIRMATION_REQUIRED',
  'WORKFLOW_TASK_ALREADY_EXISTS',
  'STAGE_WORKFLOW_MISMATCH',
  'CLIENT_UPGRADE_REQUIRED',
  'PLACEMENT_ALREADY_EXISTS',
  'INVALID_STATE_TRANSITION',
  'SYNC_CURSOR_EXPIRED',
  'SYNC_PROTOCOL_UNSUPPORTED',
  'MUTATION_REJECTED',
  'RATE_LIMITED',
  'INTERNAL_ERROR',
] as const;
export type ErrorCode = (typeof errorCodes)[number];

export interface ErrorBody {
  code: ErrorCode;
  message: string;
  requestId: string;
  details: unknown;
}

export const mutationSchema = z.object({
  mutationId: uuidSchema,
  command: z.string().min(1).max(80),
  entityId: uuidSchema,
  baseVersion: z.number().int().nonnegative().nullable(),
  occurredAt: z.string().datetime({ offset: true }),
  payload: z.record(z.string(), z.unknown()),
});
export type Mutation = z.infer<typeof mutationSchema>;

export const pushSchema = z.object({
  protocolVersion: z.literal(1),
  clientId: uuidSchema,
  mutations: z.array(mutationSchema).max(500),
});
export type PushRequest = z.infer<typeof pushSchema>;

export const v2MutationSchema = z.object({
  mutationId: uuidSchema,
  command: z.string().min(1).max(80),
  entityId: uuidSchema,
  baseVersion: z.number().int().nonnegative().nullable(),
  occurredAt: z.string().datetime({ offset: true }),
  payload: z.record(z.string(), z.unknown()),
});
export type V2Mutation = z.infer<typeof v2MutationSchema>;

export const v2PushSchema = z.object({
  protocolVersion: z.literal(2),
  clientId: uuidSchema,
  mutations: z.array(v2MutationSchema).max(500),
});
export type V2PushRequest = z.infer<typeof v2PushSchema>;

/**
 * Folder titles stay editable; legacy folder status input is no longer part of
 * the contract (non-strict REST parsing drops it for older clients, while
 * status-only updates are rejected by the store instead of silently ignored).
 */
export const createFolderSchema = z.object({
  id: uuidSchema.optional(),
  parentFolderId: uuidSchema.nullable().default(null),
  title: z.string().trim().min(1).max(160),
});
export const updateFolderSchema = z.object({
  title: z.string().trim().min(1).max(160).optional(),
  baseVersion: z.number().int().positive(),
});
export const treeMoveSchema = z
  .object({
    item: z.object({ kind: z.enum(['FOLDER', 'TASK']), id: uuidSchema }),
    parentFolderId: uuidSchema.nullable(),
    before: z
      .object({ kind: z.enum(['FOLDER', 'TASK']), id: uuidSchema })
      .nullable()
      .optional(),
    after: z
      .object({ kind: z.enum(['FOLDER', 'TASK']), id: uuidSchema })
      .nullable()
      .optional(),
    // Required for task moves (status-group concurrency guard); folders have
    // no status, and legacy folder moves may still carry this ignored field.
    expectedStatus: TaskStatusSchema.optional(),
    baseVersion: z.number().int().positive(),
  })
  .superRefine((value, context) => {
    if (value.item.kind === 'TASK' && value.expectedStatus === undefined)
      context.addIssue({
        code: 'custom',
        path: ['expectedStatus'],
        message: '移动任务必须提供当前状态',
      });
  });
export const createStepSchema = z.object({
  id: uuidSchema.optional(),
  title: z.string().trim().min(1).max(500),
  noteMarkdown: z
    .string()
    .max(1024 * 1024)
    .default(''),
});
export const updateStepSchema = z.object({
  title: z.string().trim().min(1).max(500).optional(),
  noteMarkdown: z
    .string()
    .max(1024 * 1024)
    .optional(),
  status: TaskStatusSchema.optional(),
  baseVersion: z.number().int().positive(),
});
export const stepMoveSchema = z.object({
  beforeId: uuidSchema.nullable().optional(),
  afterId: uuidSchema.nullable().optional(),
  baseVersion: z.number().int().positive(),
});
export const createWorkflowSchema = z.object({
  id: uuidSchema.optional(),
  name: z.string().trim().min(1).max(200),
  defaultStageId: uuidSchema.optional(),
});
export const updateWorkflowSchema = z.object({
  name: z.string().trim().min(1).max(200),
  baseVersion: z.number().int().positive(),
});
export const createWorkflowStageSchema = z.object({
  id: uuidSchema.optional(),
  name: z.string().trim().min(1).max(200),
});
export const updateWorkflowStageSchema = z.object({
  name: z.string().trim().min(1).max(200),
  baseVersion: z.number().int().positive(),
});
export const moveWorkflowStageSchema = z.object({
  beforeId: uuidSchema.nullable().optional(),
  afterId: uuidSchema.nullable().optional(),
  baseVersion: z.number().int().positive(),
});
export const addWorkflowTaskSchema = z.object({
  taskId: uuidSchema,
  rank: rankSchema.optional(),
});
export const moveWorkflowMembershipSchema = z.object({
  stageId: uuidSchema,
  beforeId: uuidSchema.nullable().optional(),
  afterId: uuidSchema.nullable().optional(),
  baseVersion: z.number().int().positive(),
});
export const deletePreviewSchema = z.object({});
export const updateV2SettingsSchema = z.object({
  timezone: z.string().trim().min(1).max(80).optional(),
  weekStartsOn: z.union([z.literal(0), z.literal(1)]).optional(),
  defaultCaptureTarget: z.enum(['ROOT', 'RECENT_FOLDER']).optional(),
  baseVersion: z.number().int().positive(),
});

export interface V2PullResult {
  changes: Array<{
    seq: string;
    entityType: string;
    entityId: string;
    entityVersion: number;
    operation: 'upsert' | 'delete';
    snapshot: unknown;
  }>;
  nextCursor: string;
  hasMore: boolean;
}

export const createProjectSchema = z.object({
  name: z.string().trim().min(1).max(160),
  taskPrefix: z
    .string()
    .trim()
    .regex(/^[A-Z][A-Z0-9]{1,9}$/),
});
export const updateProjectSchema = z.object({
  name: z.string().trim().min(1).max(160).optional(),
  taskPrefix: z
    .string()
    .trim()
    .regex(/^[A-Z][A-Z0-9]{1,9}$/)
    .optional(),
  baseVersion: z.number().int().positive(),
});
export const createTaskSchema = z.object({
  id: uuidSchema.optional(),
  projectId: uuidSchema.nullable().optional(),
  category: TaskCategorySchema,
  title: z.string().trim().min(1).max(500),
  priority: TaskPrioritySchema.default('NONE'),
});
export const updateTaskSchema = z.object({
  title: z.string().trim().min(1).max(500).optional(),
  projectId: uuidSchema.nullable().optional(),
  category: TaskCategorySchema.optional(),
  status: TaskStatusSchema.optional(),
  priority: TaskPrioritySchema.optional(),
  rank: rankSchema.optional(),
  baseVersion: z.number().int().positive(),
});
export const noteSchema = z.object({
  contentMarkdown: z.string().max(1024 * 1024),
  baseVersion: z.number().int().positive(),
});
export const createEventSchema = z.object({ title: z.string().trim().min(1).max(200) });
export const updateTimePointSchema = z.object({
  title: z.string().trim().min(1).max(200).optional(),
  baseVersion: z.number().int().positive(),
});
export const createPlacementSchema = z.object({ taskId: uuidSchema, timePointId: uuidSchema });
export const placementTargetSchema = z.object({ timePointId: uuidSchema });
export const reorderSchema = z.object({
  ids: z.array(uuidSchema).max(1000),
  baseVersion: z.number().int().positive().optional(),
});
export const bootstrapSchema = z.object({
  username: z.string().trim().min(1).max(64),
  password: z.string().min(6),
});
export const loginSchema = z.object({
  username: z.string().trim().min(1).max(64),
  password: z.string().min(6),
  deviceId: uuidSchema.optional(),
  deviceName: z.string().trim().min(1).max(100).optional(),
  platform: z.string().trim().min(1).max(40).optional(),
});

export function uuidv7(): string {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  const timestamp = BigInt(Date.now());
  for (let index = 0; index < 6; index += 1) {
    bytes[index] = Number((timestamp >> BigInt(40 - index * 8)) & 0xffn);
  }
  bytes[6] = (bytes[6]! & 0x0f) | 0x70;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function isUuid(value: string): boolean {
  return uuidSchema.safeParse(value).success;
}

export function toIso(value: Date | string): string {
  return (value instanceof Date ? value : new Date(value)).toISOString();
}
