'use strict';

// Behavioral contract tests for the repository-owned GitHub Actions policy;
// the filename mirrors the validator for catalog coverage discovery.
// gate. The tests exercise the exported main(root) seam with both the real
// repository and small semantic workflow fixtures; they do not depend on YAML
// formatting or step order.

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test, run, assert } = require('./_lib/tinytest');
const { main, LINUX_RUNNER_BASELINE, CHECKOUT_CREDENTIAL_EXEMPTIONS } = require('../scripts/ci/validate-workflow-policy');

const ROOT = path.join(__dirname, '..');
const ACTIONS = {
  checkout: 'actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7',
  setupNode: 'actions/setup-node@249970729cb0ef3589644e2896645e5dc5ba9c38 # v6',
};

function makeRoot(workflows, dependabot = null, nodeVersion = '26') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-workflow-policy-'));
  fs.mkdirSync(path.join(root, '.github', 'workflows'), { recursive: true });
  for (const [name, content] of Object.entries(workflows)) {
    fs.writeFileSync(path.join(root, '.github', 'workflows', name), content);
  }
  if (nodeVersion !== null) fs.writeFileSync(path.join(root, '.nvmrc'), `${nodeVersion}\n`);
  if (dependabot !== null) {
    fs.writeFileSync(path.join(root, '.github', 'dependabot.yml'), dependabot);
  }
  return root;
}

