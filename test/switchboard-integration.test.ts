import assert from 'node:assert/strict';
import { readFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';

const core = process.env.SWITCHBOARD_CORE_CHECKOUT;
const expectWait = process.env.SWITCHBOARD_EXPECT_REPAIRS_WAIT !== '0';

test('Home Assistant repair waits through Switchboard HTTP and WebSocket', { skip: !core, timeout: 15_000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'switchboard-ha-tasks-'));
  const load = (file: string) => import(pathToFileURL(path.resolve(core!, file)).href);
  process.env.SWITCHBOARD_DATA_DIR = dir;
  process.env.SWITCHBOARD_WATCH_PLUGINS = 'false';
  process.env.SWITCHBOARD_MCP_TASKS = '1';
  const [{ Hono }, { getRequestListener }, { WebSocketServer }, database, { initKey }, { plugins },
    { createUser, createToken }, { startConnect }, { mcp }, { stopWebSockets }, { stopWebSocketSubscriptions }] = await Promise.all([
    load('node_modules/hono/dist/index.js'), load('node_modules/@hono/node-server/dist/index.mjs'),
    load('node_modules/ws/wrapper.mjs'), load('server/db.ts'), load('server/crypto.ts'),
    load('server/plugins/manager.ts'), load('server/users.ts'), load('server/connections.ts'),
    load('server/mcp.ts'), load('server/websocket-transport.ts'), load('server/websocket.ts'),
  ]);
  const tasks = existsSync(path.resolve(core!, 'server/mcp-tasks.ts')) ? await load('server/mcp-tasks.ts') : undefined;
  const eventType = 'repairs_issue_registry_updated';
  type Socket = { send(frame: string): void; on(event: string, callback: (raw: unknown) => void): void; terminate(): void };
  const subscriptions: { socket: Socket; id: number; ready: boolean }[] = [];
  const unsubscribed: { socket: Socket; id: number }[] = [];
  const upstream = createServer((req, res) => {
    assert.equal(req.url, '/api/config');
    assert.equal(req.headers.authorization, 'Bearer fixture-token');
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ location_name: 'Fixture' }));
  });
  const wss = new WebSocketServer({ server: upstream, path: '/api/websocket' });
  wss.on('connection', (socket: Socket) => {
    socket.send(JSON.stringify({ type: 'auth_required' }));
    socket.on('message', raw => {
      const msg = JSON.parse(String(raw));
      if (msg.type === 'auth') {
        assert.equal(msg.access_token, 'fixture-token');
        socket.send(JSON.stringify({ type: 'auth_ok' }));
      } else if (msg.type === 'subscribe_events') {
        assert.equal(msg.event_type, eventType);
        subscriptions.push({ socket, id: msg.id, ready: false });
      } else if (msg.type === 'unsubscribe_events') {
        unsubscribed.push({ socket, id: msg.subscription });
        socket.send(JSON.stringify({ type: 'result', id: msg.id, success: true }));
      }
    });
  });
  const ack = (entry: typeof subscriptions[number]) => {
    entry.ready = true;
    entry.socket.send(JSON.stringify({ type: 'result', id: entry.id, success: true }));
  };
  const emit = (entry: typeof subscriptions[number]) => {
    assert.equal(entry.ready, true);
    entry.socket.send(JSON.stringify({ id: entry.id, type: 'event', event: { event_type: eventType, data: { action: 'create' } } }));
  };
  const app = new Hono();
  app.route('/mcp', mcp);
  const edge = createServer(getRequestListener(app.fetch));
  const listen = async (server: ReturnType<typeof createServer>) => {
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  };
  async function until<T>(check: () => T | undefined | Promise<T | undefined>): Promise<T> {
    for (let attempt = 0; attempt < 150; attempt++) {
      const value = await check();
      if (value !== undefined) return value;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    throw new Error('Timed out waiting for fixture state');
  }

  try {
    mkdirSync(path.join(dir, 'plugins'));
    const plugin = process.env.SWITCHBOARD_HA_PLUGIN_DIR ?? new URL('../plugins/home-assistant', import.meta.url);
    cpSync(plugin, path.join(dir, 'plugins/home-assistant'), { recursive: true });
    initKey();
    database.initDb();
    tasks?.startMcpTasks();
    const { isolatedPackage, saveDecision, approve } = await load('server/plugins/sandbox/approval.ts');
    const folder = path.join(dir, 'plugins/home-assistant');
    const manifest = JSON.parse(readFileSync(path.join(folder, 'plugin.json'), 'utf8'));
    saveDecision(manifest.id, approve(isolatedPackage(folder, manifest), 'fixture', ['local'], []));
    await plugins.start();
    const method = plugins.service(manifest.id)?.authMethods.find((m: {name:string}) => m.name === 'Long-lived access token · local');
    assert.ok(method, plugins.get(manifest.id).error);
    const user = createUser('fixture', 'admin');
    const connected = await startConnect(user, {
      service: 'home-assistant', method: method.id, config: { url: await listen(upstream), token: 'fixture-token' },
    });
    assert.equal(connected.status, 'connected');
    const connection = connected.connection.id;
    const { secret } = createToken(user.id, 'integration', [connection]);
    const endpoint = (await listen(edge)) + '/mcp';
    const version = '2026-07-28';
    async function rpc(method: string, params: Record<string, unknown>, capable = true) {
      const headers = new Headers({
        authorization: `Bearer ${secret}`, 'content-type': 'application/json',
        'Mcp-Protocol-Version': version, 'Mcp-Method': method,
      });
      const name = params.name ?? params.taskId;
      if (typeof name === 'string') headers.set('Mcp-Name', name);
      const response = await fetch(endpoint, { method: 'POST', headers, body: JSON.stringify({
        jsonrpc: '2.0', id: 1, method, params: { ...params, _meta: {
          'io.modelcontextprotocol/protocolVersion': version,
          ...(capable ? { 'io.modelcontextprotocol/clientCapabilities': { extensions: { 'io.modelcontextprotocol/tasks': {} } } } : {}),
        } },
      }) });
      const body = await response.json() as any;
      assert.equal(body.error, undefined, JSON.stringify(body));
      return body.result;
    }
    const tool = (name: string, args: Record<string, unknown>, capable = true) =>
      rpc('tools/call', { name, arguments: { connection, ...args } }, capable);
    const operations = await tool('search_websocket_operations', { query: 'repair' });
    assert.equal(operations.structuredContent.operations.some((op: { id: string }) => op.id === 'repairs/wait_for_change'), expectWait);
    if (!expectWait) return;

    const subscription = tool('subscribe_websocket', { operationId: 'repairs/subscribe' });
    const ordinary = await until(() => subscriptions[0]);
    ack(ordinary);
    const { id: subscriptionId } = (await subscription).structuredContent;

    const wait = (capable = true) => tool('call_websocket_operation', { operationId: 'repairs/wait_for_change' }, capable);
    const created = await wait();
    assert.equal(created.resultType, 'task');
    const task = { taskId: created.taskId };
    assert.equal((await rpc('tasks/get', task)).status, 'working');
    const dedicated = await until(() => subscriptions[1]);
    assert.notEqual(dedicated.socket, ordinary.socket);
    ack(dedicated);
    emit(dedicated);
    const terminal = await until(async () => {
      const result = await rpc('tasks/get', task);
      return result.status === 'working' ? undefined : result;
    });
    assert.equal(terminal.status, 'completed');
    assert.deepEqual(terminal.result.structuredContent.result, { changed: true });
    assert.deepEqual(await rpc('tasks/get', task), terminal);
    assert.ok(unsubscribed.some(entry => entry.socket === dedicated.socket && entry.id === dedicated.id));

    const cancelled = { taskId: (await wait()).taskId };
    const pending = await until(() => subscriptions[2]);
    assert.deepEqual(await rpc('tasks/cancel', cancelled), { resultType: 'complete' });
    await until(async () => (await rpc('tasks/get', cancelled)).status === 'cancelled' ? true : undefined);
    assert.ok(unsubscribed.some(entry => entry.socket === pending.socket && entry.id === pending.id));

    const synchronous = wait(false);
    const syncSocket = await until(() => subscriptions[3]);
    assert.notEqual(syncSocket.socket, ordinary.socket);
    ack(syncSocket);
    emit(syncSocket);
    const syncResult = await synchronous;
    assert.equal(syncResult.resultType, 'complete');
    assert.deepEqual(syncResult.structuredContent.result, { changed: true });

    emit(ordinary);
    const page = await tool('read_websocket_events', { subscriptionId, waitMs: 1000 });
    assert.equal(page.structuredContent.events[0].value.event_type, eventType);
    await tool('unsubscribe_websocket', { subscriptionId });
  } finally {
    tasks?.stopMcpTasks();
    stopWebSocketSubscriptions();
    stopWebSockets();
    for (const socket of wss.clients) socket.terminate();
    wss.close();
    edge.close();
    upstream.close();
    await plugins.stop();
    database.db?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
