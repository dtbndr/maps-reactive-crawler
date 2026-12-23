import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { runCli } from '../dist/cli.js';

const startArgs = ['start', '--checkpoint', 'local.db', '--fixture', 'fixture.json', '--lat', '-34.5', '--lon', '-58.4', '--spacing-m', '100', '--radius-m', '500', '--cells', '10', '--submissions', '2', '--active-ms', '1000'];
const resumeArgs = ['resume', '--checkpoint', 'local.db', '--fixture', 'fixture.json'];
const stubLibrary = (overrides = {}) => ({
  start: async options => ({ command: 'start', options }),
  resume: async options => ({ command: 'resume', options }),
  cancelCheckpoint: options => ({ command: 'cancel', checkpoint: options.checkpoint }),
  status: options => ({ command: 'status', checkpoint: options.checkpoint }),
  exportResults: options => ({ command: 'export', options }),
  ...overrides,
});
const invoke = (args, library = stubLibrary()) => {
  const output = { stdout: '', stderr: '' };
  return runCli(args, library, { stdout: text => output.stdout += text, stderr: text => output.stderr += text }).then(code => ({ ...output, code }));
};

test('start accepts negative coordinates and routes parsed configuration', async () => {
  let routed;
  const result = await invoke(startArgs, stubLibrary({ start: async options => { routed = options; return { kind: 'completed' }; } }));
  assert.equal(result.code, 0);
  assert.ok(result.stdout, 'successful start must emit the returned result');
  assert.deepEqual(JSON.parse(result.stdout), { kind: 'completed' });
  assert.equal(routed.checkpoint, 'local.db');
  assert.equal(routed.fixture, 'fixture.json');
  assert.deepEqual(routed.geometry, { seed: { latitude: -34.5, longitude: -58.4 }, spacing: 100, area: { type: 'radius', radius: 500 } });
  assert.deepEqual(routed.limits, { cells: 10, submissions: 2, activeTime: 1000 });
  assert.equal(typeof routed.onPreflight, 'function');
});

test('command parser rejects missing, duplicate, unknown and malformed numeric options', async () => {
  for (const args of [
    ['start'], [...startArgs, '--cells', '4'], [...startArgs, '--wat', '1'], [...startArgs.slice(0, -1), '1x'],
    ['resume', '--checkpoint', 'local.db', '--fixture', 'f', '--cells', '1', '--cells', '2'],
  ]) {
    const result = await invoke(args);
    assert.notEqual(result.code, 0, args.join(' '));
    assert.equal(result.stdout, '', args.join(' '));
    assert.ok(result.stderr, args.join(' '));
  }
});

test('resume forwards explicit equal or decreased caps to library without CLI validation', async () => {
  const calls = [];
  const library = stubLibrary({ resume: async options => { calls.push(options); return { blocked: true }; } });
  const equal = await invoke([...resumeArgs, '--cells', '4'], library);
  const decreased = await invoke([...resumeArgs, '--submissions', '0'], library);
  assert.equal(equal.code, 0);
  assert.equal(decreased.code, 0);
  assert.deepEqual(calls.map(call => call.limits), [{ cells: 4 }, { submissions: 0 }]);
  assert.deepEqual(JSON.parse(equal.stdout), { blocked: true });
  assert.deepEqual(JSON.parse(decreased.stdout), { blocked: true });
});

test('preflight is written to stderr before start collection and returned blocked result succeeds', async () => {
  const events = [];
  const library = stubLibrary({ start: async options => { options.onPreflight({ geometry: 'validated', limits: 'finite' }); events.push('collect'); return { kind: 'blocked' }; } });
  const output = { stdout: '', stderr: '' };
  const code = await runCli(startArgs, library, { stdout: text => { events.push('stdout'); output.stdout += text; }, stderr: text => { events.push('stderr'); output.stderr += text; } });
  assert.equal(code, 0);
  assert.deepEqual(events, ['stderr', 'collect', 'stdout']);
  assert.deepEqual(JSON.parse(output.stderr), { version: 1, type: 'preflight', geometry: 'validated', limits: 'finite' });
  assert.deepEqual(JSON.parse(output.stdout), { kind: 'blocked' });
});

