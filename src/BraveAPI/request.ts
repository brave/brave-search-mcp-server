import config from '../config.js';
import { stringify } from '../utils.js';

export const BASE_URL = 'https://api.search.brave.com';

export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
export const DEFAULT_MAX_RESPONSE_BYTES = 10 * 1024 * 1024; // 10 MiB decoded UTF-8 bytes
export const DEFAULT_MAX_ERROR_BYTES = 64 * 1024; // 64 KiB decoded UTF-8 bytes

export class ResponseSizeLimitError extends Error {
  readonly maxBytes: number;

  constructor(maxBytes: number) {
    super(`Response body exceeded limit of ${maxBytes} bytes`);
    this.name = 'ResponseSizeLimitError';
    this.maxBytes = maxBytes;
  }
}

export type RequestSignalHandle = {
  signal: AbortSignal;
  didTimeout: () => boolean;
  cleanup: () => void;
};

/**
 * Creates a combined AbortSignal that fires when either `timeoutMs` elapses or
 * `clientSignal` aborts. Call `cleanup()` in a `finally` block to clear the
 * timer and detach listeners deterministically.
 */
export function createRequestSignal(
  timeoutMs: number,
  clientSignal?: AbortSignal
): RequestSignalHandle {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new RangeError(`timeoutMs must be a positive finite number, received ${timeoutMs}`);
  }

  const controller = new AbortController();
  let timedOut = false;

  if (clientSignal?.aborted) {
    controller.abort(clientSignal.reason);
    return {
      signal: controller.signal,
      didTimeout: () => false,
      cleanup: () => {},
    };
  }

  const onClientAbort = () => {
    controller.abort(clientSignal?.reason);
  };

  clientSignal?.addEventListener('abort', onClientAbort, { once: true });

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
  }, timeoutMs);
  // Never keep an otherwise idle Node process alive waiting on a request timer.
  timer.unref?.();

  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    cleanup: () => {
      clearTimeout(timer);
      clientSignal?.removeEventListener('abort', onClientAbort);
    },
  };
}

function parseContentLength(headers: Headers): number | null {
  const raw = headers.get('content-length');
  if (raw === null) return null;

  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;

  return Number(trimmed);
}

function hasNonIdentityContentEncoding(headers: Headers): boolean {
  const encoding = headers.get('content-encoding')?.trim().toLowerCase();
  return Boolean(encoding && encoding !== 'identity');
}

async function cancelBodyQuietly(body: ReadableStream<Uint8Array> | null): Promise<void> {
  if (!body) return;
  try {
    await body.cancel();
  } catch {
    // Ignore cancellation failures from already-closed or errored streams.
  }
}

/**
 * Reads a Response body as UTF-8 text while enforcing a strict decoded byte
 * limit. Fast-rejects uncompressed responses whose `Content-Length` exceeds
 * `maxBytes`, and counts streamed bytes incrementally otherwise, canceling the
 * underlying stream as soon as the limit is exceeded or `signal` aborts.
 */
export async function readResponseTextWithLimit(
  response: Response,
  maxBytes: number,
  signal?: AbortSignal
): Promise<string> {
  if (!Number.isFinite(maxBytes) || maxBytes < 0) {
    throw new RangeError(`maxBytes must be a non-negative finite number, received ${maxBytes}`);
  }

  if (signal?.aborted) {
    await cancelBodyQuietly(response.body);
    throw signal.reason ?? new DOMException('The operation was aborted', 'AbortError');
  }

  // Only treat Content-Length as the decoded size when no Content-Encoding is applied.
  if (!hasNonIdentityContentEncoding(response.headers)) {
    const contentLength = parseContentLength(response.headers);
    if (contentLength !== null && contentLength > maxBytes) {
      await cancelBodyQuietly(response.body);
      throw new ResponseSizeLimitError(maxBytes);
    }
  }

  if (!response.body) {
    return '';
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  const textChunks: string[] = [];
  let totalBytes = 0;

  const onAbort = () => {
    void reader.cancel(signal?.reason).catch(() => {});
  };

  signal?.addEventListener('abort', onAbort, { once: true });

  try {
    while (true) {
      const { done, value } = await reader.read();

      if (signal?.aborted) {
        throw signal.reason ?? new DOMException('The operation was aborted', 'AbortError');
      }

      if (done) break;

      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new ResponseSizeLimitError(maxBytes);
      }

      if (value.byteLength > 0) {
        textChunks.push(decoder.decode(value, { stream: true }));
      }
    }

    const tail = decoder.decode();
    if (tail.length > 0) {
      textChunks.push(tail);
    }

    return textChunks.join('');
  } finally {
    signal?.removeEventListener('abort', onAbort);
    reader.releaseLock();
  }
}

function getDefaultRequestHeaders(): Record<string, string> {
  return {
    Accept: 'application/json',
    'Accept-Encoding': 'gzip',
    'X-Subscription-Token': config.braveApiKey,
  };
}

export type BuildErrorMessageOptions = {
  maxBytes?: number;
  signal?: AbortSignal;
};

export async function buildErrorMessage(
  response: Response,
  options: BuildErrorMessageOptions = {}
): Promise<string> {
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_ERROR_BYTES;
  let errorMessage = `${response.status} ${response.statusText}`;

  try {
    const bodyText = await readResponseTextWithLimit(response, maxBytes, options.signal);
    if (bodyText.length === 0) {
      return errorMessage;
    }

    try {
      errorMessage += `\n${stringify(JSON.parse(bodyText), true)}`;
    } catch {
      errorMessage += `\n${bodyText}`;
    }
  } catch (error) {
    if (error instanceof ResponseSizeLimitError) {
      errorMessage += `\n[Response body omitted: ${error.message}]`;
      return errorMessage;
    }
    if (options.signal?.aborted) {
      throw error;
    }
    // Body unavailable; status line only.
  }

  return errorMessage;
}

/** Layers request-specific headers over the defaults, skipping unset values. */
export function mergeRequestHeaders(
  requestHeaders: Record<string, string | number | undefined | null> = {}
): Headers {
  const headers = new Headers(getDefaultRequestHeaders());

  for (const [key, value] of Object.entries(requestHeaders)) {
    if (value === undefined || value === null) continue;
    headers.set(key, String(value));
  }
  return headers;
}
