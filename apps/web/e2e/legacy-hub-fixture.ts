import type { Route } from '@playwright/test';

/** Older-Hub fixtures deliberately do not implement the new optional routes. */
export async function missingProgressiveRoute(route: Route, path: string): Promise<boolean> {
  if (path.endsWith('/sync/status')) {
    await route.fulfill({ json: { protocolVersion: 2, cursor: '0', oldestCursor: '0' } });
    return true;
  }
  if (!/\/(?:sync\/(?:capabilities|preview|bootstrap)|today)$/.test(path)) return false;
  await route.fulfill({
    status: 404,
    contentType: 'application/json',
    body: '{"code":"NOT_FOUND"}',
  });
  return true;
}