test('library rejection and unexpected exceptions fail with empty stdout', async () => {
  for (const error of [new Error('busy'), new Error('refused'), new Error('unexpected')]) {
    const result = await invoke(resumeArgs, stubLibrary({ resume: async () => { throw error; } }));
    assert.notEqual(result.code, 0);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, new RegExp(error.message));
  }
});

test('cancel routes checkpoint and emits returned result', async () => {
  const result = await invoke(['cancel', '--checkpoint', 'local.db']);
  assert.equal(result.code, 0);
  assert.ok(result.stdout, 'successful cancel must emit the returned result');
  assert.deepEqual(JSON.parse(result.stdout), { command: 'cancel', checkpoint: 'local.db' });
});

test('package.json defines public npm metadata and omits private', () => {
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
  assert.deepEqual(
    {
      private: pkg.private,
      hasDescription: typeof pkg.description === 'string' && pkg.description.trim().length > 0,
      license: pkg.license,
      repository: pkg.repository,
      homepage: pkg.homepage,
      bugsUrl: pkg.bugs?.url,
      hasKeywords:
        Array.isArray(pkg.keywords) &&
        pkg.keywords.length > 0 &&
        pkg.keywords.every(keyword => typeof keyword === 'string' && keyword.trim().length > 0),
    },
    {
      private: undefined,
      hasDescription: true,
      license: 'MIT',
      repository: {
        type: 'git',
        url: 'git+https://github.com/dtbndr/maps-reactive-crawler.git',
      },
      homepage: 'https://github.com/dtbndr/maps-reactive-crawler#readme',
      bugsUrl: 'https://github.com/dtbndr/maps-reactive-crawler/issues',
      hasKeywords: true,
    },
  );
});

test('package.json exposes single maps-reactive-crawler bin', () => {
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
  assert.deepEqual(pkg.bin, {
    'maps-reactive-crawler': 'dist/cli.js',
  });
});

test('package.json declares only the allowlisted runtime dependencies', () => {
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
  const actual = Object.keys(pkg.dependencies ?? {}).sort();
  assert.deepEqual(
    actual,
    ['node-html-parser'],
    `Expected runtime dependencies allowlist ['node-html-parser'], found: ${JSON.stringify(pkg.dependencies)}`,
  );
});

test('package.json sets version to 0.8.1 and omits private', () => {
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
  assert.deepEqual(
    { version: pkg.version, private: pkg.private },
    { version: '0.8.1', private: undefined },
  );
});

test('package.json widens engines.node to >=24', () => {
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
  assert.equal(pkg.engines?.node, '>=24');
});

test('package.json sets prepublishOnly to npm run check and stops chmodding dist/mcp.js in build', () => {
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
  assert.deepEqual(
    {
      prepublishOnly: pkg.scripts?.prepublishOnly,
      chmodsMcp: String(pkg.scripts?.build ?? '').includes('dist/mcp.js'),
    },
    {
      prepublishOnly: 'npm run check',
      chmodsMcp: false,
    },
  );
});

test('package-lock.json synchronizes root version, bin, and engines with package.json', () => {
  const lock = JSON.parse(readFileSync('package-lock.json', 'utf8'));
  assert.deepEqual(
    {
      version: lock.version,
      rootPackageVersion: lock.packages?.['']?.version,
      rootPackageBin: lock.packages?.['']?.bin,
      rootPackageEnginesNode: lock.packages?.['']?.engines?.node,
    },
    {
      version: '0.8.1',
      rootPackageVersion: '0.8.1',
      rootPackageBin: { 'maps-reactive-crawler': 'dist/cli.js' },
      rootPackageEnginesNode: '>=24',
    },
  );
});

test('package.json files includes SKILL.md alongside dist, README.md, and LICENSE', () => {
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
  assert.deepEqual(pkg.files, [
    'dist/**/*.js',
    'dist/**/*.d.ts',
    'README.md',
    'LICENSE',
    'SKILL.md',
  ]);
});

