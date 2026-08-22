import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http, { type Server } from 'node:http';
import net, { type AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import config from '../config.js';
import { agentCoreRpc, initializeParams, readJsonRpc } from '../testUtils/agentCore.js';
import { expectedToolNames, stubFetch, toolNames } from '../testUtils/mcpTestHarness.js';
import { name as webSearchToolName } from '../tools/web/index.js';
import httpServer from './http.js';

// Raw HTTP client so we can set the Host header (fetch/undici forbids overriding it).
const rawRequest = (
  port: number,
  headers: Record<string, string>
): Promise<{ status: number; body: string }> =>
  new Promise((resolve, reject) => {
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} });
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: '/mcp',
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'content-length': Buffer.byteLength(body),
          ...headers,
        },
      },
      (res) => {
        let data = '';
        res.on('data', (chunk) => (data += chunk));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: data }));
      }
    );
    req.on('error', reject);
    req.write(body);
    req.end();
  });

const listen = async (): Promise<{ server: Server; port: number; baseUrl: string }> => {
  const server = httpServer.createApp().listen(0);
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const { port } = server.address() as AddressInfo;
  return { server, port, baseUrl: `http://127.0.0.1:${port}` };
};

// An SDK client holds a standalone SSE stream open, which `close()` alone
// would wait on forever.
const shutdown = (server: Server) =>
  new Promise<void>((resolve, reject) => {
    server.closeAllConnections();
    server.close((err) => (err ? reject(err) : resolve()));
  });

describe('http Origin validation', () => {
  let server: Server;
  let baseUrl: string;
  let port: number;
  const originalAllowedOrigins = [...config.allowedOrigins];

  const post = (origin: string | undefined) =>
    fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...(origin ? { origin } : {}),
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });

  before(async () => {
    config.allowedOrigins = ['https://allowed.example'];
    ({ server, port, baseUrl } = await listen());
  });

  after(async () => {
    config.allowedOrigins = originalAllowedOrigins;
    await shutdown(server);
  });

  it('rejects a disallowed browser Origin with 403 and a JSON-RPC error', async () => {
    const res = await post('https://evil.example');
    const body = await res.json();

    assert.equal(res.status, 403);
    assert.deepEqual(body, {
      jsonrpc: '2.0',
      error: { code: -32600, message: 'Forbidden: invalid Origin' },
      id: null,
    });
  });

  it('allows loopback Origins', async () => {
    const res = await post('http://localhost:3000');
    await res.text();

    assert.notEqual(res.status, 403);
  });

  it('allows explicitly allow-listed Origins', async () => {
    const res = await post('https://allowed.example');
    await res.text();

    assert.notEqual(res.status, 403);
  });

  it('matches allow-listed Origins case-insensitively', async () => {
    const res = await post('https://ALLOWED.example');
    await res.text();

    assert.notEqual(res.status, 403);
  });

  it('matches allow-listed Origins ignoring the default port', async () => {
    const res = await post('https://allowed.example:443');
    await res.text();

    assert.notEqual(res.status, 403);
  });

  it('allows requests without an Origin header', async () => {
    const res = await post(undefined);
    await res.text();

    assert.notEqual(res.status, 403);
  });

  it('rejects a present but empty Origin header', async () => {
    const res = await rawRequest(port, { origin: '' });

    assert.equal(res.status, 403);
  });
});

describe('http Host validation (disabled by default)', () => {
  let server: Server;
  let port: number;

  before(async () => {
    ({ server, port } = await listen());
  });

  after(() => shutdown(server));

  it('allows an arbitrary Host when allowedHosts is empty', async () => {
    const res = await rawRequest(port, { host: 'anything.example.com' });

    assert.notEqual(res.status, 403);
  });
});

