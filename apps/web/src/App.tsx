import type {
  FolderDto,
  McpConnectionDto,
  McpTokenDto,
  PlacementDto,
  TaskStatus,
  TimePointDto,
  TimePointPlacementCountDto,
  TreeItemDto,
  TreeTaskDto,
  V2SettingsDto,
} from '@devtodo/contracts';
import {
  isMergeableConflictCommand,
  readUpgradePending,
  type ConflictRecord,
  type OutboxItem,
  type UpgradePendingMutation,
} from '@devtodo/sync-client';
import {
  CalendarDays,
  Check,
  ChevronLeft,
  ChevronRight,
  ChevronDown,
  ChevronUp,
  Clock3,
  Folder,
  Command,
  Copy,
  LayoutList,
  ListChecks as ListChecksIcon,
  LoaderCircle,
  LogOut,
  Menu,
  MoreHorizontal,
  Pencil,
  Plug,
  Plus,
  Search,
  Settings,
  ShieldCheck,
  Sparkles,
  Target,
  Trash2,
  Undo2,
  Workflow as WorkflowIcon,
} from 'lucide-react';
import {
  Fragment,
  Suspense,
  lazy,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type DragEvent as ReactDragEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from 'react';
import {
  Navigate,
  Route,
  Routes,
  useLocation,
  useParams,
  useNavigate,
  useSearchParams,
} from 'react-router-dom';
import {
  ApiError,
  getConfiguredHubOrigin,
  isNativeClient,
  isNativeMobileClient,
  createMcpToken,
  listDevices,
  listMcpConnections,
  listMcpTokens,
  loadConfiguredHubOrigin,
  normalizeHubOrigin,
  mutationV2,
  quickCaptureV2,
  requestV2,
  revokeDevice,
  revokeMcpConnection,
  revokeMcpToken,
  setHubOrigin,
  testHubConnection,
  type DeviceSummary,
} from './api.js';
import { DirectoryNavigation } from './components/directory-navigation.js';
import { TaskFolderBreadcrumb } from './components/task-folder-breadcrumb.js';
import { directoryEntries } from './directory-paths.js';
import { readLastFolderId, resolveCaptureFolder } from './folder-preference.js';
import { useAuth } from './auth.js';
import { BrandMark } from './components/brand-mark.js';
import {
  Alert,
  Button,
  ButtonGroup,
  CalendarDayCell,
  Card,
  Chip,
  ConfirmDialog,
  DateField,
  DestructiveSection,
  Dialog as M3eDialog,
  Disclosure,
  EmptyState as M3EmptyState,
  IconButton,
  LinearProgress,
  List,
  LoadingState,
  ListItem,
  Menu as M3eMenu,
  MobileQuickCaptureSheet,
  NavigationBar,
  NavigationCard,
  NavigationDrawer,
  NavigationRail,
  RouterLinkAdapter,
  SearchBar,
  Select,
  Snackbar,
  Switch,
  TaskRowAction,
  TaskStatusControl,
  TextArea,
  TextField,
  TopAppBar,
  Toolbar,
  SPRING_DURATION,
  isCompactShell,
  useSwipeAction,
  useWindowSizeClass,
  type NavigationDestination,
  type ButtonGroupOption,
} from './components/m3e/index.js';
import { useDevice } from './device.js';
import { useDismissibleMenu } from './components/m3e/behavior.js';
import { PwaInstallButton, PwaLifecycleNotice } from './pwa.js';
import { PageFreshness, SyncNotice } from './components/sync-notice.js';
import { ErrorBoundary, TaskDetailErrorFallback } from './components/error-boundary.js';
import { LazyPageBoundary } from './components/lazy-page-boundary.js';
import { TaskDetailV2Overlay } from './components/task-detail-overlay.js';
import {
  calendarDays,
  formatDate,
  formatMonth,
  formatTime,
  isLocalDate,
  shiftLocalDate,
  shiftMonth,
  todayInTimezone,
  weekdayLabels,
} from './date-utils.js';
import { getNetworkMode, setNetworkMode, type NetworkMode } from './network-policy.js';
import { TaskHoverPreviewRow, useTaskHoverPreview } from './components/task-hover-preview.js';
import { notifyDataChanged, shouldReloadTaskList } from './data-changes.js';
const TreePage = lazy(() => import('./TreePage.js').then((page) => ({ default: page.TreePage })));
const WorkflowsPage = lazy(() =>
  import('./WorkflowsPage.js').then((page) => ({ default: page.WorkflowsPage })),
);

type PlacementWithTask = PlacementDto & { task: TreeTaskDto };
type PresenceState = 'entering' | 'present' | 'exiting';

function taskStatusLabel(status: TaskStatus): string {
  return status === 'IN_PROGRESS' ? '进行中' : status === 'DONE' ? '已完成' : '待开始';
}

function taskStatusClass(status: TaskStatus): string {
  return status === 'IN_PROGRESS' ? 'in-progress' : status === 'DONE' ? 'done' : 'todo';
}

/**
 * Swap a placement with its nearest same-status sibling. Status-grouped lists
 * only ever move a row inside its own group, but the reorder API validates the
 * id list against the whole time point, so the returned order still covers
 * every placement. `statusOf` carries the frozen group assignment so a move
 * follows the group the row is currently displayed in.
 */
function movePlacementWithinStatus(
  items: PlacementWithTask[],
  placementId: string,
  direction: 'up' | 'down',
  statusOf: (item: PlacementWithTask) => TaskStatus = (item) => item.task.status,
): PlacementWithTask[] | null {
  const index = items.findIndex((item) => item.id === placementId);
  if (index < 0) return null;
  const status = statusOf(items[index]!);
  const step = direction === 'up' ? -1 : 1;
  let target = index + step;
  while (target >= 0 && target < items.length && statusOf(items[target]!) !== status) {
    target += step;
  }
  if (target < 0 || target >= items.length) return null;
  const next = [...items];
  [next[index], next[target]] = [next[target]!, next[index]!];
  return next;
}

/**
 * Freeze each placement's status-group membership for as long as the page
 * stays open (or until the time point changes). Toggling a status then updates
 * the row in place, and the list only re-sorts on the next visit; without this
 * a completed row jumps into 已完成 the moment its circle is tapped.
 */
function useFrozenStatusGroup(
  items: PlacementWithTask[],
  pointId: string | undefined,
): (item: PlacementWithTask) => TaskStatus {
  const frozen = useRef<{ pointId: string | undefined; byPlacement: Map<string, TaskStatus> }>({
    pointId,
    byPlacement: new Map(),
  });
  if (frozen.current.pointId !== pointId) {
    frozen.current = { pointId, byPlacement: new Map() };
  }
  for (const item of items) {
    if (!frozen.current.byPlacement.has(item.id)) {
      frozen.current.byPlacement.set(item.id, item.task.status);
    }
  }
  return useCallback(
    (item: PlacementWithTask) => frozen.current.byPlacement.get(item.id) ?? item.task.status,
    [],
  );
}

/**
 * Overlay lifecycle helper. The exit duration comes from the M3E spring tokens
 * (see `scripts/motion-tokens.ts`) so a component can never unmount before its
 * close transition has visually finished.
 */
function usePresence(open: boolean, exitDuration: number = SPRING_DURATION.effects) {
  const [mounted, setMounted] = useState(open);
  const [state, setState] = useState<PresenceState>(open ? 'present' : 'exiting');
  const duration =
    typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches
      ? 1
      : exitDuration;

  useEffect(() => {
    let frame = 0;
    let timer: number | undefined;
    if (open) {
      setMounted(true);
      setState('entering');
      frame = window.requestAnimationFrame(() => setState('present'));
    } else if (mounted) {
      setState('exiting');
      timer = window.setTimeout(() => setMounted(false), duration);
    }
    return () => {
      if (frame) window.cancelAnimationFrame(frame);
      if (timer) window.clearTimeout(timer);
    };
  }, [duration, mounted, open]);

  return { mounted, state };
}

export function App() {
  const auth = useAuth();
  const content =
    auth.status === 'loading' ? (
      <LoadingScreen label="正在打开本地工作区" />
    ) : auth.status === 'anonymous' ? (
      <LoginScreen initialized={auth.initialized} />
    ) : (
      <AuthenticatedApp key={auth.db?.name} />
    );
  const showPwaNotice =
    !isNativeClient() &&
    typeof window !== 'undefined' &&
    (window.location.protocol === 'http:' || window.location.protocol === 'https:');
  return (
    <>
      {showPwaNotice && <PwaLifecycleNotice />}
      {content}
    </>
  );
}

function AuthenticatedApp() {
  const auth = useAuth();
  const location = useLocation();
  const navigate = useNavigate();
  const { isPhone, isTablet } = useDevice();
  const windowSizeClass = useWindowSizeClass();
  const sizeClass = isPhone ? 'compact' : windowSizeClass;
  const pageWrapRef = useRef<HTMLDivElement | null>(null);
  const [commandOpen, setCommandOpen] = useState(false);
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);
  const [logoutConfirmOpen, setLogoutConfirmOpen] = useState(false);
  const [toast, setToast] = useState('');
  const [globalCaptureOpen, setGlobalCaptureOpen] = useState(false);
  const [selectedTask, setSelectedTask] = useSearchParams();

  // Only reset scroll when the top-level route changes. Moving between
  // /tree and /tree/:folderId must preserve the list scroll position.
  const topRoute = `/${location.pathname.split('/')[1] ?? ''}`;
  useEffect(() => {
    pageWrapRef.current?.scrollTo({ top: 0, left: 0, behavior: 'auto' });
  }, [topRoute]);

  useEffect(() => {
    const listener = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setCommandOpen(true);
      }
      if (event.key === 'Escape') {
        setCommandOpen(false);
        setMobileSidebarOpen(false);
      }
    };
    window.addEventListener('keydown', listener);
    return () => window.removeEventListener('keydown', listener);
  }, []);

  const openTask = useCallback(
    (taskId: string) => {
      const next = new URLSearchParams(selectedTask);
      next.set('task', taskId);
      next.delete('editTitle');
      setSelectedTask(next);
    },
    [selectedTask, setSelectedTask],
  );
  const closeTask = useCallback(() => {
    const next = new URLSearchParams(selectedTask);
    next.delete('task');
    next.delete('editTitle');
    setSelectedTask(next);
  }, [selectedTask, setSelectedTask]);

  // Handle shortcut URL actions such as ?action=new-task
  useEffect(() => {
    const params = new URLSearchParams(location.search);
    if (params.get('action') === 'new-task') {
      setGlobalCaptureOpen(true);
      params.delete('action');
      navigate({ search: params.toString() }, { replace: true });
    }
  }, [location.search, navigate]);

  const handleGlobalCaptureSubmit = async (title: string) => {
    let targetFolderId: string | null = null;
    try {
      const { items } = await requestV2<{ items: FolderDto[] }>('/folders');
      targetFolderId = resolveCaptureFolder({
        folders: items ?? [],
        defaultCaptureTarget: auth.settings?.defaultCaptureTarget,
        activeFolderId: null,
      });
    } catch {
      // Fallback to root if folder fetch fails
      targetFolderId = null;
    }

    await quickCaptureV2({
      parentFolderId: targetFolderId,
      title,
      ...(location.pathname.startsWith('/today')
        ? { localDate: todayInTimezone(auth.settings?.timezone ?? 'Asia/Shanghai') }
        : {}),
    });

    window.dispatchEvent(new Event('devtodo:data-changed'));
    setToast('已创建任务');
  };

  useEffect(() => {
    const listener = (event: KeyboardEvent) => {
      if (
        event.key === 'Escape' &&
        !event.defaultPrevented &&
        selectedTask.get('task') &&
        !document.querySelector('[aria-modal="true"]')
      )
        closeTask();
    };
    window.addEventListener('keydown', listener);
    return () => window.removeEventListener('keydown', listener);
  }, [closeTask, selectedTask]);
  useEffect(() => {
    const listener = (event: Event) => {
      if (commandOpen) setCommandOpen(false);
      else if (selectedTask.get('task')) closeTask();
      else if (mobileSidebarOpen) setMobileSidebarOpen(false);
      else return;
      event.preventDefault();
    };
    window.addEventListener('devtodo:native-back', listener);
    return () => window.removeEventListener('devtodo:native-back', listener);
  }, [closeTask, commandOpen, mobileSidebarOpen, selectedTask]);
  useEffect(() => {
    const listener = (event: Event) => {
      const message = (event as CustomEvent<{ message?: string }>).detail?.message;
      if (message) setToast(message);
    };
    window.addEventListener('devtodo:toast', listener);
    return () => window.removeEventListener('devtodo:toast', listener);
  }, []);
  const navItems = useMemo<NavigationDestination[]>(
    () => [
      { to: '/today', label: '今日', icon: <Target size={20} /> },
      { to: '/tree', label: '目录', icon: <LayoutList size={20} /> },
      { to: '/workflows', label: '流程', icon: <WorkflowIcon size={20} /> },
      { to: '/time/calendar', label: '日历', icon: <CalendarDays size={20} /> },
      { to: '/time/events', label: '事件', icon: <Clock3 size={20} /> },
      { to: '/settings', label: '设置', icon: <Settings size={20} /> },
    ],
    [],
  );
  /* The compact shell keeps five destinations; the rest live under /more. */
  const compactNavItems = useMemo<NavigationDestination[]>(
    () => [
      { to: '/today', label: '今日', icon: <Target size={22} /> },
      { to: '/tree', label: '目录', icon: <LayoutList size={22} /> },
      { to: '/workflows', label: '流程', icon: <WorkflowIcon size={22} /> },
      { to: '/time', label: '计划', icon: <Clock3 size={22} /> },
      { to: '/more', label: '更多', icon: <MoreHorizontal size={22} /> },
    ],
    [],
  );
  const activeRoot = useMemo(() => {
    const path = location.pathname;
    return (
      compactNavItems.find((item) => path === item.to || path.startsWith(`${item.to}/`))?.to ??
      '/more'
    );
  }, [compactNavItems, location.pathname]);
  const activeExpanded = useMemo(() => {
    const path = location.pathname;
    return navItems.find((item) => path === item.to || path.startsWith(`${item.to}/`))?.to ?? '';
  }, [location.pathname, navItems]);
  /** Navigating to a folder detail should still highlight 目录. */
  const activeForExpanded = activeExpanded || '/tree';

  const activeTabletSegment = useMemo(() => {
    if (location.pathname.startsWith('/today')) return '/today';
    if (location.pathname.startsWith('/tree')) return '/tree';
    if (location.pathname.startsWith('/workflows')) return '/workflows';
    if (location.pathname.startsWith('/time')) return '/time';
    return '';
  }, [location.pathname]);

  const tabletNavOptions: ButtonGroupOption<string>[] = [
    { value: '/today', label: '今日', icon: <Target size={16} /> },
    { value: '/tree', label: '目录', icon: <LayoutList size={16} /> },
    { value: '/workflows', label: '流程', icon: <WorkflowIcon size={16} /> },
    { value: '/time/calendar', label: '日历', icon: <CalendarDays size={16} /> },
  ];

  const drawerHeader = (
    <div className="brand">
      <BrandMark />
      <span>TaskDock</span>
    </div>
  );
  const drawerFooter = (
    <>
      {isCompactShell(sizeClass) && <ConnectionStatus />}
      <div className="user-account-row">
        <NavigationCard
          variant="account"
          to="/settings"
          ariaLabel={`打开 ${auth.user?.username ?? '当前用户'} 的账户设置`}
          title="打开账户设置"
          onClick={() => {
            if (isCompactShell(sizeClass)) setMobileSidebarOpen(false);
          }}
        >
          <span className="m3e-navigation-card__avatar">
            {auth.user?.username?.slice(0, 1).toUpperCase() ?? '?'}
          </span>
          <span className="m3e-navigation-card__label">{auth.user?.username}</span>
          <Settings className="m3e-navigation-card__trailing" size={16} aria-hidden="true" />
        </NavigationCard>
        <IconButton
          className="m3e-icon-button--danger"
          label="退出登录"
          variant="outlined"
          onClick={() => setLogoutConfirmOpen(true)}
        >
          <LogOut size={17} />
        </IconButton>
      </div>
    </>
  );

  return (
    <div
      className={`app-frame${isTablet ? ' is-tablet-frame' : ''}${isPhone ? ' is-phone-frame' : ''}`}
    >
      {(sizeClass === 'medium' || (isTablet && sizeClass !== 'compact')) && (
        <NavigationRail
          label="主导航"
          destinations={navItems}
          activeTo={activeForExpanded}
          onNavigate={navigate}
          linkAs={RouterLinkAdapter}
          header={<BrandMark size="sm" />}
          footer={
            <IconButton
              label="退出登录"
              variant="outlined"
              onClick={() => setLogoutConfirmOpen(true)}
            >
              <LogOut size={20} />
            </IconButton>
          }
        />
      )}
      {!isCompactShell(sizeClass) && !isTablet && sizeClass !== 'medium' && (
        /* Expanded and up on desktop: the drawer is persistent, so it is never modal. */
        <NavigationDrawer
          open
          onClose={() => undefined}
          modal={false}
          side="start"
          label="主导航"
          destinations={navItems}
          activeTo={activeForExpanded}
          onNavigate={navigate}
          linkAs={RouterLinkAdapter}
          header={drawerHeader}
          footer={drawerFooter}
          className="m3e-drawer-layer--persistent"
        >
          <DirectoryNavigation />
        </NavigationDrawer>
      )}
      <main className="main-shell">
        <TopAppBar
          variant="small"
          title={breadcrumb(location.pathname)}
          leading={
            isCompactShell(sizeClass) ? (
              <IconButton
                label="打开侧边栏"
                aria-expanded={mobileSidebarOpen}
                onClick={() => setMobileSidebarOpen(true)}
              >
                <Menu size={22} />
              </IconButton>
            ) : undefined
          }
          content={
            isTablet && activeTabletSegment ? (
              <div className="tablet-topbar-segments">
                <ButtonGroup
                  label="快速视图切换"
                  value={activeTabletSegment}
                  options={tabletNavOptions}
                  onChange={(to) => navigate(to)}
                />
              </div>
            ) : undefined
          }
          actions={
            <>
              {isTablet && (
                <IconButton
                  variant="filled"
                  size="m"
                  label="快速新建任务"
                  title="快速新建任务"
                  className="tablet-topbar-quick-add"
                  onClick={() => setGlobalCaptureOpen(true)}
                >
                  <Plus size={20} />
                </IconButton>
              )}
              {sizeClass !== 'compact' ? (
                <Toolbar
                  variant="floating"
                  ariaLabel="工作区操作"
                  className="m3e-toolbar--app-actions"
                >
                  <Button
                    variant="tonal"
                    className="m3e-button--command-trigger"
                    aria-label="搜索任务和备注"
                    leadingIcon={<Search size={20} />}
                    onClick={() => setCommandOpen(true)}
                  >
                    <>
                      搜索任务、备注…
                      {!isNativeMobileClient() && (
                        <kbd>{/Mac/.test(navigator.platform) ? '⌘ K' : 'Ctrl K'}</kbd>
                      )}
                    </>
                  </Button>
                  <ConnectionStatus />
                </Toolbar>
              ) : (
                <IconButton label="搜索任务和备注" onClick={() => setCommandOpen(true)}>
                  <Search size={22} />
                </IconButton>
              )}
            </>
          }
        />
        <SyncNotice />
        <div className="workspace-body">
          <div ref={pageWrapRef} className="page-wrap">
            <div key={topRoute} className="route-transition">
              <LazyPageBoundary resetKey={location.pathname}>
                <Suspense fallback={<LoadingScreen label="正在打开页面" />}>
                  <Routes>
                    <Route path="/" element={<WorkspaceEntry />} />
                    <Route path="/today" element={<TodayPage onOpenTask={openTask} />} />
                    <Route path="/tree" element={<TreePage />} />
                    <Route path="/tree/:folderId" element={<TreePage />} />
                    <Route path="/tasks" element={<Navigate to="/tree" replace />} />
                    <Route path="/workflows" element={<WorkflowsPage />} />
                    <Route path="/projects" element={<Navigate to="/tree" replace />} />
                    <Route path="/projects/:projectId" element={<Navigate to="/tree" replace />} />
                    <Route path="/inbox" element={<Navigate to="/tree" replace />} />
                    <Route path="/misc" element={<Navigate to="/tree" replace />} />
                    <Route path="/time" element={<TimeHubPage />} />
                    <Route path="/time/calendar" element={<CalendarPage onOpenTask={openTask} />} />
                    <Route
                      path="/time/calendar/:localDate"
                      element={<CalendarPage onOpenTask={openTask} />}
                    />
                    <Route path="/time/events" element={<EventsPage />} />
                    <Route
                      path="/time/events/:eventId"
                      element={<EventPage onOpenTask={openTask} />}
                    />
                    <Route path="/settings" element={<SettingsPage />} />
                    <Route
                      path="/more"
                      element={<MorePage onOpenSearch={() => setCommandOpen(true)} />}
                    />
                    <Route path="*" element={<Navigate to="/today" replace />} />
                  </Routes>
                </Suspense>
              </LazyPageBoundary>
            </div>
          </div>
          <ErrorBoundary
            fallback={(error, reset) =>
              selectedTask.get('task') ? (
                <TaskDetailErrorFallback error={error} onRetry={reset} />
              ) : null
            }
          >
            <TaskDetailV2Overlay
              taskId={selectedTask.get('task')}
              focusTitle={selectedTask.get('editTitle') === '1'}
              onClose={closeTask}
              onChanged={() => window.dispatchEvent(new Event('devtodo:data-changed'))}
            />
          </ErrorBoundary>
        </div>
      </main>
      {isCompactShell(sizeClass) && (
        <NavigationDrawer
          open={mobileSidebarOpen}
          onClose={() => setMobileSidebarOpen(false)}
          label="移动侧边栏"
          destinations={navItems}
          activeTo={activeForExpanded}
          onNavigate={(to) => {
            navigate(to);
            setMobileSidebarOpen(false);
          }}
          linkAs={RouterLinkAdapter}
          header={drawerHeader}
          footer={drawerFooter}
        >
          <DirectoryNavigation onNavigate={() => setMobileSidebarOpen(false)} />
        </NavigationDrawer>
      )}
      {sizeClass === 'compact' && (
        <NavigationBar
          label="移动导航"
          destinations={compactNavItems}
          activeTo={activeRoot}
          onNavigate={navigate}
          linkAs={RouterLinkAdapter}
          className="m3e-navigation-bar--mobile-shell"
        />
      )}
      <CommandPalette
        open={commandOpen}
        onClose={() => setCommandOpen(false)}
        onOpenTask={(id) => {
          setCommandOpen(false);
          openTask(id);
        }}
      />

      {toast && <Snackbar message={toast} onDismiss={() => setToast('')} />}
      <MobileQuickCaptureSheet
        open={globalCaptureOpen}
        onClose={() => setGlobalCaptureOpen(false)}
        title="快速新建任务"
        placeholder="准备做点什么？"
        onSubmit={handleGlobalCaptureSubmit}
      />
      <ConfirmDialog
        open={logoutConfirmOpen}
        title="退出登录"
        description="将退出当前设备的登录状态。再次进入 TaskDock 时需要重新登录。"
        confirmLabel="退出登录"
        busyLabel="正在退出"
        onClose={() => setLogoutConfirmOpen(false)}
        onConfirm={auth.logout}
      />
    </div>
  );
}