function runInTemp(workflows, dependabot = null, nodeVersion = '26') {
  const root = makeRoot(workflows, dependabot, nodeVersion);
  try {
    return main(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function genericWorkflow({ action = ACTIONS.checkout, nodeVersion = '26', timeout = 7, runner = 'ubuntu-26.04' } = {}) {
  return `name: Generic\non: push\njobs:\n  build:\n    runs-on: ${runner}\n    steps:\n      - uses: ${action}\n        with:\n          persist-credentials: false\n      - uses: ${ACTIONS.setupNode}\n        with:\n          node-version: ${nodeVersion}\n    timeout-minutes: ${timeout}\n`;
}

function realRepoResult() {
  return main(ROOT);
}

function releasePolicyRoot(mutator = (workflow) => workflow) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-release-policy-'));
  fs.mkdirSync(path.join(root, '.github', 'workflows'), { recursive: true });
  fs.writeFileSync(path.join(root, '.nvmrc'), '26\n');
  for (const file of ['ci.yml', 'release.yml']) {
    const source = fs.readFileSync(path.join(ROOT, '.github', 'workflows', file), 'utf8');
    fs.writeFileSync(
      path.join(root, '.github', 'workflows', file),
      file === 'release.yml' ? mutator(source) : source,
    );
  }
  return root;
}

function runReleasePolicy(mutator) {
  const root = releasePolicyRoot(mutator);
  try {
    return main(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('the real repository satisfies the workflow policy', () => {
  const result = realRepoResult();
  assert.deepStrictEqual(result.errors, [], result.errors.join('\n'));
});

test('daily CI reruns for a changed base branch and ignores the pull request body', () => {
  const workflow = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
  assert.match(workflow, /pull_request:\s*\n\s+types:\s*(?:\[open(?:ed)?,\s*synchronize,\s*reopened,\s*edited\]|\n(?:\s+-\s+[^\n]+\n)*\s+-\s+edited)(?:\s|\n)/);
  assert.ok(!workflow.includes('${{ github.event.pull_request.body }}'), 'PR body data must stay out of the workflow');
});

// #2477 and #2615: a body edit after the push cancelled the run of the same head, and the PR stayed blocked.
test('a pull request edit does not cancel the CI run of its head', () => {
  const workflow = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
  assert.match(workflow, /^  cancel-in-progress: \$\{\{ github\.event\.action != 'edited' \}\}$/m);
});

test('light CI plans keep the generated-drift checks of the retained packages', () => {
  const workflow = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
  assert.match(workflow, /- name: Validate retained distribution packages\n        run: node scripts\/ci\/verify-platform-packages\.js\n/);
});

test('release policy requires one repository-global, non-cancelling concurrency group', () => {
  const result = runReleasePolicy((workflow) => workflow
    .replace('  group: release-${{ github.repository }}', '  group: release-${{ github.ref }}')
    .replace('  cancel-in-progress: false', '  cancel-in-progress: true'));
  assert.ok(result.errors.some((error) => /release.*concurrency|concurrency.*release/i.test(error)), result.errors.join('\n'));
});

test('release policy keeps repository write authority out of validation', () => {
  const result = runReleasePolicy((workflow) => workflow.replace(
    '    permissions:\n      contents: read\n      pull-requests: read',
    '    permissions:\n      contents: write\n      pull-requests: read',
  ));
  assert.ok(result.errors.some((error) => /release.*permission|permission.*release/i.test(error)), result.errors.join('\n'));
});

test('release policy pins the permissions and budgets of the evidence, shard and suite jobs', () => {
  const widened = runReleasePolicy((workflow) => workflow.replace('      contents: read\n      actions: read', '      contents: write\n      actions: read'));
  assert.ok(widened.errors.some((error) => /release job 'evidence' permission boundary/.test(error)), widened.errors.join('\n'));
  const noActions = runReleasePolicy((workflow) => workflow.replace('      actions: read\n', ''));
  assert.ok(noActions.errors.some((error) => /release job 'evidence' permission boundary/.test(error)), noActions.errors.join('\n'));
  const slow = runReleasePolicy((workflow) => workflow.replace(/(  suite-shards:[\s\S]*?    timeout-minutes:) 10/, '$1 11'));
  assert.ok(slow.errors.some((error) => /suite-shards.*timeout-minutes must be 10/.test(error)), slow.errors.join('\n'));
  const { WORKFLOW_TIMEOUTS } = require('../scripts/ci/validate-workflow-policy');
  assert.deepStrictEqual([WORKFLOW_TIMEOUTS['release.yml'].evidence, WORKFLOW_TIMEOUTS['release.yml'].suite], [5, 5]);
});

test('release policy enforces the bounded publication timeout', () => {
  const result = runReleasePolicy((workflow) => workflow.replace(
    /(  publish:[\s\S]*?    timeout-minutes:) 5/,
    '$1 4',
  ));
  assert.ok(result.errors.some((error) => /publish.*timeout|timeout.*publish/i.test(error)), result.errors.join('\n'));
});

test('workflow policy accepts equivalent formatting and reordered steps', () => {
  const quotedAction = `"${ACTIONS.checkout.slice(0, ACTIONS.checkout.indexOf(' #'))}" # v7`;
  const result = runInTemp({ 'custom.yml': genericWorkflow({ action: quotedAction }) });
  assert.deepStrictEqual(result.errors, [], result.errors.join('\n'));
});

test('a mutable Action reference fails closed', () => {
  const result = runInTemp({ 'custom.yml': genericWorkflow({ action: 'actions/checkout@v7 # v7' }) });
  assert.ok(result.errors.some((error) => /full .*commit SHA/i.test(error)), result.errors.join('\n'));
});

test('an Action without a readable version comment fails closed', () => {
  const result = runInTemp({
    'custom.yml': genericWorkflow({ action: 'actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1' }),
  });
  assert.ok(result.errors.some((error) => /version comment/i.test(error)), result.errors.join('\n'));
});

test('a Node baseline other than 26 fails closed', () => {
  const result = runInTemp({ 'custom.yml': genericWorkflow({ nodeVersion: "'20'" }) });
  assert.ok(result.errors.some((error) => /Node 26/i.test(error)), result.errors.join('\n'));
});

test('the local version file must match the CI Runtime Baseline', () => {
  const result = runInTemp({ 'custom.yml': genericWorkflow() }, null, '20');
  assert.ok(result.errors.some((error) => /CI Runtime Baseline.*\.nvmrc|\.nvmrc.*CI Runtime Baseline/i.test(error)), result.errors.join('\n'));
});

test('a missing local version file fails closed', () => {
  const result = runInTemp({ 'custom.yml': genericWorkflow() }, null, null);
  assert.ok(result.errors.some((error) => /CI Runtime Baseline.*\.nvmrc|\.nvmrc.*CI Runtime Baseline/i.test(error)), result.errors.join('\n'));
});

test('every setup-node step must configure the Node 26 baseline', () => {
  const workflow = genericWorkflow().replace(
    '    timeout-minutes: 7',
    `      - uses: ${ACTIONS.setupNode}\n    timeout-minutes: 7`,
  );
  const result = runInTemp({ 'custom.yml': workflow });
  assert.ok(result.errors.some((error) => /setup-node.*node-version/i.test(error)), result.errors.join('\n'));
});

test('only the copy tests setup at the end of ci.yml preflight may use the oldest supported Node', () => {
  const rejected = (result) => result.errors.filter((error) => /CI Runtime Baseline must be Node 26; found '24'/.test(error));
  const oldest = genericWorkflow({ nodeVersion: "'24'" });
  const condition = "if: needs.plan.outputs.mode == 'full'\n        with:\n          node-version: '24'";
  const copyStep = '      - name: Copy tests on the oldest supported Node\n';
  assert.deepStrictEqual(rejected(realRepoResult()), []);
  assert.strictEqual(rejected(runInTemp({ 'ci.yml': oldest })).length, 1, 'another ci.yml job');
  assert.strictEqual(rejected(runInTemp({ 'release.yml': oldest.replace('\n  build:\n', '\n  preflight:\n') })).length, 1, 'another workflow');

  for (const [label, from, to] of [
    ['the light-mode setup', "mode == 'light'\n        with:\n          node-version: '26'", "mode == 'light'\n        with:\n          node-version: '24'"],
    ['an earlier setup', '      - name: Validate workflow policy\n', "      - uses: actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0\n        if: needs.plan.outputs.mode == 'full'\n        with:\n          node-version: '24'\n      - name: Validate workflow policy\n"],
    ['another condition', condition, condition.replace("== 'full'", "!= 'light'")],
    ['no condition', condition, condition.replace("if: needs.plan.outputs.mode == 'full'\n        ", '')],
    ['a step after the copy tests', '\n  tests:\n', '\n      - run: node scripts/ci/validate-agents.js\n\n  tests:\n'],
    ['a step before the copy tests', copyStep, `      - run: node scripts/ci/validate-agents.js\n${copyStep}`],
  ]) {
    const result = runWorkflowPolicy('ci.yml', (workflow) => {
      assert.ok(workflow.includes(from), `${label}: fixture text`);
      return workflow.replace(from, to);
    });
    assert.strictEqual(rejected(result).length, 1, `${label}: ${result.errors.join('\n')}`);
  }
});

// CI and Release must run on the same Linux image: a tool present on one
// image and missing on the other (v0.63.0 ripgrep) only surfaces at tag time.
test('every Linux job must use the pinned Linux runner baseline', () => {
  for (const runner of ['ubuntu-latest', 'ubuntu-24.04']) {
    const result = runInTemp({ 'custom.yml': genericWorkflow({ runner }) });
    assert.ok(
      result.errors.some((error) => error.includes(`'${runner}'`) && error.includes(LINUX_RUNNER_BASELINE)),
      `${runner}: ${result.errors.join('\n')}`,
    );
  }
});

test('the pinned Linux runner baseline and non-Linux runners are accepted', () => {
  for (const runner of [LINUX_RUNNER_BASELINE, 'macos-latest']) {
    const result = runInTemp({ 'custom.yml': genericWorkflow({ runner }) });
    assert.deepStrictEqual(result.errors, [], runner);
  }
});

test('a job without an explicit timeout fails closed', () => {
  const result = runInTemp({ 'custom.yml': genericWorkflow({ timeout: null }).replace(/\n    timeout-minutes: null\n/, '\n') });
  assert.ok(result.errors.some((error) => /timeout-minutes/i.test(error)), result.errors.join('\n'));
});

test('the agreed timeout budget is enforced for current CI jobs', () => {
  for (const job of ['preflight', 'tests', 'validate']) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-workflow-policy-timeout-' + job + '-'));
    try {
      fs.mkdirSync(path.join(root, '.github', 'workflows'), { recursive: true });
      for (const file of ['ci.yml', 'release.yml']) {
        const original = fs.readFileSync(path.join(ROOT, '.github', 'workflows', file), 'utf8');
        fs.writeFileSync(path.join(root, '.github', 'workflows', file), original);
      }
      const ciPath = path.join(root, '.github', 'workflows', 'ci.yml');
      const ci = fs.readFileSync(ciPath, 'utf8');
      const changed = ci.replace(new RegExp('(\\n  ' + job + ':\\n[\\s\\S]*?\\n    timeout-minutes:) 10'), '$1 9');
      assert.notStrictEqual(changed, ci, 'fixture must contain the ' + job + ' timeout');
      fs.writeFileSync(ciPath, changed);
      const result = main(root);
      assert.ok(result.errors.some((error) => error.includes("job '" + job + "' timeout-minutes must be 10")), result.errors.join('\n'));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
});

test('the CI timeout policy keeps aggregate, preflight, test, and runner-recovery budgets bounded', () => {
  const { WORKFLOW_TIMEOUTS } = require('../scripts/ci/validate-workflow-policy');
  assert.strictEqual(WORKFLOW_TIMEOUTS['ci.yml'].preflight, 10);
  assert.strictEqual(WORKFLOW_TIMEOUTS['ci.yml'].tests, 10);
  assert.strictEqual(WORKFLOW_TIMEOUTS['ci.yml'].validate, 10);
  assert.strictEqual(WORKFLOW_TIMEOUTS['ci-runner-recovery.yml'].recover, 5);
});

test('the release rehearsal job has an agreed timeout budget', () => {
  const { WORKFLOW_TIMEOUTS } = require('../scripts/ci/validate-workflow-policy');
  assert.strictEqual(WORKFLOW_TIMEOUTS['ci.yml']['release-rehearsal'], 10);
  assert.strictEqual(WORKFLOW_TIMEOUTS['release.yml'].release, 30);
});

test('CI runs actionlint and the repository-owned policy gate', () => {
  const workflow = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
  assert.match(workflow, /reviewdog\/action-actionlint@[0-9a-f]{40}\s+#\s*v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?(?=\s|$)/);
  assert.match(workflow, /actionlint_flags:\s*-color[\s\S]*fail_level:\s*error/);
  assert.match(workflow, /node scripts\/ci\/validate-workflow-policy\.js/);
});

test('CI is pull-request-only under the three-proof release decision', () => {
  const workflow = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
  assert.match(workflow, /^  pull_request:\s*$/m);
  assert.doesNotMatch(
    workflow,
    /^  push\s*:/m,
    'three-proof decision: CI must not declare a push trigger; pull-request CI is the pre-merge proof',
  );
});

test('Dependabot groups weekly GitHub Actions updates without auto-merge policy', () => {
  const config = fs.readFileSync(path.join(ROOT, '.github', 'dependabot.yml'), 'utf8');
  assert.match(config, /package-ecosystem:\s*github-actions/);
  assert.match(config, /interval:\s*weekly/);
  assert.match(config, /groups:/);
  assert.match(config, /patterns:\s*\n\s*-\s*["']?\*["']?/);

  const workflowFiles = fs.readdirSync(path.join(ROOT, '.github', 'workflows'));
  const workflows = workflowFiles
    .filter((file) => /\.ya?ml$/.test(file))
    .map((file) => fs.readFileSync(path.join(ROOT, '.github', 'workflows', file), 'utf8'))
    .join('\n');
  assert.doesNotMatch(workflows, /dependabot[\s\S]{0,300}(?:auto-merge|gh pr merge)/i);
});

// Regression guard for the v0.62.0/v0.62.1 publish failures: the no-checkout
// publication job inherited steps that silently assumed a repository was
// present, and every structural assertion still passed.
test('a checkout-less job calling gh without GH_REPO fails closed', () => {
  const result = runReleasePolicy((workflow) => workflow.replace(
    /^\s*GH_REPO: \$\{\{ github\.repository \}\}\n/m,
    '',
  ));
  assert.ok(
    result.errors.some((error) => /publish.*GH_REPO/.test(error)),
    result.errors.join('\n'),
  );
});

test('a checkout-less job invoking git fails closed', () => {
  const workflow = `name: Generic\non: push\njobs:\n  publish:\n    runs-on: ubuntu-26.04\n    timeout-minutes: 5\n    steps:\n      - name: Resolve\n        run: |\n          git rev-parse HEAD\n`;
  const result = runInTemp({ 'custom.yml': workflow });
  assert.ok(
    result.errors.some((error) => /publish.*must not invoke git/.test(error)),
    result.errors.join('\n'),
  );
});

test('a job that checks out the repository may use git and gh without GH_REPO', () => {
  const workflow = `name: Generic\non: push\njobs:\n  build:\n    runs-on: ubuntu-26.04\n    timeout-minutes: 5\n    steps:\n      - uses: ${ACTIONS.checkout}\n        with:\n          persist-credentials: false\n      - name: Resolve\n        run: |\n          git rev-parse HEAD\n          gh pr list\n`;
  const result = runInTemp({ 'custom.yml': workflow });
  assert.deepStrictEqual(result.errors, [], result.errors.join('\n'));
});

function compositeAction({ action = ACTIONS.setupNode, nodeVersion = '26' } = {}) {
  return `name: Setup\nruns:\n  using: composite\n  steps:\n    - uses: ${action}\n      with:\n        node-version: ${nodeVersion}\n    - run: echo ok\n      shell: bash\n`;
}

function runWithAction(actionContent, workflows = { 'custom.yml': genericWorkflow() }) {
  const root = makeRoot(workflows);
  try {
    const dir = path.join(root, '.github', 'actions', 'setup-env');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'action.yml'), actionContent);
    return main(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('a composite action whose setup-node pins a non-baseline Node version fails closed', () => {
  const result = runWithAction(compositeAction({ nodeVersion: "'20'" }));
  assert.ok(
    result.errors.some((error) => error.includes(path.join('.github', 'actions', 'setup-env', 'action.yml')) && /Node 26/.test(error)),
    result.errors.join('\n'),
  );
});

test('a composite action with a mutable remote action reference fails closed', () => {
  const result = runWithAction(compositeAction({ action: 'actions/setup-node@v6 # v6' }));
  assert.ok(result.errors.some((error) => /action\.yml.*full .*commit SHA/i.test(error)), result.errors.join('\n'));
});

test('a workflow may reference a repository-local composite action without a commit SHA', () => {
  const workflow = genericWorkflow().replace(
    `      - uses: ${ACTIONS.setupNode}\n        with:\n          node-version: 26\n`,
    '      - uses: ./.github/actions/setup-env\n',
  );
  assert.ok(workflow.includes('./.github/actions/setup-env'), 'fixture must reference the local action');
  const result = runWithAction(compositeAction(), { 'custom.yml': workflow });
  assert.deepStrictEqual(result.errors, [], result.errors.join('\n'));
});

test('the real repository composite actions are covered by the policy scan', () => {
  const result = realRepoResult();
  assert.ok(
    result.files.includes(path.join('.github', 'actions', 'setup-dhpk-test-env', 'action.yml')),
    result.files.join('\n'),
  );
});

function checkoutWorkflow({ job = 'build', withBlock = '', extraStep = '' } = {}) {
  const withYaml = withBlock ? `        with:\n${withBlock}` : '';
  return `name: Generic
on: push
jobs:
  ${job}:
    runs-on: ubuntu-26.04
    timeout-minutes: 7
    steps:
      - uses: ${ACTIONS.checkout}
${withYaml}
      - uses: ${ACTIONS.setupNode}
        with:
          node-version: 26
${extraStep}`;
}

test('actions/checkout without persist-credentials: false fails closed', () => {
  const result = runInTemp({ 'custom.yml': checkoutWorkflow() });
  assert.ok(
    result.errors.some((error) => /persist-credentials:\s*false/i.test(error) && /build/.test(error)),
    result.errors.join('\n'),
  );
});

test('actions/checkout persist-credentials: true fails closed', () => {
  const result = runInTemp({
    'custom.yml': checkoutWorkflow({ withBlock: '          persist-credentials: true\n' }),
  });
  assert.ok(
    result.errors.some((error) => /persist-credentials:\s*false/i.test(error)),
    result.errors.join('\n'),
  );
});

test('actions/checkout persist-credentials: false is accepted', () => {
  const result = runInTemp({
    'custom.yml': checkoutWorkflow({ withBlock: '          persist-credentials: false\n' }),
  });
  assert.deepStrictEqual(result.errors, [], result.errors.join('\n'));
});

test('checkout credential exemptions are explicit workflow/job pairs', () => {
  assert.deepStrictEqual(Object.keys(CHECKOUT_CREDENTIAL_EXEMPTIONS), ['release.yml']);
  assert.deepStrictEqual(Object.keys(CHECKOUT_CREDENTIAL_EXEMPTIONS['release.yml']), ['sync-develop']);
  assert.ok(CHECKOUT_CREDENTIAL_EXEMPTIONS['release.yml']['sync-develop'].length > 0);
});

test('a job whose name contains push is not a checkout-credential exemption', () => {
  const result = runInTemp({
    'custom.yml': checkoutWorkflow({ job: 'push-changes' }),
  });
  assert.ok(
    result.errors.some((error) => /persist-credentials:\s*false/i.test(error) && /push-changes/.test(error)),
    result.errors.join('\n'),
  );
});

test('inline run interpolating a GitHub expression fails closed', () => {
  const result = runInTemp({
    'custom.yml': checkoutWorkflow({
      withBlock: '          persist-credentials: false\n',
      extraStep: '      - name: Go\n        run: echo ${{ github.sha }}\n',
    }),
  });
  assert.ok(
    result.errors.some((error) => /run:.*GitHub expression|interpolat/i.test(error)),
    result.errors.join('\n'),
  );
});

test('block scalar run interpolating a GitHub expression fails closed', () => {
  const result = runInTemp({
    'custom.yml': checkoutWorkflow({
      withBlock: '          persist-credentials: false\n',
      extraStep: '      - name: Go\n        run: |\n          echo ${{ github.sha }}\n',
    }),
  });
  assert.ok(
    result.errors.some((error) => /run:.*GitHub expression|interpolat/i.test(error)),
    result.errors.join('\n'),
  );
});

test('folded scalar run interpolating a GitHub expression fails closed', () => {
  const result = runInTemp({
    'custom.yml': checkoutWorkflow({
      withBlock: '          persist-credentials: false\n',
      extraStep: '      - name: Go\n        run: >\n          echo ${{ github.sha }}\n',
    }),
  });
  assert.ok(
    result.errors.some((error) => /run:.*GitHub expression|interpolat/i.test(error)),
    result.errors.join('\n'),
  );
});

test('run may use an env-bound GitHub expression as a shell variable', () => {
  const result = runInTemp({
    'custom.yml': checkoutWorkflow({
      withBlock: '          persist-credentials: false\n',
      extraStep: [
        '      - name: Go',
        '        env:',
        '          HEAD_SHA: ${{ github.sha }}',
        '        run: echo "$HEAD_SHA"',
        '',
      ].join('\n'),
    }),
  });
  assert.deepStrictEqual(result.errors, [], result.errors.join('\n'));
});

test('if: and with: GitHub expressions are outside the run interpolation rule', () => {
  const result = runInTemp({
    'custom.yml': checkoutWorkflow({
      withBlock: '          persist-credentials: false\n',
      extraStep: [
        '      - name: Go',
        '        if: ${{ always() }}',
        '        run: echo ok',
        '',
      ].join('\n'),
    }),
  });
  assert.deepStrictEqual(result.errors, [], result.errors.join('\n'));
});

function workflowFixtureRoot(targetFile, mutator = (workflow) => workflow) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dhpk-workflow-sec-policy-'));
  fs.mkdirSync(path.join(root, '.github', 'workflows'), { recursive: true });
  fs.writeFileSync(path.join(root, '.nvmrc'), '26\n');
  const source = fs.readFileSync(path.join(ROOT, '.github', 'workflows', targetFile), 'utf8');
  fs.writeFileSync(path.join(root, '.github', 'workflows', targetFile), mutator(source));
  return root;
}

function runWorkflowPolicy(targetFile, mutator) {
  const root = workflowFixtureRoot(targetFile, mutator);
  try {
    return main(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

test('actions/github-script with.script interpolating a GitHub expression fails closed while github-token expression is allowed', () => {
  const githubScript = 'actions/github-script@f28e40c7f34bde8b3046d885e986cb6290c5673b # v7';
  const safeWorkflow = checkoutWorkflow({
    withBlock: '          persist-credentials: false\n',
    extraStep: [
      `      - uses: ${githubScript}`,
      '        with:',
      '          github-token: ${{ secrets.GITHUB_TOKEN }}',
      '          script: |',
      '            console.log(context.sha);',
      '',
    ].join('\n'),
  });
  assert.deepStrictEqual(runInTemp({ 'custom.yml': safeWorkflow }).errors, []);

  const blockInjected = safeWorkflow.replace('console.log(context.sha);', "console.log('${{ github.event.pull_request.title }}');");
  const blockResult = runInTemp({ 'custom.yml': blockInjected });
  assert.ok(
    blockResult.errors.some((error) => /actions\/github-script with\.script:.*GitHub expression/i.test(error)),
    blockResult.errors.join('\n'),
  );

  const inlineInjected = checkoutWorkflow({
    withBlock: '          persist-credentials: false\n',
    extraStep: [
      `      - uses: ${githubScript}`,
      '        with:',
      '          github-token: ${{ secrets.GITHUB_TOKEN }}',
      "          script: console.log('${{ github.sha }}')",
      '',
    ].join('\n'),
  });
  const inlineResult = runInTemp({ 'custom.yml': inlineInjected });
  assert.ok(
    inlineResult.errors.some((error) => /actions\/github-script with\.script:.*GitHub expression/i.test(error)),
    inlineResult.errors.join('\n'),
  );
});

test('ci-runner-recovery policy enforces exact permissions, no checkout, no artifact download, and cancel-in-progress false', () => {
  const withContents = runWorkflowPolicy('ci-runner-recovery.yml', (workflow) => workflow.replace(
    'permissions:\n  actions: write\n  pull-requests: read',
    'permissions:\n  actions: write\n  pull-requests: read\n  contents: read',
  ));
  assert.ok(withContents.errors.some((error) => /ci-runner-recovery.*permissions/i.test(error)), withContents.errors.join('\n'));

  const withJobContents = runWorkflowPolicy('ci-runner-recovery.yml', (workflow) => workflow.replace(
    '    timeout-minutes: 5\n',
    '    timeout-minutes: 5\n    permissions:\n      contents: read\n      actions: write\n',
  ));
  assert.ok(withJobContents.errors.some((error) => /ci-runner-recovery job 'recover'.*permissions/i.test(error)), withJobContents.errors.join('\n'));

  const withCancelTrue = runWorkflowPolicy('ci-runner-recovery.yml', (workflow) => workflow.replace(
    '  cancel-in-progress: false',
    '  cancel-in-progress: true',
  ));
  assert.ok(withCancelTrue.errors.some((error) => /ci-runner-recovery.*cancel-in-progress: false/i.test(error)), withCancelTrue.errors.join('\n'));

  const withCheckout = runWorkflowPolicy('ci-runner-recovery.yml', (workflow) => workflow.replace(
    '    steps:\n',
    `    steps:\n      - uses: ${ACTIONS.checkout}\n        with:\n          persist-credentials: false\n`,
  ));
  assert.ok(withCheckout.errors.some((error) => /ci-runner-recovery.*actions\/checkout/i.test(error)), withCheckout.errors.join('\n'));

  const withDownloadArtifact = runWorkflowPolicy('ci-runner-recovery.yml', (workflow) => workflow.replace(
    '    steps:\n',
    '    steps:\n      - uses: actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333 # v8.0.2\n',
  ));
  assert.ok(
    withDownloadArtifact.errors.some((error) => /ci-runner-recovery.*actions\/download-artifact/i.test(error)),
    withDownloadArtifact.errors.join('\n'),
  );

  const withScriptInjection = runWorkflowPolicy('ci-runner-recovery.yml', (workflow) => workflow.replace(
    'const eventRun = context.payload.workflow_run;',
    "const eventRun = '${{ github.event.workflow_run.head_branch }}';",
  ));
  assert.ok(
    withScriptInjection.errors.some((error) => /actions\/github-script with\.script:/i.test(error)),
    withScriptInjection.errors.join('\n'),
  );
});

test('ci.yml policy forbids write permissions at workflow level and job level', () => {
  const topWrite = runWorkflowPolicy('ci.yml', (workflow) => workflow.replace(
    'permissions:\n  contents: read',
    'permissions:\n  contents: write',
  ));
  assert.ok(topWrite.errors.some((error) => /ci\.yml.*write permissions/i.test(error)), topWrite.errors.join('\n'));

  const jobActionsWrite = runWorkflowPolicy('ci.yml', (workflow) => workflow.replace(
    '    permissions:\n      contents: read\n      actions: read\n      pull-requests: read',
    '    permissions:\n      contents: read\n      actions: write\n      pull-requests: read',
  ));
  assert.ok(
    jobActionsWrite.errors.some((error) => /ci\.yml job 'validate'.*write permissions.*actions: write/i.test(error)),
    jobActionsWrite.errors.join('\n'),
  );

  const writeAll = runWorkflowPolicy('ci.yml', (workflow) => workflow.replace(
    'permissions:\n  contents: read',
    'permissions: write-all',
  ));
  assert.ok(writeAll.errors.some((error) => /ci\.yml.*write permissions.*write-all/i.test(error)), writeAll.errors.join('\n'));
});

run('workflow-policy');
