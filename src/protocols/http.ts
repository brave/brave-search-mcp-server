import { randomUUID, timingSafeEqual } from 'node:crypto';
import express, { type NextFunction, type Request, type Response } from 'express';
import config from '../config.js';
import createMcpServer from '../server.js';
import { isLoopbackHostname } from '../utils.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { ListToolsRequest, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { createDnsRebindingGuard } from './rebinding.js';

const isBearerAuthorized = (header: string | undefined, token: string): boolean => {
  if (!header?.startsWith('Bearer ')) {
    return false;
  }

  const provided = Buffer.from(header.slice('Bearer '.length));
  const expected = Buffer.from(token);
  if (provided.length !== expected.length) {
    return false;
  }

  return timingSafeEqual(provided, expected);
};

const requireHttpAuth = (req: Request, res: Response, next: NextFunction) => {
  const token = config.httpAuthToken;
  if (!token) {
    next();
    return;
  }

  if (isBearerAuthorized(req.headers.authorization, token)) {
    next();
    return;
  }

  res.status(401).json({
    jsonrpc: '2.0',
    error: { code: -32001, message: 'Unauthorized' },
    id: null,
  });
};

const yieldGenericServerError = (res: Response) => {
  res.status(500).json({
    id: null,
    jsonrpc: '2.0',
    error: { code: -32603, message: 'Internal server error' },
  });
};

// This timeout and sweep cadence follow the SDK example; MCP does not require either.
// https://github.com/modelcontextprotocol/typescript-sdk/blob/3b73021a0a2272c0c04c3917bcdb03398b3ec63f/src/examples/server/simpleStreamableHttp.ts#L692-L716
const SESSION_IDLE_MS = 30 * 60_000;
const SESSION_SWEEP_MS = 60_000;

const isListToolsRequest = (value: unknown): value is ListToolsRequest =>
  ListToolsRequestSchema.safeParse(value).success;

type Session = {
  transport: StreamableHTTPServerTransport;
  openResponses: number;
  lastActive: number;
};

// An open response can be a long-running tool call or a standalone GET SSE stream.
// ServerResponse 'close' covers both normal completion and a premature disconnect:
// https://nodejs.org/api/http.html#event-close-2
const trackResponse = (session: Session, response: Response) => {
  if (response.destroyed || response.writableFinished) return;
  session.openResponses++;
  response.once('close', () => {
    session.openResponses--;
    session.lastActive = Date.now();
  });
};

const createTransportManager = () => {
  const sessions = new Map<string, Session>();
  let sweepTimer: ReturnType<typeof setInterval> | undefined;

  const removeSession = (sessionId: string) => {
    sessions.delete(sessionId);
    if (sessions.size === 0 && sweepTimer !== undefined) {
      clearInterval(sweepTimer);
      sweepTimer = undefined;
    }
  };

  const expireIdleSessions = () => {
    const cutoff = Date.now() - SESSION_IDLE_MS;
    for (const [sessionId, session] of sessions) {
      if (session.openResponses === 0 && session.lastActive <= cutoff) {
        // A direct SDK close() does not call onsessionclosed, unlike DELETE.
        // Evict first so requests with the old ID can't reach a closing transport.
        // https://github.com/modelcontextprotocol/typescript-sdk/blob/3b73021a0a2272c0c04c3917bcdb03398b3ec63f/src/server/webStandardStreamableHttp.ts#L1076-L1094
        removeSession(sessionId);
        void session.transport.close().catch(console.error);
      }
    }
  };

  // The SDK retains these callbacks for the life of the transport. Create them
  // outside the request handler so they don't retain the initialize request or response.
  const createStatefulSession = (): Session => {
    const session: Session = {
      transport: new StreamableHTTPServerTransport({
        sessionIdGenerator: randomUUID,
        onsessioninitialized: (id) => {
          session.lastActive = Date.now();
          sessions.set(id, session);
          // The sweep must not keep an otherwise idle process alive.
          // https://nodejs.org/api/timers.html#timeoutunref
          sweepTimer ??= setInterval(expireIdleSessions, SESSION_SWEEP_MS).unref();
        },
        onsessionclosed: removeSession,
      }),
      openResponses: 0,
      lastActive: Date.now(),
    };
    return session;
  };

  return async (request: Request, response: Response) => {
    const sessionId = request.get('mcp-session-id');

    // AgentCore can forward a session ID even in stateless mode. Look up IDs
    // only in stateful mode, where this server issued them.
    // https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-mcp-protocol-contract.html
    if (sessionId && !config.stateless) {
      const session = sessions.get(sessionId);
      if (!session) return undefined;
      trackResponse(session, response);
      return session.transport;
    }

    // Keep stateless mode and legacy sessionless tools/list out of the registry.
    const sessionless = config.stateless || (!sessionId && isListToolsRequest(request.body));
    const session = sessionless ? undefined : createStatefulSession();
    const transport =
      session?.transport ?? new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    if (session) trackResponse(session, response);

    const mcpServer = createMcpServer();
    await mcpServer.connect(transport);
    return transport;
  };
};

const createApp = () => {
  const app = express();
  const getTransport = createTransportManager();

  app.use(
    '/mcp',
    createDnsRebindingGuard({
      allowedHosts: config.allowedHosts,
      allowedOrigins: config.allowedOrigins,
    })
  );

  app.use('/mcp', express.json());
  app.use('/mcp', requireHttpAuth);

  app.all('/mcp', async (req: Request, res: Response) => {
    try {
      const transport = await getTransport(req, res);
      if (!transport) {
        // MCP Streamable HTTP session management:
        // https://modelcontextprotocol.io/specification/2025-11-25/basic/transports#session-management
        // "The server MAY terminate the session at any time, after which it MUST
        // respond to requests containing that session ID with HTTP 404 Not Found."
        // "When a client receives HTTP 404 in response to a request containing an
        // MCP-Session-Id, it MUST start a new session by sending a new
        // InitializeRequest without a session ID attached."
        res.status(404).json({
          id: null,
          jsonrpc: '2.0',
          error: { code: -32001, message: 'Session not found' },
        });
        return;
      }

      await transport.handleRequest(req, res, req.body);
    } catch (error) {
      console.error(error);
      if (!res.headersSent) {
        yieldGenericServerError(res);
      }
    }
  });

  app.all('/ping', (req: Request, res: Response) => {
    res.status(200).json({ message: 'pong' });
  });

  return app;
};

const start = () => {
  if (!config.ready) {
    console.error('Invalid configuration');
    process.exit(1);
  }

  const app = createApp();
  const server = app.listen(config.port, config.host);

  server.on('listening', () => {
    console.log(`Server is running on http://${config.host}:${config.port}/mcp`);

    // /mcp has no auth today. Binding past loopback is an easy way to leak quota.
    if (!isLoopbackHostname(config.host)) {
      console.warn(
        `Warning: HTTP transport is bound to ${config.host} and /mcp is unauthenticated. Prefer 127.0.0.1 for local use, or put a reverse proxy with auth in front of this process.`
      );
    }
  });

  server.on('error', (error: NodeJS.ErrnoException) => {
    const detail =
      error.code === 'EADDRINUSE' ? `port ${config.port} is already in use` : error.message;
    console.error(`Unable to start HTTP server: ${detail}`);
    process.exit(1);
  });
};

export default { start, createApp };