function WorkspaceEntry() {
  const [target, setTarget] = useState<string | null>(null);
  useEffect(() => {
    let active = true;
    const recent = readLastFolderId();
    if (!recent) {
      setTarget('/tree');
      return;
    }
    void requestV2<{ items: FolderDto[] }>('/folders')
      .then(({ items }) => {
        if (active)
          setTarget(
            items.some((folder) => folder.id === recent && !folder.deletedAt)
              ? `/tree/${recent}`
              : '/tree',
          );
      })
      .catch(() => {
        if (active) setTarget('/tree');
      });
    return () => {
      active = false;
    };
  }, []);
  return target ? <Navigate to={target} replace /> : <LoadingScreen label="正在打开目录" />;
}

function LoginScreen({ initialized }: { initialized: boolean }) {
  const auth = useAuth();
  const nativeClient = isNativeClient();
  const mobileClient = isNativeMobileClient();
  const [hubInitialized, setHubInitialized] = useState(initialized);
  const [hubOrigin, setHubOriginValue] = useState(getConfiguredHubOrigin() ?? '');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [hubCheck, setHubCheck] = useState<'idle' | 'checking' | 'success' | 'error'>('idle');
  const [hubCheckMessage, setHubCheckMessage] = useState('');
  const hubOriginEdited = useRef(false);

  useEffect(() => setHubInitialized(initialized), [initialized]);
  useEffect(() => {
    let active = true;
    void loadConfiguredHubOrigin().then((configured) => {
      if (active && configured && !hubOriginEdited.current) setHubOriginValue(configured);
    });
    return () => {
      active = false;
    };
  }, []);

  const checkHub = async (): Promise<boolean | null> => {
    if (!mobileClient || hubCheck === 'checking' || !hubOrigin.trim()) return null;
    setError('');
    setHubCheck('checking');
    setHubCheckMessage('正在测试连接…');
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 8_000);
    try {
      const status = await testHubConnection(hubOrigin, controller.signal);
      await setHubOrigin(hubOrigin);
      setHubCheck('success');
      setHubInitialized(status.initialized);
      setHubCheckMessage(
        status.initialized ? '服务器已连接，可以登录' : '服务器已连接，等待管理员完成初始化',
      );
      return status.initialized;
    } catch (cause) {
      setHubCheck('error');
      setHubCheckMessage(
        cause instanceof DOMException && cause.name === 'AbortError'
          ? '连接超时，请检查地址、证书和网络'
          : cause instanceof Error
            ? cause.message
            : '无法连接服务器，请检查地址、证书和网络',
      );
      return null;
    } finally {
      window.clearTimeout(timeout);
    }
  };
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setError('');
    setBusy(true);
    try {
      let nextInitialized = hubInitialized;
      if (mobileClient) {
        const configured = getConfiguredHubOrigin();
        if (!configured || configured !== normalizeHubOrigin(hubOrigin)) {
          const checked = await checkHub();
          if (checked === null) return;
          nextInitialized = checked;
        }
      }
      if (!nextInitialized) {
        setError('服务器尚未准备好，请让管理员完成首次初始化。');
        return;
      }
      await auth.login(username, password, nativeClient ? 'Android' : '浏览器');
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.message : '操作失败，请检查网络和输入');
    } finally {
      setBusy(false);
    }
  };
  return (
    <main className="auth-page">
      <div className="auth-panel">
        <PwaInstallButton />
        <div className="brand auth-brand">
          <BrandMark size="lg" />
          <span>TaskDock</span>
        </div>
        <p className="eyebrow">PERSONAL DEV WORKSPACE</p>
        <h1>
          {hubInitialized
            ? '欢迎回来'
            : auth.authNotice
              ? '暂时无法连接中枢'
              : '等待服务器准备就绪'}
        </h1>
        <p className="auth-intro">一个任务本体，多处安排。离线时也能继续捕获和整理。</p>
        {auth.authNotice && (
          <Alert
            tone="info"
            action={
              !hubInitialized && <Button onClick={() => void auth.refresh()}>重新连接</Button>
            }
          >
            {auth.authNotice}
          </Alert>
        )}
        {!hubInitialized && !auth.authNotice && (
          <Alert tone="info" title="请先完成服务器初始化">
            请让管理员在服务器端完成首次初始化，完成后刷新此页面即可登录。
          </Alert>
        )}
        {isHttpOrigin(nativeClient ? hubOrigin : window.location.origin) && (
          <Alert tone="warning" title="当前使用 HTTP" className="m3e-alert--http-security">
            密码和会话信息会以明文传输，请确认网络可信；正式公网部署仍建议使用 HTTPS。
          </Alert>
        )}
        <form onSubmit={submit} className="stack-form">
          {mobileClient && (
            <>
              <Field
                label="服务器 HTTP/HTTPS 地址"
                value={hubOrigin}
                onChange={(value) => {
                  hubOriginEdited.current = true;
                  setHubOriginValue(value);
                  setHubCheck('idle');
                  setHubCheckMessage('');
                }}
                type="url"
                autoComplete="url"
              />
              <div className="hub-check-row">
                <Button
                  variant="tonal"
                  type="button"
                  onClick={() => void checkHub()}
                  disabled={busy || hubCheck === 'checking' || !hubOrigin.trim()}
                >
                  {hubCheck === 'checking' ? '测试中…' : '测试连接'}
                </Button>
                {hubCheckMessage && (
                  <Alert
                    tone={
                      hubCheck === 'error' ? 'error' : hubCheck === 'success' ? 'success' : 'info'
                    }
                    className="m3e-alert--hub-check"
                  >
                    {hubCheckMessage}
                  </Alert>
                )}
              </div>
              <p className="field-help">
                首次使用先填写 TaskDock 服务器地址，例如 https://todo.example.com；也支持外网或内网
                http:// 地址，但密码和会话信息会明文传输。
              </p>
            </>
          )}
          <Field label="用户名" value={username} onChange={setUsername} autoComplete="username" />
          <Field
            label="密码"
            value={password}
            onChange={setPassword}
            type="password"
            autoComplete="current-password"
          />
          <p className="field-help">
            密码为至少 6 位；可以直接使用 6 位纯数字。浏览器会用安全 Cookie 保持会话。
          </p>
          {error && <Alert tone="error">{error}</Alert>}
          <Button
            variant="filled"
            className="m3e-button--wide"
            type="submit"
            disabled={busy || !hubInitialized}
          >
            {busy ? <LoaderCircle className="spin" size={18} /> : '登录'}
          </Button>
        </form>
      </div>
      <aside className="auth-aside">
        <span className="aside-number">01</span>
        <p>先捕获，再安排。</p>
        <span className="aside-rule" />
        <small>任务与安排分离，今天、明天和事件共享同一个真实状态。</small>
      </aside>
    </main>
  );
}

function Field({
  label,
  value,
  onChange,
  type = 'text',
  autoComplete,
  autoFocus = false,
  error,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  type?: string;
  autoComplete?: string;
  autoFocus?: boolean;
  error?: string;
}) {
  return (
    <TextField
      label={label}
      required
      type={type}
      value={value}
      autoComplete={autoComplete}
      autoFocus={autoFocus}
      error={error}
      /* The overlay focus trap looks for this marker; without it the dialog
         would focus its close button instead of the first field. */
      data-modal-autofocus={autoFocus ? 'true' : undefined}
      onChange={(event) => onChange(event.target.value)}
    />
  );
}

function TimeHubPage() {
  const { settings } = useAuth();
  const localDate = todayInTimezone(settings?.timezone ?? 'Asia/Shanghai');
  return (
    <div className="page">
      <PageHeader eyebrow="TIME" title="计划" />
      <div className="more-grid time-hub-grid">
        <NavigationCard variant="card" to={`/time/calendar/${localDate}`}>
          <span className="m3e-navigation-card__icon">
            <CalendarDays size={20} />
          </span>
          <span className="m3e-navigation-card__content">
            <strong>日历</strong>
            <small>按月查看日期安排，今天是 {localDate}。</small>
          </span>
          <ChevronRight className="m3e-navigation-card__trailing" size={16} />
        </NavigationCard>
        <NavigationCard variant="card" to="/time/events">
          <span className="m3e-navigation-card__icon">
            <Clock3 size={20} />
          </span>
          <span className="m3e-navigation-card__content">
            <strong>事件</strong>
            <small>管理项目节点、到达状态和其中的任务安排。</small>
          </span>
          <ChevronRight className="m3e-navigation-card__trailing" size={16} />
        </NavigationCard>
      </div>
    </div>
  );
}

function MorePage({ onOpenSearch }: { onOpenSearch: () => void }) {
  const links = [
    { to: '/tree', label: '目录', description: '按目录浏览和整理任务。', icon: LayoutList },
    {
      to: '/settings',
      label: '设置',
      description: '调整时区与默认捕获位置。',
      icon: Settings,
    },
  ];
  return (
    <div className="page">
      <PageHeader eyebrow="MORE" title="更多" />
      <PwaInstallButton />
      <Button
        variant="tonal"
        className="m3e-button--more-search"
        leadingIcon={<Search size={18} />}
        onClick={onOpenSearch}
      >
        搜索任务、备注和引用 ID
      </Button>
      <div className="more-grid">
        {links.map(({ to, label, description, icon: Icon }) => (
          <NavigationCard key={to} variant="card" to={to}>
            <span className="m3e-navigation-card__icon">
              <Icon size={20} />
            </span>
            <span className="m3e-navigation-card__content">
              <strong>{label}</strong>
              <small>{description}</small>
            </span>
            <ChevronRight className="m3e-navigation-card__trailing" size={16} />
          </NavigationCard>
        ))}
      </div>
    </div>
  );
}

function ConnectionStatus() {
  const { connection } = useAuth();
  const config = {
    online: ['在线', 'status-online'],
    offline: ['离线 · 本地可用', 'status-offline'],
    syncing: ['同步中', 'status-syncing'],
    conflict: ['有待处理冲突', 'status-conflict'],
    error: ['同步失败', 'status-error'],
  } as const;
  const [label, className] = config[connection];
  return (
    <div className={`connection-status ${className}`} aria-label={label}>
      <span className="status-dot" />
      <span className="connection-label">{label}</span>
    </div>
  );
}

function LoadingScreen({ label }: { label: string }) {
  return (
    <main className="loading-screen" aria-busy="true">
      <LoaderCircle className="spin" size={22} aria-hidden="true" />
      <h1 className="m3e-visually-hidden">{label}</h1>
      <span aria-hidden="true">{label}</span>
    </main>
  );
}

