import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  '..',
);
const SOURCE_UPDATE_STEPS = path.join(REPO_ROOT, 'scripts', 'update-steps.mjs');

const tempDirs: string[] = [];

async function makeTempDir(prefix = 'bureauhaus-migrate-test-'): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function runNodeScript(
  scriptPath: string,
  args: string[],
  envOverrides: Record<string, string | undefined>,
  cwd?: string,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const [key, val] of Object.entries(envOverrides)) {
    if (val === undefined) {
      delete env[key];
    } else {
      env[key] = val;
    }
  }

  try {
    const res = await execFileAsync(process.execPath, [scriptPath, ...args], {
      cwd,
      env,
    });
    return { exitCode: 0, stdout: res.stdout, stderr: res.stderr };
  } catch (error) {
    const err = error as { code?: number; stdout?: string; stderr?: string };
    return {
      exitCode: typeof err.code === 'number' ? err.code : 1,
      stdout: err.stdout ?? '',
      stderr: err.stderr ?? '',
    };
  }
}

async function runGit(args: string[], cwd?: string): Promise<string> {
  const res = await execFileAsync('git', args, { cwd });
  return res.stdout;
}

async function createMockBatesRemote(rootDir: string): Promise<string> {
  const bareRepo = path.join(rootDir, 'bates-remote.git');
  const seedRepo = path.join(rootDir, 'bates-seed');

  await runGit(['init', '--bare', bareRepo]);
  await runGit(['clone', bareRepo, seedRepo]);

  await fs.mkdir(path.join(seedRepo, 'packages', 'cli', 'dist'), { recursive: true });
  await fs.writeFile(
    path.join(seedRepo, 'package.json'),
    `${JSON.stringify(
      {
        name: 'bates',
        version: '1.2.0',
        type: 'module',
        scripts: {
          build: 'node -e "process.exit(0)"',
          'build:web': 'node -e "process.exit(0)"',
        },
      },
      null,
      2,
    )}\n`,
    'utf8',
  );

  const mockCliScript = [
    'const args = process.argv.slice(2);',
    "if (args[0] === 'service' && args[1] === 'restart') {",
    "  if (args.includes('--expected-version')) {",
    '    process.stderr.write("unexpected --expected-version flag\\n");',
    '    process.exit(2);',
    '  }',
    '  process.stdout.write(JSON.stringify({ restarted: true, version: "1.2.0", pid: 4242 }) + "\\n");',
    '  process.exit(0);',
    '}',
    'process.stdout.write(JSON.stringify({ args }) + "\\n");',
    '',
  ].join('\n');
  await fs.writeFile(
    path.join(seedRepo, 'packages', 'cli', 'dist', 'index.js'),
    mockCliScript,
    'utf8',
  );

  await runGit(['add', '.'], seedRepo);
  await runGit(
    ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'init mock bates'],
    seedRepo,
  );
  await runGit(['push', 'origin', 'HEAD'], seedRepo);

  return bareRepo;
}

async function createTempBureauhausRepo(rootDir: string): Promise<string> {
  const repoDir = path.join(rootDir, 'bureauhaus');
  await fs.mkdir(path.join(repoDir, 'scripts'), { recursive: true });
  await fs.mkdir(path.join(repoDir, 'packages', 'cli', 'dist'), { recursive: true });
  await fs.copyFile(SOURCE_UPDATE_STEPS, path.join(repoDir, 'scripts', 'update-steps.mjs'));
  await fs.writeFile(
    path.join(repoDir, 'packages', 'cli', 'dist', 'index.js'),
    'console.log("legacy bureauhaus cli");\n',
    'utf8',
  );
  return repoDir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }
});

