import type { Endpoints } from './types.js';
import {
  BASE_URL,
  DEFAULT_MAX_ERROR_BYTES,
  DEFAULT_MAX_RESPONSE_BYTES,
  DEFAULT_REQUEST_TIMEOUT_MS,
  buildErrorMessage,
  createRequestSignal,
  mergeRequestHeaders,
  readResponseTextWithLimit,
} from './request.js';

export type IssueRequestOptions = {
  /** Request timeout in milliseconds covering headers and body. Defaults to 30s. */
  timeoutMs?: number;
  /** Optional caller cancellation signal, combined with the request timeout. */
  signal?: AbortSignal;
  /** Maximum decoded response body size in bytes. Defaults to 10 MiB. */
  maxResponseBytes?: number;
};

const typeToPathMap: Record<keyof Endpoints, string> = {
  images: '/res/v1/images/search',
  localPois: '/res/v1/local/pois',
  localDescriptions: '/res/v1/local/descriptions',
  news: '/res/v1/news/search',
  videos: '/res/v1/videos/search',
  web: '/res/v1/web/search',
  summarizer: '/res/v1/summarizer/search',
  llmContext: '/res/v1/llm/context',
  placeSearch: '/res/v1/local/place_search',
};

const isValidGoggleURL = (url: string): boolean => {
  try {
    // Only allow HTTPS URLs
    return new URL(url).protocol === 'https:';
  } catch {
    return false;
  }
};

const normalizeGoggle = (value: unknown): string | null => {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  if (/^https?:\/\//i.test(trimmed)) {
    return isValidGoggleURL(trimmed) ? trimmed : null;
  }
  return trimmed;
};

function formatTimeoutDuration(timeoutMs: number): string {
  return timeoutMs < 1_000 ? `${timeoutMs}ms` : `${Math.round(timeoutMs / 1_000)} seconds`;
}

async function issueRequest<T extends keyof Endpoints>(
  endpoint: T,
  parameters: Endpoints[T]['params'],
  requestHeaders: Endpoints[T]['requestHeaders'] = {} as Endpoints[T]['requestHeaders'],
  options: IssueRequestOptions = {}
): Promise<Endpoints[T]['response']> {
  // TODO (Sampson): Add rate-limit logic supporting self-throttling and n-keys

  const timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;

  if (!Number.isFinite(maxResponseBytes) || maxResponseBytes < 0) {
    throw new RangeError(
      `maxResponseBytes must be a non-negative finite number, received ${maxResponseBytes}`
    );
  }

  // Determine URL, and setup parameters
  const url = new URL(`${BASE_URL}${typeToPathMap[endpoint]}`);
  const queryParams = new URLSearchParams();

  // TODO (Sampson): Move param-construction/validation to modules
  for (const [key, value] of Object.entries(parameters)) {
    // The 'ids' parameter is expected to appear multiple times for multiple IDs
    if (['localPois', 'localDescriptions'].includes(endpoint)) {
      if (key === 'ids') {
        if (Array.isArray(value) && value.length > 0) {
          value.forEach((id) => queryParams.append(key, id));
        } else if (typeof value === 'string') {
          queryParams.set(key, value);
        }

        continue;
      }
    }

    // Handle `result_filter` parameter
    if (key === 'result_filter') {
      /**
       * Handle special behavior of 'summary' parameter:
       * When 'summary' is true, we need to either set result_filter to
       * 'summarizer', or leave it excluded entirely. This is due to a known
       * bug in the now-deprecated Summarizer endpoint. Setting it to
       * 'summarizer' will result in no web results being returned, which is
       * not ideal. As such, we skip the parameter entirely.
       * See https://github.com/brave/brave-search-mcp-server/issues/272 and
       * https://bravesoftware.slack.com/archives/C01NNFM9XMM/p1751654841090929
       */
      if ('summary' in parameters && parameters.summary === true) {
        continue;
      } else if (Array.isArray(value) && value.length > 0) {
        queryParams.set(key, value.join(','));
      }

      continue;
    }

    // Handle `goggles` parameter(s)
    if (key === 'goggles') {
      const candidates = Array.isArray(value) ? value : [value];
      for (const candidate of candidates) {
        const normalized = normalizeGoggle(candidate);
        if (normalized !== null) {
          queryParams.append(key, normalized);
        }
      }
      continue;
    }

    if (value !== undefined && value !== null) {
      queryParams.set(key === 'query' ? 'q' : key, value.toString());
    }
  }

  // Issue Request with combined timeout and caller abort signal
  const urlWithParams = url.toString() + '?' + queryParams.toString();
  const { signal, didTimeout, cleanup } = createRequestSignal(timeoutMs, options.signal);

  try {
    const response = await fetch(urlWithParams, {
      headers: mergeRequestHeaders(requestHeaders),
      signal,
    });

    // Handle Error
    if (!response.ok) {
      // TODO (Sampson): Setup proper error handling, updating state, etc.
      const maxErrorBytes = Math.min(maxResponseBytes, DEFAULT_MAX_ERROR_BYTES);
      throw new Error(await buildErrorMessage(response, { maxBytes: maxErrorBytes, signal }));
    }

    // Return Response with bounded body read
    const bodyText = await readResponseTextWithLimit(response, maxResponseBytes, signal);
    const responseBody = JSON.parse(bodyText);

    return responseBody as Endpoints[T]['response'];
  } catch (error) {
    if (didTimeout()) {
      throw new Error(`Brave API request timed out after ${formatTimeoutDuration(timeoutMs)}`);
    }
    if (options.signal?.aborted) {
      throw new Error('Brave API request was cancelled');
    }
    throw error;
  } finally {
    cleanup();
  }
}

export default {
  issueRequest,
};