function PageHeader({
  title,
  description,
  action,
}: {
  eyebrow?: string;
  title: string;
  description?: string;
  action?: ReactNode;
}) {
  return (
    <div className="page-header">
      <div className="page-header-line">
        <div>
          <h1>{title}</h1>
          {description && <p>{description}</p>}
        </div>
        {action}
      </div>
    </div>
  );
}

function SectionTitle({
  title,
  count,
  action,
}: {
  title: string;
  count?: number;
  action?: ReactNode;
}) {
  return (
    <div className="section-title">
      <h2>
        {title}
        {count !== undefined && <span className="count">{count}</span>}
      </h2>
      {action}
    </div>
  );
}

function EmptyState({
  icon,
  title,
  description,
  action,
}: {
  icon: ReactNode;
  title: string;
  description: string;
  action?: ReactNode;
}) {
  return <M3EmptyState icon={icon} title={title} description={description} action={action} />;
}

function ErrorState({ error, onRetry }: { error: string; onRetry: () => void }) {
  return (
    <Alert
      tone="error"
      title="无法加载"
      action={
        <Button variant="text" onClick={onRetry}>
          重试
        </Button>
      }
    >
      {error}
    </Alert>
  );
}

function useReloadable<T>(loader: () => Promise<T>, initial: T) {
  const [data, setData] = useState<T>(initial);
  const [loading, setLoading] = useState(true);
  const [hasData, setHasData] = useState(false);
  const [error, setError] = useState('');
  const reloadSequence = useRef(0);
  const reload = useCallback(async () => {
    const sequence = ++reloadSequence.current;
    setLoading(true);
    setError('');
    try {
      const nextData = await loader();
      if (sequence !== reloadSequence.current) return;
      setData(nextData);
      setHasData(true);
    } catch (cause) {
      if (sequence === reloadSequence.current)
        setError(cause instanceof ApiError ? cause.message : '加载失败，请重试');
    } finally {
      if (sequence === reloadSequence.current) {
        setLoading(false);
      }
    }
  }, [loader]);
  useEffect(() => {
    void reload();
    const listener = (event: Event) => {
      if (shouldReloadTaskList(event, reload)) void reload();
    };
    window.addEventListener('devtodo:data-changed', listener);
    return () => {
      reloadSequence.current += 1;
      window.removeEventListener('devtodo:data-changed', listener);
    };
  }, [reload]);
  // `loading` stays true across background revalidation. Views that would swap
  // interactive content for a skeleton should gate on `initialLoading` instead,
  // so an in-flight refresh never unmounts a button mid-interaction.
  return {
    data,
    setData,
    loading,
    initialLoading: loading && !hasData,
    hasData,
    error,
    reload,
  };
}

/**
 * Dialog adapter kept for the existing call sites that drive the presence
 * lifecycle themselves. It forwards to the M3E `Dialog`, which owns the scrim,
 * focus trap and scroll lock.
 */
function Modal({
  title,
  onClose,
  children,
  footer,
  state,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  /** Rendered in the dialog's pinned footer, outside the scrolling body. */
  footer?: ReactNode;
  state?: PresenceState;
}) {
  return (
    <M3eDialog title={title} onClose={onClose} open state={state} footer={footer}>
      {children}
    </M3eDialog>
  );
}

function CommandPalette({
  open,
  onClose,
  onOpenTask,
}: {
  open: boolean;
  onClose: () => void;
  onOpenTask: (id: string) => void;
}) {
  const navigate = useNavigate();
  const { settings } = useAuth();
  const [query, setQuery] = useState('');
  const [items, setItems] = useState<TreeTaskDto[]>([]);
  const [actionError, setActionError] = useState('');
  const [statusError, setStatusError] = useState('');
  const [searchError, setSearchError] = useState('');
  const [searchLoading, setSearchLoading] = useState(false);
  const [searchRetry, setSearchRetry] = useState(0);
  const [folderLabels, setFolderLabels] = useState<Map<string, string>>(new Map());
  const inputRef = useRef<HTMLInputElement>(null);
  const presence = usePresence(open);
  useEffect(() => {
    if (!open) return;
    setQuery('');
    setActionError('');
    window.setTimeout(() => inputRef.current?.focus({ preventScroll: true }), 0);
  }, [open]);
  useEffect(() => {
    if (!open) return;
    setStatusError('');
    setSearchError('');
    if (!query.trim()) {
      setItems([]);
      setSearchLoading(false);
      return;
    }
    const controller = new AbortController();
    setSearchLoading(true);
    const timer = window.setTimeout(() => {
      void requestV2<{ items: TreeTaskDto[] }>(`/tasks?q=${encodeURIComponent(query.trim())}`, {
        signal: controller.signal,
      })
        .then((result) => {
          if (!controller.signal.aborted) setItems(result.items);
        })
        .catch((cause) => {
          if (!controller.signal.aborted)
            setSearchError(cause instanceof Error ? cause.message : '搜索失败');
        })
        .finally(() => {
          if (!controller.signal.aborted) setSearchLoading(false);
        });
    }, 180);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [open, query, searchRetry]);
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    void requestV2<{ items: FolderDto[] }>('/folders', { signal: controller.signal })
      .then((result) => {
        if (!controller.signal.aborted)
          setFolderLabels(
            new Map(
              directoryEntries(result.items ?? []).map((entry) => [entry.folder.id, entry.label]),
            ),
          );
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [open]);
  const arrangeToday = async (taskId: string) => {
    try {
      const point = (await mutationV2('POST', '/time-points/date', {
        localDate: todayInTimezone(settings?.timezone ?? 'Asia/Shanghai'),
      })) as TimePointDto;
      await mutationV2('POST', '/placements', { taskId, timePointId: point.id });
      setActionError('任务已安排到今天');
      window.dispatchEvent(new Event('devtodo:data-changed'));
    } catch (cause) {
      setActionError(cause instanceof ApiError ? cause.message : '安排到今天失败，请重试');
    }
  };
  const changeTaskStatus = async (task: TreeTaskDto, status: TaskStatus) => {
    setStatusError('');
    try {
      await mutationV2('PATCH', `/tasks/${task.id}`, { status, baseVersion: task.version });
      const result = await requestV2<{ items: TreeTaskDto[] }>(
        `/tasks?q=${encodeURIComponent(query.trim())}`,
      );
      setItems(result.items);
      window.dispatchEvent(new Event('devtodo:data-changed'));
    } catch (cause) {
      setStatusError(cause instanceof ApiError ? cause.message : '更新任务状态失败，请重试');
    }
  };
  if (!presence.mounted) return null;
  return (
    <Modal title="搜索和命令面板" onClose={onClose} state={presence.state}>
      <div className="command-palette-content">
        <div className="command-controls">
          <SearchBar
            inputRef={inputRef}
            label="搜索任务、备注或引用 ID"
            variant="view"
            value={query}
            onChange={setQuery}
            onClear={() => setQuery('')}
            placeholder="搜索任务、备注或引用 ID…"
            leadingIcon={<Search size={20} />}
          />
        </div>
        {query ? (
          <div className="command-results-wrap">
            {actionError && <Alert tone="success">{actionError}</Alert>}
            {statusError && (
              <Alert tone="error" title="更新任务状态失败">
                {statusError}
              </Alert>
            )}
            {searchError ? (
              <ErrorState
                error={searchError}
                onRetry={() => setSearchRetry((current) => current + 1)}
              />
            ) : searchLoading ? (
              <LoadingState label="正在搜索" />
            ) : items.length ? (
              <List className="m3e-list--command-results" gap>
                {items.map((task) => (
                  <ListItem
                    key={task.id}
                    className={task.status === 'DONE' ? 'is-task-done' : undefined}
                    leadingControl={
                      <TaskStatusControl
                        status={task.status}
                        disabled={Boolean(task.deletedAt)}
                        onStatusChange={(status) => changeTaskStatus(task, status)}
                      />
                    }
                    headline={task.title}
                    supporting={
                      task.parentFolderId
                        ? (folderLabels.get(task.parentFolderId) ?? '目录')
                        : '根目录'
                    }
                    trailing={<ChevronRight size={16} />}
                    onClick={() => {
                      onClose();
                      onOpenTask(task.id);
                    }}
                    actions={
                      <Button variant="text" size="s" onClick={() => void arrangeToday(task.id)}>
                        安排今天
                      </Button>
                    }
                    ariaLabel={`打开任务 ${task.title}`}
                  />
                ))}
              </List>
            ) : (
              <M3EmptyState
                compact
                icon={<Search size={22} />}
                title="没有找到匹配任务"
                description="可以尝试更短的关键词。"
              />
            )}
          </div>
        ) : (
          <M3EmptyState
            compact
            icon={<Command size={24} />}
            title="从搜索开始"
            description="输入任务标题、备注或引用 ID。"
            action={
              <div className="command-actions">
                <Button
                  variant="text"
                  size="s"
                  onClick={() => {
                    onClose();
                    navigate('/tree');
                  }}
                >
                  打开目录
                </Button>
              </div>
            }
          />
        )}
      </div>
    </Modal>
  );
}

function TodayPage({ onOpenTask }: { onOpenTask: (id: string) => void }) {
  const { settings } = useAuth();
  const [quickCaptureOpen, setQuickCaptureOpen] = useState(false);
  const [, updateDay] = useState(0);
  useEffect(() => {
    const tick = () => updateDay((n) => n + 1);
    window.addEventListener('devtodo:foreground', tick);
    const timer = window.setInterval(tick, 30_000);
    return () => {
      window.removeEventListener('devtodo:foreground', tick);
      window.clearInterval(timer);
    };
  }, []);
  const localDate = todayInTimezone(settings?.timezone ?? 'Asia/Shanghai');
  return (
    <>
      <TodayList
        key={localDate}
        onOpenTask={onOpenTask}
        localDate={localDate}
        onCapture={() => setQuickCaptureOpen(true)}
      />
      <MobileQuickCaptureSheet
        open={quickCaptureOpen}
        onClose={() => setQuickCaptureOpen(false)}
        title="添加今日任务"
        placeholder="今天要做什么？"
        onSubmit={async (title) => {
          await quickCaptureV2({ parentFolderId: null, title, localDate });
          notifyDataChanged();
        }}
      />
    </>
  );
}

function TodayList({
  onOpenTask,
  localDate,
  onCapture,
}: {
  onOpenTask: (id: string) => void;
  localDate: string;
  onCapture: () => void;
}) {
  const { isPhone } = useDevice();
  const loader = useCallback(async () => {
    try {
      return await requestV2<{ point: TimePointDto | null; items: PlacementWithTask[] }>(
        `/today?localDate=${localDate}`,
      );
    } catch (error) {
      if (!(error instanceof ApiError) || error.status !== 404) throw error;
      // Older Hubs: read only, without creating an otherwise unused date.
      const response = await requestV2<{ items: TimePointDto[] }>('/time-points?type=DATE');
      const point = response.items.find((candidate) => candidate.localDate === localDate) ?? null;
      const placements = point
        ? await requestV2<{ items: PlacementWithTask[] }>(`/time-points/${point.id}/placements`)
        : { items: [] };
      return { point, items: placements.items };
    }
  }, [localDate]);
  const { data, error, hasData, initialLoading, reload } = useReloadable<{
    point: TimePointDto | null;
    items: PlacementWithTask[];
  }>(loader, {
    point: null as TimePointDto | null,
    items: [] as PlacementWithTask[],
  });
  // Rollover is a v2 mutation: it must go through `/api/v2` so the created
  // placements land in the v2 change feed and every client converges. The
  // operation is stateless, so the created ids are held client-side for undo.
  const [rollover, setRollover] = useState<{ placementIds: string[]; count: number } | null>(null);
  const [rolloverError, setRolloverError] = useState('');
  const [completedOpen, setCompletedOpen] = useState(false);
  const [showTaskPicker, setShowTaskPicker] = useState(false);
  const [pickerPointId, setPickerPointId] = useState<string | null>(null);
  const ensureTodayPoint = async (): Promise<TimePointDto> =>
    data.point ?? ((await mutationV2('POST', '/time-points/date', { localDate })) as TimePointDto);
  const doRollover = async () => {
    setRolloverError('');
    try {
      const result = await mutationV2<Record<string, unknown>>(
        'POST',
        `/dates/${localDate}/rollover`,
        {},
      );
      const createdIds = (result as { createdIds?: string[] })?.createdIds ?? [];
      setRollover({ placementIds: createdIds, count: createdIds.length });
      window.dispatchEvent(new Event('devtodo:data-changed'));
    } catch (cause) {
      setRolloverError(cause instanceof ApiError ? cause.message : '安排到明天失败，请重试');
    }
  };
  const undo = async () => {
    if (!rollover) return;
    setRolloverError('');
    try {
      await mutationV2('POST', '/rollovers/undo', { placementIds: rollover.placementIds });
      setRollover(null);
      window.dispatchEvent(new Event('devtodo:data-changed'));
    } catch (cause) {
      setRolloverError(cause instanceof ApiError ? cause.message : '撤销失败，请重试');
    }
  };
  const active = data.items.filter(({ task }) => task.status !== 'DONE');
  const done = data.items.filter(({ task }) => task.status === 'DONE');
  const total = active.length + done.length;
  const movePlacement = async (placementId: string, direction: 'up' | 'down') => {
    if (!data.point) return;
    const activeIndexes = data.items
      .map((item, index) => (item.task.status === 'DONE' ? -1 : index))
      .filter((index) => index >= 0);
    const index = activeIndexes.indexOf(data.items.findIndex((item) => item.id === placementId));
    const targetIndex = direction === 'up' ? index - 1 : index + 1;
    if (index < 0 || targetIndex < 0 || targetIndex >= activeIndexes.length) return;
    const next = [...data.items];
    const sourcePosition = activeIndexes[index]!;
    const targetPosition = activeIndexes[targetIndex]!;
    [next[sourcePosition], next[targetPosition]] = [next[targetPosition]!, next[sourcePosition]!];
    await mutationV2('POST', `/time-points/${data.point.id}/placements/reorder`, {
      ids: next.map((item) => item.id),
    });
    await reload();
    notifyDataChanged(reload);
  };
  return (
    <div className="page page--today">
      <PageHeader
        eyebrow="今天"
        title={formatDate(localDate)}
        action={
          <Toolbar variant="floating" ariaLabel="今日操作" className="m3e-toolbar--today">
            <Button
              variant="tonal"
              leadingIcon={<Plus size={16} />}
              onClick={() => {
                void ensureTodayPoint()
                  .then((point) => {
                    setPickerPointId(point.id);
                    setShowTaskPicker(true);
                  })
                  .catch((cause: unknown) =>
                    setRolloverError(cause instanceof Error ? cause.message : '日期创建失败'),
                  );
              }}
            >
              从目录加入
            </Button>
            <Button
              variant="outlined"
              leadingIcon={<Copy size={16} />}
              onClick={() => void doRollover()}
              disabled={!data.point || active.length === 0}
            >
              安排未完成到明天
            </Button>
          </Toolbar>
        }
      />
      {hasData && <PageFreshness path={`/today?localDate=${localDate}`} reload={reload} />}
      {hasData && total > 0 && (
        <div className="today-progress-summary" aria-label="今日进度">
          <span>
            {active.length} 项待处理 · {done.length} 项已完成
          </span>
          <LinearProgress value={done.length} max={total} label="今日任务完成度" />
        </div>
      )}
      {rollover && (
        <Snackbar
          message={`已安排 ${rollover.count} 项到明天`}
          action={{ label: '撤销', onAction: () => void undo() }}
        />
      )}
      {rolloverError && (
        <ErrorState error={rolloverError} onRetry={() => void (rollover ? undo() : doRollover())} />
      )}
      {error && <ErrorState error={error} onRetry={() => void reload()} />}
      {initialLoading ? (
        <SkeletonList />
      ) : hasData ? (
        <section className="today-task-workspace">
          <section className="today-task-pane" aria-label="今天要做">
            <SectionTitle title="今天要做" count={active.length} />
            <PlacementList
              items={active}
              reorderItems={data.items}
              pointId={data.point?.id}
              onOpenTask={onOpenTask}
              onChanged={reload}
              onMove={movePlacement}
              emptyTitle={
                done.length ? '当前没有未完成项' : error ? '今日安排待核实' : '今天还没有安排'
              }
              emptyDescription={
                done.length
                  ? `已完成 ${done.length} 项，可展开已完成列表查看。`
                  : error
                    ? '刷新失败，请重试。'
                    : '从目录选择任务，安排到今天。'
              }
              emptyAction={
                data.point ? (
                  <Button
                    variant="filled"
                    leadingIcon={<Plus size={16} />}
                    onClick={() => setShowTaskPicker(true)}
                  >
                    从目录加入
                  </Button>
                ) : undefined
              }
            />
          </section>
          <aside className="today-complete-pane" aria-label="已完成任务">
            <SectionTitle
              title="已完成"
              count={done.length}
              action={
                done.length > 0 ? (
                  <Button
                    variant="text"
                    type="submit"
                    onClick={() => setCompletedOpen((current) => !current)}
                    aria-expanded={completedOpen}
                  >
                    {completedOpen ? '收起' : '展开'}
                  </Button>
                ) : undefined
              }
            />
            {done.length > 0 && completedOpen ? (
              <div className="task-list completed-list m3e-stagger">
                {done.map((item) => (
                  <PlacementRow
                    key={item.id}
                    placement={item}
                    task={item.task}
                    onOpen={onOpenTask}
                    onChanged={reload}
                    onToggleStatus
                  />
                ))}
              </div>
            ) : (
              <div className="quiet-empty">
                {done.length > 0 ? '已完成任务默认收起' : '完成的任务会收在这里'}
              </div>
            )}
          </aside>
        </section>
      ) : null}
      {showTaskPicker && pickerPointId && (
        <AddTaskModal
          pointId={pickerPointId}
          onClose={() => setShowTaskPicker(false)}
          onAdded={() => {
            setShowTaskPicker(false);
          }}
        />
      )}
      {isPhone && (
        <div className="app-float-layer">
          <IconButton
            variant="filled"
            size="l"
            label="快速创建任务"
            onClick={onCapture}
            className="m3e-button--fab-mobile"
          >
            <Plus size={26} />
          </IconButton>
        </div>
      )}
    </div>
  );
}

function SkeletonList() {
  return <LoadingState label="正在加载" className="m3e-loading-state--list" />;
}

function EventsPage() {
  const loader = useCallback(async () => {
    const [active, countResponse] = await Promise.all([
      requestV2<{ items: TimePointDto[] }>('/time-points?type=EVENT').then(
        (result) => result.items,
      ),
      requestV2<{ items: TimePointPlacementCountDto[] }>(
        '/time-points/placement-counts?type=EVENT',
      ).then((result) => result.items),
    ]);
    return {
      active,
      counts: Object.fromEntries(countResponse.map((item) => [item.timePointId, item])),
    };
  }, []);
  const { data, initialLoading, hasData, error, reload } = useReloadable(loader, {
    active: [] as TimePointDto[],
    counts: {} as Record<string, TimePointPlacementCountDto>,
  });
  const [open, setOpen] = useState(false);
  const [edit, setEdit] = useState<TimePointDto | null>(null);
  const [actionError, setActionError] = useState('');
  const moveEvent = async (eventId: string, direction: 'up' | 'down') => {
    setActionError('');
    try {
      const index = data.active.findIndex((point) => point.id === eventId);
      const targetIndex = direction === 'up' ? index - 1 : index + 1;
      if (index < 0 || targetIndex < 0 || targetIndex >= data.active.length) return;
      const next = [...data.active];
      [next[index], next[targetIndex]] = [next[targetIndex]!, next[index]!];
      await mutationV2('POST', '/time-points/events/reorder', {
        ids: next.map((point) => point.id),
      });
      await reload();
      notifyDataChanged(reload);
    } catch (cause) {
      setActionError(cause instanceof ApiError ? cause.message : '事件排序失败，请重试');
    }
  };
  const renderEvent = (point: TimePointDto) => {
    const index = data.active.findIndex((candidate) => candidate.id === point.id);
    return (
      <div className="timeline-item-shell" key={point.id}>
        <NavigationCard variant="timeline" to={`/time/events/${point.id}`}>
          <span
            className={`m3e-navigation-card__timeline-node${point.reachedAt ? ' is-reached' : ''}`}
          />
          <span className="m3e-navigation-card__timeline-copy">
            <strong>{point.title}</strong>
            <small>{point.reachedAt ? `已于 ${formatTime(point.reachedAt)} 到达` : '等待中'}</small>
          </span>
          <span className="m3e-navigation-card__meta">
            <EventCount count={data.counts[point.id]?.openCount} />
          </span>
          <ChevronRight className="m3e-navigation-card__trailing" size={16} />
        </NavigationCard>
        <div className="timeline-actions" aria-label="事件操作">
          <IconButton
            label="上移事件"
            type="submit"
            onClick={() => void moveEvent(point.id, 'up')}
            disabled={index <= 0}
          >
            <ChevronUp size={16} />
          </IconButton>
          <IconButton
            label="下移事件"
            type="submit"
            onClick={() => void moveEvent(point.id, 'down')}
            disabled={index < 0 || index >= data.active.length - 1}
          >
            <ChevronDown size={16} />
          </IconButton>
          <IconButton
            label="操作"
            type="submit"
            aria-label={`编辑${point.title}`}
            onClick={() => setEdit(point)}
          >
            <Pencil size={16} />
          </IconButton>
        </div>
      </div>
    );
  };
  return (
    <div className="page">
      <PageHeader
        eyebrow="EVENTS"
        title="事件"
        action={
          <Button leadingIcon={<Plus size={16} />} onClick={() => setOpen(true)}>
            新建事件
          </Button>
        }
      />
      {error && <ErrorState error={error} onRetry={() => void reload()} />}
      {actionError && (
        <Alert
          tone="error"
          title="事件操作失败"
          action={
            <Button variant="text" size="s" onClick={() => void reload()}>
              刷新
            </Button>
          }
        >
          {actionError}
        </Alert>
      )}
      {initialLoading ? (
        <SkeletonList />
      ) : !hasData ? null : data.active.length ? (
        <>
          {data.active.length > 0 && (
            <div className="timeline-list">
              <SectionTitle
                title="进行中的事件"
                count={data.active.length}
                action={
                  <span className="muted-label">
                    {data.active.filter((point) => point.reachedAt).length} 项已到达 ·{' '}
                    {data.active.filter((point) => !point.reachedAt).length} 项等待中
                  </span>
                }
              />
              {data.active.map(renderEvent)}
            </div>
          )}
        </>
      ) : (
        <EmptyState
          icon={<Clock3 size={20} />}
          title="还没有自定义事件"
          description="创建事件，再从目录加入相关任务。"
          action={
            <Button leadingIcon={<Plus size={16} />} onClick={() => setOpen(true)}>
              创建事件
            </Button>
          }
        />
      )}
      {open && (
        <CreateEventModal
          onClose={() => setOpen(false)}
          onCreated={() => {
            setOpen(false);
            void reload();
          }}
        />
      )}
      {edit && (
        <EditEventModal
          point={edit}
          onClose={() => setEdit(null)}
          onSaved={() => {
            setEdit(null);
            setActionError('');
            void reload();
            window.dispatchEvent(new Event('devtodo:data-changed'));
          }}
        />
      )}
    </div>
  );
}

function CreateEventModal({ onClose, onCreated }: { onClose: () => void; onCreated: () => void }) {
  const [title, setTitle] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await mutationV2('POST', '/time-points/events', { title: title.trim() });
      onCreated();
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.message : '创建失败');
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal title="新建事件" onClose={onClose}>
      <form className="stack-form" onSubmit={submit}>
        <Field label="名称" value={title} onChange={setTitle} autoComplete="off" />
        <p className="field-help">
          这是一个事件节点，不是截止日期；它的到达状态与任务完成状态独立。
        </p>
        {error && <Alert tone="error">{error}</Alert>}
        <Button
          variant="filled"
          className="m3e-button--wide"
          type="submit"
          disabled={busy || !title.trim()}
        >
          {busy ? '创建中…' : '创建事件'}
        </Button>
      </form>
    </Modal>
  );
}

