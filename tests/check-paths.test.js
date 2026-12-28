'use strict';

const { test, run, assert } = require('./_lib/tinytest');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { findSymlinks, assertPhysicalDirectory, ensurePhysicalDirectory } = require('../scripts/lib/bounded-filesystem');
const { fingerprintPath } = require('../scripts/lib/content-fingerprint');
const { sanitizeMarkdownLinks, CANONICAL_REPOSITORY_URL } = require('../scripts/lib/markdown-link-sanitizer');

// --- check paths ---

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'bin', 'dhpk');

function git(cwd, args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  assert.strictEqual(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`);
  return result;
}

function createWorkspace() {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-check-paths-'));
  git(workspace, ['init', '--quiet']);
  git(workspace, ['config', 'user.name', 'check-paths-test']);
  git(workspace, ['config', 'user.email', 'check-paths-test@example.invalid']);
  fs.writeFileSync(path.join(workspace, '.gitignore'), '.env\n*.pem\n');
  git(workspace, ['add', '.gitignore']);
  git(workspace, ['commit', '--quiet', '-m', 'initial workspace']);
  return workspace;
}

function withWorkspace(callback) {
  const workspace = createWorkspace();
  try {
    callback(workspace);
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
}

function invoke(workspace, args = []) {
  return spawnSync('bash', [CLI, 'check', 'paths', '--workspace', workspace, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 30000,
  });
}

function commitPath(workspace, filePath, message) {
  git(workspace, ['add', '-f', filePath]);
  git(workspace, ['commit', '--quiet', '-m', message]);
}

function validPolicy(protectedPaths) {
  return JSON.stringify({
    version: 1,
    protected: protectedPaths,
    writable: [],
    read: [],
    network: [],
    env: [],
    capabilities: [],
  });
}

test('checkPaths_defaultPolicy_reportsIgnoredPathsAndExemptsTemplatesWithoutReadingContent', () => {
  withWorkspace((workspace) => {
    fs.writeFileSync(path.join(workspace, '.env'), 'CANARY_PATHS_SECRET_1925');
    fs.mkdirSync(path.join(workspace, 'a', 'b'), { recursive: true });
    fs.writeFileSync(path.join(workspace, 'a', 'b', 'k.pem'), 'CANARY_PATHS_SECRET_1925');
    fs.writeFileSync(path.join(workspace, '.env.example'), 'template');
    fs.writeFileSync(path.join(workspace, '.env.sample'), 'template');
    fs.writeFileSync(path.join(workspace, '.env.dist'), 'template');
    fs.writeFileSync(path.join(workspace, '.env.template'), 'template');
    fs.writeFileSync(path.join(workspace, 'my.cnf'), 'default');
    fs.writeFileSync(path.join(workspace, 'debian.cnf'), 'default');
    fs.writeFileSync(path.join(workspace, 'id_rsa_work'), 'default');
    fs.writeFileSync(path.join(workspace, 'credentials-prod'), 'default');
    const result = invoke(workspace);
    assert.strictEqual(result.status, 1, result.stderr);
    assert.strictEqual(result.stdout, '.env\na/b/k.pem\ncredentials-prod\ndebian.cnf\nid_rsa_work\nmy.cnf\n');
    assert.strictEqual(result.stderr, '');
    assert.strictEqual(result.stdout.includes('CANARY_PATHS_SECRET_1925'), false);
    assert.strictEqual(result.stderr.includes('CANARY_PATHS_SECRET_1925'), false);
  });
});

test('checkPaths_historyRejectsDepthOneClone', () => {
  withWorkspace((root) => {
    git(root, ['commit', '--allow-empty', '-m', 'second']);
    git(root, ['clone', '--no-local', '--depth=1', '.', 'clone']);
    const result = invoke(path.join(root, 'clone'), ['--history']);
    assert.strictEqual(result.status, 2);
    assert.match(result.stderr, /history is incomplete.*git fetch --unshallow/);
  });
});

test('checkPaths_historyIgnoresReplacementGrafts', () => {
  withWorkspace((root) => {
    fs.writeFileSync(path.join(root, '.env'), '');
    commitPath(root, '.env', 'add protected file');
    git(root, ['rm', '.env']);
    git(root, ['commit', '--quiet', '-m', 'remove protected file']);
    git(root, ['replace', '--graft', 'HEAD']);
    const result = invoke(root, ['--history']);
    assert.strictEqual(result.status, 1, result.stderr);
    assert.strictEqual(result.stdout, '.env\n');
    assert.match(result.stderr, /refs\/replace\/.*ignored/);
  });
});

test('checkPaths_matchesEmptySelectedDirectory', () => {
  withWorkspace((root) => {
    fs.writeFileSync(path.join(root, '.agent-safety.json'), validPolicy(['vault/**']));
    commitPath(root, '.agent-safety.json', 'protect vault');
    const vault = path.join(root, 'vault');
    fs.mkdirSync(vault);
    const result = invoke(vault);
    assert.strictEqual(result.status, 1, result.stderr);
    assert.strictEqual(result.stdout, 'vault\n');
  });
});

test('checkPaths_historyMatchesRemovedParentOnce', () => {
  withWorkspace((root) => {
    fs.writeFileSync(path.join(root, '.agent-safety.json'), validPolicy(['secrets']));
    commitPath(root, '.agent-safety.json', 'protect literal directory');
    fs.mkdirSync(path.join(root, 'secrets', 'nested'), { recursive: true });
    fs.writeFileSync(path.join(root, 'secrets/key'), '');
    fs.writeFileSync(path.join(root, 'secrets/nested/key'), '');
    commitPath(root, 'secrets', 'add keys');
    git(root, ['rm', '-r', 'secrets']);
    git(root, ['commit', '--quiet', '-m', 'remove keys']);
    const result = invoke(root, ['--history']);
    assert.strictEqual(result.status, 1, result.stderr);
    assert.strictEqual(result.stdout, 'secrets\n');
  });
});

test('checkPaths_historyRejectsGrafts', () => {
  withWorkspace((root) => {
    fs.writeFileSync(path.join(root, '.git/info/grafts'), git(root, ['rev-parse', 'HEAD']).stdout);
    const result = invoke(root, ['--history']);
    assert.strictEqual(result.status, 2);
    assert.match(result.stderr, /history is incomplete/);
  });
});

test('checkPaths_reportsEmptyProtectedDirectoryAndChildren', () => {
  withWorkspace((root) => {
    fs.writeFileSync(path.join(root, '.agent-safety.json'), validPolicy(['secrets/**']));
    commitPath(root, '.agent-safety.json', 'protect directory');
    fs.mkdirSync(path.join(root, 'secrets'));
    const result = invoke(root);
    assert.strictEqual(result.status, 1);
    assert.strictEqual(result.stdout, 'secrets\n');
    fs.writeFileSync(path.join(root, 'secrets/key'), '');
    assert.strictEqual(invoke(root).stdout, 'secrets\nsecrets/key\n');
  });
});

test('checkPaths_historyIgnoresSymlinkToExemptTemplate', () => {
  withWorkspace((root) => {
    fs.writeFileSync(path.join(root, '.env.example'), '');
    fs.symlinkSync('.env.example', path.join(root, '.env'));
    commitPath(root, '.', 'link to template');
    const result = invoke(root, ['--history']);
    assert.strictEqual(result.status, 0);
    assert.strictEqual(result.stdout, '');
  });
});

test('checkPaths_history_reportsDeletedProtectedPathsOnlyWhenRequested', () => {
  withWorkspace((workspace) => {
    fs.writeFileSync(path.join(workspace, '.env'), 'historical');
    commitPath(workspace, '.env', 'add protected path');
    fs.unlinkSync(path.join(workspace, '.env'));
    git(workspace, ['add', '-u']);
    git(workspace, ['commit', '--quiet', '-m', 'delete protected path']);

    const current = invoke(workspace);
    assert.strictEqual(current.status, 0, current.stderr);
    assert.strictEqual(current.stdout, '');
    const history = invoke(workspace, ['--history']);
    assert.strictEqual(history.status, 1, history.stderr);
    assert.strictEqual(history.stdout, '.env\n');
  });
});

test('checkPaths_usesCommittedPolicyBlobInsteadOfWorkingCopy', () => {
  withWorkspace((workspace) => {
    fs.writeFileSync(path.join(workspace, '.agent-safety.json'), validPolicy(['secret.txt']));
    commitPath(workspace, '.agent-safety.json', 'add policy');
    fs.writeFileSync(path.join(workspace, '.agent-safety.json'), validPolicy([]));
    fs.writeFileSync(path.join(workspace, 'secret.txt'), 'CANARY_POLICY_SECRET_1925');
    fs.writeFileSync(path.join(workspace, '.env'), 'default policy is disabled by committed policy');

    const result = invoke(workspace);
    assert.strictEqual(result.status, 1, result.stderr);
    assert.strictEqual(result.stdout, 'secret.txt\n');
    assert.strictEqual(result.stderr, '');
    assert.strictEqual(result.stdout.includes('CANARY_POLICY_SECRET_1925'), false);
  });
});

test('checkPaths_jsonHasStableLiteralPathSchema', () => {
  withWorkspace((workspace) => {
    fs.writeFileSync(path.join(workspace, '.env'), 'hidden');
    fs.mkdirSync(path.join(workspace, 'a', 'b'), { recursive: true });
    fs.writeFileSync(path.join(workspace, 'a', 'b', 'k.pem'), 'hidden');

    const result = invoke(workspace, ['--json']);
    assert.strictEqual(result.status, 1, result.stderr);
    assert.strictEqual(result.stderr, '');
    const report = JSON.parse(result.stdout);
    assert.deepStrictEqual(Object.keys(report), ['paths']);
    assert.deepStrictEqual(report.paths, ['.env', 'a/b/k.pem']);
    assert.strictEqual(report.paths.every((entry) => typeof entry === 'string' && !entry.includes('*')), true);
  });
});

test('checkPaths_invalidPolicyAndGitFailureExitTwoWithoutEchoingPolicyContent', () => {
  withWorkspace((workspace) => {
    const secretPolicyText = 'INVALID_POLICY_CANARY_1925';
    fs.writeFileSync(path.join(workspace, '.agent-safety.json'), secretPolicyText);
    commitPath(workspace, '.agent-safety.json', 'add invalid policy');
    const result = invoke(workspace);
    assert.strictEqual(result.status, 2, result.stderr);
    assert.strictEqual(result.stdout, '');
    assert.strictEqual(result.stdout.includes(secretPolicyText), false);
    assert.strictEqual(result.stderr.includes(secretPolicyText), false);
  });

  const nonRepository = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-check-paths-no-git-'));
  try {
    const result = invoke(nonRepository);
    assert.strictEqual(result.status, 2, result.stderr);
    assert.strictEqual(result.stdout, '');
  } finally {
    fs.rmSync(nonRepository, { recursive: true, force: true });
  }

  const emptyRepository = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-check-paths-empty-git-'));
  try {
    git(emptyRepository, ['init', '--quiet']);
    const result = invoke(emptyRepository);
    assert.strictEqual(result.status, 2, result.stderr);
    assert.strictEqual(result.stdout, '');
  } finally {
    fs.rmSync(emptyRepository, { recursive: true, force: true });
  }
});

test('checkPaths_reportsFileLinksByCanonicalTargetEvenOutsideDiagnosticSubtree', () => {
  withWorkspace((root) => {
    const sub = path.join(root, 'sub');
    fs.mkdirSync(sub);
    fs.writeFileSync(path.join(root, 'key.pem'), '');
    fs.symlinkSync('../key.pem', path.join(sub, 'alias'));
    fs.symlinkSync('alias', path.join(sub, 'indirect'));
    assert.strictEqual(invoke(sub).stdout, 'sub/alias\nsub/indirect\n');
    assert.strictEqual(invoke(root).stdout, 'key.pem\nsub/alias\nsub/indirect\n');
  });
});

test('checkPaths_externalFileLinkIsIncomplete', () => {
  withWorkspace((root) => withWorkspace((outside) => {
    fs.writeFileSync(path.join(outside, 'key.pem'), '');
    fs.symlinkSync(path.join(outside, 'key.pem'), path.join(root, 'external-file'));
    const result = invoke(root, ['--json']);
    assert.strictEqual(result.status, 2, result.stderr);
    assert.strictEqual(result.stdout, '');
    assert.match(result.stderr, /external-file/);
  }));
});

test('checkPaths_brokenLinkNamesTheLink', () => {
  withWorkspace((root) => {
    fs.mkdirSync(path.join(root, 'sub'));
    fs.symlinkSync('missing.pem', path.join(root, 'sub', 'broken'));
    const result = invoke(root, ['--json']);
    assert.strictEqual(result.status, 2);
    assert.strictEqual(result.stdout, '');
    assert.match(result.stderr, /sub\/broken/);
  });
});

test('checkPaths_unreadableDirectoryIsAnIncompleteScan', () => {
  withWorkspace((workspace) => {
    const unreadable = path.join(workspace, 'unreadable');
    fs.mkdirSync(unreadable);
    const { scanWorkspace } = require('../scripts/lib/dhpk-check-paths');
    const originalReaddir = fs.readdirSync;
    fs.readdirSync = function readdirSync(candidate, ...args) {
      if (path.resolve(String(candidate)) === unreadable) {
        const error = new Error('permission denied');
        error.code = 'EACCES';
        throw error;
      }
      return Reflect.apply(originalReaddir, this, [candidate, ...args]);
    };
    try {
      assert.throws(() => scanWorkspace(workspace, () => false));
    } finally {
      fs.readdirSync = originalReaddir;
    }
  });
});

test('agentSafetyPolicy_exportsStableProtectedPathMatcher', () => {
  const { loadPolicy, matchesProtectedPath } = require('../scripts/lib/agent-safety-policy');
  assert.strictEqual(typeof matchesProtectedPath, 'function');
  const policy = loadPolicy({
    version: 1,
    protected: ['**/*.pem', '.env'],
    writable: [],
    read: [],
    network: [],
    env: [],
    capabilities: [],
  });
  assert.strictEqual(matchesProtectedPath(policy, 'a/b/k.pem'), true);
  assert.strictEqual(matchesProtectedPath(policy, '.env'), true);
  assert.strictEqual(matchesProtectedPath(policy, '.env.example'), false);
});

test('checkPaths_defaultPolicy_staysAlignedWithCredentialGuardDefaults', () => {
  const source = fs.readFileSync(path.join(ROOT, 'scripts', 'hooks', '_lib', 'credential_policy.py'), 'utf8');
  const { DEFAULT_PROTECTED_PATHS, DEFAULT_TEMPLATE_EXEMPTIONS } = require('../scripts/lib/agent-safety-policy-loader');
  const defaults = source.match(/^DEFAULTS = \[(.*)\]$/m);
  const templates = source.match(/^TEMPLATES = \{(.*)\}$/m);
  assert.ok(defaults, 'Credential Guard defaults are present');
  assert.ok(templates, 'Credential Guard template exemptions are present');
  assert.deepStrictEqual([...DEFAULT_PROTECTED_PATHS], [...defaults[1].matchAll(/'([^']+)'/g)].map((match) => match[1]));
  assert.deepStrictEqual([...DEFAULT_TEMPLATE_EXEMPTIONS], [...templates[1].matchAll(/'([^']+)'/g)].map((match) => match[1]));
});

test('checkPaths_historyIncludesRootDespiteLogConfiguration', () => {
  withWorkspace((root) => {
    git(root, ['config', 'log.showRoot', 'false']);
    fs.writeFileSync(path.join(root, '.env'), '');
    git(root, ['add', '-f', '.env']);
    git(root, ['commit', '--amend', '--no-edit']);
    fs.unlinkSync(path.join(root, '.env'));
    const result = invoke(root, ['--history']);
    assert.strictEqual(result.status, 1);
    assert.strictEqual(result.stdout, '.env\n');
  });
});

test('checkPaths_rejectsMalformedUtf8InJsonString', () => {
  withWorkspace((root) => {
    const bytes = Buffer.from(validPolicy(['marker']));
    bytes[bytes.indexOf('marker')] = 0xff;
    fs.writeFileSync(path.join(root, '.agent-safety.json'), bytes);
    commitPath(root, '.agent-safety.json', 'invalid encoding');
    const result = invoke(root);
    assert.strictEqual(result.status, 2);
    assert.strictEqual(result.stdout, '');
  });
});

test('checkPaths_exemptTargetOverridesProtectedAlias', () => {
  withWorkspace((root) => {
    fs.writeFileSync(path.join(root, '.env.example'), '');
    fs.symlinkSync('.env.example', path.join(root, '.env'));
    assert.strictEqual(invoke(root).status, 0);
  });
});

test('checkPaths_skipsAliasesIntoGitMetadata', () => {
  withWorkspace((root) => {
    fs.writeFileSync(path.join(root, '.git', 'test.pem'), '');
    fs.symlinkSync('.git', path.join(root, 'alias'), 'dir');
    fs.symlinkSync('.git/test.pem', path.join(root, 'key.pem'));
    assert.strictEqual(invoke(root).status, 0);
  });
});

test('checkPaths_committedLiteralOnlyMatchesAtRoot', () => {
  withWorkspace((root) => {
    fs.writeFileSync(path.join(root, '.agent-safety.json'), validPolicy(['secret.txt']));
    commitPath(root, '.agent-safety.json', 'root literal');
    fs.mkdirSync(path.join(root, 'sub'));
    fs.writeFileSync(path.join(root, 'sub', 'secret.txt'), '');
    commitPath(root, 'sub/secret.txt', 'nested literal');
    assert.strictEqual(invoke(root, ['--history']).status, 0);
  });
});

test('checkPaths_defaultsToFullRepositoryFromSubdirectory', () => {
  withWorkspace((root) => {
    const sub = path.join(root, 'sub');
    fs.mkdirSync(sub);
    fs.writeFileSync(path.join(root, 'old.pem'), '');
    commitPath(root, 'old.pem', 'add historical file');
    fs.unlinkSync(path.join(root, 'old.pem'));
    fs.writeFileSync(path.join(root, '.env'), '');
    fs.writeFileSync(path.join(sub, 'my.cnf'), '');
    const scan = (...args) => spawnSync('bash', [CLI, 'check', 'paths', ...args], { cwd: sub, encoding: 'utf8' });
    const current = scan();
    assert.strictEqual(current.status, 1, current.stderr);
    assert.strictEqual(current.stdout, '.env\nsub/my.cnf\n');
    assert.strictEqual(scan('--history').stdout, '.env\nold.pem\nsub/my.cnf\n');
  });
});

test('checkPaths_nestedWorkspaceUsesRootPolicyAndRepositoryPaths', () => {
  withWorkspace((root) => {
    const sub = path.join(root, 'sub');
    fs.mkdirSync(sub);
    fs.writeFileSync(path.join(root, '.agent-safety.json'), validPolicy(['**/secret.txt', 'sub/old.txt']));
    commitPath(root, '.agent-safety.json', 'add root policy');
    fs.writeFileSync(path.join(sub, 'old.txt'), '');
    commitPath(root, 'sub/old.txt', 'add historical file');
    fs.unlinkSync(path.join(sub, 'old.txt'));
    fs.writeFileSync(path.join(root, 'secret.txt'), '');
    fs.writeFileSync(path.join(sub, 'secret.txt'), '');
    const result = invoke(sub);
    assert.strictEqual(result.status, 1);
    assert.strictEqual(result.stdout, 'sub/secret.txt\n');
    assert.strictEqual(invoke(sub, ['--history']).stdout, 'sub/old.txt\nsub/secret.txt\n');
    assert.deepStrictEqual(JSON.parse(invoke(sub, ['--json']).stdout).paths, ['sub/secret.txt']);
    assert.deepStrictEqual(JSON.parse(invoke(sub, ['--json', '--history']).stdout).paths,
      ['sub/old.txt', 'sub/secret.txt']);
    const help = spawnSync('bash', [CLI, '--help'], { encoding: 'utf8' });
    assert.match(help.stdout, /--workspace DIR .*diagnostic subtree scan/);
  });
});

test('checkPaths_directoryLinksMatchOnlyTheTargetDirectoryAndNeverDuplicateChildren', () => {
  withWorkspace((root) => {
    fs.writeFileSync(path.join(root, '.agent-safety.json'), validPolicy(['vault', '**/*.pem']));
    commitPath(root, '.agent-safety.json', 'add policy');
    fs.mkdirSync(path.join(root, 'local'));
    fs.writeFileSync(path.join(root, 'local', 'key.pem'), '');
    fs.symlinkSync('local', path.join(root, 'alias'), 'dir');
    fs.mkdirSync(path.join(root, 'vault'));
    fs.writeFileSync(path.join(root, 'vault', 'key.pem'), '');
    fs.symlinkSync('vault', path.join(root, 'protected-link'), 'dir');
    const result = invoke(root);
    assert.strictEqual(result.status, 1, result.stderr);
    assert.strictEqual(result.stdout, 'local/key.pem\nprotected-link\nvault\nvault/key.pem\n');
  });
});

test('checkPaths_externalDirectoryLinkIsIncomplete', () => {
  withWorkspace((root) => withWorkspace((outside) => {
    fs.writeFileSync(path.join(outside, 'key.pem'), '');
    fs.symlinkSync(outside, path.join(root, 'external-dir'), 'dir');
    const result = invoke(root, ['--json']);
    assert.strictEqual(result.status, 2, result.stderr);
    assert.strictEqual(result.stdout, '');
    assert.match(result.stderr, /external-dir/);
  }));
});

test('checkPaths_cyclicLinkNamesTheLink', () => {
  withWorkspace((root) => {
    fs.symlinkSync('cycle', path.join(root, 'cycle'));
    const result = invoke(root, ['--json']);
    assert.strictEqual(result.status, 2);
    assert.strictEqual(result.stdout, '');
    assert.match(result.stderr, /cycle/);
  });
});

test('checkPaths_directoryLoopIsIncomplete', () => {
  withWorkspace((root) => {
    fs.mkdirSync(path.join(root, 'sub'));
    fs.symlinkSync('.', path.join(root, 'sub', 'loop'), 'dir');
    const result = invoke(root, ['--json']);
    assert.strictEqual(result.status, 2);
    assert.strictEqual(result.stdout, '');
    assert.match(result.stderr, /sub\/loop/);
  });
});

// --- shared path guards ---

// Behavior of the helpers that #1248 converged into shared modules, pinned to
// the strictest variant each Host previously carried.

function tmp() {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-shared-guards-')));
}

test('findSymlinks reports a symlinked root itself and nested links in sorted order', () => {
  const root = tmp();
  try {
    fs.mkdirSync(path.join(root, 'tree/b'), { recursive: true });
    fs.writeFileSync(path.join(root, 'tree/file.txt'), 'x');
    fs.symlinkSync('file.txt', path.join(root, 'tree/z-link'));
    fs.symlinkSync('../file.txt', path.join(root, 'tree/b/a-link'));
    fs.symlinkSync('tree', path.join(root, 'root-link'));
    assert.deepStrictEqual(findSymlinks(path.join(root, 'tree')), [path.join(root, 'tree/b/a-link'), path.join(root, 'tree/z-link')]);
    assert.deepStrictEqual(findSymlinks(path.join(root, 'root-link')), [path.join(root, 'root-link')]);
    assert.deepStrictEqual(findSymlinks(path.join(root, 'missing')), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('assertPhysicalDirectory never creates, and refuses files and symlinked directories', () => {
  const root = tmp();
  try {
    assert.strictEqual(assertPhysicalDirectory(path.join(root, 'absent'), 'probe'), path.join(root, 'absent'));
    assert.strictEqual(fs.existsSync(path.join(root, 'absent')), false);
    fs.writeFileSync(path.join(root, 'file'), 'x');
    assert.throws(() => assertPhysicalDirectory(path.join(root, 'file'), 'probe'), /probe must be a directory/);
    fs.mkdirSync(path.join(root, 'real'));
    fs.symlinkSync('real', path.join(root, 'linked'));
    assert.throws(() => assertPhysicalDirectory(path.join(root, 'linked'), 'probe'), /refusing symlinked probe/);
    assert.strictEqual(ensurePhysicalDirectory(path.join(root, 'made/deep'), 'probe'), path.join(root, 'made/deep'));
    assert.ok(fs.statSync(path.join(root, 'made/deep')).isDirectory());
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('directory guards refuse a symlinked ancestor and a non-directory leaf', () => {
  const root = tmp();
  try {
    fs.mkdirSync(path.join(root, 'real/child'), { recursive: true });
    fs.symlinkSync('real', path.join(root, 'via'));
    assert.throws(() => assertPhysicalDirectory(path.join(root, 'via/child'), 'probe'), /refusing symlinked probe ancestor/);
    assert.throws(() => ensurePhysicalDirectory(path.join(root, 'via/child/new'), 'probe'), /refusing symlinked probe ancestor/);
    fs.writeFileSync(path.join(root, 'plain'), 'x');
    assert.throws(() => ensurePhysicalDirectory(path.join(root, 'plain'), 'probe'), /probe must be a directory/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('fingerprintPath fingerprints files and directory trees and refuses symlinks', () => {
  const root = tmp();
  try {
    fs.mkdirSync(path.join(root, 'dir/sub'), { recursive: true });
    fs.writeFileSync(path.join(root, 'dir/a.txt'), 'a');
    fs.writeFileSync(path.join(root, 'dir/sub/b.txt'), 'b');
    const tree = fingerprintPath(path.join(root, 'dir'));
    assert.match(tree, /^[a-f0-9]{64}$/);
    assert.match(fingerprintPath(path.join(root, 'dir/a.txt')), /^[a-f0-9]{64}$/);
    assert.strictEqual(fingerprintPath(path.join(root, 'missing')), '');
    fs.writeFileSync(path.join(root, 'dir/sub/b.txt'), 'changed');
    assert.notStrictEqual(fingerprintPath(path.join(root, 'dir')), tree);
    fs.symlinkSync('dir', path.join(root, 'link'));
    assert.throws(() => fingerprintPath(path.join(root, 'link')), /symlink/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('sanitizeMarkdownLinks rewrites in-root links and drops missing or escaping ones', () => {
  const root = tmp();
  try {
    fs.mkdirSync(path.join(root, 'skills/x/references'), { recursive: true });
    fs.writeFileSync(path.join(root, 'skills/x/references/guide.md'), '# g');
    const source = path.join(root, 'skills/x/SKILL.md');
    const text = '[guide](references/guide.md#top) [gone](missing.md) [out](../../../etc/passwd) [web](https://example.com) [anchor](#here)';
    assert.strictEqual(
      sanitizeMarkdownLinks(text, source, root),
      `[guide](${CANONICAL_REPOSITORY_URL}skills/x/references/guide.md#top) [gone] [out] [web](https://example.com) [anchor](#here)`,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('standalone dependency paths reject drive prefixes', () => {
  const { resolveStandaloneSkillDependencies } = require('../scripts/lib/standalone-skill-dependencies');
  const root = tmp();
  try {
    fs.writeFileSync(path.join(root, 'asset.md'), 'x');
    const inventory = (file) => ({ standalone_dependencies: { demo: { files: [file] } } });
    for (const file of [{ source: 'C:/asset.md', destination: 'asset.md' }, { source: 'asset.md', destination: 'D:evil.md' }]) {
      assert.throws(() => resolveStandaloneSkillDependencies(inventory(file), 'demo', root), /must be a safe relative path/, JSON.stringify(file));
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

run('check-paths');
