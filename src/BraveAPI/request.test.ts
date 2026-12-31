import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  ResponseSizeLimitError,
  buildErrorMessage,
  createRequestSignal,
  readResponseTextWithLimit,
} from './request.js';

function errorResponse(body: string, status = 400, statusText = 'Bad Request'): Response {
  return new Response(body, { status, statusText });
}

function trackedStream(
  chunks: Uint8Array[],
  hooks?: { onPull?: (index: number) => void; onCancel?: () => void }
): ReadableStream<Uint8Array> {
  let index = 0;
  return new ReadableStream<Uint8Array>(
    {
      pull(controller) {
        if (index >= chunks.length) {
          controller.close();
          return;
        }
        hooks?.onPull?.(index);
        controller.enqueue(chunks[index++]);
      },
      cancel() {
        hooks?.onCancel?.();
      },
    },
    { highWaterMark: 0 }
  );
}

describe('buildErrorMessage', () => {
  it('formats JSON error bodies', async () => {
    const message = await buildErrorMessage(
      errorResponse(JSON.stringify({ error: 'invalid_request', message: 'Bad input' }))
    );

    assert.match(message, /^400 Bad Request\n/);
    assert.match(message, /"error": "invalid_request"/);
    assert.match(message, /"message": "Bad input"/);
  });

  it('includes plain-text error bodies when JSON parsing fails', async () => {
    const message = await buildErrorMessage(errorResponse('upstream service unavailable'));

    assert.equal(message, '400 Bad Request\nupstream service unavailable');
  });

  it('includes malformed JSON as raw text without attempting a second body read', async () => {
    const message = await buildErrorMessage(errorResponse('{"error": "truncated'));

    assert.equal(message, '400 Bad Request\n{"error": "truncated');
  });

  it('returns only the status line when the body is empty', async () => {
    const message = await buildErrorMessage(errorResponse('', 502, 'Bad Gateway'));

    assert.equal(message, '502 Bad Gateway');
  });

  it('omits oversized error bodies via Content-Length pre-check without reading chunks', async () => {
    let pulls = 0;
    let canceled = false;
    const stream = trackedStream([new Uint8Array(1024).fill(65)], {
      onPull: () => {
        pulls += 1;
      },
      onCancel: () => {
        canceled = true;
      },
    });
    const response = new Response(stream, {
      status: 502,
      statusText: 'Bad Gateway',
      headers: { 'content-length': '200000' },
    });

    const message = await buildErrorMessage(response);

    assert.match(message, /^502 Bad Gateway\n/);
    assert.match(message, /exceeded limit of 65536 bytes/);
    assert.equal(pulls, 0);
    assert.equal(canceled, true);
  });

  it('omits oversized streamed error bodies without buffering past the limit', async () => {
    let pulls = 0;
    let canceled = false;
    const chunks = Array.from({ length: 200 }, () => new Uint8Array(4096).fill(65));
    const stream = trackedStream(chunks, {
      onPull: () => {
        pulls += 1;
      },
      onCancel: () => {
        canceled = true;
      },
    });
    const response = new Response(stream, {
      status: 500,
      statusText: 'Internal Server Error',
    });

    const message = await buildErrorMessage(response);

    assert.match(message, /^500 Internal Server Error\n/);
    assert.match(message, /exceeded limit of 65536 bytes/);
    // 65536 / 4096 = 16 chunks fit; chunk 17 crosses the limit and cancels.
    assert.ok(pulls <= 18, `expected stream to stop early, got ${pulls} pulls`);
    assert.equal(canceled, true);
  });

  it('propagates abort errors when the signal fires while reading an error body', async () => {
    let canceled = false;
    const stream = new ReadableStream<Uint8Array>({
      cancel() {
        canceled = true;
      },
    });
    const response = new Response(stream, { status: 503, statusText: 'Service Unavailable' });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('aborted by test')), 50);

    try {
      await assert.rejects(
        buildErrorMessage(response, { signal: controller.signal }),
        /aborted by test/
      );
      assert.equal(canceled, true);
    } finally {
      clearTimeout(timer);
    }
  });
});

