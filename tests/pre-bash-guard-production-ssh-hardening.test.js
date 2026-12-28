'use strict';

const { run, assert } = require('./_lib/tinytest');
const { batchTest: test } = require('./_lib/hookreplay');
const { productionSshRun } = require('./_lib/pre-bash-guard-helpers');

test('production SSH policy blocks compound/standalone remote redirects and unmodelled wrappers', () => {
  const hooks = ['pre-bash-guard.sh', 'pre-bash-dispatch.sh'];
  const blocked = [
    // Compound and standalone remote output redirects
    "ssh prod '(echo hi) > /tmp/x'",
    "ssh prod '{ echo hi; } > /tmp/x'",
    "ssh prod 'echo hi | { cat; } > /tmp/x'",
    "ssh prod 'ls /var/log && > /tmp/x'",
    "ssh prod 'ls /var/log ; >> /tmp/x'",
    "ssh prod 'ls /var/log >| /tmp/x'",
    "ssh prod 'ls /var/log &> /tmp/x'",
    "ssh prod 'ls /var/log &>> /tmp/x'",
    "ssh prod 'ls /var/log <> /tmp/x'",
    "ssh prod 'echo $(ls > /tmp/x)'",
    "ssh prod 'echo hi > >(cat)'",
    "ssh prod 'exec > >(cat)'",
    "ssh prod 'echo hi 2> >(cat)'",
    "ssh prod 'echo hi >& >(cat)'",
    "ssh prod 'echo hi >'",
    "ssh prod 'echo hi >|'",
    "ssh prod 'f() { echo hi > /tmp/x; }; echo ok'",
    "ssh prod 'function f { echo hi > /tmp/x; }; echo ok'",
    // Local unmodelled wrappers and xargs -I{}
    'unbuffer ssh prod rm /tmp/x',
    'strace ssh prod rm /tmp/x',
    'taskset -c 0 ssh prod rm /tmp/x',
    'torsocks ssh prod rm /tmp/x',
    "echo prod | xargs -I{} ssh {} 'rm /tmp/x'",
    "echo prod | xargs -Ix ssh x 'rm /tmp/x'",
    // Remote unmodelled wrappers and xargs -I{} / parallel
    "ssh prod 'unbuffer rm /tmp/x && uptime'",
    "ssh prod 'strace rm /tmp/x && uptime'",
    "ssh prod 'echo /tmp/x | xargs -I{} rm {}'",
    "ssh prod 'echo /tmp/x | parallel rm'",
    "ssh prod 'nice -10 ssh prod rm /tmp/x'",
  ];
  for (const hook of hooks) {
    for (const command of blocked) {
      const result = productionSshRun(hook, command, '["prod"]');
      assert.strictEqual(result.status, 2, `${hook} ${command}: expected block, got ${result.status} / ${result.stderr}`);
      assert.match(result.stderr, /production SSH host/i);
    }
  }
});

