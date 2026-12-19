/** Release ordering applies only to a declared minimum. Different builds can interoperate. */
function release(version: string) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([\w.-]+))?(?:\+[\w.-]+)?$/.exec(version);
  if (!match) return undefined;
  return { numbers: match.slice(1, 4).map(Number), pre: match[4]?.split('.') };
}

export function olderThan(client: string, minimum: string) {
  const a = release(client);
  const b = release(minimum);
  if (!a || !b) return undefined;
  for (let i = 0; i < 3; i++) {
    if (a.numbers[i] !== b.numbers[i]) return a.numbers[i]! < b.numbers[i]!;
  }
  if (!a.pre || !b.pre) return !!a.pre;
  for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i++) {
    const x = a.pre[i];
    const y = b.pre[i];
    if (x === y) continue;
    if (!x || !y) return !x;
    const numeric = /^\d+$/;
    if (numeric.test(x) && numeric.test(y)) return BigInt(x) < BigInt(y);
    if (numeric.test(x) !== numeric.test(y)) return numeric.test(x);
    return x < y;
  }
  return false;
}

export interface HubCapabilities {
  protocolVersion?: number;
  serverVersion?: string;
  supportedSyncProtocols?: number[];
  minClientVersion?: string;
  hubId?: string;
  pagedSnapshot?: boolean;
  directoryPaging?: boolean;
  preview?: boolean;
}

export function incompatibility(info: HubCapabilities, client: string, hubId?: string) {
  if (hubId && info.hubId && hubId !== info.hubId)
    return '此地址的中枢身份已变化。请核对地址或恢复原中枢，待上传改动已保留';
  if (
    (info.supportedSyncProtocols && !info.supportedSyncProtocols.includes(2)) ||
    (info.protocolVersion !== undefined && info.protocolVersion !== 2)
  )
    return '中枢不支持同步协议 v2。请使用兼容的中枢或客户端，待上传改动已保留';
  if (info.minClientVersion !== undefined && olderThan(client, info.minClientVersion) === undefined)
    return '无法核实中枢声明的最低客户端版本。已保留本机数据，请核对版本信息';
  if (info.minClientVersion && olderThan(client, info.minClientVersion))
    return `请将客户端更新到 ${info.minClientVersion} 或以上。待上传改动已保留`;
  return undefined;
}

export function failureDescription(cause: unknown): string {
  const error = cause as {
    code?: string;
    status?: number;
    name?: string;
    message?: string;
    details?: { reason?: string };
  } | null;
  if (error?.details?.reason === 'cursor_ahead')
    return '中枢历史回退，请核对中枢及备份。已暂停上传';
  if (error?.code === 'WORKSPACE_BLOCKED' && error.message) return error.message;
  if (error?.code === 'CLIENT_UPGRADE_REQUIRED') return '请更新客户端，本机待上传改动仍保留';
  if (error?.code === 'SYNC_PROTOCOL_UNSUPPORTED') return '同步协议不兼容，请核对中枢和客户端版本';
  if (error?.code === 'INVALID_RESPONSE') return '中枢响应格式不正确，请检查地址和代理';
  if (error?.name === 'TimeoutError') return '中枢响应超时，请检查网络或代理后重试';
  if (error?.status === 401) return '会话未通过验证，请重新登录原账户';
  if (error?.status === 403) return '操作被拒绝，请检查账户权限或代理设置';
  if (error?.status === 429) return '请求过于频繁，请稍后重试';
  if (error?.status === 404 || cause instanceof SyntaxError)
    return '中枢接口或响应不正确，请检查地址和代理';
  if (error?.status && error.status >= 500) return '中枢或网关暂时不可用，请稍后重试';
  if (cause instanceof TypeError) return '无法连接中枢，请检查网络和地址';
  return '同步未完成，已保留本机数据，请重试';
}

export interface PageStatus {
  checked?: number;
  source: 'local' | 'network';
  refreshing?: boolean;
  failure?: string;
  elapsed?: number;
  timings?: { headers: number; body: number; cache: number };
}

// In-memory, session-scoped and bounded. Do not log URLs, identifiers or user content.
const pages = new Map<string, PageStatus>();
const listeners = new Set<() => void>();
export function pageState(path: string) {
  return pages.get(path);
}
export function subscribePages(callback: () => void) {
  listeners.add(callback);
  return () => {
    listeners.delete(callback);
  };
}
export function resetPages() {
  pages.clear();
  listeners.forEach((callback) => callback());
}
export function reportPage(path: string, state: PageStatus) {
  if (!/^\/(today|tree\/children)\?/.test(path)) return;
  pages.delete(path);
  pages.set(path, state);
  if (pages.size > 48) pages.delete(pages.keys().next().value!);
  listeners.forEach((callback) => callback());
}
