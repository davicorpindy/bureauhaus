#!/usr/bin/env node
/**
 * Bureauhaus v0.17.0 -> Bates (b8s) Automated Migration Bridge
 *
 * Invoked by `b8s update` / `bureauhaus update` (`0.15.x`–`0.16.x`):
 *   node <repo>/scripts/update-steps.mjs --repo <repoDir> [--bates-dir <dir>] [--no-link] [--dry-run]
 *
 * Environment overrides (for testing & custom mirrors):
 *   - BATES_MIGRATE_REPO_URL      Git clone URL (default: https://github.com/davicorpindy/bates.git)
 *   - BATES_MIGRATE_DIR           Target Bates clone directory (overrides --bates-dir & sibling default)
 *   - BATES_MIGRATE_SKIP_SERVICE  Set to "1" to skip OS service uninstall/install/restart
 *   - BATES_MIGRATE_NPM_CMD       Optional npm binary/script override
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DEFAULT_BATES_REPO_URL = 'https://github.com/davicorpindy/bates.git';
const BATES_CLI_PACKAGE_NAME = '@bates/cli';
const UNSAFE_WINDOWS_SHELL_ARG_PATTERN = /[&|<>^%!"';`\r\n]/;
const FORWARDER_MARKER = '// bureauhaus->bates migration forwarder';
const MANUAL_BUILD_HINT =
  'Manual fallback: inside the Bates repo run `npm install && npm run build && npm run build:web && npm link --workspace=@bates/cli`.';

function assertSafeArg(value, label) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`Invalid empty ${label}`);
  }
  if (UNSAFE_WINDOWS_SHELL_ARG_PATTERN.test(value)) {
    throw new Error(`Disallowed shell metacharacters in ${label}: ${value}`);
  }
}

function parseArgs(argv) {
  let repo = null;
  let batesDirArg = null;
  let noLink = false;
  let dryRun = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    assertSafeArg(arg, 'CLI argument');

    if (arg === '--no-link') {
      noLink = true;
    } else if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--repo') {
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        throw new Error('Missing value for --repo');
      }
      assertSafeArg(next, '--repo');
      repo = next;
      i += 1;
    } else if (arg.startsWith('--repo=')) {
      repo = arg.slice('--repo='.length);
      if (!repo) {
        throw new Error('Missing value for --repo');
      }
      assertSafeArg(repo, '--repo');
    } else if (arg === '--bates-dir') {
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        throw new Error('Missing value for --bates-dir');
      }
      assertSafeArg(next, '--bates-dir');
      batesDirArg = next;
      i += 1;
    } else if (arg.startsWith('--bates-dir=')) {
      batesDirArg = arg.slice('--bates-dir='.length);
      if (!batesDirArg) {
        throw new Error('Missing value for --bates-dir');
      }
      assertSafeArg(batesDirArg, '--bates-dir');
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!repo) {
    throw new Error('Missing required --repo <dir> argument');
  }

  const repoDir = path.resolve(repo);
  if (!fs.existsSync(repoDir) || !fs.statSync(repoDir).isDirectory()) {
    throw new Error(`Repository directory does not exist: ${repoDir}`);
  }

  return { repoDir, batesDirArg, noLink, dryRun };
}

function resolveHomeDir() {
  const candidate = process.env.USERPROFILE || process.env.HOME || os.homedir();
  return path.resolve(candidate);
}

function resolveBatesRepoUrl() {
  const raw = process.env.BATES_MIGRATE_REPO_URL?.trim();
  const repoUrl = raw && raw.length > 0 ? raw : DEFAULT_BATES_REPO_URL;
  assertSafeArg(repoUrl, 'BATES_MIGRATE_REPO_URL');
  if (repoUrl.startsWith('-')) {
    throw new Error(`Invalid BATES_MIGRATE_REPO_URL starting with "-": ${repoUrl}`);
  }
  return repoUrl;
}

function resolveBatesDir(repoDir, batesDirArg) {
  const envDir = process.env.BATES_MIGRATE_DIR?.trim();
  if (envDir && envDir.length > 0) {
    assertSafeArg(envDir, 'BATES_MIGRATE_DIR');
    return path.resolve(envDir);
  }
  if (batesDirArg) {
    return path.resolve(batesDirArg);
  }
  return path.join(path.dirname(repoDir), 'bates');
}

function resolveNpmCommand() {
  const custom = process.env.BATES_MIGRATE_NPM_CMD?.trim();
  if (custom && custom.length > 0) {
    assertSafeArg(custom, 'BATES_MIGRATE_NPM_CMD');
    return custom;
  }
  return process.platform === 'win32' ? 'npm.cmd' : 'npm';
}

function formatSpawnError(result) {
  if (result.error) {
    const err = result.error;
    const code =
      'code' in err && typeof err.code === 'string' && err.code.length > 0
        ? err.code
        : null;
    const detail =
      code && !err.message.includes(code) ? `${err.message} (${code})` : err.message;
    return {
      exitCode: typeof result.status === 'number' && result.status !== 0 ? result.status : 1,
      detail,
    };
  }
  if (result.status !== 0) {
    const detail = result.signal
      ? `terminated by signal ${result.signal}`
      : `exited with status ${String(result.status ?? 1)}`;
    return { exitCode: result.status ?? 1, detail };
  }
  return { exitCode: 0, detail: '' };
}

function runCommand(command, args, options = {}) {
  for (const arg of args) {
    if (UNSAFE_WINDOWS_SHELL_ARG_PATTERN.test(arg)) {
      return {
        exitCode: 1,
        stdout: '',
        stderr: `Refused to invoke "${command}" with disallowed shell metacharacters in argument: ${arg}`,
      };
    }
  }

  const useNodeScript =
    /\.(?:mjs|cjs|js)$/i.test(command) && fs.existsSync(command);
  const execCmd = useNodeScript ? process.execPath : command;
  const execArgs = useNodeScript ? [command, ...args] : args;
  const useShell =
    !useNodeScript &&
    process.platform === 'win32' &&
    /\.(?:cmd|bat)$/i.test(path.win32.basename(command));

  const result = spawnSync(execCmd, execArgs, {
    cwd: options.cwd,
    stdio: options.capture ? 'pipe' : 'inherit',
    encoding: options.capture ? 'utf8' : undefined,
    shell: useShell,
  });

  const formatted = formatSpawnError(result);
  return {
    exitCode: formatted.exitCode,
    detail: formatted.detail,
    stdout: typeof result.stdout === 'string' ? result.stdout : '',
    stderr: typeof result.stderr === 'string' ? result.stderr : '',
  };
}

function runNpmStep(npmCmd, args, batesDir, dryRun) {
  for (const arg of args) {
    if (UNSAFE_WINDOWS_SHELL_ARG_PATTERN.test(arg)) {
      return {
        exitCode: 1,
        detail: `Refused to invoke "${npmCmd}" with disallowed shell metacharacters in argument: ${arg}`,
      };
    }
  }

  process.stdout.write(`Running: ${npmCmd} ${args.join(' ')}\n`);
  if (dryRun) {
    return { exitCode: 0, detail: '' };
  }

  return runCommand(npmCmd, args, { cwd: batesDir, capture: false });
}

function ensureBatesCheckout(repoUrl, batesDir, dryRun) {
  if (!fs.existsSync(batesDir)) {
    process.stdout.write(`Cloning Bates from ${repoUrl} -> ${batesDir}\n`);
    if (dryRun) {
      return;
    }
    fs.mkdirSync(path.dirname(batesDir), { recursive: true });
    const cloneRes = runCommand('git', ['clone', '--', repoUrl, batesDir]);
    if (cloneRes.exitCode !== 0) {
      throw new Error(
        `Failed to clone Bates repository (${repoUrl} -> ${batesDir}): ${cloneRes.detail}`,
      );
    }
    return;
  }

  if (!fs.statSync(batesDir).isDirectory()) {
    throw new Error(
      `Target Bates path exists and is not a directory: ${batesDir}. Move or remove it before migrating.`,
    );
  }

  if (!fs.existsSync(path.join(batesDir, '.git'))) {
    throw new Error(
      `Target Bates directory exists but is not a git repository: ${batesDir}. Remove or pass --bates-dir <dir> to choose another location.`,
    );
  }

  const originRes = runCommand('git', ['-C', batesDir, 'remote', 'get-url', 'origin'], {
    capture: true,
  });
  if (originRes.exitCode !== 0) {
    throw new Error(
      `Existing git repository at ${batesDir} has no valid 'origin' remote: ${originRes.stderr.trim() || originRes.detail}`,
    );
  }

  const originUrl = originRes.stdout.trim();
  const isBatesOrigin =
    originUrl === repoUrl || originUrl.toLowerCase().includes('bates');
  if (!isBatesOrigin) {
    throw new Error(
      `Existing git repository at ${batesDir} points to unrelated origin "${originUrl}" (expected Bates). Choose another directory with --bates-dir <dir>.`,
    );
  }

  const statusRes = runCommand('git', ['-C', batesDir, 'status', '--porcelain'], {
    capture: true,
  });
  if (statusRes.exitCode !== 0) {
    throw new Error(
      `Failed to inspect git status in ${batesDir}: ${statusRes.stderr.trim() || statusRes.detail}`,
    );
  }

  if (statusRes.stdout.trim().length > 0) {
    process.stderr.write(
      `Warning: ${batesDir} has uncommitted local changes; skipping \`git pull --ff-only\` to avoid clobbering work.\n`,
    );
    return;
  }

  process.stdout.write(`Fast-forwarding Bates checkout in ${batesDir}\n`);
  if (dryRun) {
    return;
  }
  const pullRes = runCommand('git', ['-C', batesDir, 'pull', '--ff-only']);
  if (pullRes.exitCode !== 0) {
    throw new Error(
      `Failed to fast-forward Bates checkout in ${batesDir}: ${pullRes.detail}`,
    );
  }
}

function copyFileIfMissing(src, dest, mode) {
  if (!fs.existsSync(src) || !fs.statSync(src).isFile()) {
    return 'missing-src';
  }
  if (fs.existsSync(dest)) {
    return 'already-exists';
  }
  fs.copyFileSync(src, dest);
  if (mode !== undefined && process.platform !== 'win32') {
    fs.chmodSync(dest, mode);
  }
  return 'copied';
}

function migrateUserState(homeDir, dryRun) {
  const legacyDir = path.join(homeDir, '.bureauhaus');
  const batesStateDir = path.join(homeDir, '.bates');

  process.stdout.write(`Migrating state: ${legacyDir} -> ${batesStateDir}\n`);
  if (dryRun) {
    for (const fileName of ['auth-token', 'projects.json']) {
      const src = path.join(legacyDir, fileName);
      const dest = path.join(batesStateDir, fileName);
      if (fs.existsSync(src) && !fs.existsSync(dest)) {
        process.stdout.write(`  [dry-run] Would copy ${src} -> ${dest}\n`);
      }
    }
    return;
  }

  fs.mkdirSync(batesStateDir, { recursive: true });
  const files = [
    { name: 'auth-token', mode: 0o600 },
    { name: 'projects.json', mode: undefined },
  ];
  for (const { name, mode } of files) {
    const src = path.join(legacyDir, name);
    const dest = path.join(batesStateDir, name);
    const outcome = copyFileIfMissing(src, dest, mode);
    if (outcome === 'copied') {
      process.stdout.write(`  Copied ${name} -> ${dest}\n`);
    } else if (outcome === 'already-exists') {
      process.stdout.write(`  Kept existing ${dest}\n`);
    }
  }
}

function isForwarderScript(filePath) {
  try {
    const content = fs.readFileSync(filePath, 'utf8');
    return content.includes(FORWARDER_MARKER);
  } catch {
    return false;
  }
}

function uninstallLegacyService(repoDir, dryRun, skipService) {
  const legacyCli = path.join(repoDir, 'packages', 'cli', 'dist', 'index.js');
  if (skipService) {
    process.stdout.write(
      'Skipping legacy Bureauhaus service uninstall (BATES_MIGRATE_SKIP_SERVICE=1).\n',
    );
    return;
  }
  if (!fs.existsSync(legacyCli)) {
    return;
  }
  if (isForwarderScript(legacyCli)) {
    process.stdout.write(
      'Legacy CLI entrypoint is already a Bates forwarder; skipping legacy service uninstall.\n',
    );
    return;
  }

  process.stdout.write('Checking legacy Bureauhaus OS service status...\n');
  if (dryRun) {
    process.stdout.write(
      `  [dry-run] Would inspect \`node ${legacyCli} service status --json\` and uninstall if installed\n`,
    );
    return;
  }

  const statusRes = runCommand(process.execPath, [legacyCli, 'service', 'status', '--json'], {
    cwd: repoDir,
    capture: true,
  });
  if (statusRes.exitCode !== 0) {
    process.stderr.write(
      `Warning: could not query legacy service status (exited ${String(statusRes.exitCode)}); skipping uninstall.\n`,
    );
    return;
  }

  let parsed = null;
  try {
    parsed = JSON.parse(statusRes.stdout.trim());
  } catch {
    parsed = null;
  }

  const isLegacyInstalled = Boolean(parsed && parsed.installed === true);
  if (!isLegacyInstalled) {
    process.stdout.write('No legacy Bureauhaus OS service installed.\n');
    return;
  }

  process.stdout.write('Uninstalling legacy Bureauhaus OS service...\n');
  const uninstallRes = runCommand(process.execPath, [legacyCli, 'service', 'uninstall'], {
    cwd: repoDir,
    capture: true,
  });
  if (uninstallRes.exitCode !== 0) {
    const detail = uninstallRes.stderr.trim() || uninstallRes.stdout.trim() || uninstallRes.detail;
    process.stderr.write(
      `Warning: legacy \`service uninstall\` exited ${String(uninstallRes.exitCode)}: ${detail}\n`,
    );
  }
}

function buildAndLinkBates(batesDir, noLink, dryRun) {
  const npmCmd = resolveNpmCommand();
  const requiredSteps = [['install'], ['run', 'build'], ['run', 'build:web']];
  for (const args of requiredSteps) {
    const res = runNpmStep(npmCmd, args, batesDir, dryRun);
    if (res.exitCode !== 0) {
      throw new Error(
        `Bates build step failed (${npmCmd} ${args.join(' ')}): ${res.detail}\n${MANUAL_BUILD_HINT}`,
      );
    }
  }

  if (!noLink) {
    const linkArgs = ['link', `--workspace=${BATES_CLI_PACKAGE_NAME}`];
    const linkRes = runNpmStep(npmCmd, linkArgs, batesDir, dryRun);
    if (linkRes.exitCode !== 0) {
      process.stderr.write(
        `Warning: npm link --workspace=${BATES_CLI_PACKAGE_NAME} exited ${String(linkRes.exitCode)}; run it manually if global b8s/bates shims need refreshing.\n`,
      );
    }
  }
}

function installAndStartBatesService(batesDir, dryRun, skipService) {
  const batesCli = path.join(batesDir, 'packages', 'cli', 'dist', 'index.js');
  if (skipService) {
    process.stdout.write(
      'Skipping Bates OS service install/restart (BATES_MIGRATE_SKIP_SERVICE=1).\n',
    );
    return;
  }

  process.stdout.write('Installing and starting Bates OS service...\n');
  if (dryRun) {
    process.stdout.write(
      `  [dry-run] Would run \`node ${batesCli} service install\` and \`service restart\`\n`,
    );
    return;
  }

  if (!fs.existsSync(batesCli)) {
    process.stderr.write(
      `Warning: built Bates CLI entrypoint not found at ${batesCli}; skipping service install.\n`,
    );
    return;
  }

  const manualServiceHint = `Run manually (as Administrator on Windows if needed): node "${batesCli}" service install && node "${batesCli}" service restart`;

  const installRes = runCommand(process.execPath, [batesCli, 'service', 'install'], {
    cwd: batesDir,
    capture: true,
  });
  if (installRes.exitCode !== 0) {
    const detail = installRes.stderr.trim() || installRes.stdout.trim() || installRes.detail;
    const isPermError = /access is denied|eacces|eperm/i.test(detail);
    process.stderr.write(
      `Warning: Bates \`service install\` failed${isPermError ? ' (permission denied)' : ''}: ${detail}\n${manualServiceHint}\n`,
    );
    return;
  }

  const restartRes = runCommand(process.execPath, [batesCli, 'service', 'restart'], {
    cwd: batesDir,
    capture: true,
  });
  if (restartRes.exitCode !== 0) {
    const detail = restartRes.stderr.trim() || restartRes.stdout.trim() || restartRes.detail;
    process.stderr.write(
      `Warning: Bates \`service restart\` failed: ${detail}\n${manualServiceHint}\n`,
    );
  }
}

function normalizePathForMatch(value) {
  const replaced = value.replace(/\\/g, '/').replace(/\/+/g, '/');
  return process.platform === 'win32' ? replaced.toLowerCase() : replaced;
}

function updateMcpConfig(homeDir, repoDir, batesDir, dryRun) {
  const mcpConfigPath = path.join(homeDir, '.gemini', 'config', 'mcp_config.json');
  if (!fs.existsSync(mcpConfigPath)) {
    return;
  }

  let raw;
  try {
    raw = fs.readFileSync(mcpConfigPath, 'utf8');
  } catch (error) {
    process.stderr.write(
      `Warning: could not read ${mcpConfigPath}: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    return;
  }

  const cleanRaw = raw.startsWith('\uFEFF') ? raw.slice(1) : raw;
  let config;
  try {
    config = JSON.parse(cleanRaw);
  } catch (error) {
    process.stderr.write(
      `Warning: skipping invalid JSON in ${mcpConfigPath}: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    return;
  }

  if (
    config === null ||
    typeof config !== 'object' ||
    Array.isArray(config) ||
    config.mcpServers === null ||
    typeof config.mcpServers !== 'object' ||
    Array.isArray(config.mcpServers)
  ) {
    return;
  }

  const legacyCliTarget = normalizePathForMatch(
    path.join(repoDir, 'packages', 'cli', 'dist', 'index.js'),
  );
  const batesCliReplacement = path.join(batesDir, 'packages', 'cli', 'dist', 'index.js');

  let changed = false;
  const rewriteIfMatch = (value) => {
    if (typeof value !== 'string') {
      return value;
    }
    if (normalizePathForMatch(value) === legacyCliTarget) {
      changed = true;
      return batesCliReplacement;
    }
    return value;
  };

  for (const entry of Object.values(config.mcpServers)) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      continue;
    }
    if (typeof entry.command === 'string') {
      entry.command = rewriteIfMatch(entry.command);
    }
    if (Array.isArray(entry.args)) {
      entry.args = entry.args.map((arg) => rewriteIfMatch(arg));
    }
  }

  if (!changed) {
    return;
  }

  process.stdout.write(`Updating MCP config: ${mcpConfigPath}\n`);
  if (dryRun) {
    process.stdout.write(
      `  [dry-run] Would rewrite Bureauhaus CLI path references to ${batesCliReplacement} (UTF-8 without BOM)\n`,
    );
    return;
  }

  fs.writeFileSync(mcpConfigPath, `${JSON.stringify(config, null, 2)}\n`, 'utf8');
}

function buildForwarderSource(batesCliEntry) {
  return `#!/usr/bin/env node
${FORWARDER_MARKER}
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';

const BATES_CLI_ENTRY = ${JSON.stringify(batesCliEntry)};

function filterArgs(argv) {
  const filtered = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--expected-version') {
      i += 1;
      continue;
    }
    if (arg.startsWith('--expected-version=')) {
      continue;
    }
    filtered.push(arg);
  }
  return filtered;
}

if (!fs.existsSync(BATES_CLI_ENTRY)) {
  process.stderr.write(
    \`Error: Migrated Bates CLI entrypoint not found at \${BATES_CLI_ENTRY}.\\n\` +
      'Run \`npm run build\` inside your Bates repository or check .bates-migrated.json.\\n',
  );
  process.exit(1);
}

const args = filterArgs(process.argv.slice(2));
const result = spawnSync(process.execPath, [BATES_CLI_ENTRY, ...args], {
  stdio: 'inherit',
});

if (result.error) {
  process.stderr.write(
    \`Error launching Bates CLI (\${BATES_CLI_ENTRY}): \${result.error.message}\\n\`,
  );
  process.exit(1);
}

process.exit(result.status ?? (result.signal ? 1 : 0));
`;
}

function writeReceiptAndForwarder(repoDir, batesDir, repoUrl, dryRun) {
  const receiptPath = path.join(repoDir, '.bates-migrated.json');
  const legacyCliPath = path.join(repoDir, 'packages', 'cli', 'dist', 'index.js');
  const batesCliEntry = path.join(batesDir, 'packages', 'cli', 'dist', 'index.js');

  process.stdout.write(`Writing migration receipt: ${receiptPath}\n`);
  process.stdout.write(`Installing CLI forwarder: ${legacyCliPath} -> ${batesCliEntry}\n`);

  if (dryRun) {
    return;
  }

  const receipt = {
    migratedFrom: '0.17.0',
    batesRepo: batesDir,
    batesUrl: repoUrl,
    migratedAt: new Date().toISOString(),
  };
  fs.writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`, 'utf8');

  fs.mkdirSync(path.dirname(legacyCliPath), { recursive: true });
  fs.writeFileSync(legacyCliPath, buildForwarderSource(batesCliEntry), 'utf8');
  if (process.platform !== 'win32') {
    fs.chmodSync(legacyCliPath, 0o755);
  }
}

function printCompletionBanner(homeDir, batesDir, dryRun) {
  const batesStateDir = path.join(homeDir, '.bates');
  const prefix = dryRun ? '[DRY RUN] Planned migration' : 'Migration complete';
  process.stdout.write(
    `\n=== Bureauhaus -> Bates (${prefix}) ===\n` +
      `  Bates repository: ${batesDir}\n` +
      `  Bates state dir:  ${batesStateDir}\n` +
      `  Global CLI:       b8s / bates (@bates/cli)\n` +
      '  Next step:        Restart any open Antigravity, Claude, Codex, or terminal sessions\n' +
      '                    to pick up the updated MCP configuration and global `b8s` binary.\n',
  );
}

function main() {
  let parsed;
  try {
    parsed = parseArgs(process.argv.slice(2));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`Error: ${message}\n`);
    process.stderr.write(
      'Usage: node scripts/update-steps.mjs --repo <dir> [--bates-dir <dir>] [--no-link] [--dry-run]\n',
    );
    process.exit(1);
  }

  const { repoDir, batesDirArg, noLink, dryRun } = parsed;

  let repoUrl;
  let batesDir;
  try {
    repoUrl = resolveBatesRepoUrl();
    batesDir = resolveBatesDir(repoDir, batesDirArg);
  } catch (error) {
    process.stderr.write(
      `Error: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exit(1);
  }

  const homeDir = resolveHomeDir();
  const skipService = process.env.BATES_MIGRATE_SKIP_SERVICE === '1';

  try {
    ensureBatesCheckout(repoUrl, batesDir, dryRun);
    migrateUserState(homeDir, dryRun);
    uninstallLegacyService(repoDir, dryRun, skipService);
    buildAndLinkBates(batesDir, noLink, dryRun);
    installAndStartBatesService(batesDir, dryRun, skipService);
    updateMcpConfig(homeDir, repoDir, batesDir, dryRun);
    writeReceiptAndForwarder(repoDir, batesDir, repoUrl, dryRun);
    printCompletionBanner(homeDir, batesDir, dryRun);
  } catch (error) {
    process.stderr.write(
      `Migration failed: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exit(1);
  }
}

main();
