import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import { getOptions } from './config.js';
import { AGENTCORE_PORT, agentCoreEnvironment } from './testUtils/agentCore.js';

const CONFIG_ENV_VARS = [
  'BRAVE_API_KEY',
  'BRAVE_API_KEY_FILE',
  'BRAVE_MCP_LOG_LEVEL',
  'BRAVE_MCP_TRANSPORT',
  'BRAVE_MCP_ENABLED_TOOLS',
  'BRAVE_MCP_DISABLED_TOOLS',
  'BRAVE_MCP_PORT',
  'BRAVE_MCP_HOST',
  'BRAVE_MCP_ALLOWED_ORIGINS',
  'BRAVE_MCP_ALLOWED_HOSTS',
  'BRAVE_MCP_STATELESS',
  'BRAVE_MCP_MIN_REQUEST_INTERVAL_MS',
] as const;

describe('getOptions', () => {
  const originalArgv = process.argv;
  const originalEnv = Object.fromEntries(CONFIG_ENV_VARS.map((key) => [key, process.env[key]]));
  const originalConsoleError = console.error;

  beforeEach(() => {
    for (const key of CONFIG_ENV_VARS) {
      delete process.env[key];
    }
    // getOptions() logs validation failures via console.error; silence it so the
    // expected-failure cases don't add noise to the test output.
    console.error = () => {};
  });

  afterEach(() => {
    process.argv = originalArgv;
    console.error = originalConsoleError;
    for (const key of CONFIG_ENV_VARS) {
      if (originalEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = originalEnv[key];
      }
    }
  });

  it('rejects whitespace-only API keys', () => {
    const error = mock.method(console, 'error', () => {});

    try {
      process.argv = ['node', 'index.js', '--brave-api-key', '   '];

      assert.equal(getOptions(), false);
      assert.equal(error.mock.callCount(), 1);
    } finally {
      mock.restoreAll();
    }
  });

  it('reads API key from --brave-api-key-file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'brave-api-key-'));
    const filePath = join(dir, 'key.txt');
    writeFileSync(filePath, 'from-file\n');

    process.argv = ['node', 'index.js', '--brave-api-key-file', filePath];
    const options = getOptions();

    assert.notEqual(options, false);
    if (options) {
      assert.equal(options.braveApiKey, 'from-file');
    }
  });

  it('prefers file key over --brave-api-key', () => {
    const dir = mkdtempSync(join(tmpdir(), 'brave-api-key-'));
    const filePath = join(dir, 'key.txt');
    writeFileSync(filePath, 'from-file\n');

    process.argv = [
      'node',
      'index.js',
      '--brave-api-key',
      'from-env',
      '--brave-api-key-file',
      filePath,
    ];
    const options = getOptions();

    assert.notEqual(options, false);
    if (options) {
      assert.equal(options.braveApiKey, 'from-file');
    }
  });

  it('defaults host to loopback (127.0.0.1)', () => {
    process.argv = ['node', 'index.js', '--brave-api-key', 'key', '--transport', 'http'];

    const options = getOptions();

    assert.notEqual(options, false);
    if (options) {
      assert.equal(options.host, '127.0.0.1');
    }
  });

  it('honors BRAVE_MCP_HOST override', () => {
    process.env.BRAVE_MCP_HOST = '0.0.0.0';
    process.argv = ['node', 'index.js', '--brave-api-key', 'key', '--transport', 'http'];

    const options = getOptions();

    assert.notEqual(options, false);
    if (options) {
      assert.equal(options.host, '0.0.0.0');
    }
  });

  it('defaults allowedOrigins to an empty list', () => {
    process.argv = ['node', 'index.js', '--brave-api-key', 'key'];

    const options = getOptions();

    assert.notEqual(options, false);
    if (options) {
      assert.deepEqual(options.allowedOrigins, []);
    }
  });

  it('parses BRAVE_MCP_ALLOWED_ORIGINS (comma/space separated)', () => {
    process.env.BRAVE_MCP_ALLOWED_ORIGINS =
      'https://a.example, https://b.example https://c.example';
    process.argv = ['node', 'index.js', '--brave-api-key', 'key'];

    const options = getOptions();

    assert.notEqual(options, false);
    if (options) {
      assert.deepEqual(options.allowedOrigins, [
        'https://a.example',
        'https://b.example',
        'https://c.example',
      ]);
    }
  });

  it('parses --allowed-origins from the CLI', () => {
    process.argv = [
      'node',
      'index.js',
      '--brave-api-key',
      'key',
      '--allowed-origins',
      'https://a.example',
      'https://b.example',
    ];

    const options = getOptions();

    assert.notEqual(options, false);
    if (options) {
      assert.deepEqual(options.allowedOrigins, ['https://a.example', 'https://b.example']);
    }
  });

  it('defaults minRequestIntervalMs to 1000', () => {
    process.argv = ['node', 'index.js', '--brave-api-key', 'key'];

    const options = getOptions();

    assert.notEqual(options, false);
    if (options) {
      assert.equal(options.minRequestIntervalMs, 1000);
    }
  });

  it('parses --min-request-interval-ms', () => {
    process.argv = ['node', 'index.js', '--brave-api-key', 'key', '--min-request-interval-ms', '0'];

    const options = getOptions();

    assert.notEqual(options, false);
    if (options) {
      assert.equal(options.minRequestIntervalMs, 0);
    }
  });

  it('defaults allowedHosts to an empty list', () => {
    process.argv = ['node', 'index.js', '--brave-api-key', 'key'];

    const options = getOptions();

    assert.notEqual(options, false);
    if (options) {
      assert.deepEqual(options.allowedHosts, []);
    }
  });

  it('parses BRAVE_MCP_ALLOWED_HOSTS (comma/space separated)', () => {
    process.env.BRAVE_MCP_ALLOWED_HOSTS = 'a.example:8080, b.example c.example';
    process.argv = ['node', 'index.js', '--brave-api-key', 'key'];

    const options = getOptions();

    assert.notEqual(options, false);
    if (options) {
      assert.deepEqual(options.allowedHosts, ['a.example:8080', 'b.example', 'c.example']);
    }
  });

  it('parses --allowed-hosts from the CLI', () => {
    process.argv = [
      'node',
      'index.js',
      '--brave-api-key',
      'key',
      '--allowed-hosts',
      'a.example',
      'b.example',
    ];

    const options = getOptions();

    assert.notEqual(options, false);
    if (options) {
      assert.deepEqual(options.allowedHosts, ['a.example', 'b.example']);
    }
  });

  // AgentCore buyers deploy with whatever the AWS Marketplace listing pre-fills,
  // and the release job sets those defaults from marketplace-revision-release.json.
  // Renaming a variable here (or editing that file) must not drift from what
  // AgentCore requires.
  it('yields an AgentCore-compliant config from the AWS Marketplace defaults', () => {
    for (const [name, value] of Object.entries(agentCoreEnvironment())) {
      assert.ok(
        (CONFIG_ENV_VARS as readonly string[]).includes(name),
        `marketplace-revision-release.json sets ${name}, which the server does not read`
      );
      process.env[name] = value;
    }
    process.argv = ['node', 'index.js', '--brave-api-key', 'key'];

    const options = getOptions();

    assert.notEqual(options, false);
    if (options) {
      assert.equal(options.transport, 'http');
      assert.equal(options.host, '0.0.0.0');
      assert.equal(options.port, AGENTCORE_PORT);
      assert.equal(options.stateless, true);
    }
  });
});