function EditEventModal({
  point,
  onClose,
  onSaved,
}: {
  point: TimePointDto;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [title, setTitle] = useState(point.title ?? '');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await mutationV2('PATCH', `/time-points/${point.id}`, {
        title,
        baseVersion: point.version,
      });
      onSaved();
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.message : '保存失败，请重试');
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal title="编辑事件" onClose={onClose}>
      <form className="stack-form" onSubmit={submit}>
        <Field label="名称" value={title} onChange={setTitle} autoComplete="off" />
        {error && <Alert tone="error">{error}</Alert>}
        <Button
          variant="filled"
          className="m3e-button--wide"
          type="submit"
          disabled={busy || !title.trim()}
        >
          {busy ? '保存中…' : '保存事件'}
        </Button>
      </form>
    </Modal>
  );
}

function EventCount({ count }: { count?: number }) {
  return <span className="event-count">{count === undefined ? '—' : `${count} 项未完成`}</span>;
}

function EventPage({ onOpenTask }: { onOpenTask: (id: string) => void }) {
  const { eventId } = useParams();
  const [point, setPoint] = useState<TimePointDto | null>(null);
  const [items, setItems] = useState<PlacementWithTask[]>([]);
  const [loadedEventId, setLoadedEventId] = useState<string | null>(null);
  const [loadError, setLoadError] = useState('');
  const [actionError, setActionError] = useState('');
  const [loading, setLoading] = useState(true);
  const loadSequence = useRef(0);
  const [showAdd, setShowAdd] = useState(false);
  const [editOpen, setEditOpen] = useState(false);
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
  const [actionBusy, setActionBusy] = useState(false);
  const load = useCallback(async () => {
    if (!eventId) return;
    const sequence = ++loadSequence.current;
    setLoading(true);
    setLoadError('');
    try {
      const [nextPoint, placements] = await Promise.all([
        requestV2<TimePointDto>(`/time-points/${eventId}`),
        requestV2<{ items: PlacementWithTask[] }>(`/time-points/${eventId}/placements`),
      ]);
      if (sequence !== loadSequence.current) return;
      setPoint(nextPoint);
      setItems(placements.items);
      setLoadedEventId(eventId);
      setActionError('');
    } catch (cause) {
      if (sequence === loadSequence.current)
        setLoadError(cause instanceof ApiError ? cause.message : '加载失败');
    } finally {
      if (sequence === loadSequence.current) setLoading(false);
    }
  }, [eventId]);
  useEffect(() => {
    void load();
    const listener = (event: Event) => {
      if (shouldReloadTaskList(event, load)) void load();
    };
    window.addEventListener('devtodo:data-changed', listener);
    return () => {
      loadSequence.current += 1;
      window.removeEventListener('devtodo:data-changed', listener);
    };
  }, [load]);
  const statusOf = useFrozenStatusGroup(items, point?.id);
  if (loadedEventId !== eventId && loadError)
    return (
      <div className="page">
        <ErrorState error={loadError} onRetry={() => void load()} />
      </div>
    );
  if (loadedEventId !== eventId || !point)
    return (
      <div className="page">
        <SkeletonList />
      </div>
    );
  const deleteEvent = async (): Promise<boolean> => {
    setActionBusy(true);
    setActionError('');
    try {
      await mutationV2('DELETE', `/time-points/${point.id}`, { baseVersion: point.version });
      window.dispatchEvent(new Event('devtodo:data-changed'));
      return true;
    } catch (cause) {
      setActionError(cause instanceof ApiError ? cause.message : '删除失败');
      return false;
    } finally {
      setActionBusy(false);
    }
  };
  const movePlacement = async (placementId: string, direction: 'up' | 'down') => {
    const next = movePlacementWithinStatus(items, placementId, direction, statusOf);
    if (!next) return;
    try {
      await mutationV2('POST', `/time-points/${point.id}/placements/reorder`, {
        ids: next.map((item) => item.id),
      });
      await load();
      notifyDataChanged(load);
    } catch (cause) {
      setActionError(cause instanceof ApiError ? cause.message : '安排排序失败，请重试');
    }
  };
  const toggleReached = async () => {
    if (actionBusy) return;
    setActionBusy(true);
    setActionError('');
    try {
      await mutationV2(
        'POST',
        `/time-points/${point.id}/${point.reachedAt ? 'unreach' : 'reach'}`,
        { baseVersion: point.version },
      );
      await load();
      notifyDataChanged(load);
    } catch (cause) {
      setActionError(cause instanceof ApiError ? cause.message : '操作失败');
    } finally {
      setActionBusy(false);
    }
  };
  return (
    <div className="page" aria-busy={loading || undefined}>
      <PageHeader
        eyebrow="EVENT"
        title={point.title ?? ''}
        description={`${items.length} 项安排 · ${items.filter(({ task }) => task.status === 'DONE').length} 项已完成`}
        action={
          <div className="header-actions">
            <Button
              variant="outlined"
              leadingIcon={<Pencil size={16} />}
              disabled={actionBusy}
              onClick={() => setEditOpen(true)}
            >
              编辑事件
            </Button>
            <Button
              variant="outlined"
              leadingIcon={point.reachedAt ? <Undo2 size={16} /> : <Check size={16} />}
              disabled={actionBusy}
              onClick={() => void toggleReached()}
            >
              {point.reachedAt ? '撤销到达' : '标记已到达'}
            </Button>
            <Button
              variant="outlined"
              className="m3e-button--danger"
              leadingIcon={<Trash2 size={16} />}
              disabled={actionBusy}
              onClick={() => setDeleteConfirmOpen(true)}
            >
              删除事件
            </Button>
          </div>
        }
      />
      <div className="event-state-line">
        <span className={`event-state ${point.reachedAt ? 'reached' : ''}`}>
          {point.reachedAt ? '已到达' : '等待中'}
        </span>
        <span>任务完成状态与事件到达状态互不影响</span>
      </div>
      {loadError && <ErrorState error={loadError} onRetry={() => void load()} />}
      {actionError && (
        <Alert
          tone="error"
          title="事件操作失败"
          action={
            <Button variant="text" size="s" onClick={() => void load()}>
              刷新
            </Button>
          }
        >
          {actionError}
        </Alert>
      )}
      <SectionTitle
        title="安排在这里"
        count={items.length}
        action={
          <Button
            size="s"
            variant="tonal"
            leadingIcon={<Plus size={16} />}
            onClick={() => setShowAdd(true)}
          >
            从目录加入
          </Button>
        }
      />
      <PlacementList
        items={items}
        pointId={point.id}
        groupByStatus
        statusOf={statusOf}
        onOpenTask={onOpenTask}
        onChanged={load}
        onMove={movePlacement}
        emptyTitle="这个事件还没有安排"
        emptyDescription="从目录加入已有任务；它不会创建新的 Task。"
        emptyAction={
          <Button leadingIcon={<Plus size={16} />} onClick={() => setShowAdd(true)}>
            加入任务
          </Button>
        }
      />
      {showAdd && (
        <AddTaskModal
          pointId={point.id}
          onClose={() => setShowAdd(false)}
          onAdded={() => {
            setShowAdd(false);
          }}
        />
      )}
      {editOpen && (
        <EditEventModal
          point={point}
          onClose={() => setEditOpen(false)}
          onSaved={() => {
            setEditOpen(false);
            void load();
          }}
        />
      )}
      {deleteConfirmOpen && (
        <ConfirmDialog
          title="删除事件"
          description={`确定要永久删除“${point.title ?? ''}”吗？其中的任务安排会一并移除，任务本体仍保留在目录中；此操作不可撤销。`}
          confirmLabel="永久删除"
          error={actionError}
          onClose={() => setDeleteConfirmOpen(false)}
          onConfirm={async () => {
            const ok = await deleteEvent();
            if (ok) setDeleteConfirmOpen(false);
          }}
        />
      )}
    </div>
  );
}

