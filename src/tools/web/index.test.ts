import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { useTestClient } from '../../testUtils/mcpTestHarness.js';
import { name } from './index.js';

describe(name, () => {
  const getClient = useTestClient((url) => {
    if (url.pathname === '/res/v1/web/search') {
      return {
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
    }
  });

  it('returns web results for a simple query', async () => {
    const result = await getClient().callTool({ name, arguments: { query: 'brave browser' } });

    assert.equal(result.isError ?? false, false, JSON.stringify(result.content));
    assert.ok(Array.isArray(result.content) && result.content.length > 0);
  });
});

describe(`${name} with a result_filter`, () => {
  // Like the API, only return the sections named in `result_filter`. A query
  // that names a section leaves that section empty.
  const sections: Record<string, { results: object[] }> = {
    web: { results: [{ url: 'https://example.com/web', title: 'Web', description: 'd' }] },
    faq: {
      results: [{ url: 'https://example.com/faq', title: 'FAQ', question: 'Q', answer: 'A' }],
    },
    discussions: { results: [{ url: 'https://example.com/discussions' }] },
    news: { results: [{ url: 'https://example.com/news', title: 'News' }] },
    videos: { results: [{ url: 'https://example.com/videos', title: 'Video', video: {} }] },
  };

  const getClient = useTestClient((url) => {
    if (url.pathname === '/res/v1/web/search') {
      const requested = url.searchParams.get('result_filter')?.split(',') ?? [];
      const empty = url.searchParams.get('q');

      return Object.fromEntries(
        requested
          .filter((section) => section in sections)
          .map((section) => [section, section === empty ? { results: [] } : sections[section]])
      );
    }
  });

  const search = async (query: string, result_filter: string[]) => {
    const result = await getClient().callTool({ name, arguments: { query, result_filter } });
    const content = result.content as { text: string }[];

    return { isError: result.isError ?? false, texts: content.map(({ text }) => text) };
  };

  for (const section of ['faq', 'discussions', 'news', 'videos']) {
    it(`returns ${section} results when only ${section} is requested`, async () => {
      const { isError, texts } = await search('brave browser', [section]);

      assert.equal(isError, false, texts.join());
      assert.equal(texts.length, 1);
      assert.ok(texts[0].includes(`https://example.com/${section}`), texts[0]);
    });
  }

  it('returns the other sections when the web section is empty', async () => {
    const { isError, texts } = await search('web', ['web', 'news']);

    assert.equal(isError, false, texts.join());
    assert.equal(texts.length, 1);
    assert.ok(texts[0].includes('https://example.com/news'), texts[0]);
  });

  it('lists web results before the other sections', async () => {
    const { isError, texts } = await search('brave browser', ['news', 'web']);

    assert.equal(isError, false, texts.join());
    assert.equal(texts.length, 2);
    assert.ok(texts[0].includes('https://example.com/web'), texts[0]);
    assert.ok(texts[1].includes('https://example.com/news'), texts[1]);
  });

  it('reports an error when no section has results', async () => {
    const { isError, texts } = await search('news', ['news']);

    assert.equal(isError, true);
    assert.deepEqual(texts, ['No web results found']);
  });
});