test('server.json and package.json mcpName stay synchronized for Official MCP Registry publishing', () => {
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
  const server = JSON.parse(readFileSync('server.json', 'utf8'));
  assert.equal(pkg.mcpName, 'io.github.dtbndr/maps-reactive-crawler');
  assert.equal(server.$schema, 'https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json');
  assert.equal(server.name, pkg.mcpName);
  assert.equal(server.version, pkg.version);
  assert.ok(typeof server.title === 'string' && server.title.length >= 1 && server.title.length <= 100);
  assert.ok(
    typeof server.description === 'string' && server.description.length >= 1 && server.description.length <= 100,
  );
  assert.deepEqual(server.repository, {
    url: 'https://github.com/dtbndr/maps-reactive-crawler',
    source: 'github',
    id: '1454958597',
  });
  assert.equal(Array.isArray(server.packages), true);
  assert.equal(server.packages.length, 1);
  const [npmPkg] = server.packages;
  assert.deepEqual(
    {
      registryType: npmPkg.registryType,
      registryBaseUrl: npmPkg.registryBaseUrl,
      identifier: npmPkg.identifier,
      version: npmPkg.version,
      runtimeHint: npmPkg.runtimeHint,
      transport: npmPkg.transport,
      packageArguments: npmPkg.packageArguments,
    },
    {
      registryType: 'npm',
      registryBaseUrl: 'https://registry.npmjs.org',
      identifier: pkg.name,
      version: pkg.version,
      runtimeHint: 'npx',
      transport: { type: 'stdio' },
      packageArguments: [{ type: 'positional', value: 'mcp' }],
    },
  );
  assert.deepEqual(
    npmPkg.environmentVariables.map(v => ({ name: v.name, isRequired: v.isRequired, isSecret: v.isSecret })),
    [
      { name: 'BRIGHT_DATA_API_KEY', isRequired: false, isSecret: true },
      { name: 'BRIGHT_DATA_SERP_ZONE', isRequired: false, isSecret: false },
    ],
  );
});

test('package.json check script runs typecheck, then build, then test', () => {
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
  assert.equal(pkg.scripts.check, 'npm run typecheck && npm run build && npm test');
});

test('built dist/cli.js starts with #!/usr/bin/env node shebang', () => {
  const firstLine = readFileSync('dist/cli.js', 'utf8').split('\n', 1)[0];
  assert.equal(firstLine, '#!/usr/bin/env node');
});

test('built dist/cli.js has executable mode 0o755', () => {
  const mode = statSync('dist/cli.js').mode & 0o777;
  assert.equal(mode, 0o755);
});

test('bare node dist/cli.js invocation exits 1 with missing-command diagnostic', () => {
  const result = spawnSync(process.execPath, ['dist/cli.js'], { encoding: 'utf8', timeout: 15000 });
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /Expected command:/);
  assert.match(result.stderr, /\blocation\b/);
  assert.match(result.stderr, /\bmcp\b/);
});