function PlacementRow({
  placement,
  task,
  onOpen,
  onChanged,
  onDrop,
  onMove,
  canMoveUp = false,
  canMoveDown = false,
  onToggleStatus = false,
  readOnly = false,
}: {
  placement: PlacementDto;
  task: TreeTaskDto;
  onOpen: (id: string) => void;
  onChanged: () => void | Promise<void>;
  onDrop?: (event: ReactDragEvent<HTMLElement>) => void;
  onMove?: (direction: 'up' | 'down') => Promise<void> | void;
  canMoveUp?: boolean;
  canMoveDown?: boolean;
  onToggleStatus?: boolean;
  readOnly?: boolean;
}) {
  const navigate = useNavigate();
  const [menu, setMenu] = useState(false);
  const [targetMode, setTargetMode] = useState<'copy' | 'move' | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [dragging, setDragging] = useState(false);
  const longPressRef = useRef<number | null>(null);
  const closeMenu = useCallback(() => setMenu(false), []);
  const menuRef = useDismissibleMenu(menu, closeMenu);
  const cancelLongPress = () => {
    if (longPressRef.current !== null) {
      window.clearTimeout(longPressRef.current);
      longPressRef.current = null;
    }
  };
  const startLongPress = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.pointerType === 'mouse' && event.button !== 0) return;
    if (
      event.target instanceof HTMLElement &&
      event.target.closest('button,a,input,select,textarea')
    )
      return;
    cancelLongPress();
    longPressRef.current = window.setTimeout(() => {
      setMenu(true);
      longPressRef.current = null;
    }, 550);
  };
  const remove = async () => {
    if (busy) return;
    setBusy(true);
    try {
      await mutationV2('DELETE', `/placements/${placement.id}`, { baseVersion: placement.version });
      await onChanged();
      notifyDataChanged(onChanged);
      setMenu(false);
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.message : '移除安排失败');
    } finally {
      setBusy(false);
    }
  };
  const move = async (direction: 'up' | 'down') => {
    if (!onMove || busy) return;
    setBusy(true);
    setError('');
    try {
      await onMove(direction);
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.message : '安排排序失败，请重试');
    } finally {
      setBusy(false);
    }
  };
  const updateStatus = async (status: TaskStatus) => {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      await mutationV2('PATCH', `/tasks/${task.id}`, {
        status,
        baseVersion: task.version,
      });
      await onChanged();
      notifyDataChanged(onChanged);
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.message : '更新任务失败');
    } finally {
      setBusy(false);
    }
  };
  const menuOptions = [
    ...(onMove
      ? [
          { id: 'move-up', label: '上移安排', disabled: busy || !canMoveUp },
          { id: 'move-down', label: '下移安排', disabled: busy || !canMoveDown },
        ]
      : []),
    { id: 'show-in-tree', label: '在目录中显示', icon: <Folder size={16} /> },
    { id: 'remove', label: '从此处移除', icon: <Trash2 size={16} />, danger: true },
    { id: 'move', label: '移动到其他事件', icon: <Target size={16} /> },
    { id: 'copy', label: '再安排到其他事件', icon: <Copy size={16} /> },
  ];
  const selectMenuAction = (id: string) => {
    setMenu(false);
    if (id === 'move-up' || id === 'move-down') {
      void move(id === 'move-up' ? 'up' : 'down');
      return;
    }
    if (id === 'show-in-tree') {
      navigate(
        task.parentFolderId
          ? `/tree/${task.parentFolderId}?focusTask=${task.id}`
          : `/tree?focusTask=${task.id}`,
      );
      return;
    }
    if (id === 'remove') {
      void remove();
      return;
    }
    if (id === 'move') setTargetMode('move');
    if (id === 'copy') setTargetMode('copy');
  };
  const { isTouch } = useDevice();
  const preview = useTaskHoverPreview(task, !isTouch);
  const swipe = useSwipeAction({
    disabled: readOnly || busy || !onToggleStatus || !isTouch,
    onSwipeRight: () => {
      const next = task.status === 'DONE' ? 'TODO' : 'DONE';
      void updateStatus(next);
    },
    onSwipeLeft: () => {
      setMenu(true);
    },
  });

  const rowContent = (
    <div
      onPointerEnter={preview.anchorProps.onPointerEnter}
      onPointerDownCapture={preview.anchorProps.onPointerDownCapture}
      className={`task-row${dragging ? ' dragging' : ''}${
        task.status === 'IN_PROGRESS' ? ' is-progress' : ''
      }${task.status === 'DONE' ? ' is-done' : ''}`}
      aria-busy={busy || undefined}
      aria-grabbed={dragging}
      draggable={!readOnly && !menu}
      onPointerDown={(e) => {
        startLongPress(e);
        swipe.handlers.onPointerDown(e);
      }}
      onPointerMove={swipe.handlers.onPointerMove}
      onPointerUp={(e) => {
        cancelLongPress();
        swipe.handlers.onPointerUp(e);
      }}
      onPointerLeave={(e) => {
        preview.anchorProps.onPointerLeave();
        cancelLongPress();
        swipe.handlers.onPointerCancel(e);
      }}
      onPointerCancel={(e) => {
        cancelLongPress();
        swipe.handlers.onPointerCancel(e);
      }}
      onDragStart={(event) => {
        if (readOnly) return;
        setDragging(true);
        event.dataTransfer.effectAllowed = 'move';
        event.dataTransfer.setData('application/x-devtodo-placement', placement.id);
        event.dataTransfer.setData('application/x-devtodo-task', task.id);
        event.dataTransfer.setData('text/plain', task.id);
      }}
      onDragEnd={() => setDragging(false)}
      onDragOver={(event) => {
        if (onDrop && !readOnly) event.preventDefault();
      }}
      onDrop={(event) => {
        if (!onDrop || readOnly) return;
        event.preventDefault();
        event.stopPropagation();
        onDrop(event);
      }}
    >
      <TaskStatusControl
        status={task.status}
        onStatusChange={updateStatus}
        disabled={busy || !onToggleStatus || readOnly}
      />
      <div className="task-row-main">
        <TaskRowAction
          busy={busy}
          onClick={() => onOpen(task.id)}
          aria-label={`打开任务 ${task.title}`}
        >
          <span className="task-title">{task.title}</span>
        </TaskRowAction>
        <TaskFolderBreadcrumb task={task} className="task-row-folder" />
      </div>
      {!readOnly && (
        <div ref={menuRef} className="task-actions">
          <IconButton
            label="安排操作"
            type="button"
            aria-expanded={menu}
            aria-haspopup="menu"
            onClick={() => setMenu(!menu)}
          >
            <MoreHorizontal size={18} />
          </IconButton>
          {menu && (
            <M3eMenu
              label={`${task.title} 的安排操作`}
              options={menuOptions}
              onSelect={selectMenuAction}
              onClose={() => setMenu(false)}
            />
          )}
        </div>
      )}
      {error && <span className="row-error">{error}</span>}
      {targetMode && (
        <PlacementTargetModal
          placement={placement}
          mode={targetMode}
          onClose={() => setTargetMode(null)}
          onDone={async () => {
            setTargetMode(null);
            await onChanged();
            notifyDataChanged(onChanged);
          }}
        />
      )}
    </div>
  );

  if (!isTouch)
    return (
      <>
        {rowContent}
        {preview.popover}
      </>
    );

  return (
    <div className={`task-swipe-shell${swipe.isSwiping ? ' is-swiping' : ''}`}>
      {swipe.offset > 0 && (
        <div className="task-swipe-background task-swipe-background--right">
          <Check size={20} />
        </div>
      )}
      {swipe.offset < 0 && (
        <div className="task-swipe-background task-swipe-background--left">
          <MoreHorizontal size={20} />
        </div>
      )}
      <div
        className="task-swipe-content"
        style={{
          transform: swipe.offset ? `translateX(${swipe.offset}px)` : undefined,
        }}
      >
        {rowContent}
      </div>
    </div>
  );
}

function PlacementList({
  items,
  pointId,
  onOpenTask,
  onChanged,
  onMove,
  reorderItems,
  emptyTitle,
  emptyDescription,
  emptyAction,
  groupByStatus = false,
  statusOf,
  readOnly = false,
}: {
  items: PlacementWithTask[];
  pointId?: string;
  onOpenTask: (id: string) => void;
  onChanged: () => void | Promise<void>;
  onMove?: (placementId: string, direction: 'up' | 'down') => Promise<void> | void;
  reorderItems?: PlacementWithTask[];
  emptyTitle: string;
  emptyDescription: string;
  emptyAction?: ReactNode;
  /** Render status sections (进行中 / 待开始 / 已完成), with completed collapsed. */
  groupByStatus?: boolean;
  /** Frozen group assignment for grouped mode (see useFrozenStatusGroup). */
  statusOf?: (item: PlacementWithTask) => TaskStatus;
  readOnly?: boolean;
}) {
  const [dropError, setDropError] = useState('');
  const [dropBusy, setDropBusy] = useState(false);
  const [completedOpen, setCompletedOpen] = useState(false);
  const allItems = reorderItems ?? items;
  const handleDrop = async (event: ReactDragEvent<HTMLElement>, targetPlacementId?: string) => {
    if (!pointId || readOnly || dropBusy) return;
    const sourcePlacementId = event.dataTransfer.getData('application/x-devtodo-placement');
    if (targetPlacementId && sourcePlacementId && sourcePlacementId !== targetPlacementId) {
      const sourceIndex = allItems.findIndex((item) => item.id === sourcePlacementId);
      const targetIndex = allItems.findIndex((item) => item.id === targetPlacementId);
      if (sourceIndex >= 0 && targetIndex >= 0) {
        const next = [...allItems];
        const [moved] = next.splice(sourceIndex, 1);
        const insertionIndex = sourceIndex < targetIndex ? targetIndex - 1 : targetIndex;
        if (moved) next.splice(insertionIndex, 0, moved);
        setDropBusy(true);
        setDropError('');
        try {
          await mutationV2('POST', `/time-points/${pointId}/placements/reorder`, {
            ids: next.map((item) => item.id),
          });
          await onChanged();
          notifyDataChanged(onChanged);
        } catch (cause) {
          setDropError(cause instanceof ApiError ? cause.message : '安排排序失败，请重试');
        } finally {
          setDropBusy(false);
        }
        return;
      }
    }
    setDropBusy(true);
    setDropError('');
    try {
      await moveDraggedPlacement(event, pointId);
      await onChanged();
      notifyDataChanged(onChanged);
    } catch (cause) {
      setDropError(cause instanceof ApiError ? cause.message : '安排操作失败，请重试');
    } finally {
      setDropBusy(false);
    }
  };
  const empty = (
    <EmptyState
      icon={<Sparkles size={20} />}
      title={emptyTitle}
      description={emptyDescription}
      action={emptyAction}
    />
  );
  const dropNotice = dropError ? (
    <Alert tone="error" className="m3e-alert--inline">
      {dropError}
    </Alert>
  ) : null;
  if (!items.length)
    return (
      <>
        {dropNotice}
        <div
          className="task-list placement-drop-target placement-empty-drop m3e-stagger"
          onDragOver={(event) => {
            if (!readOnly && !dropBusy) event.preventDefault();
          }}
          onDrop={(event) => void handleDrop(event)}
        >
          {empty}
        </div>
      </>
    );
  const renderRow = (item: PlacementWithTask, index: number, count: number) => (
    <PlacementRow
      key={item.id}
      placement={item}
      task={item.task}
      onOpen={onOpenTask}
      onChanged={onChanged}
      onDrop={readOnly ? undefined : (event) => void handleDrop(event, item.id)}
      onMove={readOnly ? undefined : onMove ? (direction) => onMove(item.id, direction) : undefined}
      canMoveUp={index > 0}
      canMoveDown={index < count - 1}
      onToggleStatus={!readOnly}
      readOnly={readOnly}
    />
  );
  const statusGroups = groupByStatus
    ? (['IN_PROGRESS', 'TODO', 'DONE'] as const).map((status) => ({
        status,
        items: items.filter((item) => (statusOf ? statusOf(item) : item.task.status) === status),
      }))
    : null;
  return (
    <>
      {dropNotice}
      <div
        className="task-list placement-drop-target m3e-stagger"
        onDragOver={(event) => {
          if (!readOnly && !dropBusy) event.preventDefault();
        }}
        onDrop={(event) => void handleDrop(event)}
      >
        {statusGroups
          ? statusGroups.map((group) =>
              group.items.length ? (
                <Fragment key={group.status}>
                  <PlacementGroupHeading
                    status={group.status}
                    count={group.items.length}
                    collapsed={group.status === 'DONE' && !completedOpen}
                    onToggle={
                      group.status === 'DONE' ? () => setCompletedOpen((open) => !open) : undefined
                    }
                  />
                  {(group.status !== 'DONE' || completedOpen) &&
                    group.items.map((item, index) => renderRow(item, index, group.items.length))}
                </Fragment>
              ) : null,
            )
          : items.map((item, index) => renderRow(item, index, items.length))}
      </div>
    </>
  );
}

function PlacementGroupHeading({
  status,
  count,
  collapsed,
  onToggle,
}: {
  status: TaskStatus;
  count: number;
  collapsed?: boolean;
  onToggle?: () => void;
}) {
  return (
    <div className={`placement-group-heading placement-group-heading--${taskStatusClass(status)}`}>
      <span className="placement-group-heading__label">
        {taskStatusLabel(status)}
        <span className="count">{count}</span>
      </span>
      {onToggle && (
        <Button variant="text" size="s" aria-expanded={!collapsed} onClick={onToggle}>
          {collapsed ? '展开' : '收起'}
        </Button>
      )}
    </div>
  );
}

function EventTargetField({
  points,
  value,
  onChange,
  onPointCreated,
}: {
  points: TimePointDto[];
  value: string;
  onChange: (value: string) => void;
  onPointCreated: (point: TimePointDto) => void;
}) {
  const [createOpen, setCreateOpen] = useState(false);
  const eventPoints = points.filter((point) => point.type === 'EVENT');
  return (
    <div className="event-target-field">
      {createOpen ? (
        <InlineEventCreator
          onCancel={() => setCreateOpen(false)}
          onCreated={(point) => {
            onPointCreated(point);
            setCreateOpen(false);
          }}
        />
      ) : (
        <>
          <Select
            label="选择事件"
            value={value}
            onChange={onChange}
            options={[
              { value: '', label: '选择事件' },
              ...eventPoints.map((point) => ({
                value: point.id,
                label: point.title ?? '未命名事件',
              })),
            ]}
          />
          <div className="event-target-actions">
            <small className="field-help">
              {eventPoints.length ? '也可以新建一个事件。' : '还没有可用的事件。'}
            </small>
            <Button variant="text" type="button" onClick={() => setCreateOpen(true)}>
              <Plus size={16} />
              新建事件
            </Button>
          </div>
        </>
      )}
    </div>
  );
}

function InlineEventCreator({
  onCancel,
  onCreated,
}: {
  onCancel: () => void;
  onCreated: (point: TimePointDto) => void;
}) {
  const [title, setTitle] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const create = async () => {
    if (busy || !title.trim()) return;
    setBusy(true);
    setError('');
    try {
      onCreated(
        (await mutationV2('POST', '/time-points/events', { title: title.trim() })) as TimePointDto,
      );
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.message : '创建事件失败，请重试');
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="inline-event-creator">
      <Field label="事件名称" value={title} onChange={setTitle} autoFocus autoComplete="off" />
      {error && <Alert tone="error">{error}</Alert>}
      <div className="inline-event-actions">
        <Button variant="text" type="button" onClick={onCancel} disabled={busy}>
          返回选择
        </Button>
        <Button
          size="s"
          type="button"
          onClick={() => void create()}
          disabled={busy || !title.trim()}
        >
          {busy ? '创建中…' : '创建并选择'}
        </Button>
      </div>
    </div>
  );
}

function PlacementTargetModal({
  placement,
  mode,
  onClose,
  onDone,
}: {
  placement: PlacementDto;
  mode: 'copy' | 'move';
  onClose: () => void;
  onDone: () => void;
}) {
  const { settings } = useAuth();
  const [points, setPoints] = useState<TimePointDto[]>([]);
  const [targetKind, setTargetKind] = useState<'date' | 'event'>('date');
  const [targetId, setTargetId] = useState('');
  const [localDate, setLocalDate] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const today = todayInTimezone(settings?.timezone ?? 'Asia/Shanghai');
  const tomorrow = shiftLocalDate(today, 1);
  useEffect(() => {
    void requestV2<{ items: TimePointDto[] }>('/time-points')
      .then((result) => setPoints(result.items))
      .catch((cause) => setError(cause instanceof ApiError ? cause.message : '事件加载失败'));
  }, []);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      let nextId = targetId;
      if (targetKind === 'date' && localDate.trim())
        nextId = (
          (await mutationV2('POST', '/time-points/date', {
            localDate: localDate.trim(),
          })) as TimePointDto
        ).id;
      if (!nextId) throw new Error('请选择事件或输入日期');
      if (mode === 'move' && nextId === placement.timePointId)
        throw new Error('目标事件不能与当前位置相同');
      await mutationV2(
        'POST',
        `/placements/${placement.id}/${mode}`,
        mode === 'move'
          ? { timePointId: nextId, baseVersion: placement.version }
          : { timePointId: nextId },
      );
      onDone();
    } catch (cause) {
      setError(
        cause instanceof ApiError
          ? cause.message
          : cause instanceof Error
            ? cause.message
            : '操作失败',
      );
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal title={mode === 'move' ? '移动到其他事件' : '再安排到其他事件'} onClose={onClose}>
      <form className="stack-form" onSubmit={submit}>
        <p className="field-help">
          {mode === 'move'
            ? '移动会改变当前安排的位置，任务本体和其他安排不受影响。'
            : '再安排会保留当前安排，并为同一个任务创建一个新的安排位置。'}
        </p>
        <ButtonGroup
          label="目标类型"
          value={targetKind}
          options={[
            { value: 'date' as const, label: '日期' },
            { value: 'event' as const, label: '事件' },
          ]}
          onChange={(nextMode) => {
            setTargetKind(nextMode);
            setTargetId('');
            setLocalDate('');
          }}
        />
        {targetKind === 'date' ? (
          <>
            <div className="date-shortcuts" aria-label="快速选择日期">
              <Chip
                kind="filter"
                label="今天"
                selected={localDate === today}
                onClick={() => setLocalDate(today)}
              />
              <Chip
                kind="filter"
                label="明天"
                selected={localDate === tomorrow}
                onClick={() => setLocalDate(tomorrow)}
              />
            </div>
            <DateField
              label="选择日期"
              value={localDate}
              onChange={(event) => setLocalDate(event.target.value)}
            />
          </>
        ) : (
          <EventTargetField
            points={points}
            value={targetId}
            onChange={setTargetId}
            onPointCreated={(point) => {
              setPoints((current) => [...current, point]);
              setTargetId(point.id);
            }}
          />
        )}
        {error && <Alert tone="error">{error}</Alert>}
        <Button
          className="m3e-button--wide"
          disabled={busy || (targetKind === 'event' ? !targetId : !localDate)}
        >
          {busy ? '处理中…' : mode === 'move' ? '移动安排' : '添加另一份安排'}
        </Button>
      </form>
    </Modal>
  );
}

