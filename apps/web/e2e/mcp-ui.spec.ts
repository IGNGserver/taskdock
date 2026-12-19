import { createHash, randomBytes } from 'node:crypto';
import { expect, test } from '@playwright/test';

const username = process.env['E2E_USERNAME'] ?? 'e2e-real-owner';
const password = process.env['E2E_PASSWORD'] ?? 'e2e-real-password-change-me';
const base = process.env['E2E_BASE_URL'] ?? 'http://127.0.0.1:4173';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function cookieHeader(cookies: Map<string, string>): string {
  return [...cookies].map(([name, value]) => `${name}=${value}`).join('; ');
}

function updateCookies(response: Response, cookies: Map<string, string>): void {
  for (const header of response.headers.getSetCookie()) {
    const [pair] = header.split(';');
    if (!pair) continue;
    const index = pair.indexOf('=');
    if (index < 0) continue;
    const name = pair.slice(0, index);
    const value = pair.slice(index + 1);
    if (!value) cookies.delete(name);
    else cookies.set(name, value);
  }
}

async function authorizeMcpClient(clientName: string): Promise<{
  clientId: string;
  accessToken: string;
  refreshToken: string;
}> {
  const redirectUri = 'http://127.0.0.1:5555/callback';
  const registration = await fetch(`${base}/oauth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      redirect_uris: [redirectUri],
      client_name: clientName,
      application_type: 'native',
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    }),
  });
  expect(registration.status).toBe(201);
  const client = (await registration.json()) as { client_id: string };
  const verifier = randomBytes(48).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const state = randomBytes(16).toString('base64url');
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: client.client_id,
    redirect_uri: redirectUri,
    scope: 'tasks:read tasks:write',
    code_challenge: challenge,
    code_challenge_method: 'S256',
    state,
    resource: `${base}/mcp`,
  });
  const cookies = new Map<string, string>();
  let response = await fetch(`${base}/oauth/authorize?${params}`);
  expect(response.status).toBe(200);
  updateCookies(response, cookies);
  let html = await response.text();
  const loginCsrf = /name="csrf" value="([^"]+)"/.exec(html)?.[1];
  expect(loginCsrf).toBeTruthy();
  const loginBody = new URLSearchParams({ csrf: loginCsrf!, username, password });
  for (const [key, value] of params) loginBody.set(key, value);
  response = await fetch(`${base}/oauth/authorize/login`, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      cookie: cookieHeader(cookies),
    },
    body: loginBody,
    redirect: 'manual',
  });
  expect(response.status).toBe(303);
  updateCookies(response, cookies);
  response = await fetch(new URL(response.headers.get('location')!, base), {
    headers: { cookie: cookieHeader(cookies) },
  });
  expect(response.status).toBe(200);
  updateCookies(response, cookies);
  html = await response.text();
  const consentCsrf = /name="csrf" value="([^"]+)"/.exec(html)?.[1];
  expect(consentCsrf).toBeTruthy();
  const decisionBody = new URLSearchParams({ csrf: consentCsrf!, decision: 'approve' });
  for (const [key, value] of params) decisionBody.set(key, value);
  response = await fetch(`${base}/oauth/authorize/decision`, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      cookie: cookieHeader(cookies),
    },
    body: decisionBody,
    redirect: 'manual',
  });
  expect(response.status).toBe(302);
  const code = new URL(response.headers.get('location')!).searchParams.get('code');
  expect(code).toBeTruthy();
  response = await fetch(`${base}/oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code: code!,
      redirect_uri: redirectUri,
      client_id: client.client_id,
      code_verifier: verifier,
      resource: `${base}/mcp`,
    }),
  });
  expect(response.status).toBe(200);
  const tokens = (await response.json()) as { access_token: string; refresh_token: string };
  return {
    clientId: client.client_id,
    accessToken: tokens.access_token,
    refreshToken: tokens.refresh_token,
  };
}