describe('http Host validation (opt-in)', () => {
  let server: Server;
  let port: number;
  const originalAllowedHosts = [...config.allowedHosts];

  before(async () => {
    config.allowedHosts = ['allowed.example.com'];
    ({ server, port } = await listen());
  });

  after(async () => {
    config.allowedHosts = originalAllowedHosts;
    await shutdown(server);
  });

  it('rejects a disallowed Host with 403 and a JSON-RPC error', async () => {
    const res = await rawRequest(port, { host: 'evil.example.com' });

    assert.equal(res.status, 403);
    assert.deepEqual(JSON.parse(res.body), {
      jsonrpc: '2.0',
      error: { code: -32600, message: 'Forbidden: invalid Host' },
      id: null,
    });
  });

  it('allows loopback Hosts', async () => {
    const res = await rawRequest(port, { host: `127.0.0.1:${port}` });

    assert.notEqual(res.status, 403);
  });

  it('allows explicitly allow-listed Hosts', async () => {
    const res = await rawRequest(port, { host: 'allowed.example.com' });

    assert.notEqual(res.status, 403);
  });

  it('allows an allow-listed Host regardless of port', async () => {
    const res = await rawRequest(port, { host: 'allowed.example.com:9999' });

    assert.notEqual(res.status, 403);
  });

  it('matches allow-listed Hosts case-insensitively', async () => {
    const res = await rawRequest(port, { host: 'ALLOWED.EXAMPLE.COM' });

    assert.notEqual(res.status, 403);
  });

  it('rejects a malformed bracketed IPv6 Host that spoofs loopback', async () => {
    const res = await rawRequest(port, { host: '[::1]evil.example.com' });

    assert.equal(res.status, 403);
  });

  it('rejects an allow-listed Host with a malformed (non-numeric) port', async () => {
    const res = await rawRequest(port, { host: 'allowed.example.com:80evil' });

    assert.equal(res.status, 403);
  });
});

describe('http bearer auth (opt-in)', () => {
  let server: Server;
  let baseUrl: string;
  const originalToken = config.httpAuthToken;

  const post = (authorization?: string) =>
    fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...(authorization ? { authorization } : {}),
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });

  before(async () => {
    config.httpAuthToken = 'test-token';
    const app = httpServer.createApp();
    server = app.listen(0);
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const port = (server.address() as AddressInfo).port;
    baseUrl = `http://127.0.0.1:${port}`;
  });

  after(async () => {
    config.httpAuthToken = originalToken;
    await new Promise<void>((resolve, reject) =>
      server.close((err) => (err ? reject(err) : resolve()))
    );
  });

  it('rejects /mcp without a bearer token', async () => {
    const res = await post();
    const body = await res.json();

    assert.equal(res.status, 401);
    assert.deepEqual(body, {
      jsonrpc: '2.0',
      error: { code: -32001, message: 'Unauthorized' },
      id: null,
    });
  });

  it('rejects a bad bearer token', async () => {
    const res = await post('Bearer nope');
    assert.equal(res.status, 401);
  });

  it('allows /mcp with the configured bearer token', async () => {
    const res = await post('Bearer test-token');
    assert.notEqual(res.status, 401);
  });

  it('leaves /ping open', async () => {
    const res = await fetch(`${baseUrl}/ping`);
    assert.equal(res.status, 200);
  });
});

const webSearchResponse = {
  type: 'search',
  web: {
    results: [
      {
        url: 'https://search.brave.com/',
        title: 'Brave Search',
        description: 'A privacy-focused search engine.',
        extra_snippets: [],
      },
    ],
  },
};

const stubBraveApi = () =>
  stubFetch((url) => (url.pathname === '/res/v1/web/search' ? webSearchResponse : undefined));

