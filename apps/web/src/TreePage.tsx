import type {
  FolderDto,
  TaskDetailV2Dto,
  TaskStatus,
  TreeItemDto,
  TreeTaskDto,
  DirectoryPage,
} from '@devtodo/contracts';
import {
  Fragment,
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { ChevronRight, Folder, FolderPlus, MoreHorizontal, Plus, Search } from 'lucide-react';
import { ApiError, mutationV2, requestV2 } from './api.js';
import { useDevice } from './device.js';
import { notifyDataChanged, shouldReloadTaskList } from './data-changes.js';
import {
  Alert,
  Button,
  ConfirmDialog,
  Dialog,
  Disclosure,
  Snackbar,
  EmptyState,
  IconButton,
  List,
  ListItem,
  LoadingState,
  Menu,
  Select,
  TaskStatusControl,
  TextField,
  useDismissibleMenu,
  type MenuOption,
} from './components/m3e/index.js';
import { recordLastFolderId } from './folder-preference.js';
import { blockedDirectoryTargets } from './directory-paths.js';
import { FolderPicker } from './components/folder-picker.js';
import { PageFreshness } from './components/sync-notice.js';
import { TaskHoverPreviewRow, type TaskHoverAnchorProps } from './components/task-hover-preview.js';

/** Stable identity for a directory row, whichever kind it holds. */
function treeItemId(item: TreeItemDto): string {
  return item.kind === 'FOLDER' ? item.folder.id : item.task.id;
}

type MoveSession = { items: TreeItemDto[]; parentFolderId: string | null };
type FolderDeletePreview = {
  folderCount: number;
  taskCount: number;
  noteCount?: number;
  stepCount?: number;
  placementCount?: number;
  workflowMembershipCount?: number;
  confirmationToken: string;
};
function itemRecord(item: TreeItemDto) {
  return item.kind === 'FOLDER' ? item.folder : item.task;
}
function itemStatus(item: TreeItemDto): TaskStatus {
  return item.kind === 'FOLDER' ? (item.folder.status ?? item.aggregate.status) : item.task.status;
}
function statusLabel(status: TaskStatus): string {
  return status === 'IN_PROGRESS' ? '进行中' : status === 'DONE' ? '已完成' : '待开始';
}
function errorMessage(cause: unknown, fallback: string) {
  return cause instanceof Error ? cause.message : fallback;
}

type ConfirmRequest = {
  title: ReactNode;
  description: ReactNode;
  confirmLabel: string;
  danger?: boolean;
  onConfirm: () => Promise<boolean | void> | boolean | void;
};

function TreeRowActions({
  item,
  index,
  groupLength,
  onMove,
  onOpenMove,
  onRename,
  onChangeFolderStatus,
  onDeleteFolder,
  onDeleteTask,
}: {
  item: TreeItemDto;
  index: number;
  groupLength: number;
  onMove: (item: TreeItemDto, direction: 'up' | 'down') => void;
  onOpenMove: (item: TreeItemDto) => void;
  onRename: (item: TreeItemDto) => void;
  onChangeFolderStatus?: (
    item: Extract<TreeItemDto, { kind: 'FOLDER' }>,
    status: TaskStatus,
  ) => void;
  onDeleteFolder: (item: Extract<TreeItemDto, { kind: 'FOLDER' }>) => void;
  onDeleteTask: (item: Extract<TreeItemDto, { kind: 'TASK' }>) => void;
}) {
  const [open, setOpen] = useState(false);
  const menuId = useId();
  const containerRef = useDismissibleMenu(open, () => setOpen(false));
  const title = item.kind === 'FOLDER' ? item.folder.title : item.task.title;
  const isFolder = item.kind === 'FOLDER';
  const currentStatus = itemStatus(item);
  const options: MenuOption[] = [
    ...(isFolder && onChangeFolderStatus
      ? ([
          {
            id: 'status-todo',
            label: '设为待开始',
            hint: currentStatus === 'TODO' ? '当前' : undefined,
            disabled: currentStatus === 'TODO',
          },
          {
            id: 'status-in-progress',
            label: '设为进行中',
            hint: currentStatus === 'IN_PROGRESS' ? '当前' : undefined,
            disabled: currentStatus === 'IN_PROGRESS',
          },
          {
            id: 'status-done',
            label: '设为已完成',
            hint: currentStatus === 'DONE' ? '当前' : undefined,
            disabled: currentStatus === 'DONE',
          },
        ] satisfies MenuOption[])
      : []),
    {
      id: 'move-up',
      label: '同状态上移',
      hint: '↑',
      disabled: index === 0,
    },
    {
      id: 'move-down',
      label: '同状态下移',
      hint: '↓',
      disabled: index === groupLength - 1,
    },
    { id: 'rename', label: '重命名', hint: 'F2' },
    { id: 'move', label: '移动到其他目录' },
    { id: 'delete', label: '永久删除', danger: true },
  ];

  const select = (id: string) => {
    setOpen(false);
    if (isFolder && onChangeFolderStatus) {
      if (id === 'status-todo') onChangeFolderStatus(item, 'TODO');
      if (id === 'status-in-progress') onChangeFolderStatus(item, 'IN_PROGRESS');
      if (id === 'status-done') onChangeFolderStatus(item, 'DONE');
    }
    if (id === 'move-up') onMove(item, 'up');
    if (id === 'move-down') onMove(item, 'down');
    if (id === 'rename') onRename(item);
    if (id === 'move') onOpenMove(item);
    if (id === 'delete') {
      if (isFolder) onDeleteFolder(item);
      else onDeleteTask(item);
    }
  };

  return (
    <div ref={containerRef} className="tree-row-actions">
      <IconButton
        label={`打开 ${title} 的操作菜单`}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onClick={() => setOpen((current) => !current)}
      >
        <MoreHorizontal size={18} />
      </IconButton>
      {open && (
        <Menu
          id={menuId}
          label={`${title} 的操作`}
          options={options}
          onSelect={select}
          onClose={() => setOpen(false)}
          className="m3e-menu--dense-row"
        />
      )}
    </div>
  );
}

export function TreePage() {
  const params = useParams<{ folderId?: string }>();
  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();
  const focusTaskId = searchParams.get('focusTask');
  const [folderId, setFolderId] = useState<string | null>(params.folderId ?? null);
  const [items, setItems] = useState<TreeItemDto[]>([]);
  const [path, setPath] = useState<Array<Pick<FolderDto, 'id' | 'title'>>>([]);
  const selectedTaskId = searchParams.get('task');
  const selectTask = (id: string, editTitle = false) => {
    const next = new URLSearchParams(searchParams);
    next.set('task', id);
    if (editTitle) next.set('editTitle', '1');
    else next.delete('editTitle');
    setSearchParams(next);
    if (editTitle)
      window.dispatchEvent(new CustomEvent('devtodo:focus-task-title', { detail: id }));
  };
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [loadError, setLoadError] = useState('');
  const [pathError, setPathError] = useState('');
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [moreBusy, setMoreBusy] = useState(false);
  const [moreError, setMoreError] = useState('');
  const [cursorExpired, setCursorExpired] = useState(false);
  const [cachedPage, setCachedPage] = useState(false);
  const pagesLoaded = useRef(1);
  const moreLock = useRef(false);
  const readController = useRef<AbortController | null>(null);
  const [newTitle, setNewTitle] = useState('');
  const [newFolderTitle, setNewFolderTitle] = useState('');
  const [moveSession, setMoveSession] = useState<MoveSession | null>(null);
  const [moveError, setMoveError] = useState('');
  const [moveUndo, setMoveUndo] = useState<MoveSession | null>(null);
  const [selectionMode, setSelectionMode] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [filter, setFilter] = useState('');
  const [folderDialog, setFolderDialog] = useState<{
    item?: FolderDto;
    parentId: string | null;
  } | null>(null);
  const [folderError, setFolderError] = useState('');
  const [folderBusy, setFolderBusy] = useState(false);
  const [captureBusy, setCaptureBusy] = useState(false);
  const captureLock = useRef(false);
  const captureRevision = useRef(0);
  const draggedItem = useRef<TreeItemDto | null>(null);
  const { isPhone, isTouch } = useDevice();
  const currentFolder = useRef(folderId);
  currentFolder.current = folderId;
  const captureInput = useRef<HTMLInputElement>(null);
  const [moveFolders, setMoveFolders] = useState<FolderDto[]>([]);
  const [confirmation, setConfirmation] = useState<ConfirmRequest | null>(null);
  const [moveParentId, setMoveParentId] = useState('');
  const [moveBusy, setMoveBusy] = useState(false);
  const [groupByStatus, setGroupByStatus] = useState(false);
  /**
   * Status edits are painted onto the row in place so the circle answers the tap
   * immediately, and the row must not move at all until the directory is opened
   * again. Two pins hold it there across the background syncs the edit triggers:
   * `groupPins` remembers the status the row was loaded with so it stays in its
   * group, and `orderLock` remembers the whole row order so a server re-rank
   * cannot shuffle it within that group. Both are released by any load the user
   * asked for directly, so reordering, moving, creating and deleting still land
   * immediately.
   */
  const [statusOverrides, setStatusOverrides] = useState<Record<string, TreeTaskDto>>({});
  const [folderStatusOverrides, setFolderStatusOverrides] = useState<Record<string, FolderDto>>({});
  const [groupPins, setGroupPins] = useState<Record<string, TaskStatus>>({});
  const [orderLock, setOrderLock] = useState<string[] | null>(null);
  const pinnedTasks = useRef(new Map<string, TreeTaskDto>());
  const pinnedFolders = useRef(new Map<string, Extract<TreeItemDto, { kind: 'FOLDER' }>>());
  const loadedFolder = useRef<string | null | undefined>(undefined);
  const loadSequence = useRef(0);

  const load = useCallback(
    async (options: { keepPins?: boolean } = {}) => {
      const sequence = ++loadSequence.current;
      const entering = loadedFolder.current !== folderId;
      readController.current?.abort();
      const controller = new AbortController();
      readController.current = controller;
      moreLock.current = false;
      setMoreBusy(false);
      setMoreError('');
      setPathError('');
      setCursorExpired(false);
      if (entering) {
        pinnedTasks.current.clear();
        pinnedFolders.current.clear();
        pagesLoaded.current = 1;
        setItems([]);
        setPath([]);
        setNextCursor(null);
      }
      // Only the background sync triggered by our own status edit may keep the
      // row pinned; arriving in the directory always shows the fresh grouping.
      const keepPins = options.keepPins === true && !entering;
      // Keep rows mounted during background sync so open touch menus survive.
      if (entering) setLoading(true);
      setLoadError('');
      setError('');
      try {
        const query = folderId
          ? `?parentFolderId=${encodeURIComponent(folderId)}`
          : '?parentFolderId=root';
        // Breadcrumbs do not hold the first page hostage on a slow link.
        void (
          folderId
            ? requestV2<{ items: Array<Pick<FolderDto, 'id' | 'title'>> }>(
                `/folders/${folderId}/path`,
                { signal: controller.signal },
              )
            : Promise.resolve({ items: [] })
        )
          .then((result) => {
            if (sequence === loadSequence.current) setPath(result.items);
          })
          .catch((cause) => {
            if (sequence === loadSequence.current && !controller.signal.aborted)
              setPathError(errorMessage(cause, '目录路径加载失败'));
          });
        const targetPages = entering ? 1 : pagesLoaded.current;
        let children = await requestV2<DirectoryPage>(`/tree/children${query}&limit=100`, {
          signal: controller.signal,
        });
        const rows = [...children.items];
        const seen = new Set(rows.map(treeItemId));
        const visited = new Set<string>();
        let cached = !!children.cached;
        let count = 1;
        while (count < targetPages && children.nextCursor) {
          if (visited.has(children.nextCursor)) throw new Error('目录分页没有前进，请重新加载');
          visited.add(children.nextCursor);
          children = await requestV2<DirectoryPage>(
            `/tree/children${query}&limit=100&cursor=${encodeURIComponent(children.nextCursor)}`,
            { signal: controller.signal },
          );
          cached ||= !!children.cached;
          for (const item of children.items) {
            if (!seen.has(treeItemId(item))) rows.push(item);
            seen.add(treeItemId(item));
          }
          count++;
        }
        // A status edit can move a pinned row beyond the loaded page boundary.
        // Re-read just those edited tasks, never fetch every unseen page to find it.
        if (keepPins) {
          const present = new Set(rows.map(treeItemId));
          for (const id of pinnedTasks.current.keys()) {
            if (present.has(id)) continue;
            try {
              const detail = await requestV2<Pick<TaskDetailV2Dto, 'task'>>(
                `/tasks/${id}?view=summary`,
                { signal: controller.signal },
              );
              if (detail.task.parentFolderId === folderId && !detail.task.deletedAt)
                rows.push({ kind: 'TASK', task: detail.task });
            } catch (cause) {
              if (!(cause instanceof ApiError && cause.status === 404)) throw cause;
            }
          }
          for (const [id, pinnedFolder] of pinnedFolders.current.entries()) {
            if (present.has(id)) continue;
            try {
              const folderDetail = await requestV2<FolderDto>(`/folders/${id}`, {
                signal: controller.signal,
              });
              if (folderDetail.parentFolderId === folderId && !folderDetail.deletedAt) {
                rows.push({
                  kind: 'FOLDER',
                  folder: folderDetail,
                  aggregate: {
                    ...pinnedFolder.aggregate,
                    status: folderDetail.status ?? pinnedFolder.aggregate.status,
                  },
                });
              }
            } catch (cause) {
              if (!(cause instanceof ApiError && cause.status === 404)) throw cause;
            }
          }
        }
        if (sequence !== loadSequence.current) return;
        loadedFolder.current = folderId;
        setItems(rows);
        setNextCursor(children.nextCursor ?? null);
        setCachedPage(cached);
        pagesLoaded.current = count;
        // A fresh read clears overrides only when the server catch up to or exceeds local versions.
        setStatusOverrides((current) => {
          const next: Record<string, TreeTaskDto> = {};
          for (const row of rows) {
            if (row.kind === 'TASK') {
              const override = current[row.task.id];
              if (override && override.version > row.task.version) {
                next[row.task.id] = override;
              }
            }
          }
          return next;
        });
        setFolderStatusOverrides((current) => {
          const next: Record<string, FolderDto> = {};
          for (const row of rows) {
            if (row.kind === 'FOLDER') {
              const override = current[row.folder.id];
              if (override && override.version > row.folder.version) {
                next[row.folder.id] = override;
              }
            }
          }
          return next;
        });
        if (keepPins) {
          // Drop rows that disappeared; anything still on screen keeps its place.
          const alive = rows.map(treeItemId);
          setGroupPins((pins) => {
            if (Object.keys(pins).length === 0) return pins;
            const survivors = new Set(alive);
            const kept: Record<string, TaskStatus> = {};
            for (const [id, status] of Object.entries(pins))
              if (survivors.has(id)) kept[id] = status;
            return kept;
          });
          setOrderLock((lock) => {
            if (!lock) return lock;
            const survivors = new Set(alive);
            return lock.filter((id) => survivors.has(id));
          });
        } else {
          pinnedTasks.current.clear();
          pinnedFolders.current.clear();
          setGroupPins({});
          setOrderLock(null);
        }
        // Remember the folder the user is actually browsing so later quick
        // captures can resolve "most recent valid folder".
        recordLastFolderId(folderId);
      } catch (cause) {
        if (sequence === loadSequence.current)
          setLoadError(cause instanceof Error ? cause.message : '目录加载失败');
      } finally {
        if (sequence === loadSequence.current) setLoading(false);
      }
    },
    [folderId],
  );

  const cancelReads = useCallback(() => {
    ++loadSequence.current;
    readController.current?.abort();
  }, []);
  useEffect(() => {
    void load();
    return cancelReads;
  }, [load, cancelReads]);
  const loadMore = async () => {
    if (!nextCursor || moreLock.current) return;
    moreLock.current = true;
    setMoreBusy(true);
    setMoreError('');
    const sequence = loadSequence.current;
    try {
      const page = await requestV2<DirectoryPage>(
        `/tree/children?parentFolderId=${folderId ?? 'root'}&limit=100&cursor=${encodeURIComponent(nextCursor)}`,
        { signal: readController.current?.signal },
      );
      if (sequence !== loadSequence.current) return;
      if (page.nextCursor === nextCursor)
        throw new ApiError('SYNC_CURSOR_EXPIRED', '目录分页没有前进，请重新加载', null, 410);
      setItems((current) => {
        const seen = new Set(current.map(treeItemId));
        return [...current, ...page.items.filter((item) => !seen.has(treeItemId(item)))];
      });
      setNextCursor(page.nextCursor ?? null);
      if (page.cached) setCachedPage(true);
      pagesLoaded.current++;
    } catch (cause) {
      if (sequence !== loadSequence.current) return;
      setMoreError(errorMessage(cause, '下一页加载失败，已加载内容仍可使用'));
      setCursorExpired(cause instanceof ApiError && cause.code === 'SYNC_CURSOR_EXPIRED');
    } finally {
      if (sequence === loadSequence.current) {
        moreLock.current = false;
        setMoreBusy(false);
      }
    }
  };
  useEffect(() => {
    setFolderId(params.folderId ?? null);
  }, [params.folderId]);
  const openFolder = useCallback(
    (id: string | null) => {
      navigate(id ? `/tree/${id}` : '/tree');
    },
    [navigate],
  );
  const hasFocusedTask = useRef<string | null>(null);
  useEffect(() => {
    if (
      !focusTaskId ||
      loading ||
      loadedFolder.current !== folderId ||
      items.some((item) => treeItemId(item) === focusTaskId)
    )
      return;
    const sequence = loadSequence.current;
    let cancelled = false;
    // A search/deep link can target a task beyond the first page. Locate only
    // that row instead of downloading every intervening page (or its note).
    void requestV2<Pick<TaskDetailV2Dto, 'task'>>(
      `/tasks/${encodeURIComponent(focusTaskId)}?view=summary`,
      { signal: readController.current?.signal },
    )
      .then(({ task }) => {
        if (
          !cancelled &&
          sequence === loadSequence.current &&
          task.parentFolderId === folderId &&
          !task.deletedAt
        )
          setItems((current) =>
            current.some((item) => treeItemId(item) === task.id)
              ? current
              : [...current, { kind: 'TASK', task }],
          );
      })
      .catch(() => {
        /* Keep the directory usable when the target was deleted or moved. */
      });
    return () => {
      cancelled = true;
    };
  }, [focusTaskId, folderId, items, loading]);
  useEffect(() => {
    if (focusTaskId && hasFocusedTask.current !== focusTaskId) {
      const element = document.getElementById(`task-${focusTaskId}`);
      if (element) {
        hasFocusedTask.current = focusTaskId;
        element.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    }
  }, [focusTaskId, items]);
  useEffect(() => {
    // Announced from our own status edit and from the sync engine that follows
    // it, so this refresh must not undo the pins that keep the row in place.
    const handler = (event: Event) => {
      if (shouldReloadTaskList(event, load)) void load({ keepPins: true });
    };
    window.addEventListener('devtodo:data-changed', handler);
    return () => window.removeEventListener('devtodo:data-changed', handler);
  }, [load]);

  const displayTask = useCallback(
    (task: TreeTaskDto): TreeTaskDto => statusOverrides[task.id] ?? task,
    [statusOverrides],
  );
  const displayFolder = useCallback(
    (folder: FolderDto): FolderDto => folderStatusOverrides[folder.id] ?? folder,
    [folderStatusOverrides],
  );

  const latestItem = useCallback(
    (item: TreeItemDto): TreeItemDto =>
      item.kind === 'TASK'
        ? { ...item, task: displayTask(item.task) }
        : {
            ...item,
            folder: displayFolder(item.folder),
            aggregate: {
              ...item.aggregate,
              status: displayFolder(item.folder).status ?? item.aggregate.status,
            },
          },
    [displayTask, displayFolder],
  );

  const handleTreeMutationError = useCallback(
    (cause: unknown, fallback: string) => {
      const isConflict =
        (cause instanceof ApiError && cause.code === 'VERSION_CONFLICT') ||
        (cause instanceof Error &&
          (cause.message.includes('版本已变化') ||
            cause.message.includes('状态已变化') ||
            cause.message.includes('锚点已变化')));
      if (isConflict) {
        setError('数据版本已被更新，已自动同步最新状态，请重试');
        void load();
        return;
      }
      setError(errorMessage(cause, fallback));
    },
    [load],
  );

  /**
   * The group a row belongs to. A row the user just re-statused keeps the status
   * it was loaded with, so it only changes group on the next visit.
   */
  const groupingStatus = useCallback(
    (item: TreeItemDto) =>
      item.kind === 'FOLDER'
        ? (groupPins[item.folder.id] ?? item.folder.status ?? item.aggregate.status)
        : (groupPins[item.task.id] ?? item.task.status),
    [groupPins],
  );

  /**
   * The rows in the order they are drawn. While a status edit is pending the
   * locked order wins, so the background sync that follows the edit can refresh
   * the row's contents without sliding it to a new position. Rows that appeared
   * after the lock was taken are appended rather than dropped.
   */
  const orderedItems = useMemo(() => {
    if (!orderLock) return items;
    const locked = new Map(orderLock.map((id, index) => [id, index]));
    const held: TreeItemDto[] = [];
    const added: TreeItemDto[] = [];
    for (const item of items) (locked.has(treeItemId(item)) ? held : added).push(item);
    held.sort((a, b) => (locked.get(treeItemId(a)) ?? 0) - (locked.get(treeItemId(b)) ?? 0));
    return [...held, ...added];
  }, [items, orderLock]);

  const groups = useMemo(
    () =>
      [
        { key: 'IN_PROGRESS', label: '进行中' },
        { key: 'TODO', label: '待开始' },
        { key: 'DONE', label: '已完成' },
      ].map((group) => ({
        ...group,
        items: orderedItems.filter((item) => groupingStatus(item) === group.key),
      })),
    [orderedItems, groupingStatus],
  );
  const matchesFilter = (item: TreeItemDto) => {
    const record = itemRecord(item);
    return `${record.title} ${item.kind === 'TASK' ? item.task.referenceId : ''}`
      .toLocaleLowerCase()
      .includes(filter.trim().toLocaleLowerCase());
  };
  const visibleGroups = (
    groupByStatus ? groups : [{ key: 'ALL', label: '当前目录', items: orderedItems }]
  )
    .map((group) => ({ ...group, items: group.items.filter(matchesFilter) }))
    .filter((group) => group.items.length > 0);
  const visibleItems = orderedItems.filter(matchesFilter);
  const selectedItems = items.filter((item) => selected.has(treeItemId(item)));
  const blockedTargets = blockedDirectoryTargets(
    moveFolders,
    moveSession?.items.filter((item) => item.kind === 'FOLDER').map(treeItemId) ?? [],
  );
  const toggleSelection = (id: string) =>
    setSelected((previous) => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  useEffect(() => {
    setSelected(new Set());
    setSelectionMode(false);
    setFilter('');
  }, [folderId]);
  useEffect(() => {
    setSelected(
      (previous) =>
        new Set([...previous].filter((id) => items.some((item) => treeItemId(item) === id))),
    );
  }, [items]);
  const statusPosition = (item: TreeItemDto) => {
    const status = groupingStatus(item);
    const group = groups.find((candidate) => candidate.key === status);
    const id = treeItemId(item);
    const index =
      group?.items.findIndex(
        (candidate) => candidate.kind === item.kind && treeItemId(candidate) === id,
      ) ?? 0;
    return { index, length: group?.items.length ?? 1 };
  };

  const createTask = async (event: FormEvent) => {
    event.preventDefault();
    const title = newTitle.trim();
    if (!title || captureLock.current) return;
    const parent = folderId;
    const submittedRevision = captureRevision.current;
    captureLock.current = true;
    setCaptureBusy(true);
    setError('');
    try {
      await mutationV2('POST', '/tasks', { parentFolderId: parent, title });
      if (currentFolder.current === parent) {
        if (captureRevision.current === submittedRevision) setNewTitle('');
        await load({ keepPins: true });
      }
      notifyDataChanged(load);
    } catch (cause) {
      setError(errorMessage(cause, '创建任务失败，请重试'));
    } finally {
      captureLock.current = false;
      setCaptureBusy(false);
      if (
        currentFolder.current === parent &&
        (document.activeElement === document.body ||
          document.activeElement === captureInput.current)
      )
        captureInput.current?.focus({ preventScroll: true });
    }
  };
  const createFolder = async (event: FormEvent) => {
    event.preventDefault();
    const title = newFolderTitle.trim();
    if (!title || folderBusy || !folderDialog) return;
    setFolderBusy(true);
    setFolderError('');
    try {
      if (folderDialog.item)
        await mutationV2('PATCH', `/folders/${folderDialog.item.id}`, {
          title,
          baseVersion: folderDialog.item.version,
        });
      else await mutationV2('POST', '/folders', { parentFolderId: folderDialog.parentId, title });
      setNewFolderTitle('');
      setFolderDialog(null);
      await load();
      notifyDataChanged(load);
    } catch (cause) {
      setFolderError(errorMessage(cause, '文件夹保存失败，请重试'));
    } finally {
      setFolderBusy(false);
    }
  };
  const renameItem = (item: TreeItemDto) => {
    if (item.kind === 'TASK') selectTask(item.task.id, true);
    else {
      setNewFolderTitle(item.folder.title);
      setFolderError('');
      setFolderDialog({ item: item.folder, parentId: item.folder.parentFolderId });
    }
  };
  const deleteTask = (item: Extract<TreeItemDto, { kind: 'TASK' }>) => {
    const latestTask = displayTask(item.task);
    setConfirmation({
      title: '永久删除任务',
      description: `确定要永久删除“${latestTask.title}”吗？它的备注、步骤和所有安排都会一并删除，此操作不可恢复。`,
      confirmLabel: '永久删除',
      danger: true,
      onConfirm: async () => {
        try {
          await mutationV2('DELETE', `/tasks/${latestTask.id}`, {
            baseVersion: latestTask.version,
          });
          await load();
          notifyDataChanged(load);
          return true;
        } catch (cause) {
          throw cause instanceof Error ? cause : new Error('删除任务失败，请重试');
        }
      },
    });
  };
  const changeTaskStatus = async (task: TreeTaskDto, status: TaskStatus) => {
    setError('');
    const current = displayTask(task);
    if (current.status === status) return;
    // Freeze the order currently on screen before the request goes out: the
    // reloads this edit triggers must not slide the row to a new place.
    setOrderLock((lock) => lock ?? items.map(treeItemId));
    try {
      const response = (await mutationV2('PATCH', `/tasks/${task.id}`, {
        status,
        baseVersion: current.version,
      })) as Partial<TreeTaskDto> | null;
      pinnedTasks.current.set(task.id, {
        ...current,
        ...response,
        id: task.id,
        status: response?.status ?? status,
        version: response?.version ?? current.version + 1,
      });
      // Keep the row exactly where it is: the circle, its label and the version
      // we send next update locally, while the grouping pin remembers the status
      // this directory was loaded with.
      setStatusOverrides((overrides) => ({
        ...overrides,
        [task.id]: {
          ...current,
          ...response,
          id: task.id,
          status: response?.status ?? status,
          version: response?.version ?? current.version + 1,
        },
      }));
      setGroupPins((pins) => (task.id in pins ? pins : { ...pins, [task.id]: task.status }));
      window.dispatchEvent(new Event('devtodo:data-changed'));
    } catch (cause) {
      handleTreeMutationError(cause, '更新任务状态失败，请重试');
    }
  };
  const changeFolderStatus = async (
    item: Extract<TreeItemDto, { kind: 'FOLDER' }>,
    status: TaskStatus,
  ) => {
    setError('');
    const current = displayFolder(item.folder);
    const currentStatus = current.status ?? item.aggregate.status;
    if (currentStatus === status) return;
    setOrderLock((lock) => lock ?? items.map(treeItemId));
    try {
      const response = (await mutationV2('PATCH', `/folders/${item.folder.id}`, {
        status,
        baseVersion: current.version,
      })) as Partial<FolderDto> | null;
      const updatedFolder: FolderDto = {
        ...current,
        ...response,
        id: item.folder.id,
        status: response?.status ?? status,
        version: response?.version ?? current.version + 1,
      };
      pinnedFolders.current.set(item.folder.id, {
        kind: 'FOLDER',
        folder: updatedFolder,
        aggregate: {
          ...item.aggregate,
          status: updatedFolder.status ?? status,
        },
      });
      setFolderStatusOverrides((overrides) => ({
        ...overrides,
        [item.folder.id]: updatedFolder,
      }));
      setGroupPins((pins) =>
        item.folder.id in pins ? pins : { ...pins, [item.folder.id]: currentStatus },
      );
      window.dispatchEvent(new Event('devtodo:data-changed'));
    } catch (cause) {
      handleTreeMutationError(cause, '更新文件夹状态失败，请重试');
    }
  };
  const deleteFolder = async (item: Extract<TreeItemDto, { kind: 'FOLDER' }>) => {
    try {
      const preview = await requestV2<{
        folderCount: number;
        taskCount: number;
        noteCount?: number;
        stepCount?: number;
        placementCount?: number;
        workflowMembershipCount?: number;
        confirmationToken: string;
      }>(`/folders/${item.folder.id}/delete-preview`, { method: 'POST', body: '{}' });
      const dependencies = [
        `文件夹 ${preview.folderCount} 个`,
        `任务 ${preview.taskCount} 个`,
        preview.noteCount !== undefined ? `备注 ${preview.noteCount} 条` : null,
        preview.stepCount !== undefined ? `步骤 ${preview.stepCount} 条` : null,
        preview.placementCount !== undefined ? `日程安排 ${preview.placementCount} 条` : null,
        preview.workflowMembershipCount !== undefined
          ? `流程关联 ${preview.workflowMembershipCount} 条`
          : null,
      ]
        .filter(Boolean)
        .join('，');
      setConfirmation({
        title: '永久删除目录',
        description: (
          <>
            删除“{item.folder.title}”及全部受影响内容。包含：{dependencies}。此操作不可恢复。
          </>
        ),
        confirmLabel: '永久删除',
        danger: true,
        onConfirm: async () => {
          try {
            await mutationV2('DELETE', `/folders/${item.folder.id}/tree`, {
              confirmationToken: preview.confirmationToken,
            });
            await load();
            notifyDataChanged(load);
            return true;
          } catch (cause) {
            if (cause instanceof ApiError && cause.code === 'OFFLINE_TREE_DELETE_FORBIDDEN') {
              throw new Error(cause.message);
            }
            throw cause instanceof Error ? cause : new Error('删除操作失败');
          }
        },
      });
    } catch (cause) {
      // Surface the structured offline-refusal guidance instead of a generic
      // network error. Permanent tree deletion is online-only by design.
      if (cause instanceof ApiError && cause.code === 'OFFLINE_TREE_DELETE_FORBIDDEN') {
        setError(cause.message);
        return;
      }
      setError(cause instanceof Error ? cause.message : '删除操作失败');
    }
  };
  const moveWithinStatus = async (item: TreeItemDto, direction: 'up' | 'down') => {
    const latest = latestItem(item);
    const status = itemStatus(latest);
    const latestItems = items.map(latestItem);
    const group = latestItems.filter((candidate) => itemStatus(candidate) === status);
    const index = group.findIndex(
      (candidate) => candidate.kind === latest.kind && treeItemId(candidate) === treeItemId(latest),
    );
    const targetIndex = direction === 'up' ? index - 1 : index + 1;
    if (index < 0 || targetIndex < 0 || targetIndex >= group.length) return;
    const target = group[targetIndex]!;
    try {
      await mutationV2('POST', '/tree/items/move', {
        item: { kind: latest.kind, id: treeItemId(latest) },
        parentFolderId: folderId,
        expectedStatus: status,
        baseVersion: itemRecord(latest).version,
        ...(direction === 'up'
          ? {
              before: {
                kind: target.kind,
                id: treeItemId(target),
              },
            }
          : {
              after: {
                kind: target.kind,
                id: treeItemId(target),
              },
            }),
      });
      await load();
    } catch (cause) {
      handleTreeMutationError(cause, '调整顺序失败，请重试');
    }
  };
  const dropItemBefore = async (target: TreeItemDto) => {
    const source = draggedItem.current;
    draggedItem.current = null;
    if (!source || treeItemId(source) === treeItemId(target)) return;
    const latest =
      source.kind === 'TASK'
        ? { ...source, task: displayTask(source.task) }
        : {
            ...source,
            folder: displayFolder(source.folder),
            aggregate: {
              ...source.aggregate,
              status: displayFolder(source.folder).status ?? source.aggregate.status,
            },
          };
    if (itemStatus(latest) !== itemStatus(target)) {
      setError('请在相同状态的项目之间调整顺序');
      return;
    }
    const sourceIndex = items.findIndex((item) => treeItemId(item) === treeItemId(source));
    const targetIndex = items.findIndex((item) => treeItemId(item) === treeItemId(target));
    try {
      await mutationV2('POST', '/tree/items/move', {
        item: { kind: latest.kind, id: treeItemId(latest) },
        parentFolderId: folderId,
        expectedStatus: itemStatus(latest),
        baseVersion: itemRecord(latest).version,
        ...(sourceIndex < targetIndex
          ? { after: { kind: target.kind, id: treeItemId(target) } }
          : { before: { kind: target.kind, id: treeItemId(target) } }),
      });
      await load();
    } catch (cause) {
      setError(errorMessage(cause, '调整顺序失败，请重试'));
    }
  };
  const openMove = async (candidates: TreeItemDto[]) => {
    try {
      const result = await requestV2<{ items: FolderDto[] }>('/folders');
      setMoveFolders(result.items);
      setMoveParentId(folderId ?? '');
      setMoveError('');
      setMoveSession({
        items: candidates.map((item) =>
          item.kind === 'TASK'
            ? { ...item, task: displayTask(item.task) }
            : {
                ...item,
                folder: displayFolder(item.folder),
                aggregate: {
                  ...item.aggregate,
                  status: displayFolder(item.folder).status ?? item.aggregate.status,
                },
              },
        ),
        parentFolderId: folderId,
      });
    } catch (cause) {
      setError(errorMessage(cause, '无法加载目标文件夹'));
    }
  };
  const submitMove = async (event: FormEvent) => {
    event.preventDefault();
    if (!moveSession || moveBusy) return;
    const targetParent = moveParentId || null;
    if (targetParent === moveSession.parentFolderId || blockedTargets.has(moveParentId)) return;
    setMoveBusy(true);
    setMoveError('');
    const moved: TreeItemDto[] = [];
    const failed: TreeItemDto[] = [];
    const messages: string[] = [];
    for (const item of moveSession.items) {
      try {
        // Read the current version after a previous partial failure or status edit.
        const fresh =
          items.find(
            (candidate) =>
              candidate.kind === item.kind && treeItemId(candidate) === treeItemId(item),
          ) ?? item;
        const latest =
          fresh.kind === 'TASK'
            ? { ...fresh, task: displayTask(fresh.task) }
            : {
                ...fresh,
                folder: displayFolder(fresh.folder),
                aggregate: {
                  ...fresh.aggregate,
                  status: displayFolder(fresh.folder).status ?? fresh.aggregate.status,
                },
              };
        const response = (await mutationV2('POST', '/tree/items/move', {
          item: { kind: latest.kind, id: treeItemId(latest) },
          parentFolderId: targetParent,
          expectedStatus: itemStatus(latest),
          baseVersion: itemRecord(latest).version,
        })) as TreeItemDto;
        moved.push(response);
      } catch (cause) {
        failed.push(item);
        messages.push(`${itemRecord(item).title}：${errorMessage(cause, '移动失败')}`);
      }
    }
    if (moved.length) {
      setMoveUndo({ items: moved, parentFolderId: moveSession.parentFolderId });
      setSelected(
        (previous) =>
          new Set([...previous].filter((id) => !moved.some((item) => treeItemId(item) === id))),
      );
    }
    setMoveSession(failed.length ? { ...moveSession, items: failed } : null);
    await load();
    notifyDataChanged(load);
    if (failed.length)
      setMoveError(
        `${moved.length ? `已移动 ${moved.length} 项；` : ''}${failed.length} 项失败，内容仍在原目录。${messages.join('；')}`,
      );
    setMoveBusy(false);
  };
  const undoMove = async () => {
    if (!moveUndo || moveBusy) return;
    setMoveBusy(true);
    const failed: TreeItemDto[] = [];
    const messages: string[] = [];
    for (const item of moveUndo.items) {
      try {
        await mutationV2('POST', '/tree/items/move', {
          item: { kind: item.kind, id: treeItemId(item) },
          parentFolderId: moveUndo.parentFolderId,
          expectedStatus: itemStatus(item),
          baseVersion: itemRecord(item).version,
        });
      } catch (cause) {
        failed.push(item);
        messages.push(`${itemRecord(item).title}：${errorMessage(cause, '撤销失败')}`);
      }
    }
    setMoveUndo(failed.length ? { ...moveUndo, items: failed } : null);
    await load();
    if (failed.length) setError(`撤销失败：${messages.join('；')}`);
    notifyDataChanged(load);
    setMoveBusy(false);
  };
  const deleteSelected = async () => {
    if (!selectedItems.length) return;
    try {
      const previews = new Map<string, FolderDeletePreview>();
      for (const item of selectedItems)
        if (item.kind === 'FOLDER')
          previews.set(
            item.folder.id,
            await requestV2<FolderDeletePreview>(`/folders/${item.folder.id}/delete-preview`, {
              method: 'POST',
              body: '{}',
            }),
          );
      const folderCount = [...previews.values()].reduce(
        (sum, preview) => sum + preview.folderCount,
        0,
      );
      const taskCount =
        selectedItems.filter((item) => item.kind === 'TASK').length +
        [...previews.values()].reduce((sum, preview) => sum + preview.taskCount, 0);
      let remaining = [...selectedItems];
      setConfirmation({
        title: '永久删除所选内容',
        description: `将删除 ${folderCount} 个文件夹、${taskCount} 个任务及其备注、步骤和关联安排。此操作不可恢复。`,
        confirmLabel: '永久删除',
        danger: true,
        onConfirm: async () => {
          const failed: TreeItemDto[] = [];
          const messages: string[] = [];
          for (const item of remaining) {
            try {
              if (item.kind === 'TASK') {
                const latestTask = displayTask(item.task);
                await mutationV2('DELETE', `/tasks/${latestTask.id}`, {
                  baseVersion: latestTask.version,
                });
              } else
                await mutationV2('DELETE', `/folders/${item.folder.id}/tree`, {
                  confirmationToken: previews.get(item.folder.id)!.confirmationToken,
                });
            } catch (cause) {
              failed.push(item);
              messages.push(`${itemRecord(item).title}：${errorMessage(cause, '删除失败')}`);
            }
          }
          remaining = failed;
          setSelected(new Set(failed.map(treeItemId)));
          await load();
          notifyDataChanged(load);
          if (failed.length)
            throw new Error(`${failed.length} 项未删除：${messages.join('；')}。成功项已移除。`);
          return true;
        },
      });
    } catch (cause) {
      setError(errorMessage(cause, '无法确认删除范围'));
    }
  };
  const renderRows = (rows: TreeItemDto[]) => (
    <List className="m3e-list--tree-group">
      {rows.map((item) => {
        const currentItem: TreeItemDto =
          item.kind === 'FOLDER'
            ? {
                ...item,
                folder: displayFolder(item.folder),
                aggregate: {
                  ...item.aggregate,
                  status: displayFolder(item.folder).status ?? item.aggregate.status,
                },
              }
            : { ...item, task: displayTask(item.task) };
        const record = itemRecord(currentItem);
        const position = statusPosition(currentItem);
        const folder = currentItem.kind === 'FOLDER';
        const row = (anchorProps?: TaskHoverAnchorProps) => (
          <ListItem
            {...(anchorProps ?? {})}
            id={folder ? `folder-${record.id}` : `task-${record.id}`}
            className={`m3e-list-item--tree-row${itemStatus(currentItem) === 'DONE' ? ' is-task-done' : ''}`}
            leading={folder ? <Folder size={19} /> : undefined}
            leadingControl={
              <>
                {selectionMode && (
                  <input
                    type="checkbox"
                    className="tree-selection-checkbox"
                    aria-label={`选择 ${record.title}`}
                    checked={selected.has(record.id)}
                    onChange={() => toggleSelection(record.id)}
                  />
                )}
                {currentItem.kind === 'TASK' && (
                  <TaskStatusControl
                    status={currentItem.task.status}
                    onStatusChange={(status) => changeTaskStatus(currentItem.task, status)}
                  />
                )}
              </>
            }
            headline={record.title}
            trailing={
              currentItem.kind === 'FOLDER' ? (
                <>
                  <span className="tree-count">
                    {statusLabel(itemStatus(currentItem))}
                    {currentItem.aggregate.totalCount
                      ? ` · ${currentItem.aggregate.doneCount}/${currentItem.aggregate.totalCount}`
                      : ''}
                  </span>
                  <ChevronRight size={16} aria-hidden="true" />
                </>
              ) : undefined
            }
            selected={
              folder
                ? selected.has(record.id)
                : selectedTaskId === record.id ||
                  focusTaskId === record.id ||
                  selected.has(record.id)
            }
            ariaLabel={`${folder ? '打开文件夹' : '打开任务'} ${record.title}`}
            onClick={() => (folder ? openFolder(record.id) : selectTask(record.id))}
            draggable={!isPhone && !selectionMode}
            onDragStart={(event) => {
              draggedItem.current = currentItem;
              event.dataTransfer.effectAllowed = 'move';
              event.dataTransfer.setData('text/plain', treeItemId(currentItem));
            }}
            onDragOver={(event) => {
              if (
                draggedItem.current &&
                itemStatus(draggedItem.current) === itemStatus(currentItem)
              ) {
                event.preventDefault();
                event.dataTransfer.dropEffect = 'move';
              }
            }}
            onDrop={(event) => {
              event.preventDefault();
              void dropItemBefore(currentItem);
            }}
            onDragEnd={() => {
              draggedItem.current = null;
            }}
            onKeyDown={(event) => {
              if (event.key === 'F2') {
                event.preventDefault();
                renameItem(currentItem);
              }
            }}
            actions={
              <TreeRowActions
                item={currentItem}
                index={position.index}
                groupLength={position.length}
                onMove={(candidate, direction) => void moveWithinStatus(candidate, direction)}
                onOpenMove={(candidate) => void openMove([candidate])}
                onRename={renameItem}
                onChangeFolderStatus={(candidate, status) =>
                  void changeFolderStatus(candidate, status)
                }
                onDeleteFolder={(candidate) => void deleteFolder(candidate)}
                onDeleteTask={deleteTask}
              />
            }
          />
        );
        return currentItem.kind === 'FOLDER' ? (
          <Fragment key={`folder-${record.id}`}>{row()}</Fragment>
        ) : (
          <TaskHoverPreviewRow key={`task-${record.id}`} task={currentItem.task} enabled={!isTouch}>
            {(anchorProps) => row(anchorProps)}
          </TaskHoverPreviewRow>
        );
      })}
    </List>
  );

  return (
    <section className="page-section tree-page" aria-labelledby="tree-title">
      <nav className="tree-breadcrumbs" aria-label="目录路径">
        <Button
          variant="text"
          size="s"
          aria-current={!folderId ? 'page' : undefined}
          onClick={() => openFolder(null)}
        >
          根目录
        </Button>
        {path.map((crumb) => (
          <span key={crumb.id} className="tree-breadcrumbs__segment">
            <ChevronRight size={14} aria-hidden="true" />
            <Button
              variant="text"
              size="s"
              aria-current={crumb.id === folderId ? 'page' : undefined}
              onClick={() => openFolder(crumb.id)}
            >
              {crumb.title}
            </Button>
          </span>
        ))}
      </nav>
      <div className="page-header tree-page-header">
        <h1 id="tree-title">{path[path.length - 1]?.title ?? '根目录'}</h1>
        <div className="tree-header-actions">
          <Button
            variant="text"
            size="s"
            leadingIcon={<FolderPlus size={16} />}
            onClick={() => {
              setNewFolderTitle('');
              setFolderError('');
              setFolderDialog({ parentId: folderId });
            }}
          >
            新建文件夹
          </Button>
          <Button
            variant={selectionMode ? 'tonal' : 'text'}
            size="s"
            aria-pressed={selectionMode}
            onClick={() => {
              setSelectionMode((current) => !current);
              setSelected(new Set());
            }}
          >
            {selectionMode ? '结束选择' : '选择'}
          </Button>
        </div>
      </div>
      <form onSubmit={(event) => void createTask(event)} className="tree-capture-form">
        <Plus size={18} aria-hidden="true" />
        <div className="tree-capture-input">
          <input
            ref={captureInput}
            aria-label="新建任务"
            placeholder="添加任务，按 Enter 保存…"
            value={newTitle}
            onChange={(event) => {
              captureRevision.current += 1;
              setNewTitle(event.target.value);
            }}
          />
        </div>
        <Button variant="filled" size="s" type="submit" disabled={captureBusy || !newTitle.trim()}>
          {captureBusy ? '保存中…' : '添加任务'}
        </Button>
      </form>
      <div className="tree-list-toolbar">
        <TextField
          label={nextCursor ? '筛选已加载项' : '筛选当前目录'}
          hideLabel
          placeholder={nextCursor ? '筛选已加载项…' : '筛选当前目录…'}
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
          leadingIcon={<Search size={16} />}
        />
        <Select
          label="显示方式"
          className="m3e-select--tree-view"
          value={groupByStatus ? 'status' : 'tree'}
          onChange={(value) => setGroupByStatus(value === 'status')}
          options={[
            { value: 'tree', label: '目录顺序' },
            { value: 'status', label: '按状态分组' },
          ]}
        />
      </div>
      {selectionMode && (
        <div className="tree-selection-toolbar" role="region" aria-label="批量操作">
          <label>
            <input
              type="checkbox"
              aria-label="全选当前可见项"
              checked={
                visibleItems.length > 0 &&
                visibleItems.every((item) => selected.has(treeItemId(item)))
              }
              onChange={() =>
                setSelected((previous) => {
                  const next = new Set(previous);
                  const all = visibleItems.every((item) => next.has(treeItemId(item)));
                  for (const item of visibleItems)
                    if (all) next.delete(treeItemId(item));
                    else next.add(treeItemId(item));
                  return next;
                })
              }
            />
            全选
          </label>
          <span>已选 {selectedItems.length} 项</span>
          <Button
            variant="tonal"
            size="s"
            disabled={!selectedItems.length}
            onClick={() => void openMove(selectedItems)}
          >
            移动
          </Button>
          <Button
            variant="text"
            size="s"
            disabled={!selectedItems.length}
            onClick={() => void deleteSelected()}
          >
            删除
          </Button>
        </div>
      )}
      {error && (
        <Alert tone="error" title="目录操作失败">
          {error}
        </Alert>
      )}
      {loadError && (
        <Alert
          tone="error"
          title="目录加载失败"
          action={
            <Button variant="text" onClick={() => void load()}>
              重试
            </Button>
          }
        >
          {loadError}
        </Alert>
      )}
      {pathError && (
        <Alert tone="error" title="目录路径加载失败">
          {pathError}
        </Alert>
      )}
      {!loading && loadedFolder.current === folderId && (
        <PageFreshness
          path={`/tree/children?parentFolderId=${folderId ?? 'root'}&limit=100`}
          reload={load}
        />
      )}
      {loading ? (
        <LoadingState label="正在加载目录" />
      ) : loadError &&
        (loadedFolder.current !== folderId ||
          !visibleGroups.length) ? null : visibleGroups.length ? (
        visibleGroups.map((group) =>
          group.key === 'DONE' ? (
            <Disclosure
              key={group.key}
              title={`已完成 · ${group.items.length}`}
              className="tree-completed-group"
            >
              {renderRows(group.items)}
            </Disclosure>
          ) : (
            <section key={group.key} className="tree-list-group" aria-label={group.label}>
              {groupByStatus && (
                <div className="tree-group-heading">
                  <span>{group.label}</span>
                  <span>{group.items.length}</span>
                </div>
              )}
              {renderRows(group.items)}
            </section>
          ),
        )
      ) : nextCursor ? (
        <p role="status">当前页没有可显示的项目，还有其他分页。</p>
      ) : cachedPage ? (
        <p role="status">已缓存的分页中没有可显示的项目，请联网核对。</p>
      ) : (
        <EmptyState
          compact
          title={filter ? '没有匹配项' : '文件夹为空'}
          description={filter ? '换个关键词，或清空筛选。' : '在上方输入任务，或新建一个文件夹。'}
        />
      )}
      {!loading && cachedPage && (
        <p role="status">当前为已缓存分页，文件夹汇总为上次联网结果；未加载页仍需联网。</p>
      )}
      {!loading && nextCursor && (
        <div className="tree-list-toolbar">
          <span role="status">已加载 {items.length} 项，筛选和全选仅作用于已加载项。</span>
          <Button
            variant="tonal"
            disabled={moreBusy || cursorExpired}
            onClick={() => void loadMore()}
          >
            {moreBusy ? '加载中…' : '加载更多'}
          </Button>
        </div>
      )}
      {moreError && (
        <Alert
          tone="error"
          title="下一页加载失败"
          action={
            cursorExpired ? (
              <Button
                variant="text"
                onClick={() => {
                  pagesLoaded.current = 1;
                  void load();
                }}
              >
                重新加载目录
              </Button>
            ) : undefined
          }
        >
          {moreError}
        </Alert>
      )}
      {moveUndo && (
        <Snackbar
          message={`已移动 ${moveUndo.items.length} 项`}
          action={{ label: moveBusy ? '处理中…' : '撤销', onAction: () => void undoMove() }}
        />
      )}
      {moveSession && (
        <Dialog
          open
          title={`移动${moveSession.items.length === 1 ? `“${itemRecord(moveSession.items[0]!).title}”` : `${moveSession.items.length} 项`}`}
          onClose={() => {
            if (!moveBusy) setMoveSession(null);
          }}
        >
          <form className="tree-move-sheet" onSubmit={(event) => void submitMove(event)}>
            {moveError && (
              <Alert tone="error" title="部分内容未移动">
                {moveError}
              </Alert>
            )}
            <FolderPicker
              folders={moveFolders}
              value={moveParentId}
              onChange={setMoveParentId}
              blocked={blockedTargets}
              disabled={moveBusy}
            />
            <div className="header-actions">
              <Button variant="text" disabled={moveBusy} onClick={() => setMoveSession(null)}>
                取消
              </Button>
              <Button
                type="submit"
                variant="filled"
                disabled={
                  moveBusy ||
                  moveParentId === (moveSession.parentFolderId ?? '') ||
                  blockedTargets.has(moveParentId)
                }
              >
                {moveBusy ? '移动中…' : moveError ? '重试失败项' : '移动'}
              </Button>
            </div>
          </form>
        </Dialog>
      )}
      {folderDialog && (
        <Dialog
          open
          title={folderDialog.item ? '重命名文件夹' : '新建文件夹'}
          onClose={() => {
            if (!folderBusy) setFolderDialog(null);
          }}
        >
          <form className="tree-move-sheet" onSubmit={(event) => void createFolder(event)}>
            {folderError && (
              <Alert tone="error" title="保存失败">
                {folderError}
              </Alert>
            )}
            <TextField
              label="文件夹名称"
              value={newFolderTitle}
              onChange={(event) => setNewFolderTitle(event.target.value)}
              autoFocus
            />
            <div className="header-actions">
              <Button variant="text" disabled={folderBusy} onClick={() => setFolderDialog(null)}>
                取消
              </Button>
              <Button
                variant="filled"
                type="submit"
                disabled={folderBusy || !newFolderTitle.trim()}
              >
                {folderBusy ? '保存中…' : '保存'}
              </Button>
            </div>
          </form>
        </Dialog>
      )}
      {confirmation && (
        <ConfirmDialog
          open
          title={confirmation.title}
          description={confirmation.description}
          confirmLabel={confirmation.confirmLabel}
          danger={confirmation.danger}
          onClose={() => setConfirmation(null)}
          onConfirm={confirmation.onConfirm}
        />
      )}
    </section>
  );
}