describe('readResponseTextWithLimit', () => {
  it('accepts bodies exactly at maxBytes and rejects maxBytes + 1', async () => {
    const exact = await readResponseTextWithLimit(new Response('abcd'), 4);
    assert.equal(exact, 'abcd');

    await assert.rejects(
      readResponseTextWithLimit(new Response('abcde'), 4),
      (error: unknown) => error instanceof ResponseSizeLimitError && error.maxBytes === 4
    );
  });

  it('fast-rejects via Content-Length without pulling chunks and cancels the stream', async () => {
    let pulls = 0;
    let canceled = false;
    const stream = trackedStream([new Uint8Array(64).fill(97)], {
      onPull: () => {
        pulls += 1;
      },
      onCancel: () => {
        canceled = true;
      },
    });
    const response = new Response(stream, {
      status: 200,
      headers: { 'content-length': '64' },
    });

    await assert.rejects(
      readResponseTextWithLimit(response, 32),
      (error: unknown) => error instanceof ResponseSizeLimitError && error.maxBytes === 32
    );
    assert.equal(pulls, 0);
    assert.equal(canceled, true);
  });

  it('enforces the streaming byte limit when Content-Length is absent or under-reported', async () => {
    let pulls = 0;
    let canceled = false;
    const chunks = Array.from({ length: 10 }, () => new Uint8Array(100).fill(98));
    const stream = trackedStream(chunks, {
      onPull: () => {
        pulls += 1;
      },
      onCancel: () => {
        canceled = true;
      },
    });
    const response = new Response(stream, {
      status: 200,
      headers: { 'content-length': '10' },
    });

    await assert.rejects(
      readResponseTextWithLimit(response, 250),
      (error: unknown) => error instanceof ResponseSizeLimitError && error.maxBytes === 250
    );
    assert.ok(pulls <= 4, `expected streaming limit to stop early, got ${pulls} pulls`);
    assert.equal(canceled, true);
  });

  it('ignores Content-Length pre-check for non-identity Content-Encoding while still enforcing decoded bytes', async () => {
    const response = new Response('short', {
      status: 200,
      headers: { 'content-encoding': 'gzip', 'content-length': '100' },
    });

    // Decoded body is only 5 bytes, so it succeeds despite a larger compressed Content-Length header.
    const text = await readResponseTextWithLimit(response, 10);
    assert.equal(text, 'short');

    // A decoded body exceeding maxBytes still fails via the streaming byte counter.
    const oversized = new Response('0123456789abcdef', {
      status: 200,
      headers: { 'content-encoding': 'gzip', 'content-length': '4' },
    });
    await assert.rejects(readResponseTextWithLimit(oversized, 10), ResponseSizeLimitError);
  });

  it('safely decodes multi-byte UTF-8 characters split one byte per chunk', async () => {
    const expected = 'Brave 🦁 日本語 🚀 Café';
    const encoded = new TextEncoder().encode(expected);
    const singleByteChunks = Array.from(encoded, (byte) => new Uint8Array([byte]));
    const response = new Response(trackedStream(singleByteChunks));

    const decoded = await readResponseTextWithLimit(response, encoded.byteLength);
    assert.equal(decoded, expected);
  });

  it('returns an empty string when response.body is null', async () => {
    const response = new Response(null, { status: 204 });
    const text = await readResponseTextWithLimit(response, 1024);
    assert.equal(text, '');
  });

  it('aborts and cancels a stalled stream when signal aborts', async () => {
    let canceled = false;
    const stream = new ReadableStream<Uint8Array>({
      cancel() {
        canceled = true;
      },
    });
    const response = new Response(stream);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('stream canceled')), 40);

    try {
      await assert.rejects(
        readResponseTextWithLimit(response, 1024, controller.signal),
        /stream canceled/
      );
      assert.equal(canceled, true);
    } finally {
      clearTimeout(timer);
    }
  });

  it('rejects negative or non-finite maxBytes with RangeError', async () => {
    await assert.rejects(readResponseTextWithLimit(new Response('ok'), -1), RangeError);
    await assert.rejects(readResponseTextWithLimit(new Response('ok'), Number.NaN), RangeError);
    await assert.rejects(
      readResponseTextWithLimit(new Response('ok'), Number.POSITIVE_INFINITY),
      RangeError
    );
  });
});

describe('createRequestSignal', () => {
  it('clears the scheduled timeout timer on cleanup without firing', () => {
    const scheduled = new Set<ReturnType<typeof setTimeout>>();
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;

    globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
      const handle = origSetTimeout(...args);
      if (args[1] === 60_000) scheduled.add(handle);
      return handle;
    }) as typeof setTimeout;

    globalThis.clearTimeout = ((handle?: ReturnType<typeof setTimeout>) => {
      if (handle !== undefined) scheduled.delete(handle);
      return origClearTimeout(handle);
    }) as typeof clearTimeout;

    try {
      const handle = createRequestSignal(60_000);
      assert.equal(scheduled.size, 1);
      assert.equal(handle.signal.aborted, false);
      assert.equal(handle.didTimeout(), false);

      handle.cleanup();
      assert.equal(scheduled.size, 0);
    } finally {
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
    }
  });

  it('does not schedule a timer when clientSignal is already aborted', () => {
    let timerScheduled = false;
    const origSetTimeout = globalThis.setTimeout;

    globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
      if (args[1] === 60_000) timerScheduled = true;
      return origSetTimeout(...args);
    }) as typeof setTimeout;

    try {
      const client = new AbortController();
      client.abort(new Error('already aborted'));
      const handle = createRequestSignal(60_000, client.signal);

      assert.equal(timerScheduled, false);
      assert.equal(handle.signal.aborted, true);
      assert.equal(handle.didTimeout(), false);
      handle.cleanup();
    } finally {
      globalThis.setTimeout = origSetTimeout;
    }
  });

  it('rejects non-positive or non-finite timeoutMs with RangeError', () => {
    assert.throws(() => createRequestSignal(0), RangeError);
    assert.throws(() => createRequestSignal(-100), RangeError);
    assert.throws(() => createRequestSignal(Number.NaN), RangeError);
    assert.throws(() => createRequestSignal(Number.POSITIVE_INFINITY), RangeError);
  });
});