async function moveDraggedPlacement(event: ReactDragEvent<HTMLElement>, targetTimePointId: string) {
  event.preventDefault();
  const placementId = event.dataTransfer.getData('application/x-devtodo-placement');
  const taskId =
    event.dataTransfer.getData('application/x-devtodo-task') ||
    event.dataTransfer.getData('text/plain');
  if (!taskId) return;
  if (!placementId) {
    await mutationV2('POST', '/placements', { taskId, timePointId: targetTimePointId });
    return;
  }
  const detail = await requestV2<{ placements: PlacementDto[] }>(`/tasks/${taskId}`);
  const placement = detail.placements.find((item) => item.id === placementId);
  if (!placement || placement.timePointId === targetTimePointId) return;
  await mutationV2('POST', `/placements/${placementId}/move`, {
    timePointId: targetTimePointId,
    baseVersion: placement.version,
  });
}

function AddTaskModal({
  pointId,
  onClose,
  onAdded,
}: {
  pointId: string;
  onClose: () => void;
  onAdded: () => void;
}) {
  const { isTouch } = useDevice();
  const [query, setQuery] = useState('');
  const [folderId, setFolderId] = useState<string | null>(null);
  const [items, setItems] = useState<TreeItemDto[]>([]);
  const [path, setPath] = useState<Array<Pick<FolderDto, 'id' | 'title'>>>([]);
  const [searchIndex, setSearchIndex] = useState<{
    tasks: TreeTaskDto[];
    folders: FolderDto[];
  } | null>(null);
  const [error, setError] = useState('');
  const [pickerError, setPickerError] = useState('');
  const [searchError, setSearchError] = useState('');
  const [searchRetry, setSearchRetry] = useState(0);
  const [pickerLoading, setPickerLoading] = useState(false);
  const [selectedTasks, setSelectedTasks] = useState<Map<string, TreeTaskDto>>(() => new Map());
  const [existingTaskIds, setExistingTaskIds] = useState<Set<string>>(() => new Set());
  const [addingSelected, setAddingSelected] = useState(false);
  const pickerLoadSequence = useRef(0);
  const existingLoadSequence = useRef(0);
  const searchLoadSequence = useRef(0);
  const loadedPickerFolder = useRef<string | null | undefined>(undefined);

  const loadPicker = useCallback(async () => {
    const sequence = ++pickerLoadSequence.current;
    setPickerLoading(true);
    setPickerError('');
    try {
      const queryString = folderId
        ? `?parentFolderId=${encodeURIComponent(folderId)}`
        : '?parentFolderId=root';
      const [children, nextPath] = await Promise.all([
        requestV2<{ items: TreeItemDto[] }>(`/tree/children${queryString}`),
        folderId
          ? requestV2<{ items: Array<Pick<FolderDto, 'id' | 'title'>> }>(
              `/folders/${encodeURIComponent(folderId)}/path`,
            )
          : Promise.resolve({ items: [] }),
      ]);
      if (sequence !== pickerLoadSequence.current) return;
      loadedPickerFolder.current = folderId;
      setItems(children.items);
      setPath(nextPath.items);
    } catch (cause) {
      if (sequence === pickerLoadSequence.current)
        setPickerError(cause instanceof ApiError ? cause.message : '任务目录加载失败，请重试');
    } finally {
      if (sequence === pickerLoadSequence.current) setPickerLoading(false);
    }
  }, [folderId]);

  /**
   * The tasks already placed on this time point. They stay visible in the
   * picker as checked, disabled rows so nobody re-adds a task that is on the
   * list already. A failed refresh keeps the previous snapshot: the picker is
   * still usable without it.
   */
  const loadExistingPlacements = useCallback(async () => {
    const sequence = ++existingLoadSequence.current;
    try {
      const response = await requestV2<{ items: PlacementWithTask[] }>(
        `/time-points/${pointId}/placements`,
      );
      if (sequence !== existingLoadSequence.current) return;
      setExistingTaskIds(new Set(response.items.map((item) => item.taskId)));
    } catch {
      /* Keep the last snapshot; the picker still works without it. */
    }
  }, [pointId]);

  useEffect(() => {
    void loadPicker();
    void loadExistingPlacements();
    const listener = (event: Event) => {
      if (!shouldReloadTaskList(event)) return;
      // Keep the last search results mounted while the index revalidates.
      setSearchError('');
      setSearchRetry((count) => count + 1);
      void loadPicker();
      void loadExistingPlacements();
    };
    window.addEventListener('devtodo:data-changed', listener);
    return () => window.removeEventListener('devtodo:data-changed', listener);
  }, [loadExistingPlacements, loadPicker]);

  const hasSearchQuery = Boolean(query.trim());
  useEffect(() => {
    if (!hasSearchQuery) return;
    let cancelled = false;
    const sequence = ++searchLoadSequence.current;
    const timeout = window.setTimeout(() => {
      setSearchError('');
      void Promise.all([
        requestV2<{ items: TreeTaskDto[] }>('/tasks'),
        requestV2<{ items: FolderDto[] }>('/folders'),
      ])
        .then(([taskResult, folderResult]) => {
          if (cancelled || sequence !== searchLoadSequence.current) return;
          setSearchIndex({ tasks: taskResult.items, folders: folderResult.items });
        })
        .catch((cause) => {
          if (cancelled || sequence !== searchLoadSequence.current) return;
          setSearchError(cause instanceof ApiError ? cause.message : '搜索索引加载失败，请重试');
        });
    }, 180);
    return () => {
      cancelled = true;
      window.clearTimeout(timeout);
      if (sequence === searchLoadSequence.current) searchLoadSequence.current += 1;
    };
  }, [hasSearchQuery, searchRetry]);

  const activeItems = useMemo(
    () =>
      items.filter(
        (item) => item.kind === 'FOLDER' || (!item.task.deletedAt && item.task.status !== 'DONE'),
      ),
    [items],
  );
  const searchFoldersById = useMemo(() => {
    const byId = new Map<string, FolderDto>();
    for (const folder of searchIndex?.folders ?? []) byId.set(folder.id, folder);
    return byId;
  }, [searchIndex]);
  const taskLocation = useCallback(
    (task: TreeTaskDto) => {
      const titles: string[] = [];
      let parentId = task.parentFolderId;
      let visited = 0;
      while (parentId && visited < (searchIndex?.folders.length ?? 0)) {
        const folder = searchFoldersById.get(parentId);
        if (!folder) break;
        titles.unshift(folder.title);
        parentId = folder.parentFolderId;
        visited += 1;
      }
      return titles.join(' / ') || '根目录';
    },
    [searchFoldersById, searchIndex?.folders.length],
  );
  const matchingTasks = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase();
    if (!needle || !searchIndex) return [];
    return searchIndex.tasks.filter(
      (task) =>
        !task.deletedAt &&
        task.status !== 'DONE' &&
        (task.title.toLocaleLowerCase().includes(needle) ||
          task.referenceId.toLocaleLowerCase().includes(needle) ||
          taskLocation(task).toLocaleLowerCase().includes(needle)),
    );
  }, [query, searchIndex, taskLocation]);
  const searchLoading = Boolean(query.trim()) && !searchIndex && !searchError;

  const openFolder = (id: string | null) => {
    setQuery('');
    setFolderId(id);
  };
  const toggleTaskSelection = (task: TreeTaskDto) => {
    setSelectedTasks((current) => {
      const next = new Map(current);
      if (next.has(task.id)) next.delete(task.id);
      else next.set(task.id, task);
      return next;
    });
  };
  const addSelected = async () => {
    if (addingSelected || selectedTasks.size === 0) return;
    const tasks = [...selectedTasks.values()];
    setAddingSelected(true);
    setError('');
    const addedIds = new Set<string>();
    const failures: unknown[] = [];
    try {
      for (const task of tasks) {
        try {
          await mutationV2('POST', '/placements', { taskId: task.id, timePointId: pointId });
          addedIds.add(task.id);
        } catch (cause) {
          failures.push(cause);
        }
      }
      if (addedIds.size) {
        setSelectedTasks((current) => new Map([...current].filter(([id]) => !addedIds.has(id))));
        setExistingTaskIds((current) => new Set([...current, ...addedIds]));
        window.dispatchEvent(new Event('devtodo:data-changed'));
      }
      if (failures.length) {
        const cause = failures[0];
        const detail = cause instanceof ApiError ? cause.message : '请检查后重试';
        setError(`已加入 ${addedIds.size} 项，${failures.length} 项失败：${detail}`);
      } else {
        onAdded();
      }
    } finally {
      setAddingSelected(false);
    }
  };
  const renderTaskRow = (task: TreeTaskDto, showLocation: boolean) => {
    const selected = selectedTasks.has(task.id);
    const alreadyAdded = existingTaskIds.has(task.id);
    return (
      <TaskHoverPreviewRow key={task.id} task={task} enabled={!isTouch}>
        {(anchorProps) => (
          <ListItem
            {...anchorProps}
            className={`m3e-list-item--picker m3e-list-item--tree-row${
              alreadyAdded ? ' is-already-added' : ''
            }`}
            headline={task.title}
            supporting={
              showLocation ? (
                <span className="task-picker-location">{taskLocation(task)}</span>
              ) : undefined
            }
            leading={
              <span
                className={`task-picker-selection${selected || alreadyAdded ? ' is-selected' : ''}${
                  alreadyAdded ? ' is-existing' : ''
                }`}
                aria-hidden="true"
              >
                {(selected || alreadyAdded) && <Check size={15} strokeWidth={3} />}
              </span>
            }
            trailing={
              alreadyAdded ? (
                <Chip kind="assist" label="已加入" className="task-picker-added-chip" />
              ) : (
                !selected && <Plus size={18} aria-hidden="true" />
              )
            }
            selected={selected}
            onClick={alreadyAdded ? undefined : () => toggleTaskSelection(task)}
            disabled={!alreadyAdded && addingSelected}
            ariaLabel={
              alreadyAdded
                ? `任务 ${task.title} 已加入当前日程`
                : `${selected ? '取消选择' : '选择'}任务 ${task.title}`
            }
          />
        )}
      </TaskHoverPreviewRow>
    );
  };
  const renderTreeItem = (item: TreeItemDto) =>
    item.kind === 'FOLDER' ? (
      <ListItem
        className="m3e-list-item--tree-row"
        key={`folder-${item.folder.id}`}
        leading={<Folder size={20} />}
        headline={item.folder.title}
        supporting={
          <>
            <Chip
              kind="assist"
              label={taskStatusLabel(item.aggregate.status)}
              className={`m3e-chip--task-status m3e-chip--task-status-${taskStatusClass(item.aggregate.status)}`}
            />
            <span className="tree-count">
              {item.aggregate.doneCount}/{item.aggregate.totalCount} 已完成
            </span>
          </>
        }
        trailing={<ChevronRight size={16} aria-hidden="true" />}
        ariaLabel={`打开文件夹 ${item.folder.title}`}
        onClick={() => openFolder(item.folder.id)}
      />
    ) : (
      renderTaskRow(item.task, false)
    );

  return (
    <Modal
      title="安排任务"
      onClose={onClose}
      footer={
        <>
          <span className="task-picker-selection-count" aria-live="polite">
            已选择 {selectedTasks.size} 项
          </span>
          <Button
            variant="text"
            size="s"
            disabled={selectedTasks.size === 0 || addingSelected}
            onClick={() => setSelectedTasks(new Map())}
          >
            清空选择
          </Button>
          <Button
            variant="filled"
            disabled={selectedTasks.size === 0 || addingSelected}
            onClick={() => void addSelected()}
          >
            {addingSelected
              ? '正在加入…'
              : `加入日程${selectedTasks.size ? `（${selectedTasks.size}）` : ''}`}
          </Button>
        </>
      }
    >
      <SearchBar
        label="搜索任务或目录"
        variant="view"
        autoFocus
        value={query}
        onChange={(value) => {
          setSearchError('');
          setQuery(value);
        }}
        placeholder="搜索标题、引用 ID 或目录"
        leadingIcon={<Search size={20} />}
      />
      {error && (
        <Alert tone="error" title="任务操作失败">
          {error}
        </Alert>
      )}
      {pickerError && (
        <Alert
          tone="error"
          action={
            <Button variant="text" size="s" onClick={() => void loadPicker()}>
              重试
            </Button>
          }
        >
          {pickerError}
        </Alert>
      )}
      {searchError && query.trim() && (
        <Alert
          tone="error"
          title="搜索目录失败"
          action={
            <Button
              variant="text"
              size="s"
              onClick={() => {
                setSearchError('');
                setSearchRetry((count) => count + 1);
              }}
            >
              重试
            </Button>
          }
        >
          {searchError}
        </Alert>
      )}
      {!query.trim() && (
        <p className="field-help picker-hint">
          点选任务可同时选择多项；选择会在切换目录时保留。已加入当前日程的任务会显示为已勾选，不会重复加入。
        </p>
      )}
      {query.trim() ? (
        <div className="task-picker-scroll" role="region" aria-label="任务搜索结果">
          {searchLoading ? (
            <LoadingState label="正在搜索任务目录" />
          ) : searchError && !searchIndex ? null : matchingTasks.length ? (
            <List className="m3e-list--picker m3e-list--tree-group" gap>
              {matchingTasks.map((task) => renderTaskRow(task, true))}
            </List>
          ) : (
            <M3EmptyState
              compact
              icon={<ListChecksIcon size={20} />}
              title="没有可选择的任务"
              description="换一个标题、引用 ID 或目录名称再试。"
            />
          )}
        </div>
      ) : (
        <>
          <nav className="tree-breadcrumbs" aria-label="目录路径">
            <Button
              variant={!folderId ? 'tonal' : 'text'}
              size="s"
              type="button"
              aria-current={!folderId ? 'page' : undefined}
              className="m3e-button--tree-breadcrumb"
              onClick={() => openFolder(null)}
            >
              根目录
            </Button>
            {path.map((crumb) => (
              <span key={crumb.id} className="tree-breadcrumbs__segment">
                <ChevronRight size={16} aria-hidden="true" />
                <Button
                  variant={crumb.id === folderId ? 'tonal' : 'text'}
                  size="s"
                  type="button"
                  aria-current={crumb.id === folderId ? 'page' : undefined}
                  className="m3e-button--tree-breadcrumb"
                  onClick={() => openFolder(crumb.id)}
                >
                  {crumb.title}
                </Button>
              </span>
            ))}
          </nav>
          <div
            key={folderId ?? 'root'}
            className="task-picker-scroll"
            role="region"
            aria-label="当前目录"
          >
            {pickerLoading && loadedPickerFolder.current !== folderId ? (
              <LoadingState label="正在加载目录" />
            ) : pickerError && !activeItems.length ? null : (
              <Card
                as="section"
                variant="outlined"
                className="m3e-card--tree-group"
                aria-labelledby="task-picker-current-folder"
              >
                <div className="tree-group-heading">
                  <span id="task-picker-current-folder">当前目录</span>
                  <span>{activeItems.length}</span>
                </div>
                {activeItems.length ? (
                  <List className="m3e-list--picker m3e-list--tree-group" gap>
                    {activeItems.map(renderTreeItem)}
                  </List>
                ) : (
                  <M3EmptyState
                    compact
                    icon={<ListChecksIcon size={20} />}
                    title={folderId ? '此目录没有可安排的任务' : '没有未完成任务'}
                    description={
                      folderId
                        ? '当前目录中没有未完成任务；可以返回上级目录。'
                        : '根目录下没有未完成任务。'
                    }
                  />
                )}
              </Card>
            )}
          </div>
        </>
      )}
    </Modal>
  );
}