describe('http stateless mode (Amazon Bedrock AgentCore contract)', () => {
  let server: Server;
  let baseUrl: string;
  let restoreFetch: () => void;
  const originalStateless = config.stateless;

  before(async () => {
    config.stateless = true;
    restoreFetch = stubBraveApi();
    ({ server, baseUrl } = await listen());
  });

  after(async () => {
    config.stateless = originalStateless;
    restoreFetch();
    await shutdown(server);
  });

  it('accepts initialize carrying a platform-generated session id', async () => {
    const { status, sessionId, body } = await agentCoreRpc(
      baseUrl,
      1,
      'initialize',
      initializeParams
    );

    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(body.result.serverInfo.name, 'brave-search-mcp-server');
    // The platform owns the session id; a stateless server must not mint one.
    assert.equal(sessionId, null);
  });

  it('serves tools/list with no prior initialize', async () => {
    const { status, body } = await agentCoreRpc(baseUrl, 2, 'tools/list');

    assert.equal(status, 200, JSON.stringify(body));
    assert.deepEqual(toolNames(body.result.tools), expectedToolNames);
  });

  it('serves tools/call with no prior initialize', async () => {
    const { status, body } = await agentCoreRpc(baseUrl, 3, 'tools/call', {
      name: webSearchToolName,
      arguments: { query: 'brave browser' },
    });

    assert.equal(status, 200, JSON.stringify(body));
    assert.equal(body.result.isError ?? false, false, JSON.stringify(body.result));
    assert.ok(body.result.content.length > 0);
  });

  it('answers GET /ping', async () => {
    const res = await fetch(`${baseUrl}/ping`);

    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { message: 'pong' });
  });
});

