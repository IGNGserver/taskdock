import { expect, test, type Page, type Route } from '@playwright/test';
import { missingProgressiveRoute } from './legacy-hub-fixture.js';

const user = {
  id: '00000000-0000-7000-8000-000000000011',
  username: 'motion-user',
  createdAt: '2026-09-04T10:00:00.000Z',
};

const settings = {
  ownerId: user.id,
  timezone: 'Asia/Shanghai',
  weekStartsOn: 1 as const,
  defaultCaptureTarget: 'GLOBAL_MISC',
  version: 1,
  updatedAt: user.createdAt,
};

const point = {
  id: '00000000-0000-7000-8000-000000000021',
  type: 'DATE',
  title: '今天',
  localDate: '2026-09-19',
  timezone: 'Asia/Shanghai',
  reachedAt: null,
  version: 1,
  createdAt: '2026-09-19T00:00:00.000Z',
  updatedAt: '2026-09-19T00:00:00.000Z',
};

const placementTask = {
  id: '00000000-0000-7000-8000-000000000031',
  referenceId: 'TASK-1',
  parentFolderId: null,
  title: '排期中的任务',
  status: 'TODO',
  rank: '1024',
  version: 1,
  completedAt: null,
  deletedAt: null,
  createdAt: '2026-09-19T00:00:00.000Z',
  updatedAt: '2026-09-19T00:00:00.000Z',
};

const placement = {
  id: '00000000-0000-7000-8000-000000000041',
  ownerId: user.id,
  taskId: placementTask.id,
  timePointId: point.id,
  rank: '1024',
  version: 1,
  createdAt: '2026-09-19T00:00:00.000Z',
  updatedAt: '2026-09-19T00:00:00.000Z',
};

async function installMockApi(page: Page): Promise<void> {
  let authenticated = false;
  await page.route('**/api/v1/**', async (route: Route) => {
    const path = new URL(route.request().url()).pathname;
    const body = (value: unknown) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(value) });
    if (path.endsWith('/auth/refresh'))
      return authenticated
        ? body({ accessToken: 'motion-access-token' })
        : route.fulfill({ status: 401, body: '{}' });
    if (path.endsWith('/bootstrap/status')) return body({ initialized: true });
    if (path.endsWith('/auth/login')) {
      authenticated = true;
      return body({
        accessToken: 'motion-access-token',
        user,
        device: {
          id: '00000000-0000-7000-8000-000000000013',
          name: '浏览器',
          platform: 'web',
          lastSeenAt: user.createdAt,
          createdAt: user.createdAt,
          revokedAt: null,
        },
      });
    }
    if (path.endsWith('/me'))
      return body({
        user,
        settings,
        capabilities: { syncProtocolVersion: 1, websocket: true, offline: true },
      });
    if (path.endsWith('/devices'))
      return body([
        {
          id: '00000000-0000-7000-8000-000000000013',
          name: '浏览器',
          platform: 'web',
          lastSeenAt: user.createdAt,
          createdAt: user.createdAt,
          revokedAt: null,
          current: true,
        },
      ]);
    return body({ items: [] });
  });

  await page.route('**/api/v2/**', async (route: Route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/time-points/date'))
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(point),
      });
    if (path.endsWith('/placements'))
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ items: [{ ...placement, task: placementTask }] }),
      });
    if (await missingProgressiveRoute(route, path)) return;
    if (path.endsWith('/sync/snapshot'))
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          folders: [],
          tasks: [placementTask],
          notes: [],
          taskSteps: [],
          timePoints: [point],
          placements: [placement],
          workflows: [],
          workflowStages: [],
          workflowTaskMemberships: [],
          settings,
          cursor: '0',
        }),
      });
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
        body: JSON.stringify({ protocolVersion: 2, results: [] }),
      });
    return route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ items: [] }),
    });
  });
}

/** Parse a CSS time value (`150ms` or `.15s`) into milliseconds. */
function toMilliseconds(value: string): number {
  const match = /^([0-9.]+)(ms|s)$/.exec(value.trim());
  if (!match) return Number.NaN;
  return match[2] === 's' ? Number(match[1]) * 1000 : Number(match[1]);
}

async function signIn(page: Page): Promise<void> {
  await installMockApi(page);
  await page.goto('/login');
  await page.getByLabel('用户名').fill(user.username);
  await page.getByLabel('密码').fill('correct horse battery staple');
  await page.getByRole('button', { name: '登录' }).click();
  await expect(page.getByRole('button', { name: '搜索任务和备注' })).toBeVisible();
}