describe('v0.17.0 migration bridge (scripts/update-steps.mjs)', () => {
  it('supports --dry-run with zero filesystem mutations while printing planned steps', async () => {
    const sandbox = await makeTempDir('bureauhaus-dry-run-');
    const tmpHome = path.join(sandbox, 'home');
    const tmpRepo = await createTempBureauhausRepo(sandbox);
    const tmpBates = path.join(sandbox, 'bates-target');

    await fs.mkdir(path.join(tmpHome, '.bureauhaus'), { recursive: true });
    await fs.writeFile(path.join(tmpHome, '.bureauhaus', 'auth-token'), 'tok-dry\n', 'utf8');
    await fs.writeFile(
      path.join(tmpHome, '.bureauhaus', 'projects.json'),
      JSON.stringify({ projects: [{ id: 'p1', dbPath: '/tmp/p1/.bureauhaus/bureauhaus.db' }] }),
      'utf8',
    );
    await fs.mkdir(path.join(tmpHome, '.gemini', 'config'), { recursive: true });
    const originalMcp = `\uFEFF${JSON.stringify({
      mcpServers: {
        bureauhaus: {
          command: process.execPath,
          args: [path.join(tmpRepo, 'packages', 'cli', 'dist', 'index.js'), 'mcp'],
        },
      },
    })}`;
    const mcpPath = path.join(tmpHome, '.gemini', 'config', 'mcp_config.json');
    await fs.writeFile(mcpPath, originalMcp, 'utf8');

    const res = await runNodeScript(
      path.join(tmpRepo, 'scripts', 'update-steps.mjs'),
      ['--repo', tmpRepo, '--bates-dir', tmpBates, '--dry-run'],
      {
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        BATES_MIGRATE_SKIP_SERVICE: '1',
      },
    );

    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain('Cloning Bates');
    expect(res.stdout).toContain('Migrating state');
    expect(res.stdout).toContain('npm install');
    expect(res.stdout).toContain('npm run build');
    expect(res.stdout).toContain('npm run build:web');
    expect(res.stdout).toContain('npm link --workspace=@bates/cli');
    expect(res.stdout).toContain('Writing migration receipt');
    expect(res.stdout).toContain('[DRY RUN]');

    await expect(fs.stat(tmpBates)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.stat(path.join(tmpHome, '.bates'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.stat(path.join(tmpRepo, '.bates-migrated.json'))).rejects.toMatchObject({
      code: 'ENOENT',
    });
    expect(await fs.readFile(mcpPath, 'utf8')).toBe(originalMcp);
    expect(
      await fs.readFile(path.join(tmpRepo, 'packages', 'cli', 'dist', 'index.js'), 'utf8'),
    ).toBe('console.log("legacy bureauhaus cli");\n');
  });

  it('executes full E2E migration, strips BOM/updates MCP paths, and forwards CLI args', async () => {
    const sandbox = await makeTempDir('bureauhaus-e2e-migrate-');
    const tmpHome = path.join(sandbox, 'home');
    const bareRemote = await createMockBatesRemote(sandbox);
    const tmpRepo = await createTempBureauhausRepo(sandbox);
    const tmpBates = path.join(sandbox, 'bates-target');

    await fs.mkdir(path.join(tmpHome, '.bureauhaus'), { recursive: true });
    await fs.writeFile(path.join(tmpHome, '.bureauhaus', 'auth-token'), 'secret-token-123\n', 'utf8');
    const projectsPayload = JSON.stringify(
      {
        projects: [
          { id: 'clovis', path: '/tmp/clovis', dbPath: '/tmp/clovis/.bureauhaus/bureauhaus.db' },
        ],
      },
      null,
      2,
    );
    await fs.writeFile(path.join(tmpHome, '.bureauhaus', 'projects.json'), projectsPayload, 'utf8');

    const mcpDir = path.join(tmpHome, '.gemini', 'config');
    const mcpPath = path.join(mcpDir, 'mcp_config.json');
    await fs.mkdir(mcpDir, { recursive: true });
    const winStyleLegacyCli = `${tmpRepo.replace(/\//g, '\\')}\\packages\\cli\\dist\\index.js`;
    const posixStyleLegacyCli = `${tmpRepo.replace(/\\/g, '/')}/packages/cli/dist/index.js`;
    const mcpInitial = {
      mcpServers: {
        bureauhausWin: {
          command: 'node',
          args: [winStyleLegacyCli, 'mcp', '--db', '/some/db.sqlite'],
        },
        bureauhausPosix: {
          command: posixStyleLegacyCli,
          args: ['mcp'],
        },
        unrelated: {
          command: 'npx',
          args: ['-y', 'other-mcp'],
        },
      },
    };
    await fs.writeFile(mcpPath, `\uFEFF${JSON.stringify(mcpInitial, null, 2)}`, 'utf8');

    const npmLogPath = path.join(sandbox, 'npm-calls.json');
    const mockNpmScript = path.join(sandbox, 'mock-npm.mjs');
    await fs.writeFile(
      mockNpmScript,
      [
        "import fs from 'node:fs';",
        `const logPath = ${JSON.stringify(npmLogPath)};`,
        'const existing = fs.existsSync(logPath) ? JSON.parse(fs.readFileSync(logPath, "utf8")) : [];',
        'existing.push(process.argv.slice(2));',
        'fs.writeFileSync(logPath, JSON.stringify(existing, null, 2));',
        '',
      ].join('\n'),
      'utf8',
    );

    const migrateRes = await runNodeScript(
      path.join(tmpRepo, 'scripts', 'update-steps.mjs'),
      ['--repo', tmpRepo, '--bates-dir', tmpBates],
      {
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        BATES_MIGRATE_REPO_URL: bareRemote,
        BATES_MIGRATE_SKIP_SERVICE: '1',
        BATES_MIGRATE_NPM_CMD: mockNpmScript,
      },
    );

    expect(migrateRes.exitCode, migrateRes.stderr).toBe(0);
    expect(migrateRes.stdout).toContain('Migration complete');

    // 1. Cloned Bates repo cleanly
    const batesPkg = JSON.parse(
      await fs.readFile(path.join(tmpBates, 'package.json'), 'utf8'),
    ) as { name: string; version: string };
    expect(batesPkg).toMatchObject({ name: 'bates', version: '1.2.0' });

    // 2. Mocked npm invocations
    const npmCalls = JSON.parse(await fs.readFile(npmLogPath, 'utf8')) as string[][];
    expect(npmCalls).toEqual([
      ['install'],
      ['run', 'build'],
      ['run', 'build:web'],
      ['link', '--workspace=@bates/cli'],
    ]);

    // 3. State migrated non-destructively to ~/.bates
    const migratedTokenPath = path.join(tmpHome, '.bates', 'auth-token');
    expect(await fs.readFile(migratedTokenPath, 'utf8')).toBe('secret-token-123\n');
    if (process.platform !== 'win32') {
      const stat = await fs.stat(migratedTokenPath);
      expect(stat.mode & 0o777).toBe(0o600);
    }
    expect(
      await fs.readFile(path.join(tmpHome, '.bates', 'projects.json'), 'utf8'),
    ).toBe(projectsPayload);

    // 4. BOM stripped & MCP paths updated while preserving --db and unrelated servers
    const updatedMcpRaw = await fs.readFile(mcpPath, 'utf8');
    expect(updatedMcpRaw.startsWith('{')).toBe(true);
    expect(updatedMcpRaw.endsWith('\n')).toBe(true);
    const updatedMcp = JSON.parse(updatedMcpRaw) as {
      mcpServers: Record<string, { command: string; args: string[] }>;
    };
    const expectedBatesCli = path.join(tmpBates, 'packages', 'cli', 'dist', 'index.js');
    expect(updatedMcp.mcpServers.bureauhausWin).toEqual({
      command: 'node',
      args: [expectedBatesCli, 'mcp', '--db', '/some/db.sqlite'],
    });
    expect(updatedMcp.mcpServers.bureauhausPosix).toEqual({
      command: expectedBatesCli,
      args: ['mcp'],
    });
    expect(updatedMcp.mcpServers.unrelated).toEqual({
      command: 'npx',
      args: ['-y', 'other-mcp'],
    });

    // 5. Receipt marker written
    const receipt = JSON.parse(
      await fs.readFile(path.join(tmpRepo, '.bates-migrated.json'), 'utf8'),
    ) as { migratedFrom: string; batesRepo: string; batesUrl: string; migratedAt: string };
    expect(receipt.migratedFrom).toBe('0.17.0');
    expect(receipt.batesRepo).toBe(tmpBates);
    expect(receipt.batesUrl).toBe(bareRemote);
    expect(Number.isNaN(Date.parse(receipt.migratedAt))).toBe(false);

    // 6. CLI forwarder strips --expected-version and forwards service restart
    const legacyCliEntry = path.join(tmpRepo, 'packages', 'cli', 'dist', 'index.js');
    const restartFwd = await runNodeScript(
      legacyCliEntry,
      ['service', 'restart', '--if-running', '--json', '--expected-version', '0.17.0'],
      { HOME: tmpHome, USERPROFILE: tmpHome },
    );
    expect(restartFwd.exitCode, restartFwd.stderr).toBe(0);
    expect(JSON.parse(restartFwd.stdout.trim())).toEqual({
      restarted: true,
      version: '1.2.0',
      pid: 4242,
    });

    // 7. CLI forwarder preserves exact args for MCP stdio invocation
    const mcpFwd = await runNodeScript(
      legacyCliEntry,
      ['mcp', '--db', '/some/db.sqlite'],
      { HOME: tmpHome, USERPROFILE: tmpHome },
    );
    expect(mcpFwd.exitCode, mcpFwd.stderr).toBe(0);
    expect(JSON.parse(mcpFwd.stdout.trim())).toEqual({
      args: ['mcp', '--db', '/some/db.sqlite'],
    });
  });

  it('fails closed when batesDir is an existing non-git or unrelated directory without clobbering', async () => {
    const sandbox = await makeTempDir('bureauhaus-fail-closed-');
    const tmpHome = path.join(sandbox, 'home');
    const tmpRepo = await createTempBureauhausRepo(sandbox);
    const nonGitBatesDir = path.join(sandbox, 'unrelated-dir');

    await fs.mkdir(nonGitBatesDir, { recursive: true });
    await fs.writeFile(path.join(nonGitBatesDir, 'keep-me.txt'), 'important data\n', 'utf8');

    const res = await runNodeScript(
      path.join(tmpRepo, 'scripts', 'update-steps.mjs'),
      ['--repo', tmpRepo, '--bates-dir', nonGitBatesDir],
      {
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        BATES_MIGRATE_SKIP_SERVICE: '1',
      },
    );

    expect(res.exitCode).not.toBe(0);
    expect(res.stderr).toContain('not a git repository');
    expect(await fs.readFile(path.join(nonGitBatesDir, 'keep-me.txt'), 'utf8')).toBe(
      'important data\n',
    );
    await expect(fs.stat(path.join(tmpHome, '.bates'))).rejects.toMatchObject({ code: 'ENOENT' });

    // Also fail closed when batesDir is a git repo pointing to an unrelated origin
    const unrelatedGitDir = path.join(sandbox, 'unrelated-git');
    await runGit(['init', unrelatedGitDir]);
    await runGit(['remote', 'add', 'origin', 'https://example.com/other/project.git'], unrelatedGitDir);

    const unrelatedRes = await runNodeScript(
      path.join(tmpRepo, 'scripts', 'update-steps.mjs'),
      ['--repo', tmpRepo, '--bates-dir', unrelatedGitDir],
      {
        HOME: tmpHome,
        USERPROFILE: tmpHome,
        BATES_MIGRATE_SKIP_SERVICE: '1',
      },
    );

    expect(unrelatedRes.exitCode).not.toBe(0);
    expect(unrelatedRes.stderr).toContain('unrelated origin');
  });
});
