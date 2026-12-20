// The simulator runs against the real TaskDock HTTP routes. Never launch main.ts here.
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, unlinkSync, writeFileSync } from 'node:fs';
import { createCacheFromEnv } from '../../apps/api/src/cache.js';
import { buildServer } from '../../apps/api/src/server.js';
import { MemoryStore } from '../../apps/api/src/store.js';

const secret = () => randomBytes(48).toString('base64url');

async function start(): Promise<void> {
  const [, , fixture, marker] = process.argv;
  if (!fixture || !marker || existsSync(fixture) || existsSync(marker)) {
    throw new Error('Expected fresh paths for a test fixture and completion marker');
  }

  const username = randomUUID();
  const password = secret();
  const { app, config } = await buildServer({
    store: new MemoryStore(),
    cache: await createCacheFromEnv({}),
    config: {
      nodeEnv: 'test',
      appOrigin: 'http://127.0.0.1',
      appVersion: '2.1.0',
      databaseUrl: undefined,
      devMemoryStore: true,
      bootstrapToken: secret(),
      accessTokenSecret: secret(),
      refreshTokenPepper: secret(),
      trustProxy: false,
      logLevel: 'silent',
      mcpEnabled: false,
      webRoot: '',
    },
  });

  // A cold simulator can pause longer than the hub's five-second keep-alive
  // between challenge and login. Avoid reusing a closing socket for a POST.
  app.addHook('onSend', async (request, reply, payload) => {
    if (!request.headers.upgrade) reply.header('connection', 'close');
    return payload;
  });

  // Require one iOS client to complete the native exchange and prove revocation.
  // Successful xcodebuild exit alone doesn't rule out a skipped fixture test.
  const progress = new Map<string, number>();
  app.addHook('onResponse', async (request, reply) => {
    const id = request.headers['x-client-id'];
    if (request.headers['x-client-platform'] !== 'ios' || !id || typeof id !== 'string') return;
    const route = request.url.split('?')[0];
    const status = reply.statusCode;
    const step = progress.get(id) ?? 0;
    if (step === 0 && route === '/api/v1/auth/native/challenge' && status === 201) {
      progress.set(id, 1);
    } else if (step === 1 && route === '/api/v1/auth/login' && status === 200) {
      progress.set(id, 2);
    } else if (
      step === 2 &&
      (route === '/api/v2/status' || route === '/api/v2/sync/capabilities') &&
      status === 200
    ) {
      progress.set(id, 3);
    } else if (step === 3 && route === '/api/v1/auth/logout' && status === 200) {
      progress.set(id, 4);
    } else if (step === 4 && route === '/api/v1/auth/refresh' && status === 401) {
      if (!existsSync(marker)) writeFileSync(marker, 'passed\n', { flag: 'wx', mode: 0o600 });
    }
  });

  const bootstrap = await app.inject({
    method: 'POST',
    url: '/api/v1/bootstrap',
    payload: { token: config.bootstrapToken, username, password },
  });
  if (bootstrap.statusCode !== 201) throw new Error('Unable to initialize the in-memory hub');

  const url = await app.listen({ host: '127.0.0.1', port: 0 });
  writeFileSync(fixture, JSON.stringify({ url, username, password }), { flag: 'wx', mode: 0o600 });
  process.once('exit', () => {
    if (existsSync(fixture)) unlinkSync(fixture);
  });
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => {
      void app.close().then(() => process.exit(0));
    });
  }
}

start().catch(() => {
  console.error('iOS loopback hub could not start. Check the build and fixture paths.');
  process.exit(1);
});