/**
 * The M3E migration replaces duration+easing with spring physics. The reduced
 * motion contract is that springs degrade to short fades instead of being
 * globally flattened with `animation-duration: 0.01ms` — the previous approach
 * removed the *meaning* of a transition as well as its motion. These assertions
 * pin the token-level behaviour that makes that possible.
 */
test('spring tokens are flattened to non-overshooting ramps under reduced motion', async ({
  page,
}) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await installMockApi(page);
  await page.goto('/login');

  const tokens = await page.evaluate(() => {
    const style = getComputedStyle(document.documentElement);
    const read = (name: string) => style.getPropertyValue(name).trim();
    return {
      spatial: read('--m3-spring-spatial'),
      spatialSlow: read('--m3-spring-spatial-slow'),
      expressive: read('--m3-spring-expressive-spatial'),
      spatialDuration: read('--m3-spring-spatial-duration'),
      effectsDuration: read('--m3-spring-effects-duration'),
    };
  });

  // Spatial springs become a straight 0 -> 1 ramp: no overshoot remains.
  expect(tokens.spatial).toBe('linear(0 0%, 1 100%)');
  expect(tokens.spatialSlow).toBe('linear(0 0%, 1 100%)');
  expect(tokens.expressive).toBe('linear(0 0%, 1 100%)');

  // Effects tokens are critically damped already, so they keep their curves.
  expect(toMilliseconds(tokens.effectsDuration)).toBeGreaterThan(0);

  // The move is compressed but not eliminated, so the transition still reads.
  // The production CSS minifier rewrites `150ms` as `.15s`, so parse both units.
  const spatialMs = toMilliseconds(tokens.spatialDuration);
  expect(spatialMs).toBeGreaterThan(0);
  expect(spatialMs).toBeLessThanOrEqual(200);
});

test('spring tokens overshoot only in the expressive scheme by default', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await installMockApi(page);
  await page.goto('/login');

  const tokens = await page.evaluate(() => {
    const style = getComputedStyle(document.documentElement);
    const read = (name: string) => style.getPropertyValue(name).trim();
    /** Largest value in a `linear()` ramp; > 1 means the spring overshoots. */
    const peak = (value: string) =>
      Math.max(...Array.from(value.matchAll(/([0-9.]+) [0-9.]+%/g), (m) => Number(m[1])));
    return {
      spatial: peak(read('--m3-spring-spatial')),
      expressive: peak(read('--m3-spring-expressive-spatial')),
      effects: peak(read('--m3-spring-effects')),
    };
  });

  // Effects springs are critically damped: colour and alpha must never bounce.
  expect(tokens.effects).toBeLessThanOrEqual(1);

  /*
   * Browsers truncate the serialisation of very long `linear()` streams, so the
   * absolute peak is not reliable here. The ordering is: the expressive scheme
   * is the one allowed a visible overshoot and must exceed both the standard
   * spatial spring and the effects spring, which is what makes a hero moment
   * distinguishable from a routine transition.
   * `apps/web/test/m3e-tokens.test.ts` asserts the exact peaks against the
   * token file.
   */
  expect(tokens.spatial).toBeGreaterThan(1);
  expect(tokens.expressive).toBeGreaterThan(tokens.spatial);
  expect(tokens.effects).toBeLessThan(tokens.spatial);
});

test('reduced motion still lets the navigation drawer open and close', async ({ page }) => {
  test.skip(test.info().project.name !== 'mobile', 'the drawer is the compact navigation surface');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await signIn(page);

  const menuButton = page.getByRole('button', { name: '打开侧边栏' });
  await menuButton.click();
  const drawer = page.getByRole('complementary', { name: '移动侧边栏' });
  await expect(drawer).toBeVisible();

  await page.keyboard.press('Escape');
  // The close must still complete: the presence lifecycle reads the same token
  // the stylesheet uses, so a flattened spring cannot strand the overlay.
  await expect(drawer).toBeHidden();
});