function CalendarPage({ onOpenTask }: { onOpenTask: (id: string) => void }) {
  const { settings } = useAuth();
  const params = useParams();
  const fallbackDate = todayInTimezone(settings?.timezone);
  // A bookmark or notification may carry a stale/invalid date. Fall back to
  // today instead of letting calendarDays()/Intl throw during render.
  const initial = isLocalDate(params.localDate) ? params.localDate : fallbackDate;
  const [month, setMonth] = useState(initial.slice(0, 7));
  const [selected, setSelected] = useState(initial);
  const [items, setItems] = useState<PlacementWithTask[]>([]);
  const [point, setPoint] = useState<TimePointDto | null>(null);
  const [showAdd, setShowAdd] = useState(false);
  const [dateCounts, setDateCounts] = useState<Record<string, number>>({});
  const [detailError, setDetailError] = useState('');
  const [loadingSelected, setLoadingSelected] = useState(true);
  /**
   * The date whose placements are on screen. A background sync re-reads the
   * selected date in place; only a real date switch (or the first load) may
   * swap the list for the loading state, because that swap remounts every row
   * and replays its entry animation.
   */
  const [loadedSelectedDate, setLoadedSelectedDate] = useState<string | null>(null);
  const selectedLoadId = useRef(0);
  const days = useMemo(
    () => calendarDays(month, settings?.weekStartsOn ?? 1),
    [month, settings?.weekStartsOn],
  );
  const monthDates = useMemo(
    () => days.filter((day) => day.inMonth).map((day) => day.date),
    [days],
  );
  const selectDate = (date: string) => {
    if (date === selected) return;
    selectedLoadId.current += 1;
    setLoadingSelected(true);
    setDetailError('');
    setPoint(null);
    setItems([]);
    setShowAdd(false);
    setSelected(date);
    setMonth(date.slice(0, 7));
  };
  const onCalendarKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>, date: string) => {
    const delta =
      event.key === 'ArrowLeft'
        ? -1
        : event.key === 'ArrowRight'
          ? 1
          : event.key === 'ArrowUp'
            ? -7
            : event.key === 'ArrowDown'
              ? 7
              : 0;
    if (!delta) return;
    event.preventDefault();
    selectDate(shiftLocalDate(date, delta));
  };
  useEffect(() => {
    let cancelled = false;
    setDateCounts({});
    if (!monthDates.length) return () => undefined;
    void requestV2<{ items: TimePointPlacementCountDto[] }>(
      `/time-points/placement-counts?type=DATE&from=${monthDates[0]}&to=${monthDates[monthDates.length - 1]}`,
    )
      .then((result) => {
        if (!cancelled)
          setDateCounts(
            Object.fromEntries(
              result.items
                .filter((item) => item.localDate)
                .map((item) => [item.localDate!, item.totalCount]),
            ),
          );
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [monthDates]);
  const loadSelected = useCallback(async () => {
    const loadId = ++selectedLoadId.current;
    setLoadingSelected(true);
    setDetailError('');
    try {
      const nextPoint = (await mutationV2('POST', '/time-points/date', {
        localDate: selected,
      })) as TimePointDto;
      const result = await requestV2<{ items: PlacementWithTask[] }>(
        `/time-points/${nextPoint.id}/placements`,
      );
      if (loadId !== selectedLoadId.current) return;
      setPoint(nextPoint);
      setItems(result.items);
      setLoadedSelectedDate(selected);
    } catch (cause) {
      if (loadId !== selectedLoadId.current) return;
      // A failed background read must not discard the day already being used.
      // Real date switches clear the previous data in selectDate().
      setDetailError(cause instanceof ApiError ? cause.message : '日期任务加载失败');
    } finally {
      if (loadId === selectedLoadId.current) setLoadingSelected(false);
    }
  }, [selected]);
  useEffect(() => {
    void loadSelected();
    const listener = (event: Event) => {
      if (shouldReloadTaskList(event, loadSelected)) void loadSelected();
    };
    window.addEventListener('devtodo:data-changed', listener);
    return () => {
      selectedLoadId.current += 1;
      window.removeEventListener('devtodo:data-changed', listener);
    };
  }, [loadSelected]);
  const statusOf = useFrozenStatusGroup(items, point?.id);
  const movePlacement = async (placementId: string, direction: 'up' | 'down') => {
    if (!point) return;
    const next = movePlacementWithinStatus(items, placementId, direction, statusOf);
    if (!next) return;
    await mutationV2('POST', `/time-points/${point.id}/placements/reorder`, {
      ids: next.map((item) => item.id),
    });
    await loadSelected();
    notifyDataChanged(loadSelected);
  };
  return (
    <div className="page">
      <PageHeader
        eyebrow="计划"
        title="日历"
        action={
          <Button
            variant="outlined"
            leadingIcon={<Target size={16} />}
            onClick={() => {
              const today = todayInTimezone(settings?.timezone ?? 'Asia/Shanghai');
              setMonth(today.slice(0, 7));
              selectDate(today);
            }}
          >
            回到今天
          </Button>
        }
      />
      <div className="calendar-layout">
        <Card as="section" variant="elevated" className="m3e-card--calendar-panel">
          <div className="calendar-head">
            <IconButton
              label="上个月"
              aria-label="上个月"
              onClick={() => setMonth(shiftMonth(month, -1))}
            >
              <ChevronLeft size={20} />
            </IconButton>
            <h2>{formatMonth(month)}</h2>
            <IconButton
              label="下个月"
              aria-label="下个月"
              onClick={() => setMonth(shiftMonth(month, 1))}
            >
              <ChevronRight size={20} />
            </IconButton>
          </div>
          <div className="weekday-row">
            {weekdayLabels(settings?.weekStartsOn ?? 1).map((day) => (
              <span key={day}>{day}</span>
            ))}
          </div>
          <div className="calendar-grid">
            {days.map((day) => (
              <CalendarDayCell
                key={day.date}
                label={String(day.label)}
                muted={!day.inMonth}
                selected={selected === day.date}
                today={day.date === todayInTimezone(settings?.timezone ?? 'Asia/Shanghai')}
                onClick={() => selectDate(day.date)}
                onKeyDown={(event) => onCalendarKeyDown(event, day.date)}
                ariaLabel={day.date}
                indicator={(dateCounts[day.date] ?? 0) > 0 ? <span /> : undefined}
              />
            ))}
          </div>
        </Card>
        <Card as="section" variant="elevated" className="m3e-card--calendar-detail">
          <div className="calendar-detail-head">
            <div>
              <span className="eyebrow">当前日期</span>
              <h2>{formatDate(selected)}</h2>
            </div>
            <Button
              size="s"
              variant="tonal"
              disabled={!point}
              leadingIcon={<Plus size={16} />}
              onClick={() => setShowAdd(true)}
            >
              加入任务
            </Button>
          </div>
          {detailError && <ErrorState error={detailError} onRetry={() => void loadSelected()} />}
          {detailError && loadedSelectedDate !== selected ? null : loadingSelected &&
            loadedSelectedDate !== selected ? (
            <LoadingState label="正在加载日期安排" />
          ) : (
            <PlacementList
              items={items}
              pointId={point?.id}
              groupByStatus
              statusOf={statusOf}
              onOpenTask={onOpenTask}
              onChanged={loadSelected}
              onMove={movePlacement}
              emptyTitle="这一天还没有安排"
              emptyDescription="从目录添加已有任务，任务本体不会被复制。"
            />
          )}
          {showAdd && point && (
            <AddTaskModal
              pointId={point.id}
              onClose={() => setShowAdd(false)}
              onAdded={() => {
                setShowAdd(false);
              }}
            />
          )}
        </Card>
      </div>
    </div>
  );
}

function SettingsPage() {
  const auth = useAuth();
  const { hash } = useLocation();
  useEffect(() => {
    if (hash === '#sync') document.getElementById('sync')?.scrollIntoView();
  }, [hash]);
  const [networkMode, updateNetworkMode] = useState<NetworkMode>(getNetworkMode);
  const [timezone, setTimezone] = useState(auth.settings?.timezone ?? 'Asia/Shanghai');
  const [weekStartsOn, setWeekStartsOn] = useState<0 | 1>(auth.settings?.weekStartsOn ?? 1);
  const [defaultCaptureTarget, setDefaultCaptureTarget] = useState<'ROOT' | 'RECENT_FOLDER'>(
    auth.settings?.defaultCaptureTarget === 'RECENT_CONTEXT' ? 'RECENT_FOLDER' : 'ROOT',
  );
  const [saved, setSaved] = useState('');
  const [error, setError] = useState('');
  const [accountSecurityOpened, setAccountSecurityOpened] = useState(false);
  const [mcpConnectionsOpened, setMcpConnectionsOpened] = useState(false);
  const [mcpTokensOpened, setMcpTokensOpened] = useState(false);
  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (!auth.settings) return;
    try {
      const updated = (await mutationV2('PATCH', '/settings', {
        timezone,
        weekStartsOn,
        defaultCaptureTarget,
        baseVersion: auth.settings.version,
      })) as V2SettingsDto;
      auth.updateSettings(updated);
      setSaved('已保存');
      setError('');
      window.setTimeout(() => setSaved(''), 2200);
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.message : '保存失败');
    }
  };
  return (
    <div className="page narrow-page">
      <PageHeader eyebrow="PREFERENCES" title="设置" />
      <SyncNotice details />
      <PwaInstallButton />
      {isNativeClient() && <HubSettingsSection />}
      <form className="settings-form" onSubmit={save}>
        <div className="settings-section">
          <h2>本机网络策略</h2>
          <Select
            label="加载与省流"
            value={networkMode}
            options={[
              { value: 'auto', label: '自动适配' },
              { value: 'standard', label: '标准' },
              { value: 'low-data', label: '省流弱网' },
            ]}
            onChange={(value) => {
              if (value !== 'auto' && value !== 'standard' && value !== 'low-data') return;
              setNetworkMode(value);
              updateNetworkMode(value);
            }}
          />
          <p className="field-help">
            仅保存在本设备。省流模式降低后台核验频率，当前页面仍优先更新。
          </p>
        </div>
        <div className="settings-section">
          <h2>日期与安排</h2>
          <Select
            label="时区"
            value={timezone}
            onChange={setTimezone}
            options={[
              { value: 'Asia/Shanghai', label: 'Asia/Shanghai' },
              { value: 'Asia/Tokyo', label: 'Asia/Tokyo' },
              { value: 'UTC', label: 'UTC' },
              { value: 'America/Los_Angeles', label: 'America/Los_Angeles' },
            ]}
          />
          <Select
            label="每周起始日"
            value={String(weekStartsOn)}
            onChange={(next) => setWeekStartsOn(Number(next) as 0 | 1)}
            options={[
              { value: '1', label: '周一' },
              { value: '0', label: '周日' },
            ]}
          />
          <Select
            label="默认新任务位置"
            value={defaultCaptureTarget}
            onChange={(next) => {
              if (next === 'ROOT' || next === 'RECENT_FOLDER') setDefaultCaptureTarget(next);
            }}
            options={[
              { value: 'ROOT', label: '根目录' },
              { value: 'RECENT_FOLDER', label: '最近文件夹' },
            ]}
          />
          <p className="field-help">日期任务使用此时区的本地日期；不会把 UTC 日期直接展示给你。</p>
        </div>
        <div id="sync" />
        <Disclosure
          key={hash}
          defaultOpen={hash === '#sync'}
          className="m3e-disclosure--settings-advanced"
          title="高级同步与故障处理"
          description="只在出现冲突或同步停滞时打开"
          leading={<Settings size={18} />}
        >
          <ConflictSection />
          <RejectedMutationSection />
        </Disclosure>
        <div className="settings-actions">
          <Button variant="filled" type="submit">
            保存设置
          </Button>
          {saved && (
            <span className="save-state">
              <Check size={16} />
              {saved}
            </span>
          )}
          {error && (
            <Alert tone="error" className="m3e-alert--form-inline">
              {error}
            </Alert>
          )}
        </div>
      </form>
      <Disclosure
        className="m3e-disclosure--settings-account"
        title="账户与安全"
        description="仅在需要撤销某台设备时展开"
        leading={<ShieldCheck size={18} />}
        onOpenChange={(open) => {
          if (open) setAccountSecurityOpened(true);
        }}
      >
        {accountSecurityOpened ? <DeviceSettingsSection /> : null}
      </Disclosure>
      <Disclosure
        className="m3e-disclosure--settings-account"
        title="MCP 连接"
        description="查看并撤销已授权的 AI 客户端和本地工具"
        leading={<Plug size={18} />}
        onOpenChange={(open) => {
          if (open) setMcpConnectionsOpened(true);
        }}
      >
        {mcpConnectionsOpened ? <McpConnectionsSection /> : null}
      </Disclosure>
      <Disclosure
        className="m3e-disclosure--settings-account"
        title="MCP 专用令牌"
        description="为 NAS MCPHub 私有入口配置一次，多 harness 复用"
        leading={<Plug size={18} />}
        onOpenChange={(open) => {
          if (open) setMcpTokensOpened(true);
        }}
      >
        {mcpTokensOpened ? <McpTokensSection /> : null}
      </Disclosure>
    </div>
  );
}

function McpConnectionsSection() {
  const [connections, setConnections] = useState<McpConnectionDto[]>([]);
  const [endpoint, setEndpoint] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [connectionToRevoke, setConnectionToRevoke] = useState<McpConnectionDto | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const result = await listMcpConnections();
      setConnections(result.items);
      setEndpoint(result.endpoint);
      setError('');
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.message : '无法加载 MCP 连接');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const activeConnections = connections.filter((connection) => !connection.revokedAt);
  return (
    <div className="settings-section">
      <h2>MCP 连接</h2>
      <p className="field-help">
        网页端 Gemini 或本地 harness 连接此 MCP 地址时会打开 TaskDock
        登录与授权页。客户端只能访问授权范围内的数据；撤销后访问令牌和刷新令牌立即失效。
      </p>
      {endpoint ? (
        <p className="field-help">
          MCP 地址：<code>{endpoint}</code>
        </p>
      ) : null}
      {error && <Alert tone="error">{error}</Alert>}
      {loading ? (
        <LoadingState label="正在加载 MCP 连接…" />
      ) : activeConnections.length === 0 ? (
        <p className="field-help">没有活跃的 MCP 连接。</p>
      ) : (
        <div className="settings-device-list">
          {activeConnections.map((connection) => (
            <div className="settings-device-row" key={connection.id}>
              <div className="settings-device-row__identity">
                <strong>{connection.clientName || connection.name}</strong>
                <span className="field-help">
                  权限：{connection.scopes.join(', ') || '无'} · 最近使用{' '}
                  {formatDeviceTime(connection.lastUsedAt ?? connection.createdAt)}
                </span>
              </div>
              <Button variant="text" onClick={() => setConnectionToRevoke(connection)}>
                撤销
              </Button>
            </div>
          ))}
        </div>
      )}
      <ConfirmDialog
        open={connectionToRevoke !== null}
        title="撤销 MCP 连接"
        description={
          connectionToRevoke
            ? `“${connectionToRevoke.clientName || connectionToRevoke.name}”将立即失去访问权限，需要重新授权才能再次使用。`
            : ''
        }
        confirmLabel="撤销"
        onClose={() => setConnectionToRevoke(null)}
        onConfirm={async () => {
          if (!connectionToRevoke) return;
          await revokeMcpConnection(connectionToRevoke.id);
          setConnections((current) =>
            current.filter((connection) => connection.id !== connectionToRevoke.id),
          );
        }}
      />
    </div>
  );
}

function mcpTokenScopeLabel(scopes: string[]): string {
  return scopes.includes('tasks:write') ? '读写（tasks:read + tasks:write）' : '只读（tasks:read）';
}