test('production SSH policy hardens sed, awk, uniq, sort, systemctl, nested SSH, and SSH control/forwarding flags', () => {
  const hooks = ['pre-bash-guard.sh', 'pre-bash-dispatch.sh'];
  const allowed = [
    "ssh prod 'sed -ne 1,20p /var/log/nginx/a.log'",
    "ssh prod \"sed -ne '1,20p' /var/log/nginx/a.log\"",
    "ssh prod 'uniq -c /var/log/nginx/a.log'",
    "ssh prod 'sort -rn -k2,2 -t: /var/log/nginx/a.log'",
    "ssh prod 'sort -u -z /var/log/nginx/a.log'",
    String.raw`ssh prod "awk 'BEGIN { a = 1 / 2; print a }'"`,
    String.raw`ssh prod "awk '/\"/ { print \$1 }' /var/log/nginx/a.log"`,
    "ssh -- dev 'uptime'",
    "ssh -4p 2222 -4o BatchMode=yes dev \"ssh prod 'uptime'\"",
  ];
  const blocked = [
    // GNU sed option permutation after positional args
    String.raw`ssh prod "sed 's/a/b/' -i /etc/nginx/nginx.conf"`,
    String.raw`ssh prod "sed 's/a/b/' --in-place /etc/nginx/nginx.conf"`,
    String.raw`ssh prod "sed p -e '1e touch /tmp/x' /var/log/a.log"`,
    String.raw`ssh prod "sed p -e 'w /tmp/x' /var/log/a.log"`,
    String.raw`ssh prod "sed '1e touch /tmp/x' -e p /var/log/a.log"`,
    "ssh prod 'sed p -f /tmp/evil.sed /var/log/a.log'",
    // awk regex-literal quote confusion and @fn indirect calls
    String.raw`ssh prod 'awk '\''/"/; BEGIN{system("touch /tmp/x")}; /"/'\'' /var/log/a.log'`,
    String.raw`ssh prod 'awk '\''/"/{print > "/tmp/x"}/"/'\'' /var/log/a.log'`,
    String.raw`ssh prod 'awk '\''BEGIN{if (1) /"/; system("touch /tmp/x"); /"/}'\'' /var/log/a.log'`,
    String.raw`ssh prod 'awk -v fn=system '\''BEGIN{@fn("touch /tmp/x")}'\'''`,
    // uniq 2nd positional output file overwrite
    "ssh prod 'uniq /var/log/a.log /tmp/out.txt'",
    "ssh prod 'cat /var/log/a.log | uniq - /tmp/out.txt'",
    "ssh prod 'uniq -- /var/log/a.log /tmp/out.txt'",
    // sort strict allowlist (-zo, --out=, --compress-prog=)
    "ssh prod 'sort -zo /tmp/x /var/log/a.log'",
    "ssh prod 'sort --out=/tmp/x /var/log/a.log'",
    "ssh prod 'sort --compress-prog=sh /var/log/a.log'",
    // nested SSH parser parity (--, -B, -4p, -4o, -Tp, -4l)
    String.raw`ssh -- dev "ssh prod 'rm /tmp/x'"`,
    String.raw`ssh -B eth0 dev "ssh prod 'rm /tmp/x'"`,
    String.raw`ssh -4p 2222 dev "ssh prod 'rm /tmp/x'"`,
    String.raw`ssh -4o BatchMode=yes dev "ssh prod 'rm /tmp/x'"`,
    String.raw`ssh -Tp 2222 dev "ssh prod 'rm /tmp/x'"`,
    String.raw`ssh -4l svc dev "ssh prod 'rm /tmp/x'"`,
    // ControlPath / forwarding / background / ProxyJump flags
    "ssh -S /tmp/prod.sock dev 'rm /tmp/x'",
    "ssh -M prod 'uptime'",
    "ssh -O exit prod",
    "ssh -L 8080:127.0.0.1:80 prod 'uptime'",
    "ssh -D 1080 prod 'uptime'",
    "ssh -W localhost:22 prod",
    "ssh -f prod 'uptime'",
    "ssh -N prod",
    "ssh -s prod sftp",
    "ssh -J prod dev 'rm /tmp/x'",
    // systemctl dynamic token and post-verb options
    "ssh prod 'systemctl --type=$T status nginx'",
    "ssh prod 'systemctl status nginx --host=root@other'",
    "ssh prod 'systemctl status nginx --root=/mnt'",
  ];
  for (const hook of hooks) {
    for (const command of allowed) {
      const result = productionSshRun(hook, command, '["prod"]');
      assert.strictEqual(result.status, 0, `${hook} ${command}: ${result.stderr}`);
    }
    for (const command of blocked) {
      const result = productionSshRun(hook, command, '["prod"]');
      assert.strictEqual(result.status, 2, `${hook} ${command}: expected block, got ${result.status} / ${result.stderr}`);
      assert.match(result.stderr, /production SSH host/i);
    }
  }
});

test('production SSH config preserves global hosts across re-sourcing and rejects empty string config', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const { spawnSync } = require('node:child_process');
  const { mkRepo, rmRepo } = require('./_lib/hookharness');
  const project = mkRepo({ prefix: 'dhpk-prod-ssh-resrc-' });
  try {
    fs.mkdirSync(path.join(project, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(project, '.claude', 'settings.local.json'), JSON.stringify({
      pluginConfigs: { 'dhpk@dhpk': { options: { production_ssh_hosts: ['project.prod'] } } },
    }));
    const loader = path.resolve(__dirname, '..', 'scripts', 'hooks', '_lib', 'load-project-config.sh');
    const sourceEnv = {
      ...process.env,
      ROOT: project,
      CLAUDE_PLUGIN_OPTION_PRODUCTION_SSH_HOSTS: '["global.prod"]',
    };
    delete sourceEnv.DHPK_GLOBAL_OPTION_PRODUCTION_SSH_HOSTS;
    delete sourceEnv.DHPK_PROJECT_OPTION_PRODUCTION_SSH_HOSTS;
    delete sourceEnv.DHPK_PRODUCTION_SSH_CONFIG_ERROR;
    const sourced = spawnSync('bash', ['-c', `
      . "${loader}"
      . "${loader}"
      printf '%s|%s\n' "$DHPK_GLOBAL_OPTION_PRODUCTION_SSH_HOSTS" "$DHPK_PROJECT_OPTION_PRODUCTION_SSH_HOSTS"
    `], {
      cwd: project,
      env: sourceEnv,
      encoding: 'utf8',
    });
    assert.strictEqual(sourced.status, 0, sourced.stderr);
    assert.strictEqual(sourced.stdout.trim(), '["global.prod"]|["project.prod"]');

    // Explicit empty string "" must fail closed, not silently disable
    fs.writeFileSync(path.join(project, '.claude', 'settings.local.json'), JSON.stringify({
      pluginConfigs: { 'dhpk@dhpk': { options: { production_ssh_hosts: '' } } },
    }));
    for (const hook of ['pre-bash-guard.sh', 'pre-bash-dispatch.sh']) {
      const emptyProj = productionSshRun(hook, 'ssh any-host uptime', '[]', { cwd: project });
      assert.strictEqual(emptyProj.status, 2, `${hook} empty project string: ${emptyProj.stderr}`);
      assert.match(emptyProj.stderr, /invalid production_ssh_hosts configuration/i);

      const emptyEnv = productionSshRun(hook, 'ssh any-host uptime', '');
      assert.strictEqual(emptyEnv.status, 2, `${hook} empty env string: ${emptyEnv.stderr}`);
      assert.match(emptyEnv.stderr, /invalid production_ssh_hosts configuration/i);
    }
  } finally {
    rmRepo(project);
  }
});

run('pre-bash-guard-production-ssh-hardening');