function runSymlinkedCli(prefix, invokeWithNode) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  try {
    const symlinkPath = join(dir, 'maps-reactive-crawler');
    const fixturePath = join(dir, 'location-fixture.json');
    symlinkSync(resolve('dist/cli.js'), symlinkPath);
    writeFileSync(fixturePath, JSON.stringify({
      candidates: [{ label: 'Synthetic Place', country: 'GB', latitude: 51.5, longitude: -0.1 }],
      attribution: 'Synthetic source',
    }));
    const cliArgs = ['location', '--text', 'place', '--country', 'GB', '--fixture', fixturePath];
    const result = invokeWithNode
      ? spawnSync(process.execPath, [symlinkPath, ...cliArgs], { encoding: 'utf8', timeout: 15000 })
      : spawnSync(symlinkPath, cliArgs, { encoding: 'utf8', timeout: 15000 });
    assert.equal(result.status, 0, result.error?.message ?? result.stderr);
    assert.notEqual(result.stdout.trim(), '', 'symlinked CLI must execute and emit stdout');
    assert.deepEqual(JSON.parse(result.stdout), {
      country: 'GB',
      attribution: 'Synthetic source',
      candidates: [{ index: 1, label: 'Synthetic Place', country: 'GB', latitude: 51.5, longitude: -0.1 }],
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('invoking dist/cli.js via node through a symlink executes the CLI entrypoint', () => {
  runSymlinkedCli('cli-symlink-node-', true);
});

test('executing a symlink to dist/cli.js directly via bin shebang exits 0 on synthetic location fixture', () => {
  runSymlinkedCli('cli-symlink-bin-', false);
});

function runSymlinkedCliMcp(prefix, invokeWithNode) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  try {
    const symlinkPath = join(dir, 'maps-reactive-crawler');
    symlinkSync(resolve('dist/cli.js'), symlinkPath);
    const input = `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' })}\n`;
    const result = invokeWithNode
      ? spawnSync(process.execPath, [symlinkPath, 'mcp'], { encoding: 'utf8', input, timeout: 15000 })
      : spawnSync(symlinkPath, ['mcp'], { encoding: 'utf8', input, timeout: 15000 });
    assert.equal(result.status, 0, result.error?.message ?? result.stderr);
    assert.equal(result.stderr, '');
    assert.deepEqual(JSON.parse(result.stdout.trim()), { jsonrpc: '2.0', id: 1, result: {} });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('invoking dist/cli.js mcp via node through a symlink answers ping with exit 0', () => {
  runSymlinkedCliMcp('cli-mcp-symlink-node-', true);
});

test('executing a symlink to dist/cli.js mcp directly via bin shebang answers ping with exit 0', () => {
  runSymlinkedCliMcp('cli-mcp-symlink-bin-', false);
});

test('executing a symlink to dist/cli.js --version directly prints package.json version with exit 0', () => {
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
  const dir = mkdtempSync(join(tmpdir(), 'cli-version-symlink-'));
  try {
    const symlinkPath = join(dir, 'maps-reactive-crawler');
    symlinkSync(resolve('dist/cli.js'), symlinkPath);
    const result = spawnSync(symlinkPath, ['--version'], { encoding: 'utf8', timeout: 15000 });
    assert.equal(result.status, 0, result.error?.message ?? result.stderr);
    assert.equal(result.stderr, '');
    assert.equal(result.stdout, `${pkg.version}\n`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('mcp subcommand invokes injected createMcpServer and exits 0 with zero extra stdout or stderr', async () => {
  let receivedOptions;
  let awaited = false;
  const result = await invoke(
    ['mcp'],
    stubLibrary({
      createMcpServer: options => {
        receivedOptions = options;
        return {
          done: Promise.resolve().then(() => {
            awaited = true;
          }),
        };
      },
    }),
  );
  assert.equal(result.code, 0);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, '');
  assert.equal(awaited, true);
  assert.equal(receivedOptions?.input, process.stdin);
  assert.equal(receivedOptions?.output, process.stdout);
});

test('mcp subcommand fails closed on extra arguments including --provider without starting server', async () => {
  let called = false;
  const library = stubLibrary({
    createMcpServer: () => {
      called = true;
      return { done: Promise.resolve() };
    },
  });
  for (const args of [
    ['mcp', '--extra'],
    ['mcp', 'unexpected'],
    ['mcp', '--provider', 'bright-data'],
  ]) {
    const result = await invoke(args, library);
    assert.equal(result.code, 1, args.join(' '));
    assert.equal(result.stdout, '', args.join(' '));
    assert.match(result.stderr, /mcp does not accept additional arguments/, args.join(' '));
  }
  assert.equal(called, false);
});

test('--version and -v print package.json version to stdout with exit 0', async () => {
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'));
  for (const flag of ['--version', '-v']) {
    const result = await invoke([flag]);
    assert.equal(result.code, 0, flag);
    assert.equal(result.stdout, `${pkg.version}\n`, flag);
    assert.equal(result.stderr, '', flag);
  }
});

test('--version and -v fail closed on extra arguments including --provider', async () => {
  for (const args of [
    ['--version', '--extra'],
    ['-v', 'extra'],
    ['--version', '--provider', 'bright-data'],
    ['-v', '--provider', 'bright-data'],
  ]) {
    const result = await invoke(args);
    assert.equal(result.code, 1, args.join(' '));
    assert.equal(result.stdout, '', args.join(' '));
    assert.match(result.stderr, /--version does not accept additional arguments/, args.join(' '));
  }
});

test('--help and -h print concise usage text listing commands, flags, and env vars with exit 0', async () => {
  const requiredTokens = [
    'location',
    'start',
    'resume',
    'status',
    'cancel',
    'export',
    'enrich',
    'harvest',
    'mcp',
    '--help',
    '--version',
    '--preview',
    '--confirm',
    'BRIGHT_DATA_API_KEY',
  ];
  for (const flag of ['--help', '-h']) {
    const result = await invoke([flag]);
    assert.equal(result.code, 0, flag);
    assert.equal(result.stderr, '', flag);
    for (const token of requiredTokens) {
      assert.ok(result.stdout.includes(token), `${flag} usage must include ${token}`);
    }
  }
});

test('--help and -h fail closed on extra arguments including --provider', async () => {
  for (const args of [
    ['--help', '--extra'],
    ['-h', 'extra'],
    ['--help', '--provider', 'bright-data'],
    ['-h', '--provider', 'bright-data'],
  ]) {
    const result = await invoke(args);
    assert.equal(result.code, 1, args.join(' '));
    assert.equal(result.stdout, '', args.join(' '));
    assert.match(result.stderr, /--help does not accept additional arguments/, args.join(' '));
  }
});

test('export with omitted format routes default options and writes JSON to stdout with empty stderr', async () => {
  let routed;
  const result = await invoke(
    ['export', '--checkpoint', 'local.db'],
    stubLibrary({ exportResults: options => { routed = options; return { version: 2, ok: true }; } }),
  );
  assert.equal(result.code, 0);
  assert.deepEqual(routed, { checkpoint: 'local.db' });
  assert.equal(result.stdout, `${JSON.stringify({ version: 2, ok: true })}\n`);
  assert.equal(result.stderr, '');
});

test('export with explicit --format json routes format and writes JSON to stdout with empty stderr', async () => {
  let routed;
  const result = await invoke(
    ['export', '--checkpoint', 'local.db', '--format', 'json'],
    stubLibrary({ exportResults: options => { routed = options; return { version: 2, ok: true }; } }),
  );
  assert.equal(result.code, 0);
  assert.deepEqual(routed, { checkpoint: 'local.db', format: 'json' });
  assert.equal(result.stdout, `${JSON.stringify({ version: 2, ok: true })}\n`);
  assert.equal(result.stderr, '');
});

test('export forwards --inside-only and --dedupe with omitted --format and keeps stderr empty', async () => {
  let routed;
  const result = await invoke(
    ['export', '--checkpoint', 'local.db', '--inside-only', '--dedupe'],
    stubLibrary({ exportResults: options => { routed = options; return { version: 2, filtered: true }; } }),
  );
  assert.equal(result.code, 0);
  assert.deepEqual(routed, { checkpoint: 'local.db', insideOnly: true, dedupe: true });
  assert.equal(result.stdout, `${JSON.stringify({ version: 2, filtered: true })}\n`);
  assert.equal(result.stderr, '');
});

test('export --format jsonl writes raw content to stdout and JSON export_summary to stderr', async () => {
  let routed;
  const summary = { version: 2, type: 'export_summary', format: 'jsonl' };
  const rawContent = '{"candidateId":"p1"}\n{"candidateId":"p2"}\n';
  const result = await invoke(
    ['export', '--checkpoint', 'local.db', '--format', 'jsonl', '--inside-only', '--dedupe'],
    stubLibrary({ exportResults: options => { routed = options; return { format: 'jsonl', content: rawContent, summary }; } }),
  );
  assert.equal(result.code, 0);
  assert.deepEqual(routed, { checkpoint: 'local.db', format: 'jsonl', insideOnly: true, dedupe: true });
  assert.equal(result.stdout, rawContent);
  assert.equal(result.stderr, `${JSON.stringify(summary)}\n`);
});

test('export --format jsonl with zero-row empty content keeps stdout empty and writes summary to stderr', async () => {
  const summary = { version: 2, type: 'export_summary', format: 'jsonl', empty: true };
  const result = await invoke(
    ['export', '--checkpoint', 'local.db', '--format', 'jsonl'],
    stubLibrary({ exportResults: () => ({ format: 'jsonl', content: '', summary }) }),
  );
  assert.equal(result.code, 0);
  assert.equal(result.stdout, '');
  assert.equal(result.stderr, `${JSON.stringify(summary)}\n`);
});

test('export --format csv writes raw CSV text to stdout and JSON export_summary to stderr', async () => {
  let routed;
  const summary = { version: 2, type: 'export_summary', format: 'csv' };
  const rawCsv = 'col1,col2\n"a,b",1\n';
  const result = await invoke(
    ['export', '--checkpoint', 'local.db', '--format', 'csv', '--inside-only', '--dedupe'],
    stubLibrary({ exportResults: options => { routed = options; return { format: 'csv', content: rawCsv, summary }; } }),
  );
  assert.equal(result.code, 0);
  assert.deepEqual(routed, { checkpoint: 'local.db', format: 'csv', insideOnly: true, dedupe: true });
  assert.equal(result.stdout, rawCsv);
  assert.equal(result.stderr, `${JSON.stringify(summary)}\n`);
});

test('export rejects duplicate --inside-only, --dedupe, and --format flags', async () => {
  for (const [args, expected] of [
    [['export', '--checkpoint', 'local.db', '--inside-only', '--inside-only'], /Duplicate option: --inside-only/],
    [['export', '--checkpoint', 'local.db', '--dedupe', '--dedupe'], /Duplicate option: --dedupe/],
    [['export', '--checkpoint', 'local.db', '--format', 'json', '--format', 'jsonl'], /Duplicate option: --format/],
  ]) {
    const result = await invoke(args);
    assert.notEqual(result.code, 0, args.join(' '));
    assert.equal(result.stdout, '', args.join(' '));
    assert.match(result.stderr, expected, args.join(' '));
  }
});

test('export rejects attached values on --inside-only and --dedupe boolean flags', async () => {
  for (const [args, expected] of [
    [['export', '--checkpoint', 'local.db', '--inside-only', 'true'], /Boolean option --inside-only does not take a value: true/],
    [['export', '--checkpoint', 'local.db', '--dedupe', 'false'], /Boolean option --dedupe does not take a value: false/],
  ]) {
    const result = await invoke(args);
    assert.notEqual(result.code, 0, args.join(' '));
    assert.equal(result.stdout, '', args.join(' '));
    assert.match(result.stderr, expected, args.join(' '));
  }
});

test('export rejects unsupported formats including v1, v2, and unknown', async () => {
  for (const format of ['v1', 'v2', 'xml']) {
    const result = await invoke(['export', '--checkpoint', 'local.db', '--format', format]);
    assert.notEqual(result.code, 0, format);
    assert.equal(result.stdout, '', format);
    assert.match(result.stderr, /Unsupported export format/, format);
  }
});

test('non-export subcommands reject --inside-only and --dedupe', async () => {
  for (const flag of ['--inside-only', '--dedupe']) {
    for (const args of [
      [...startArgs, flag],
      [...resumeArgs, flag],
      ['cancel', '--checkpoint', 'local.db', flag],
      ['status', '--checkpoint', 'local.db', flag],
    ]) {
      const result = await invoke(args);
      assert.notEqual(result.code, 0, args.join(' '));
      assert.equal(result.stdout, '', args.join(' '));
      assert.match(result.stderr, new RegExp(`Unknown option: ${flag}`), args.join(' '));
    }
  }
});
