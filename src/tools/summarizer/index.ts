import type { CallToolResult, ToolAnnotations } from '@modelcontextprotocol/sdk/types.js';
import { summarizerQueryParams, type SummarizerQueryParams } from './params.js';
import API from '../../BraveAPI/index.js';
import { type SummarizerSearchApiResponse } from './types.js';
import { formatSummary } from './format.js';
import { type McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

export const name = 'brave_summarizer';

export const annotations: ToolAnnotations = {
  title: 'Brave Summarizer',
  readOnlyHint: true,
  // destructiveHint and idempotentHint are meaningful only when readOnlyHint is false.
  // https://modelcontextprotocol.io/specification/2026-07-28/schema#toolannotations
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
};

export const description = `
    DEPRECATED: This tool is deprecated. Prefer brave_answers for new work — it returns a finished, web-grounded answer in a single call (no web-search + key + poll workflow). This tool remains available for existing Pro AI subscribers.

    Retrieves AI-generated summaries of web search results using Brave's Summarizer API. This tool processes search results to create concise, coherent summaries of information gathered from multiple sources.

    When to use:

    - When you need a concise overview of complex topics from multiple sources
    - For quick fact-checking or getting key points without reading full articles
    - When providing users with summarized information that synthesizes various perspectives
    - For research tasks requiring distilled information from web searches

    Returns a text summary that consolidates information from the search results. Optional features include inline references to source URLs and additional entity information.

    Requirements: Must first perform a web search using brave_web_search with summary=true parameter. Requires a Pro AI subscription to access the summarizer functionality.
`.trim();

export const execute = async (params: SummarizerQueryParams, extra?: { signal?: AbortSignal }) => {
  const response: CallToolResult = { content: [], isError: false };

  try {
    const { summary } = await pollForSummary(params, extra?.signal);

    if (!summary || summary.length === 0) {
      response.isError = true;
      response.content.push({
        type: 'text' as const,
        text: 'Unable to retrieve a Summarizer summary.',
      });
    } else {
      response.content.push({
        type: 'text' as const,
        text: formatSummary(summary),
      });
    }
  } catch {
    response.isError = true;
    response.content.push({
      type: 'text' as const,
      text: 'Unable to retrieve a Summarizer summary.',
    });
  }

  return response;
};

export const register = (mcpServer: McpServer) => {
  mcpServer.registerTool(
    name,
    {
      title: name,
      description: description,
      inputSchema: summarizerQueryParams,
      annotations: annotations,
    },
    execute
  );
};

const pollForSummary = async (
  params: SummarizerQueryParams,
  signal?: AbortSignal,
  pollInterval: number = 50,
  attempts: number = 20
): Promise<SummarizerSearchApiResponse> => {
  let result: SummarizerSearchApiResponse | null = null;

  while (!result && attempts > 0) {
    if (signal?.aborted) {
      throw new Error('Brave API request was cancelled');
    }

    try {
      const response = await API.issueRequest<'summarizer'>('summarizer', params, {}, { signal });
      if (response.status === 'complete') {
        result = response;
      }
    } catch {
      if (signal?.aborted) {
        throw new Error('Brave API request was cancelled');
      }
      await new Promise((resolve) => setTimeout(resolve, pollInterval));
    }

    attempts--;
  }

  if (!result) {
    throw new Error('Summarizer summary could not be retrieved after multiple attempts.');
  }

  return result;
};

export default {
  name,
  description,
  annotations,
  inputSchema: summarizerQueryParams.shape,
  execute,
  register,
};
