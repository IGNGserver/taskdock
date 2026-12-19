import { expect, test } from '@playwright/test';

test('explains that first-run initialization happens during deployment', async ({ page }) => {
  await page.route('**/api/v1/auth/refresh', (route) =>
    route.fulfill({
      status: 401,
      contentType: 'application/json',
      body: JSON.stringify({ code: 'AUTH_SESSION_REVOKED' }),
    }),
  );
  await page.route('**/api/v1/bootstrap/status', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ initialized: false }),
    }),
  );
  await page.goto('/login');
  await expect(page.getByRole('heading', { name: '等待服务器准备就绪' })).toBeVisible();
  await expect(
    page.getByText('请让管理员在服务器端完成首次初始化，完成后刷新此页面即可登录。'),
  ).toBeVisible();
  await expect(page.getByLabel('初始化令牌')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '登录' })).toBeDisabled();
});

test('opens the authenticated command palette and exposes mobile navigation', async ({
  page,
}, testInfo) => {
  const user = {
    id: '00000000-0000-7000-8000-000000000001',
    username: 'e2e-user',
    createdAt: '2026-09-04T10:00:00.000Z',
  };
  const project = {
    id: '00000000-0000-7000-8000-000000000004',
    name: 'IGNG站点移动端回归验证项目名称很长但不应撑破卡片',
    taskPrefix: 'INGNSITE',
    rank: '1024',
    version: 1,
    createdAt: '2026-09-04T10:00:00.000Z',
    updatedAt: '2026-09-04T10:00:00.000Z',
  };
  const settings = {
    ownerId: user.id,
    timezone: 'Asia/Shanghai',
    weekStartsOn: 1,
    defaultCaptureTarget: 'ROOT',
    version: 1,
    updatedAt: user.createdAt,
  };
  const point = {
    id: '00000000-0000-7000-8000-000000000002',
    type: 'DATE',
    localDate: '2026-09-04',
    title: null,
    rank: '1024',
    version: 1,
    reachedAt: null,
    createdAt: user.createdAt,
    updatedAt: user.createdAt,
  };
  let authenticated = false;
  let deviceRequests = 0;
  await page.route('**/api/v1/**', async (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    if (path.endsWith('/auth/refresh'))
      return route.fulfill({
        status: authenticated ? 200 : 401,
        contentType: 'application/json',
        body: JSON.stringify(authenticated ? { accessToken: 'e2e-access-token' } : {}),
      });
    if (path.endsWith('/bootstrap/status'))
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ initialized: true }),
      });
    if (path.endsWith('/auth/login')) {
      authenticated = true;
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          accessToken: 'e2e-access-token',
          user,
          device: {
            id: '00000000-0000-7000-8000-000000000003',
            name: '浏览器',
            platform: 'web',
            lastSeenAt: user.createdAt,
            createdAt: user.createdAt,
            revokedAt: null,
          },
        }),
      });
    }
    if (path.endsWith('/me'))
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          user,
          settings,
          capabilities: { syncProtocolVersion: 2, websocket: true, offline: true },
        }),
      });
    if (path.endsWith('/devices')) {
      deviceRequests += 1;
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify([
          {
            id: '00000000-0000-7000-8000-000000000003',
            name: '浏览器',
            platform: 'web',
            lastSeenAt: user.createdAt,
            createdAt: user.createdAt,
            revokedAt: null,
            current: true,
          },
        ]),
      });
    }
    if (path.endsWith('/sync/pull'))
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ changes: [], nextCursor: '0', hasMore: false }),
      });
    if (path.endsWith('/sync/push'))
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ protocolVersion: 1, results: [] }),
      });
    if (route.request().method() === 'POST' && path.endsWith('/time-points/date'))
      return route.fulfill({
        status: 201,
        contentType: 'application/json',
        body: JSON.stringify(point),
      });
    if (route.request().method() === 'GET' && path.endsWith('/placements'))
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ items: [] }),
      });
    if (route.request().method() === 'GET' && path.endsWith('/projects/task-counts'))
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ items: [{ projectId: project.id, openCount: 0, doneCount: 0 }] }),
      });
    if (route.request().method() === 'GET' && path.endsWith('/projects'))
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ items: [project] }),
      });
    if (route.request().method() === 'GET' && path.endsWith('/time-points/placement-counts'))
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ items: [] }),
      });
    if (route.request().method() === 'GET' && path.endsWith('/tasks'))
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ items: [] }),
      });
    if (route.request().method() === 'GET' && path.endsWith('/time-points'))
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ items: [] }),
      });
    return route.fulfill({ status: 200, contentType: 'application/json', body: '{}' });
  });

  await page.route('**/api/v2/**', async (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    const method = route.request().method();
    const json = (body: unknown, status = 200) =>
      route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

    if (path.endsWith('/sync/capabilities')) return json({ protocolVersion: 2 });
    if (/\/(?:sync\/(?:preview|bootstrap)|today)$/.test(path))
      return json({ code: 'NOT_FOUND' }, 404);
    if (path.endsWith('/sync/snapshot'))
      return json({
        folders: [],
        tasks: [],
        notes: [],
        taskSteps: [],
        timePoints: [],
        placements: [],
        workflows: [],
        workflowStages: [],
        workflowTaskMemberships: [],
        settings: { ...settings, defaultCaptureTarget: 'ROOT' },
        cursor: '0',
      });
    if (path.endsWith('/sync/pull')) return json({ changes: [], nextCursor: '0', hasMore: false });
    if (path.endsWith('/sync/push')) return json({ protocolVersion: 2, results: [] });
    if (path.endsWith('/tree/children')) return json({ items: [] });
    if (path.endsWith('/time-points/placement-counts')) return json({ items: [] });
    if (path.endsWith('/time-points')) return json({ items: [] });
    if (path.endsWith('/placements')) return json({ items: [] });
    if (path.endsWith('/tasks') && method === 'GET') return json({ items: [] });
    return json({});
  });

  await page.goto('/login');
  await page.getByLabel('用户名').fill(user.username);
  await page.getByLabel('密码').fill('correct horse battery staple');
  await page.getByRole('button', { name: '登录' }).click();
  const searchEntry = page.getByRole('button', { name: '搜索任务和备注' });
  await expect(searchEntry).toBeVisible();
  if (testInfo.project.name === 'mobile') {
    await expect(page.getByRole('navigation', { name: '移动导航' })).toBeVisible();
    const menuButton = page.getByRole('button', { name: '打开侧边栏' });
    await menuButton.click();
    const drawer = page.getByRole('complementary', { name: '移动侧边栏' });
    await expect(drawer).toBeVisible();
    await page.evaluate(() =>
      window.dispatchEvent(new Event('devtodo:native-back', { cancelable: true })),
    );
    await expect(drawer).toBeHidden();
    await menuButton.click();
    await drawer.getByRole('link', { name: '设置', exact: true }).click();
    await expect(page).toHaveURL(/\/settings$/);
    await expect(drawer).toBeHidden();
    await expect(page.getByText('账户与安全', { exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { name: '已登录设备' })).toHaveCount(0);
    expect(deviceRequests).toBe(0);
    await page.getByText('账户与安全', { exact: true }).click();
    await expect(page.getByRole('heading', { name: '已登录设备' })).toBeVisible();
    await expect(page.getByText('浏览器', { exact: true })).toBeVisible();
    expect(deviceRequests).toBe(1);
    await page
      .getByRole('navigation', { name: '移动导航' })
      .getByRole('link', { name: '目录' })
      .click();
    await expect(page).toHaveURL(/\/tree$/);
    await expect(page.getByRole('heading', { name: '根目录', exact: true })).toBeVisible();
  }

  // The command palette is the single overlay entry left in the app bar.
  await searchEntry.click();
  const dialog = page.getByRole('dialog', { name: '搜索和命令面板' });
  await expect(dialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
});