describe('http stateful sessions (default)', () => {
  let server: Server;
  let baseUrl: string;
  let restoreFetch: () => void;
  let client: Client;
  let transport: StreamableHTTPClientTransport;

  before(async () => {
    restoreFetch = stubBraveApi();
    ({ server, baseUrl } = await listen());
    transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`));
    client = new Client({ name: 'http-test-client', version: '0.0.0' });
    await client.connect(transport);
  });

  after(async () => {
    await client.close();
    restoreFetch();
    await shutdown(server);
  });

  it('issues a session id on initialize', () => {
    assert.ok(transport.sessionId);
  });

  it('serves tools/list within the session', async () => {
    const { tools: listedTools } = await client.listTools();

    assert.deepEqual(toolNames(listedTools), expectedToolNames);
  });

  it('serves tools/call within the session', async () => {
    const result = await client.callTool({
      name: webSearchToolName,
      arguments: { query: 'brave browser' },
    });

    assert.equal(result.isError ?? false, false, JSON.stringify(result.content));
    assert.ok(Array.isArray(result.content) && result.content.length > 0);
  });

  it('serves tools/list without a session id', async () => {
    const res = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });
    const body = await readJsonRpc(res);

    assert.equal(res.status, 200, JSON.stringify(body));
    assert.deepEqual(toolNames(body.result.tools), expectedToolNames);
  });

  it('evicts a stateful session after DELETE', async (t) => {
    const url = new URL(`${baseUrl}/mcp`);
    const sessionTransport = new StreamableHTTPClientTransport(url);
    const sessionClient = new Client({ name: 'session-lifecycle-test', version: '0.0.0' });
    t.after(() => sessionClient.close());
    await sessionClient.connect(sessionTransport);

    const { sessionId, protocolVersion } = sessionTransport;
    assert.ok(sessionId);
    assert.ok(protocolVersion);
    const { tools } = await sessionClient.listTools();
    assert.deepEqual(toolNames(tools), expectedToolNames);

    const headers = {
      accept: 'application/json, text/event-stream',
      'mcp-session-id': sessionId,
      'mcp-protocol-version': protocolVersion,
    };
    const terminated = await fetch(url, { method: 'DELETE', headers });
    assert.equal(terminated.status, 200, await terminated.text());

    // A closed SDK transport also returns 404:
    // https://github.com/modelcontextprotocol/typescript-sdk/blob/3b73021a0a2272c0c04c3917bcdb03398b3ec63f/src/server/webStandardStreamableHttp.ts#L381-L384
    // Check dispatch as well as status to distinguish eviction from merely
    // closing a transport that the app still holds.
    const handleRequest = t.mock.method(StreamableHTTPServerTransport.prototype, 'handleRequest');
    const stale = await fetch(url, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    });

    assert.equal(stale.status, 404, await stale.text());
    const staleDispatches = handleRequest.mock.calls.filter(
      ({ arguments: [req] }) => req.method === 'POST' && req.headers['mcp-session-id'] === sessionId
    );
    assert.equal(
      staleDispatches.length,
      0,
      'terminated sessions should not reach an SDK transport'
    );
  });
});

const IDLE_MS = 30 * 60_000;
const SWEEP_MS = 60_000;

// Wait for server-side 'close' before advancing the idle clock; consuming the
// response on the client is not how the server records the end of activity.
const nextResponseClosed = (server: Server) =>
  new Promise<void>((resolve) => {
    server.once('request', (_req, res) => res.once('close', resolve));
  });

const initializeStatefulSession = async (server: Server, baseUrl: string) => {
  // Use a raw initialize POST: after initialized, the SDK client tries to open
  // a standalone GET SSE stream that would keep the session active.
  // https://github.com/modelcontextprotocol/typescript-sdk/blob/3b73021a0a2272c0c04c3917bcdb03398b3ec63f/src/client/streamableHttp.ts#L600-L608
  const responseClosed = nextResponseClosed(server);
  const res = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: initializeParams }),
  });
  const sessionId = res.headers.get('mcp-session-id');
  const body = await readJsonRpc(res);
  await responseClosed;
  assert.equal(res.status, 200, JSON.stringify(body));
  assert.ok(sessionId);
  const protocolVersion: unknown = body.result.protocolVersion;
  assert.ok(typeof protocolVersion === 'string');
  return {
    'mcp-session-id': sessionId,
    'mcp-protocol-version': protocolVersion,
  };
};

it('closes and evicts an abandoned stateful session after 30 minutes idle', async (t) => {
  // Advance the clock and sweep interval without mocking HTTP I/O timeouts.
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.now() });

  const { server, port, baseUrl } = await listen();
  t.after(() => shutdown(server));
  const close = t.mock.method(StreamableHTTPServerTransport.prototype, 'close');
  const headers = await initializeStatefulSession(server, baseUrl);
  const sessionId = headers['mcp-session-id'];
  const closed = () =>
    close.mock.calls.some(
      ({ this: transport }) =>
        transport instanceof StreamableHTTPServerTransport && transport.sessionId === sessionId
    );

  t.mock.timers.tick(IDLE_MS - 1);
  assert.equal(closed(), false, 'the session should not close before 30 minutes');

  // Allow one full sweep past the idle threshold, as in the pinned SDK example:
  // https://github.com/modelcontextprotocol/typescript-sdk/blob/3b73021a0a2272c0c04c3917bcdb03398b3ec63f/src/examples/server/simpleStreamableHttp.ts#L692-L716
  t.mock.timers.tick(SWEEP_MS + 1);
  const closedWithoutRequest = closed();

  // A stale request must not reach the SDK. It can return 404 from a closed
  // transport too, so checking the status alone would not prove eviction.
  const handleRequest = t.mock.method(StreamableHTTPServerTransport.prototype, 'handleRequest');
  const stale = await rawRequest(port, headers);
  assert.equal(stale.status, 404, 'an abandoned session ID should expire without DELETE');
  assert.equal(closedWithoutRequest, true, 'the transport should close without another request');
  assert.equal(handleRequest.mock.callCount(), 0, 'an expired session should not reach the SDK');
});

it('keeps stateful sessions active while a GET stream or tool response is open', async (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setInterval'], now: Date.now() });

  const { server, port, baseUrl } = await listen();
  const upstream = new TransformStream<Uint8Array>();
  const writer = upstream.writable.getWriter();
  const restoreFetch = stubFetch((url) =>
    url.pathname === '/res/v1/web/search' ? new Response(upstream.readable) : undefined
  );
  t.after(async () => {
    restoreFetch();
    await writer.abort().catch(() => {});
    await shutdown(server);
  });
  const close = t.mock.method(StreamableHTTPServerTransport.prototype, 'close');
  const headers = await initializeStatefulSession(server, baseUrl);
  const url = `${baseUrl}/mcp`;

  const streamClosed = nextResponseClosed(server);
  const stream = await fetch(url, { headers: { ...headers, accept: 'text/event-stream' } });
  assert.equal(stream.status, 200);
  assert.equal(stream.headers.get('content-type'), 'text/event-stream');

  t.mock.timers.tick(IDLE_MS + SWEEP_MS);
  assert.equal((await rawRequest(port, headers)).status, 200, 'the GET stream keeps it active');

  // Hold the upstream body open, then disconnect the GET stream so only the
  // in-flight tool response can keep the session alive.
  const callClosed = nextResponseClosed(server);
  const call = await fetch(url, {
    method: 'POST',
    headers: {
      ...headers,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: webSearchToolName, arguments: { query: 'brave browser' } },
    }),
  });
  assert.equal(call.status, 200);
  await stream.body?.cancel();
  await streamClosed;

  t.mock.timers.tick(IDLE_MS + SWEEP_MS);
  assert.equal(close.mock.callCount(), 0, 'the pending tool call keeps the session active');

  await writer.write(new TextEncoder().encode(JSON.stringify(webSearchResponse)));
  await writer.close();
  const result = await readJsonRpc(call);
  assert.equal(result.result.isError ?? false, false, JSON.stringify(result));
  await callClosed;

  t.mock.timers.tick(IDLE_MS - 1);
  assert.equal(close.mock.callCount(), 0, 'the idle window starts when the last response closes');
  t.mock.timers.tick(SWEEP_MS + 1);
  assert.equal((await rawRequest(port, headers)).status, 404, 'the session expires once idle');
});

const entrypoint = fileURLToPath(new URL('../index.ts', import.meta.url));

const STARTUP_HOST = '127.0.0.1';
const EXIT_TIMEOUT_MS = 15_000;

// `start()` exits the process on a bind failure, so drive it from a child.
// The host is pinned to match the blocker, since BRAVE_MCP_HOST would otherwise
// send the child to a different interface and let it bind.
const startServer = (port: number): Promise<{ code: number | null; out: string; err: string }> => {
  const child = spawn(
    process.execPath,
    [
      '--import',
      'tsx',
      entrypoint,
      '--transport',
      'http',
      '--host',
      STARTUP_HOST,
      '--port',
      String(port),
    ],
    { env: { ...process.env, BRAVE_API_KEY: 'test-key' } }
  );

  let out = '';
  let err = '';
  child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString()));
  child.stderr.on('data', (chunk: Buffer) => (err += chunk.toString()));

  return new Promise((resolve, reject) => {
    // A child that never exits is the regression under test; fail rather than hang.
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`Server did not exit within ${EXIT_TIMEOUT_MS}ms.\n${out}\n${err}`));
    }, EXIT_TIMEOUT_MS);

    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });

    child.on('exit', (code) => {
      clearTimeout(timer);
      resolve({ code, out, err });
    });
  });
};

describe('HTTP transport startup', () => {
  let blocker: net.Server;
  let takenPort: number;

  before(async () => {
    blocker = net.createServer();
    await new Promise<void>((resolve) => blocker.listen(0, STARTUP_HOST, () => resolve()));
    takenPort = (blocker.address() as AddressInfo).port;
  });

  after(() => new Promise<void>((resolve) => blocker.close(() => resolve())));

  it('exits with an error when the port is already in use', async () => {
    const { code, out, err } = await startServer(takenPort);

    assert.equal(code, 1, err);
    assert.match(err, /already in use/);
    assert.doesNotMatch(out, /Server is running/);
  });
});
