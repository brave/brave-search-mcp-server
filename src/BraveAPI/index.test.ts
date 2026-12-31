import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import API from './index.js';
import { ResponseSizeLimitError } from './request.js';
import { execute as executeWebSearch } from '../tools/web/index.js';

function createTrackedStream(
  chunks: Uint8Array[],
  onState?: { onPull?: (index: number) => void; onCancel?: () => void }
): ReadableStream<Uint8Array> {
  let index = 0;
  return new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (index >= chunks.length) {
          controller.close();
          return;
        }
        onState?.onPull?.(index);
        controller.enqueue(chunks[index++]);
      },
      cancel() {
        onState?.onCancel?.();
      },
    },
    { highWaterMark: 0 }
  );
}

describe('issueRequest', () => {
  let server: Server;
  let port: number;
  let originalFetch: typeof fetch;
  const receivedSignals: Array<AbortSignal | null | undefined> = [];

  before(async () => {
    server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const scenario = url.searchParams.get('q');

      if (scenario === 'ok') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ type: 'search', web: { results: [] } }));
        return;
      }

      if (scenario === 'hang-headers') {
        // Never send headers until the client aborts and closes the socket.
        return;
      }

      if (scenario === 'stall-body') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.write('{"type":"search"');
        // Never finish the body.
        return;
      }

      if (scenario === 'stall-error-body') {
        res.writeHead(502, 'Bad Gateway', { 'content-type': 'text/plain' });
        res.write('upstream error: ');
        // Never finish the error body.
        return;
      }

      if (scenario === 'oversized-ok-cl') {
        const payload = JSON.stringify({ type: 'search', data: 'a'.repeat(4096) });
        res.writeHead(200, {
          'content-type': 'application/json',
          'content-length': String(Buffer.byteLength(payload)),
        });
        res.end(payload);
        return;
      }

      if (scenario === 'oversized-ok-chunked') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.write('{"data":"');
        for (let i = 0; i < 64; i++) {
          res.write('x'.repeat(256));
        }
        res.end('"}');
        return;
      }

      if (scenario === 'oversized-error-chunked') {
        res.writeHead(502, 'Bad Gateway', { 'content-type': 'text/plain' });
        for (let i = 0; i < 64; i++) {
          res.write('e'.repeat(256));
        }
        res.end();
        return;
      }

      if (scenario === 'utf8-chunked') {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        const bytes = Buffer.from(JSON.stringify({ type: 'search', title: '🦁日本語🚀' }), 'utf8');
        // Send one byte at a time to split every multi-byte UTF-8 sequence across chunks.
        let offset = 0;
        const writeNext = () => {
          if (offset >= bytes.length) {
            res.end();
            return;
          }
          res.write(bytes.subarray(offset, offset + 1));
          offset += 1;
          setImmediate(writeNext);
        };
        writeNext();
        return;
      }

      res.writeHead(404, 'Not Found');
      res.end('unknown scenario');
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;

    originalFetch = globalThis.fetch;
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      receivedSignals.push(init?.signal);
      const target = new URL(input instanceof Request ? input.url : input.toString());
      return originalFetch(`http://127.0.0.1:${port}${target.pathname}${target.search}`, init);
    }) as typeof fetch;
  });

  after(async () => {
    globalThis.fetch = originalFetch;
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  it('passes an AbortSignal to fetch by default', async () => {
    const body = await API.issueRequest('web', { query: 'ok' });

    assert.equal(body.type, 'search');
    assert.ok(
      receivedSignals.at(-1) instanceof AbortSignal,
      'expected fetch to receive an AbortSignal'
    );
  });

  it('times out when response headers hang past timeoutMs', async () => {
    await assert.rejects(
      API.issueRequest('web', { query: 'hang-headers' }, {}, { timeoutMs: 120 }),
      /timed out after 120ms/i
    );
  });

  it('times out when response body stalls past timeoutMs', async () => {
    await assert.rejects(
      API.issueRequest('web', { query: 'stall-body' }, {}, { timeoutMs: 120 }),
      /timed out after 120ms/i
    );
  });

  it('times out when a non-2xx error response body stalls past timeoutMs', async () => {
    await assert.rejects(
      API.issueRequest('web', { query: 'stall-error-body' }, {}, { timeoutMs: 120 }),
      /timed out after 120ms/i
    );
  });

  it('aborts when caller signal cancels mid-request', async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 100);

    try {
      await assert.rejects(
        API.issueRequest(
          'web',
          { query: 'stall-body' },
          {},
          { timeoutMs: 5_000, signal: controller.signal }
        ),
        /Brave API request was cancelled/
      );
    } finally {
      clearTimeout(timer);
    }
  });

  it('cancels immediately when caller signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();

    await assert.rejects(
      API.issueRequest('web', { query: 'ok' }, {}, { signal: controller.signal }),
      /Brave API request was cancelled/
    );
  });

  it('fast-rejects oversized 200 OK responses via Content-Length without reading chunks', async () => {
    let pulls = 0;
    let canceled = false;
    const prevFetch = globalThis.fetch;

    globalThis.fetch = (async () => {
      const stream = createTrackedStream(
        [new Uint8Array(1024).fill(97), new Uint8Array(1024).fill(97)],
        {
          onPull: () => {
            pulls += 1;
          },
          onCancel: () => {
            canceled = true;
          },
        }
      );
      return new Response(stream, {
        status: 200,
        headers: { 'content-type': 'application/json', 'content-length': '2048' },
      });
    }) as typeof fetch;

    try {
      await assert.rejects(
        API.issueRequest('web', { query: 'ok' }, {}, { maxResponseBytes: 512 }),
        (error: unknown) => error instanceof ResponseSizeLimitError && error.maxBytes === 512
      );
      assert.equal(pulls, 0, 'expected Content-Length pre-check to reject before pulling chunks');
      assert.equal(canceled, true, 'expected underlying ReadableStream to be canceled');
    } finally {
      globalThis.fetch = prevFetch;
    }
  });

  it('rejects oversized 200 OK streamed responses when Content-Length is absent or lied about and cancels stream', async () => {
    let pulls = 0;
    let canceled = false;
    const prevFetch = globalThis.fetch;

    globalThis.fetch = (async () => {
      const chunks = Array.from({ length: 20 }, () => new Uint8Array(256).fill(97));
      const stream = createTrackedStream(chunks, {
        onPull: () => {
          pulls += 1;
        },
        onCancel: () => {
          canceled = true;
        },
      });
      // Lies about Content-Length (claims 10 bytes while streaming 5120 bytes).
      return new Response(stream, {
        status: 200,
        headers: { 'content-type': 'application/json', 'content-length': '10' },
      });
    }) as typeof fetch;

    try {
      await assert.rejects(
        API.issueRequest('web', { query: 'ok' }, {}, { maxResponseBytes: 512 }),
        (error: unknown) => error instanceof ResponseSizeLimitError && error.maxBytes === 512
      );
      assert.ok(pulls <= 3, `expected streaming limit to stop early, got ${pulls} pulls`);
      assert.equal(canceled, true, 'expected underlying ReadableStream to be canceled');
    } finally {
      globalThis.fetch = prevFetch;
    }
  });

  it('rejects oversized 200 OK chunked responses over HTTP', async () => {
    await assert.rejects(
      API.issueRequest('web', { query: 'oversized-ok-chunked' }, {}, { maxResponseBytes: 1024 }),
      (error: unknown) => error instanceof ResponseSizeLimitError && error.maxBytes === 1024
    );
  });

  it('bounds oversized non-2xx error responses and cancels the stream cleanly', async () => {
    let pulls = 0;
    let canceled = false;
    const prevFetch = globalThis.fetch;

    globalThis.fetch = (async () => {
      const chunks = Array.from({ length: 20 }, () => new Uint8Array(256).fill(101));
      const stream = createTrackedStream(chunks, {
        onPull: () => {
          pulls += 1;
        },
        onCancel: () => {
          canceled = true;
        },
      });
      return new Response(stream, {
        status: 502,
        statusText: 'Bad Gateway',
        headers: { 'content-type': 'text/plain' },
      });
    }) as typeof fetch;

    try {
      await assert.rejects(
        API.issueRequest('web', { query: 'ok' }, {}, { maxResponseBytes: 512 }),
        /502 Bad Gateway[\s\S]*exceeded limit of 512 bytes/i
      );
      assert.ok(pulls <= 3, `expected error body read to stop early, got ${pulls} pulls`);
      assert.equal(canceled, true, 'expected error response ReadableStream to be canceled');
    } finally {
      globalThis.fetch = prevFetch;
    }
  });

  it('bounds oversized non-2xx error responses over HTTP', async () => {
    await assert.rejects(
      API.issueRequest('web', { query: 'oversized-error-chunked' }, {}, { maxResponseBytes: 1024 }),
      /502 Bad Gateway[\s\S]*exceeded limit of 1024 bytes/i
    );
  });

  it('decodes multi-byte UTF-8 JSON split across byte chunks without corruption', async () => {
    const body = (await API.issueRequest('web', { query: 'utf8-chunked' })) as unknown as {
      type: string;
      title: string;
    };

    assert.equal(body.type, 'search');
    assert.equal(body.title, '🦁日本語🚀');
  });

  it('clears request timeout timers on both success and failure so no timers dangle', async () => {
    const requestTimers = new Set<ReturnType<typeof setTimeout>>();
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;

    globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
      const handle = origSetTimeout(...args);
      if (args[1] === 60_000) requestTimers.add(handle);
      return handle;
    }) as typeof setTimeout;

    globalThis.clearTimeout = ((handle?: ReturnType<typeof setTimeout>) => {
      if (handle !== undefined) requestTimers.delete(handle);
      return origClearTimeout(handle);
    }) as typeof clearTimeout;

    try {
      await API.issueRequest('web', { query: 'ok' }, {}, { timeoutMs: 60_000 });
      assert.equal(requestTimers.size, 0, 'expected timeout handle cleared on success');

      await assert.rejects(
        API.issueRequest('web', { query: 'unknown' }, {}, { timeoutMs: 60_000 }),
        /404 Not Found/
      );
      assert.equal(requestTimers.size, 0, 'expected timeout handle cleared on error');
    } finally {
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
    }
  });

  it('validates timeoutMs and maxResponseBytes options', async () => {
    await assert.rejects(
      API.issueRequest('web', { query: 'ok' }, {}, { timeoutMs: 0 }),
      RangeError
    );
    await assert.rejects(
      API.issueRequest('web', { query: 'ok' }, {}, { maxResponseBytes: -1 }),
      RangeError
    );
  });

  it('forwards MCP tool extra.signal cancellation into issueRequest', async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 100);

    try {
      await assert.rejects(
        executeWebSearch({ query: 'stall-body' } as Parameters<typeof executeWebSearch>[0], {
          signal: controller.signal,
        }),
        /Brave API request was cancelled/
      );
    } finally {
      clearTimeout(timer);
    }
  });
});
