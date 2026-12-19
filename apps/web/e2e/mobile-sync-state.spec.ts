import { expect, test } from '@playwright/test';

test.skip(process.env['E2E_REAL'] === '1', 'uses only synthetic Hub responses');

test('Today keeps completed tasks on refresh failure and separates a protocol block from offline', async ({
  page,
}) => {
  let protocolVersion = 2;
  let unavailable = false;
  const now = new Date().toISOString();
  const ownerId = '00000000-0000-7000-8000-000000000101';
  const settings = {
    ownerId,
    timezone: 'UTC',
    weekStartsOn: 1,
    defaultCaptureTarget: 'ROOT',
    version: 1,
    updatedAt: now,
  };
  const point = {
    id: '00000000-0000-7000-8000-000000000102',
    type: 'DATE',
    localDate: now.slice(0, 10),
    rank: '1',
    version: 1,
  };
  const task = {
    id: '00000000-0000-7000-8000-000000000103',
    title: '已完成的合成任务',
    parentFolderId: null,
    rank: '1',
    version: 1,
    status: 'DONE',
    createdAt: now,
    updatedAt: now,
    completedAt: now,
  };
  const placement = {
    id: '00000000-0000-7000-8000-000000000104',
    timePointId: point.id,
    taskId: task.id,
    rank: '1',
    version: 1,
  };
  await page.route('**/api/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/auth/refresh'))
      return route.fulfill({ json: { accessToken: 'synthetic', user: { id: ownerId } } });
    if (path.endsWith('/me'))
      return route.fulfill({
        json: {
          user: { id: ownerId, username: 'fixture' },
          settings,
          capabilities: { syncProtocolVersion: 2, websocket: false, offline: true },
        },
      });
    if (path.endsWith('/sync/capabilities'))
      return route.fulfill({ json: { protocolVersion, pagedSnapshot: false } });
    if (path.endsWith('/sync/snapshot'))
      return route.fulfill({
        json: {
          tasks: [task],
          timePoints: [point],
          placements: [placement],
          folders: [],
          notes: [],
          taskSteps: [],
          workflows: [],
          workflowStages: [],
          workflowTaskMemberships: [],
          settings,
          cursor: '10',
        },
      });
    if (path.endsWith('/sync/pull'))
      return route.fulfill({ json: { changes: [], nextCursor: '10', hasMore: false } });
    if (path.endsWith('/today'))
      return unavailable
        ? route.fulfill({ status: 503, json: { code: 'UNAVAILABLE' } })
        : route.fulfill({ json: { point, items: [{ ...placement, task }] } });
    return route.fulfill({ json: { items: [] } });
  });
  await page.goto('/today');
  await expect(page.getByText('当前没有未完成项', { exact: true })).toBeVisible();
  await expect(page.getByText('今天还没有安排', { exact: true })).toHaveCount(0);
  await expect(page.locator('.sync-notice')).toContainText('全局核验');
  unavailable = true;
  await page.getByRole('button', { name: '刷新本页' }).click();
  await expect(page.locator('.page-freshness')).toContainText('网关暂时不可用');
  await expect(page.getByText('当前没有未完成项', { exact: true })).toBeVisible();
  protocolVersion = 3;
  await page.evaluate(() => window.dispatchEvent(new Event('focus')));
  await expect(page.locator('.sync-notice')).toContainText('不支持同步协议');
  protocolVersion = 2;
  await page.getByRole('button', { name: '重试同步' }).click();
  await expect(page.locator('.sync-notice')).toContainText('全局核验');
});