test('route changes enter through a shared transition and logout is explicit', async ({ page }) => {
  let logoutRequests = 0;
  page.on('request', (request) => {
    if (request.url().endsWith('/api/v1/auth/logout')) logoutRequests += 1;
  });

  await signIn(page);
  const isMobile = test.info().project.name === 'mobile';
  if (isMobile) {
    await page.getByRole('button', { name: '打开侧边栏' }).click();
    await page
      .getByRole('complementary', { name: '移动侧边栏' })
      .getByRole('link', { name: /打开 motion-user 的账户设置/ })
      .click();
    await expect(page.getByRole('complementary', { name: '移动侧边栏' })).toBeHidden();
  } else {
    await page.getByRole('link', { name: /打开 motion-user 的账户设置/ }).click();
  }
  await expect(page).toHaveURL(/\/settings$/);
  await expect(page.locator('.route-transition')).toHaveCSS('animation-name', 'm3e-route-enter');

  if (isMobile) await page.getByRole('button', { name: '打开侧边栏' }).click();
  const logout = isMobile
    ? page.getByRole('complementary', { name: '移动侧边栏' }).getByRole('button', {
        name: '退出登录',
      })
    : page.getByRole('button', { name: '退出登录' });
  await logout.click();
  await expect(page.getByRole('dialog', { name: '退出登录' })).toBeVisible();
  expect(logoutRequests).toBe(0);

  await page
    .getByRole('dialog', { name: '退出登录' })
    .getByRole('button', { name: '取消' })
    .click();
  await expect(page.getByRole('dialog', { name: '退出登录' })).toBeHidden();
  expect(logoutRequests).toBe(0);

  await logout.click();
  await page
    .getByRole('dialog', { name: '退出登录' })
    .getByRole('button', { name: '退出登录' })
    .click();
  await expect(page.getByRole('button', { name: '登录' })).toBeVisible();
  expect(logoutRequests).toBe(1);
});

/**
 * Regression: the calendar detail pane used to gate its list on the loading
 * flag of *every* read, so each background sync (the 30 s interval and every
 * `devtodo:data-changed`) swapped the rows for the loading state and back —
 * remounting each row and replaying the row entry fade every cycle. A
 * background refresh must now re-read the selected date in place.
 */
test('a background data refresh keeps calendar task rows mounted', async ({ page }) => {
  await signIn(page);
  // Capture even a very fast first animation. Visibility and elapsed wall
  // time do not tell us whether WebKit has delivered its animation events.
  type CalendarWindow = Window & { __enteredRow?: Element };
  await page.addInitScript(() => {
    document.addEventListener(
      'animationend',
      (event) => {
        if (
          event.animationName === 'm3e-fade-in' &&
          event.target instanceof Element &&
          event.target.matches('.task-row')
        )
          (window as CalendarWindow).__enteredRow = event.target;
      },
      true,
    );
  });
  await page.goto('/time/calendar/2026-09-19');
  const row = page.locator('.task-row');
  await expect(row).toBeVisible();
  await expect(row.locator('.task-title')).toHaveText(placementTask.title);
  await page.waitForFunction(() => {
    const entered = (window as CalendarWindow).__enteredRow;
    return entered && entered === document.querySelector('.task-row');
  });

  // Keep both identities stable but require the refreshed value to render.
  // A cache hit, an ignored event or an unfinished request cannot pass.
  const updated = { ...placementTask, title: '后台更新后的任务', version: 2 };
  const path = `/api/v2/time-points/${point.id}/placements`;
  await page.route(`**${path}`, (route) =>
    route.fulfill({ json: { items: [{ ...placement, task: updated }] } }),
  );
  const response = page.waitForResponse((res) => new URL(res.url()).pathname === path);
  const observation = await page.evaluateHandle(() => {
    const original = (window as CalendarWindow).__enteredRow;
    let fades = 0;
    document.addEventListener(
      'animationstart',
      (event) => {
        if (
          event.animationName === 'm3e-fade-in' &&
          event.target instanceof Element &&
          event.target.matches('.task-row')
        )
          fades++;
      },
      true,
    );
    window.dispatchEvent(new Event('devtodo:data-changed'));
    return () => ({ sameRow: original === document.querySelector('.task-row'), fades });
  });
  expect((await response).status()).toBe(200);
  await expect(row.locator('.task-title')).toHaveText(updated.title);
  const result = await observation.evaluate(async (read) => {
    // Flush styles and include a replay still in its stagger delay at commit.
    const current = document.querySelector('.task-row')!;
    await Promise.all(current.getAnimations().map((animation) => animation.finished));
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    return read();
  });
  expect(result.sameRow).toBe(true);
  expect(result.fades).toBe(0);
});