function McpTokensSection() {
  const [tokens, setTokens] = useState<McpTokenDto[]>([]);
  const [endpoint, setEndpoint] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [name, setName] = useState('');
  const [expiryDays, setExpiryDays] = useState('90');
  const [allowWrite, setAllowWrite] = useState(false);
  const [creating, setCreating] = useState(false);
  const [created, setCreated] = useState<{ token: string; item: McpTokenDto } | null>(null);
  const [copied, setCopied] = useState(false);
  const [tokenToRevoke, setTokenToRevoke] = useState<McpTokenDto | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const result = await listMcpTokens();
      setTokens(result.items);
      setEndpoint(result.endpoint);
      setError('');
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.message : '无法加载 MCP 专用令牌');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) {
      setError('请填写令牌名称');
      return;
    }
    setCreating(true);
    setError('');
    try {
      const result = await createMcpToken({
        name: trimmed,
        scopes: allowWrite ? ['tasks:read', 'tasks:write'] : ['tasks:read'],
        expiresInDays: Number(expiryDays),
      });
      setCreated(result);
      setTokens((current) => [result.item, ...current]);
      setName('');
      setAllowWrite(false);
      setCopied(false);
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.message : '创建 MCP 专用令牌失败');
    } finally {
      setCreating(false);
    }
  };

  const copyToken = async () => {
    if (!created) return;
    try {
      await navigator.clipboard.writeText(created.token);
      setCopied(true);
      setError('');
    } catch {
      setCopied(false);
      setError('无法自动复制，请手动选择令牌文本');
    }
  };

  const activeTokens = tokens.filter((token) => !token.revokedAt);
  return (
    <div className="settings-section">
      <h2>MCP 专用令牌</h2>
      <p className="field-help">
        用于 NAS MCPHub 等私有聚合入口的服务端上游配置：在 TaskDock
        创建一次，只授权给对应身份的私有工具入口，再由 Hub 复用给多个 harness，不要开放给其他 Hub
        账号。令牌只显示一次，TaskDock 只保存哈希；请只填入 Hub
        服务端配置，不要交给客户端或写入共享配置。默认只读，按需显式开启写入。
      </p>
      <p className="field-help">
        只对任务 MCP 端点有效，不等同于 TaskDock 登录令牌。云端聊天（例如 Gemini）继续直接走
        OAuth，不使用这里的令牌。
      </p>
      {endpoint ? (
        <p className="field-help">
          MCP 地址：<code>{endpoint}</code>
        </p>
      ) : null}
      <form className="settings-mcp-token-form" onSubmit={submit}>
        <TextField
          label="令牌名称"
          value={name}
          onChange={(event) => setName(event.target.value)}
          maxLength={120}
          required
          helperText="用于区分用途，例如 NAS MCPHub"
        />
        <Select
          label="有效期"
          value={expiryDays}
          onChange={setExpiryDays}
          options={[
            { value: '30', label: '30 天' },
            { value: '90', label: '90 天' },
            { value: '180', label: '180 天' },
            { value: '365', label: '365 天' },
          ]}
        />
        <Switch
          label="允许写入（tasks:read + tasks:write）"
          checked={allowWrite}
          onChange={setAllowWrite}
          helperText="关闭时仅 tasks:read 只读；开启后可创建和修改任务，仍没有删除工具。"
        />
        <div className="settings-actions">
          <Button variant="filled" type="submit" disabled={creating}>
            {creating ? '创建中…' : '创建令牌'}
          </Button>
        </div>
      </form>
      {error && <Alert tone="error">{error}</Alert>}
      {created ? (
        <div className="settings-mcp-token-reveal">
          <Alert tone="warning" title="令牌只显示这一次">
            请立即复制并填入 MCPHub 的 TaskDock 上游配置；离开本页后无法再次查看。
          </Alert>
          <TextField
            label="MCP 专用令牌（仅显示一次）"
            value={created.token}
            readOnly
            onFocus={(event) => event.currentTarget.select()}
            helperText={`${created.item.name} · ${mcpTokenScopeLabel(created.item.scopes)} · 到期 ${formatDeviceTime(created.item.expiresAt)}`}
          />
          <div className="settings-actions">
            <Button
              variant="tonal"
              leadingIcon={<Copy size={16} />}
              onClick={() => void copyToken()}
            >
              {copied ? '已复制' : '复制令牌'}
            </Button>
            <Button variant="text" onClick={() => setCreated(null)}>
              我已保存
            </Button>
          </div>
        </div>
      ) : null}
      {loading ? (
        <LoadingState label="正在加载 MCP 专用令牌…" />
      ) : activeTokens.length === 0 ? (
        <p className="field-help">还没有 MCP 专用令牌。</p>
      ) : (
        <div className="settings-device-list">
          {activeTokens.map((token) => {
            const expired = new Date(token.expiresAt).getTime() <= Date.now();
            return (
              <div className="settings-device-row" key={token.id}>
                <div className="settings-device-row__identity">
                  <strong>{token.name}</strong>
                  <span className="field-help">
                    {mcpTokenScopeLabel(token.scopes)} ·{' '}
                    {expired ? '已过期' : `到期 ${formatDeviceTime(token.expiresAt)}`} · 最近使用{' '}
                    {token.lastUsedAt ? formatDeviceTime(token.lastUsedAt) : '从未'}
                  </span>
                </div>
                <Button variant="text" onClick={() => setTokenToRevoke(token)}>
                  撤销
                </Button>
              </div>
            );
          })}
        </div>
      )}
      <ConfirmDialog
        open={tokenToRevoke !== null}
        title="撤销 MCP 专用令牌"
        description={
          tokenToRevoke
            ? `“${tokenToRevoke.name}”将立即失效，MCPHub 及其所有复用该令牌的客户端会失去访问权限，需要更新令牌后才能恢复。`
            : ''
        }
        confirmLabel="撤销"
        onClose={() => setTokenToRevoke(null)}
        onConfirm={async () => {
          if (!tokenToRevoke) return;
          await revokeMcpToken(tokenToRevoke.id);
          if (created?.item.id === tokenToRevoke.id) setCreated(null);
          setTokens((current) => current.filter((token) => token.id !== tokenToRevoke.id));
        }}
      />
    </div>
  );
}

function DeviceSettingsSection() {
  const [devices, setDevices] = useState<DeviceSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [deviceToRevoke, setDeviceToRevoke] = useState<DeviceSummary | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setDevices(await listDevices());
      setError('');
    } catch (cause) {
      setError(cause instanceof ApiError ? cause.message : '无法加载已登录设备');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const activeDevices = devices.filter((device) => !device.revokedAt);
  return (
    <div className="settings-section">
      <h2>已登录设备</h2>
      <p className="field-help">
        常用设备会一直保持登录；默认连续 365 天未使用才会失效。撤销后该设备需要重新登录。
      </p>
      {error && <Alert tone="error">{error}</Alert>}
      {loading ? (
        <LoadingState label="正在加载设备…" />
      ) : activeDevices.length === 0 ? (
        <p className="field-help">没有可显示的设备。</p>
      ) : (
        <div className="settings-device-list">
          {activeDevices.map((device) => (
            <div className="settings-device-row" key={device.id}>
              <div className="settings-device-row__identity">
                <strong>{device.name}</strong>
                <span className="field-help">
                  {device.platform} · 最近使用 {formatDeviceTime(device.lastSeenAt)}
                </span>
              </div>
              {device.current ? (
                <Chip kind="assist" label="当前设备" />
              ) : (
                <Button variant="text" onClick={() => setDeviceToRevoke(device)}>
                  撤销
                </Button>
              )}
            </div>
          ))}
        </div>
      )}
      <ConfirmDialog
        open={deviceToRevoke !== null}
        title="撤销设备"
        description={
          deviceToRevoke ? `“${deviceToRevoke.name}”将立即退出登录，需要重新输入密码才能访问。` : ''
        }
        confirmLabel="撤销"
        onClose={() => setDeviceToRevoke(null)}
        onConfirm={async () => {
          if (!deviceToRevoke) return;
          await revokeDevice(deviceToRevoke.id);
          setDevices((current) => current.filter((device) => device.id !== deviceToRevoke.id));
        }}
      />
    </div>
  );
}

function formatDeviceTime(value: string): string {
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? value : parsed.toLocaleString();
}

function HubSettingsSection() {
  const auth = useAuth();
  const [origin, setOrigin] = useState(getConfiguredHubOrigin() ?? '');
  const [state, setState] = useState<'idle' | 'checking' | 'success' | 'error'>('idle');
  const [message, setMessage] = useState('');
  const originEdited = useRef(false);
  useEffect(() => {
    let active = true;
    void loadConfiguredHubOrigin().then((configured) => {
      if (active && configured && !originEdited.current) setOrigin(configured);
    });
    return () => {
      active = false;
    };
  }, []);
  const save = async () => {
    if (state === 'checking' || !origin.trim()) return;
    setState('checking');
    setMessage('正在测试连接…');
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 8_000);
    try {
      const nextOrigin = normalizeHubOrigin(origin);
      const status = await testHubConnection(nextOrigin, controller.signal);
      const currentOrigin = getConfiguredHubOrigin();
      await setHubOrigin(nextOrigin);
      if (currentOrigin !== nextOrigin) await auth.logout();
      setState('success');
      setMessage(status.initialized ? '连接成功，正在切换服务器…' : '连接成功，等待服务器初始化…');
      window.setTimeout(() => window.location.reload(), 250);
    } catch (cause) {
      setState('error');
      setMessage(
        cause instanceof DOMException && cause.name === 'AbortError'
          ? '连接超时，请检查地址、证书和网络'
          : cause instanceof Error
            ? cause.message
            : '无法连接服务器',
      );
    } finally {
      window.clearTimeout(timeout);
    }
  };
  return (
    <div className="settings-section hub-settings-section">
      <h2>服务器连接</h2>
      <p className="field-help">
        修改前会先测试新地址。切换后会重新登录，旧服务器的会话不会带到新服务器。
      </p>
      <TextField
        label="服务器地址"
        type="url"
        value={origin}
        onChange={(event) => {
          originEdited.current = true;
          setOrigin(event.target.value);
          setState('idle');
          setMessage('');
        }}
        placeholder="https://todo.example.com 或 http://192.168.1.10"
        autoComplete="url"
      />
      {isHttpOrigin(origin) && (
        <Alert tone="warning" title="当前地址使用 HTTP" className="m3e-alert--http-security">
          密码和会话信息会以明文传输，请确认网络可信；正式公网部署仍建议使用 HTTPS。
        </Alert>
      )}
      <div className="hub-check-row">
        <Button
          variant="tonal"
          type="button"
          onClick={() => void save()}
          disabled={state === 'checking' || !origin.trim()}
        >
          {state === 'checking' ? '测试中…' : '测试并保存'}
        </Button>
        {message && (
          <Alert
            tone={state === 'error' ? 'error' : state === 'success' ? 'success' : 'info'}
            className="m3e-alert--hub-check"
          >
            {message}
          </Alert>
        )}
      </div>
    </div>
  );
}

function ConflictSection() {
  const { db, engine } = useAuth();
  const [items, setItems] = useState<ConflictRecord[]>([]);
  const reload = useCallback(async () => {
    if (!db) {
      setItems([]);
      return;
    }
    setItems((await db.conflicts.toArray()).filter((item) => !item.resolvedAt));
  }, [db]);
  useEffect(() => {
    void reload();
    const listener = () => void reload();
    window.addEventListener('devtodo:data-changed', listener);
    return () => window.removeEventListener('devtodo:data-changed', listener);
  }, [reload]);
  if (!items.length) return null;
  return (
    <div className="settings-section conflict-inbox">
      <h2>待处理冲突</h2>
      <p className="field-help">同步不会静默覆盖较新的版本。请选择每条本地改动如何处理。</p>
      {items.map((item) => (
        <ConflictInboxItem
          key={item.id ?? item.mutationId}
          item={item}
          engine={engine}
          onResolved={reload}
        />
      ))}
    </div>
  );
}

function ConflictInboxItem({
  item,
  engine,
  onResolved,
}: {
  item: ConflictRecord;
  engine: ReturnType<typeof useAuth>['engine'];
  onResolved: () => Promise<void>;
}) {
  const server =
    isRecord(item.server) && isRecord(item.server['server']) ? item.server['server'] : item.server;
  const [merged, setMerged] = useState(() => {
    if (item.entityType === 'note') {
      if (typeof item.local === 'string') return item.local;
      return isRecord(item.local) && typeof item.local['contentMarkdown'] === 'string'
        ? item.local['contentMarkdown']
        : '';
    }
    const base = isRecord(server) ? server : {};
    return JSON.stringify({ ...base, ...(isRecord(item.local) ? item.local : {}) }, null, 2);
  });
  const [error, setError] = useState('');
  // Older IndexedDB conflict rows do not have command; keep them resolvable,
  // but do not expose a merge action unless the command is known.
  const mergeSupported = isMergeableConflictCommand(item.command ?? '');
  const resolve = async (strategy: 'server' | 'local' | 'merged' | 'discard') => {
    if (!engine || item.id === undefined) return;
    setError('');
    try {
      let value: unknown;
      if (strategy === 'merged') {
        if (item.entityType === 'note') value = merged;
        else {
          try {
            value = JSON.parse(merged) as unknown;
          } catch {
            setError('合并内容必须是有效 JSON');
            return;
          }
        }
      }
      await engine.resolveConflict(item.id, strategy, value);
      await onResolved();
      window.dispatchEvent(new Event('devtodo:data-changed'));
      void engine.sync().catch(() => undefined);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '冲突处理失败');
    }
  };
  return (
    <div className="inbox-conflict">
      <div className="conflict-inbox-head">
        <strong>
          {item.entityType} · {item.entityId.slice(0, 8)}
        </strong>
        <span>{formatTime(item.createdAt)}</span>
      </div>
      <div className="conflict-columns">
        <div>
          <span>本地意图</span>
          <pre>{JSON.stringify(item.local, null, 2)}</pre>
        </div>
        <div>
          <span>服务器版本</span>
          <pre>{JSON.stringify(server, null, 2)}</pre>
        </div>
      </div>
      {mergeSupported && (
        <TextArea
          className="m3e-field--conflict-merge"
          label={item.entityType === 'note' ? '编辑合并后的备注' : '编辑合并后的字段 JSON'}
          aria-label="编辑合并版本"
          value={merged}
          onChange={(event) => setMerged(event.target.value)}
          rows={item.entityType === 'note' ? 5 : 7}
        />
      )}
      {error && <Alert tone="error">{error}</Alert>}
      <div className="conflict-actions">
        <Button variant="tonal" size="s" type="button" onClick={() => void resolve('server')}>
          采用服务器版本
        </Button>
        <Button variant="tonal" size="s" type="button" onClick={() => void resolve('local')}>
          保留本地并重试
        </Button>
        {mergeSupported && (
          <Button variant="filled" size="s" type="button" onClick={() => void resolve('merged')}>
            保存合并版本
          </Button>
        )}
        <Button
          variant="filled"
          size="s"
          className="m3e-button--danger"
          type="button"
          onClick={() => void resolve('discard')}
        >
          丢弃本地改动
        </Button>
      </div>
    </div>
  );
}

function RejectedMutationSection() {
  const { db, engine } = useAuth();
  const [failure, setFailure] = useState('');
  const [items, setItems] = useState<OutboxItem[]>([]);
  const [upgradePending, setUpgradePending] = useState<UpgradePendingMutation[]>([]);
  const reload = useCallback(async () => {
    if (!db) {
      setItems([]);
      setUpgradePending([]);
      return;
    }
    setItems(
      (await db.outbox.toArray()).filter(
        (item) => Boolean(item.lastError) && item.nextAttemptAt === Number.MAX_SAFE_INTEGER,
      ),
    );
    // Typed v1->v2 upgrade queue. It carries the precise reason and payload that
    // raw outbox rows cannot express, so surface it separately.
    setUpgradePending(await readUpgradePending(db));
  }, [db]);
  useEffect(() => {
    void reload();
    const listener = () => void reload();
    window.addEventListener('devtodo:data-changed', listener);
    return () => window.removeEventListener('devtodo:data-changed', listener);
  }, [reload]);
  if (!items.length && !upgradePending.length) return null;
  return (
    <DestructiveSection
      className="m3e-destructive-section--rejected-inbox"
      title="待重试的失败操作 / 升级待处理项"
      description="服务器拒绝的本地操作或未完成协议升级项已暂停，不会在后台无限重复提交。"
    >
      {failure && <Alert tone="error">{failure}</Alert>}
      <div className="rejected-inbox__header-actions">
        <Button
          variant="tonal"
          size="s"
          type="button"
          onClick={() => {
            const blob = new Blob([JSON.stringify({ upgradePending, rejected: items }, null, 2)], {
              type: 'application/json',
            });
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = `devtodo-upgrade-pending-${Date.now()}.json`;
            a.click();
            URL.revokeObjectURL(url);
          }}
        >
          导出待处理项
        </Button>
      </div>
      {upgradePending.length > 0 && (
        <div className="upgrade-pending-list">
          <h3>v1 升级待处理（{upgradePending.length}）</h3>
          {upgradePending.map((entry) => (
            <div className="rejected-mutation" key={entry.mutationId}>
              <span>
                <strong>{entry.command}</strong>
                <small>
                  {entry.mutationId.slice(0, 8)} · {entry.reason}
                </small>
              </span>
            </div>
          ))}
        </div>
      )}
      {items.map((item) => (
        <div className="rejected-mutation" key={item.id ?? item.mutationId}>
          <span>
            <strong>{item.command}</strong>
            <small>
              {item.entityId.slice(0, 8)} · {item.lastError}
            </small>
          </span>
          <div className="rejected-actions">
            <Button
              variant="tonal"
              size="s"
              type="button"
              onClick={() =>
                void engine
                  ?.retryRejectedMutation(item.mutationId)
                  .then(() => {
                    void reload();
                    void engine.sync().catch(() => undefined);
                  })
                  .catch(() => setFailure('重试未完成，请检查本机存储和网络'))
              }
            >
              重试
            </Button>
            <Button
              variant="text"
              className="m3e-button--danger-text"
              type="button"
              onClick={() => {
                if (!window.confirm('丢弃此操作及依赖它的本地改动？建议先导出待处理项。')) return;
                void engine
                  ?.discardRejectedMutation(item.mutationId)
                  .then(reload)
                  .catch(() => setFailure('无法取得一致的中枢快照，本地改动仍保留，请稍后重试'));
              }}
            >
              丢弃
            </Button>
          </div>
        </div>
      ))}
    </DestructiveSection>
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function isHttpOrigin(value: string): boolean {
  try {
    return new URL(value).protocol === 'http:';
  } catch {
    return false;
  }
}

function breadcrumb(pathname: string): string {
  if (pathname.startsWith('/today')) return '今日';
  if (pathname.startsWith('/tree')) return '目录';
  if (pathname.startsWith('/workflows')) return '流程';
  if (
    pathname.startsWith('/projects') ||
    pathname.startsWith('/inbox') ||
    pathname.startsWith('/misc')
  )
    return '目录';
  if (pathname.startsWith('/time/calendar')) return '计划 / 日历';
  if (pathname.startsWith('/time/events')) return '计划 / 事件';
  if (pathname === '/time' || pathname.startsWith('/time/')) return '计划';
  if (pathname.startsWith('/settings')) return '设置';
  return 'TaskDock';
}