async function callTool(
  accessToken: string,
  tool: string,
  args: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const response = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${accessToken}`,
      'mcp-protocol-version': '2026-07-28',
      'mcp-method': 'tools/call',
      'mcp-name': tool,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: tool,
        arguments: args,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientInfo': { name: 'ui-e2e', version: '1.0.0' },
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    }),
  });
  expect(response.status).toBe(200);
  const contentType = response.headers.get('content-type') ?? '';
  let message: unknown;
  if (contentType.includes('text/event-stream')) {
    const text = await response.text();
    for (const line of text.split('\n')) {
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (!payload) continue;
      try {
        const parsed: unknown = JSON.parse(payload);
        if (isRecord(parsed) && parsed['id'] === 1) message = parsed;
      } catch {
        /* ignore keepalive/partial SSE data */
      }
    }
  } else {
    message = await response.json();
  }
  if (!isRecord(message) || !isRecord(message['result']))
    throw new Error(`unexpected MCP response: ${JSON.stringify(message)}`);
  const result = message['result'];
  if (result['isError'] === true) throw new Error(`tool failed: ${JSON.stringify(result)}`);
  const content = result['content'];
  if (!Array.isArray(content) || !isRecord(content[0]) || typeof content[0]['text'] !== 'string')
    throw new Error(`missing tool content: ${JSON.stringify(result)}`);
  const parsed: unknown = JSON.parse(content[0]['text']);
  if (!isRecord(parsed)) throw new Error('tool result is not an object');
  return parsed;
}

async function mcpToolStatus(
  accessToken: string,
  tool: string,
  args: Record<string, unknown>,
): Promise<{ status: number; text: string }> {
  const response = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: `Bearer ${accessToken}`,
      'mcp-protocol-version': '2026-07-28',
      'mcp-method': 'tools/call',
      'mcp-name': tool,
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: tool,
        arguments: args,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientInfo': { name: 'ui-e2e', version: '1.0.0' },
          'io.modelcontextprotocol/clientCapabilities': {},
        },
      },
    }),
  });
  return { status: response.status, text: await response.text() };
}

test.describe('MCP task and connection visible in TaskDock UI', () => {
  test.skip(process.env['E2E_REAL'] !== '1', 'real API suite is enabled by E2E_REAL=1');

  test('shows an MCP-created task and lets the user revoke the MCP connection', async ({
    page,
  }) => {
    test.setTimeout(60_000);
    const stamp = Date.now();
    const clientName = `MCP UI client ${stamp}`;
    const taskTitle = `MCP UI task ${stamp}`;
    const noteText = `MCP UI note ${stamp}`;
    const connection = await authorizeMcpClient(clientName);
    const created = await callTool(connection.accessToken, 'create_task', {
      title: taskTitle,
      idempotencyKey: `ui-create-${stamp}`,
    });
    const task = created['task'] as { id: string; referenceId: string };
    const note = created['note'] as { version: number };
    expect(task.id).toBeTruthy();
    await callTool(connection.accessToken, 'update_task_note', {
      taskId: task.id,
      contentMarkdown: noteText,
      baseVersion: note.version,
      idempotencyKey: `ui-note-${stamp}`,
    });

    await page.goto('/login');
    await page.getByLabel('用户名').fill(username);
    await page.getByLabel('密码').fill(password);
    await page.getByRole('button', { name: '登录' }).click();
    await expect(page.getByRole('button', { name: '搜索任务和备注' })).toBeVisible();
    await page.goto('/tree');
    await expect(
      page.getByRole('button', { name: `打开任务 ${taskTitle}`, exact: true }),
    ).toBeVisible({ timeout: 15_000 });
    await page.getByRole('button', { name: `打开任务 ${taskTitle}`, exact: true }).click();
    await expect(page.getByRole('textbox', { name: '任务备注', exact: true })).toHaveValue(
      noteText,
    );
    await page.keyboard.press('Escape');

    await page.goto('/settings');
    const mcpDetails = page.locator('details', { hasText: 'MCP 连接' }).first();
    await mcpDetails.locator('summary').click();
    await expect(mcpDetails.getByText(clientName, { exact: true })).toBeVisible({
      timeout: 15_000,
    });
    await mcpDetails.getByRole('button', { name: '撤销', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '撤销 MCP 连接', exact: true });
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: '撤销', exact: true }).click();
    await expect(mcpDetails.getByText(clientName, { exact: true })).toHaveCount(0);
    await expect(mcpDetails.getByText('没有活跃的 MCP 连接。')).toBeVisible();

    const rejected = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${connection.accessToken}`,
      },
      body: '{}',
    });
    expect(rejected.status).toBe(401);
  });

  test('creates default read-only and opt-in read-write MCP dedicated tokens from Settings and revokes them immediately', async ({
    page,
  }) => {
    test.setTimeout(90_000);
    const stamp = Date.now();
    const readName = `E2E Hub read ${stamp}`;
    const writeName = `E2E Hub write ${stamp}`;
    const taskTitle = `E2E Hub token task ${stamp}`;

    await page.goto('/login');
    await page.getByLabel('用户名').fill(username);
    await page.getByLabel('密码').fill(password);
    await page.getByRole('button', { name: '登录' }).click();
    await expect(page.getByRole('button', { name: '搜索任务和备注' })).toBeVisible();

    await page.goto('/settings');
    const tokenDetails = page.locator('details', { hasText: 'MCP 专用令牌' }).first();
    await tokenDetails.locator('summary').click();
    await expect(tokenDetails.getByRole('heading', { name: 'MCP 专用令牌' })).toBeVisible({
      timeout: 15_000,
    });

    // The previous reveal remains visible until the new POST resolves. Bind
    // both the one-time field and the list entry to this specific issuance.
    const readIssuedToken = async (name: string, scope: string) => {
      const reveal = tokenDetails
        .locator('.settings-mcp-token-reveal')
        .filter({ hasText: `${name} · ${scope} ·` });
      await expect(reveal.getByText('令牌只显示这一次', { exact: true })).toBeVisible();
      const field = reveal.getByLabel('MCP 专用令牌（仅显示一次）');
      await expect(field).toBeVisible();
      const value = await field.inputValue();
      expect(/^tdm_[A-Za-z0-9_-]{43}$/.test(value), 'dedicated token format').toBe(true);
      const entry = tokenDetails.locator('.settings-device-row').filter({
        has: page.getByText(name, { exact: true }),
      });
      await expect(entry.getByText(name, { exact: true })).toBeVisible();
      await expect(entry.getByText(scope)).toBeVisible();
      return value;
    };

    await tokenDetails.getByLabel('令牌名称').fill(readName);
    await tokenDetails.getByRole('button', { name: '创建令牌', exact: true }).click();
    const readToken = await readIssuedToken(readName, '只读（tasks:read）');

    const readSearch = await mcpToolStatus(readToken, 'search_tasks', {});
    expect(readSearch.status).toBe(200);
    const readWrite = await mcpToolStatus(readToken, 'create_task', {
      title: 'Read-only token must not create this task',
    });
    expect(readWrite.status).toBe(403);
    expect(readWrite.text).toContain('insufficient_scope');

    await tokenDetails.getByLabel('令牌名称').fill(writeName);
    const writeSwitch = tokenDetails.getByRole('switch', { name: /允许写入/ });
    await expect(writeSwitch).toHaveAttribute('aria-checked', 'false');
    await writeSwitch.click();
    await expect(writeSwitch).toHaveAttribute('aria-checked', 'true');
    await tokenDetails.getByRole('button', { name: '创建令牌', exact: true }).click();
    const writeToken = await readIssuedToken(writeName, '读写（tasks:read + tasks:write）');
    // Keep the values out of assertion diagnostics even on a real reuse bug.
    expect(writeToken !== readToken, 'each creation must issue a distinct token').toBe(true);

    const created = await callTool(writeToken, 'create_task', {
      title: taskTitle,
      idempotencyKey: `e2e-hub-token-create-${stamp}`,
    });
    expect((created['task'] as { id: string }).id).toBeTruthy();

    await page.goto('/tree');
    await expect(
      page.getByRole('button', { name: `打开任务 ${taskTitle}`, exact: true }),
    ).toBeVisible({ timeout: 15_000 });

    await page.goto('/settings');
    const tokenDetailsAgain = page.locator('details', { hasText: 'MCP 专用令牌' }).first();
    await tokenDetailsAgain.locator('summary').click();
    await expect(tokenDetailsAgain.getByText(readName, { exact: true })).toBeVisible({
      timeout: 15_000,
    });
    const readRow = tokenDetailsAgain.locator('.settings-device-row', { hasText: readName });
    await readRow.getByRole('button', { name: '撤销', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '撤销 MCP 专用令牌', exact: true });
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: '撤销', exact: true }).click();
    await expect(tokenDetailsAgain.getByText(readName, { exact: true })).toHaveCount(0);
    expect((await mcpToolStatus(readToken, 'search_tasks', {})).status).toBe(401);

    const writeRow = tokenDetailsAgain.locator('.settings-device-row', { hasText: writeName });
    await writeRow.getByRole('button', { name: '撤销', exact: true }).click();
    const writeDialog = page.getByRole('dialog', { name: '撤销 MCP 专用令牌', exact: true });
    await expect(writeDialog).toBeVisible();
    await writeDialog.getByRole('button', { name: '撤销', exact: true }).click();
    await expect(tokenDetailsAgain.getByText(writeName, { exact: true })).toHaveCount(0);
    expect((await mcpToolStatus(writeToken, 'search_tasks', {})).status).toBe(401);
  });
});
