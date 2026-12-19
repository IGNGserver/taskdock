import { liveQuery } from 'dexie';
import { useEffect, useState, useSyncExternalStore } from 'react';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '../auth.js';
import { clientVersion } from '../api.js';
import { pageSavedAt } from '../local.js';
import { failureDescription, pageState, subscribePages } from '../sync-status.js';
import { Button } from './m3e/index.js';

const phaseText = {
  verify: '核对中枢',
  preview: '读取预览',
  bootstrap: '补齐本机数据',
  pull: '检查中枢变动',
  push: '上传中',
};

function time(value?: number) {
  if (!value || value > Date.now()) return '尚未核验';
  return new Date(value).toLocaleString('zh-CN', {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

/** Outbox, last successful global pull and page checks have independent lifetimes. */
export function SyncNotice({ details = false }: { details?: boolean }) {
  const { engine, db, connection, authNotice } = useAuth();
  const navigate = useNavigate();
  const [counts, setCounts] = useState<{
    pending: number;
    blocked: number;
    checked: number;
    server?: string;
  }>();
  const [progress, setProgress] = useState(() => engine?.getProgress());
  const [unavailable, setUnavailable] = useState(false);
  useEffect(() => {
    if (!db || !engine) return;
    let alive = true;
    const unsubscribe = engine.subscribe(() => setProgress(engine.getProgress()));
    const watch = liveQuery(async () => {
      const [all, blocked, checked, server] = await Promise.all([
        db.outbox.count(),
        db.outbox.where('nextAttemptAt').equals(Number.MAX_SAFE_INTEGER).count(),
        db.syncMeta.get('v2:verified'),
        db.syncMeta.get('v2:serverVersion'),
      ]);
      return {
        pending: all - blocked,
        blocked,
        checked: Number(checked?.value),
        server: server?.value,
      };
    }).subscribe({
      next(value) {
        if (alive) setCounts(value);
      },
      error() {
        if (alive) setUnavailable(true);
      },
    });
    return () => {
      alive = false;
      unsubscribe();
      watch.unsubscribe();
    };
  }, [db, engine]);
  const busy = connection === 'syncing';
  const problem = connection === 'error' || connection === 'offline';
  const action = counts?.blocked || connection === 'conflict';
  const pages = progress?.phase === 'bootstrap' && progress.pages;
  const label =
    busy && progress
      ? phaseText[progress.phase] + (pages ? ` ${pages.page}/${pages.total}` : '…')
      : problem
        ? !navigator.onLine
          ? '已离线，可查看已保存内容'
          : !progress?.failure && authNotice
            ? authNotice
            : failureDescription(progress?.failure)
        : '全局核验 ' + time(counts?.checked);
  return (
    <div className="sync-notice">
      <span role="status">
        {unavailable ? '暂时无法读取本机同步状态' : label}
        {counts?.pending ? ` · 待上传 ${counts.pending}` : ''}
        {action ? ` · 需处理 ${counts?.blocked || '冲突'}` : ''}
      </span>
      {action && !details && (
        <Button variant="text" size="s" onClick={() => navigate('/settings#sync')}>
          处理
        </Button>
      )}
      {(details || problem) && (
        <Button
          variant="text"
          size="s"
          disabled={busy}
          onClick={() => void engine?.sync().catch(() => undefined)}
        >
          {problem ? '重试同步' : '立即同步'}
        </Button>
      )}
      {details && (
        <small>
          客户端 {clientVersion || '开发版'} · 中枢 {counts?.server || '版本未知'} · 上次全局核验{' '}
          {time(counts?.checked)}
          {Object.entries(progress?.milliseconds ?? {}).map(
            ([key, duration]) =>
              ` · ${key === 'apply' ? '本机写入' : phaseText[key as keyof typeof phaseText]} ${duration}ms`,
          )}
        </small>
      )}
    </div>
  );
}

export function PageFreshness({ path, reload }: { path: string; reload: () => Promise<void> }) {
  const { db } = useAuth();
  const state = useSyncExternalStore(subscribePages, () => pageState(path));
  const [saved, setSaved] = useState<{ path: string; at?: number }>();
  useEffect(() => {
    if (!db) return;
    let alive = true;
    void pageSavedAt(db, path)
      .then((at) => {
        if (alive) setSaved({ path, at });
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [db, path]);
  if (!state) return null;
  const checked = state.checked ?? (saved?.path === path ? saved.at : undefined);
  return (
    <div className="page-freshness">
      <span
        role="status"
        title={
          state.timings
            ? `响应头等待 ${state.timings.headers}ms，正文与解析 ${state.timings.body}ms，缓存 ${state.timings.cache}ms`
            : undefined
        }
      >
        {state.source === 'local' ? '本机数据' : '中枢数据'} ·{' '}
        {checked ? `本页核验 ${time(checked)}` : '本页尚未核验'}
        {state.refreshing ? ' · 正在刷新' : state.failure ? ` · ${state.failure}` : ''}
      </span>
      <Button variant="text" size="s" disabled={state.refreshing} onClick={() => void reload()}>
        刷新本页
      </Button>
    </div>
  );
}
