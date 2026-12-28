'use strict';

const { run, assert } = require('./_lib/tinytest');
const { batchTest: test } = require('./_lib/hookreplay');
const { productionSshRun } = require('./_lib/pre-bash-guard-helpers');

test('production SSH policy distinguishes remote writes from local output redirects in both Bash entry points', () => {
  const hosts = '["prod"]';
  const hooks = ['pre-bash-guard.sh', 'pre-bash-dispatch.sh'];
  for (const hook of hooks) {
    const read = productionSshRun(hook, "ssh prod 'grep x /var/log/nginx/a.log'", hosts);
    assert.strictEqual(read.status, 0, `${hook}: ${read.stderr}`);
    const localRedirect = productionSshRun(hook, "ssh prod 'grep x /var/log/nginx/a.log' > /tmp/dhpk-query.out", hosts);
    assert.strictEqual(localRedirect.status, 0, `${hook}: ${localRedirect.stderr}`);
    const remoteRedirect = productionSshRun(hook, "ssh prod 'grep x /var/log/nginx/a.log > /tmp/x'", hosts);
    assert.strictEqual(remoteRedirect.status, 2, `${hook}: ${remoteRedirect.stderr}`);
    assert.match(remoteRedirect.stderr, /production SSH host/i);
    assert.match(remoteRedirect.stderr, /local scratch/i);
    assert.match(remoteRedirect.stderr, /approved operations workflow/i);
  }
  const worker = productionSshRun('pre-bash-dispatch.sh', "ssh prod 'grep x /var/log/nginx/a.log > /tmp/x'", hosts, { subagent: true });
  assert.strictEqual(worker.status, 2, worker.stderr);
  assert.match(worker.stderr, /production SSH host/i);
});

test('production SSH policy accepts query and service status commands, and rejects every remote write stage', () => {
  const hooks = ['pre-bash-guard.sh', 'pre-bash-dispatch.sh'];
  const readOnly = [
    "ssh -p 2222 -i /tmp/key -o BatchMode=yes -l svc prod 'grep x /var/log/nginx/a.log'",
    "ssh svc@prod 'systemctl --no-pager status nginx'",
    "ssh prod 'systemctl is-active nginx | head -n 1'",
    "ssh prod 'systemctl list-units --type=service'",
    "ssh prod 'service nginx status'",
    "ssh prod 'journalctl -u nginx --since today | tail -n 20'",
    "ssh prod 'journalctl -a -N -u nginx -S today -U now -n 20 -o short-iso | head -n 5'",
    "ssh prod 'journalctl --after-cursor=cursor --no-pager'",
    "ssh prod 'zgrep error /var/log/nginx/access.log.gz'",
    "ssh prod 'zcat /var/log/syslog.gz | head -n 5'",
    "ssh prod 'find /var/log -type f -name nginx.log | sort | uniq'",
    "ssh prod 'wc -l /var/log/nginx/a.log | cat'",
    "ssh prod 'ls -l /var/log/nginx && stat /var/log/nginx/a.log'",
    "ssh prod 'ps aux | head -n 5'",
    "ssh prod 'ss -ltn'", "ssh prod 'df -h'", "ssh prod 'free -m'", "ssh prod uptime",
    String.raw`ssh prod 'awk "{print \$1}" /var/log/nginx/a.log'`,
    "ssh prod 'sed -n 1,20p /var/log/nginx/a.log'",
  ];
  const blocked = [
    "ssh prod 'grep x /var/log/nginx/a.log | tee /tmp/x'",
    String.raw`ssh prod "sed -i 's/a/b/' /etc/nginx/nginx.conf"`,
    "ssh prod 'rm /tmp/x'", "ssh prod 'mv /tmp/a /tmp/b'", "ssh prod 'cp /tmp/a /tmp/b'",
    "ssh prod 'chmod 600 /tmp/x'", "ssh prod 'chown root /tmp/x'", "ssh prod 'truncate -s 0 /tmp/x'",
    "ssh prod 'systemctl restart nginx'", "ssh prod 'systemctl stop nginx'",
    "ssh prod 'systemctl start nginx'", "ssh prod 'systemctl reload nginx'",
    "ssh prod 'systemctl enable nginx'", "ssh prod 'systemctl disable nginx'",
    "ssh prod 'service nginx restart'", "ssh prod 'service --status-all'",
    "ssh prod 'service ../../tmp/evil status'", "ssh prod 'find /var/log -delete'",
    "/tmp/ssh prod 'grep x /var/log/nginx/a.log'",
    "ssh -R 8080:localhost:80 prod 'grep x /var/log/nginx/a.log'",
    "ssh prod 'journalctl --update-catalog'", "ssh prod 'journalctl --setup-keys'",
    "ssh prod 'journalctl --relinquish-var'", "ssh prod 'journalctl --smart-relinquish-var'",
    "ssh prod 'journalctl --synchronize-on-exit=true'", "ssh prod 'journalctl --cursor-file /tmp/cursor'",
    "ssh prod 'journalctl --flush'", "ssh prod 'journalctl --sync'",
    "ssh prod 'journalctl --vacuum-size=1M'",
    "ssh prod '/tmp/grep x /var/log/nginx/a.log'",
    "ssh prod './grep x /var/log/nginx/a.log'",
    "ssh prod 'find /var/log -exec rm {} \\;'", "ssh prod 'sort -o /tmp/out /var/log/a.log'",
    "ssh prod 'find /var/log -fprintf /tmp/out %f'",
    "ssh prod 'rg --pre touch error /var/log/nginx/a.log'",
    String.raw`ssh prod "awk 'BEGIN {system(\"touch /tmp/x\")}'"`,
    String.raw`ssh prod "awk '@include \"/tmp/x.awk\"' /var/log/a.log"`,
    String.raw`ssh prod "awk '@load \"/tmp/x.so\"' /var/log/a.log"`,
    String.raw`ssh prod "sed '1e touch /tmp/x' /var/log/nginx/a.log"`,
    String.raw`ssh prod "awk '{print > \\"/tmp/x\\"}' /var/log/a.log"`,
    String.raw`ssh prod "sed 'w /tmp/x' /var/log/a.log"`, "ssh prod 'journalctl --rotate'",
    "ssh -o RemoteCommand='rm /tmp/x' prod 'grep x /var/log/a.log'",
    "ssh -o ProxyCommand='ssh prod rm /tmp/x' dev 'grep x /var/log/a.log'",
    "ssh -F /tmp/ssh-config prod 'grep x /var/log/a.log'",
    'ssh prod', 'ssh prod bash',
  ];
  for (const hook of hooks) {
    for (const command of readOnly) {
      const result = productionSshRun(hook, command, '["prod"]');
      assert.strictEqual(result.status, 0, `${hook} ${command}: ${result.stderr}`);
    }
    for (const command of blocked) {
      const result = productionSshRun(hook, command, '["prod"]');
      assert.strictEqual(result.status, 2, `${hook} ${command}: expected block, got ${result.status} / ${result.stderr}`);
    }
  }
});

test('production SSH host lists union project and global settings and fail closed when malformed', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const { mkRepo, rmRepo } = require('./_lib/hookharness');
  const project = mkRepo({ prefix: 'dhpk-prod-ssh-config-' });
  try {
    fs.mkdirSync(path.join(project, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(project, '.claude', 'settings.local.json'), JSON.stringify({
      pluginConfigs: { 'dhpk@dhpk': { options: { production_ssh_hosts: ['project.prod'] } } },
    }));
    for (const hook of ['pre-bash-guard.sh', 'pre-bash-dispatch.sh']) {
      for (const host of ['global.prod', 'project.prod']) {
        const result = productionSshRun(hook, `ssh ${host} 'grep x /var/log/a.log > /tmp/x'`, '["global.prod"]', { cwd: project });
        assert.strictEqual(result.status, 2, `${hook} ${host}: ${result.stderr}`);
      }
      const unlisted = productionSshRun(hook, "ssh other 'grep x /var/log/a.log > /tmp/x'", '["global.prod"]', { cwd: project });
      assert.strictEqual(unlisted.status, 0, unlisted.stderr);
    }

    fs.writeFileSync(path.join(project, '.claude', 'settings.local.json'), JSON.stringify({
      pluginConfigs: { 'dhpk@dhpk': { options: { production_ssh_hosts: { invalid: true } } } },
    }));
    const wrongType = productionSshRun('pre-bash-dispatch.sh', 'ssh any-host grep x /var/log/a.log', '[]', { cwd: project });
    assert.strictEqual(wrongType.status, 2, wrongType.stderr);
    assert.match(wrongType.stderr, /invalid production_ssh_hosts configuration/i);

    fs.writeFileSync(path.join(project, '.claude', 'settings.local.json'), JSON.stringify({
      pluginConfigs: { 'dhpk@dhpk': { options: { production_ssh_hosts: '[broken' } } },
    }));
    const malformed = productionSshRun('pre-bash-guard.sh', 'ssh any-host grep x /var/log/a.log', '[]', { cwd: project });
    assert.strictEqual(malformed.status, 2, malformed.stderr);
    assert.match(malformed.stderr, /invalid production_ssh_hosts configuration/i);
  } finally {
    rmRepo(project);
  }
});

test('empty production SSH policy disables, while unknown destinations fail closed when enabled', () => {
  const write = "ssh prod 'grep x /var/log/a.log > /tmp/x'";
  const disabled = productionSshRun('pre-bash-guard.sh', write, '[]');
  assert.strictEqual(disabled.status, 0, disabled.stderr);
  const unlisted = productionSshRun('pre-bash-guard.sh', "ssh dev 'grep x /var/log/a.log > /tmp/x'", '["prod"]');
  assert.strictEqual(unlisted.status, 0, unlisted.stderr);
  const nestedProduction = productionSshRun(
    'pre-bash-dispatch.sh',
    String.raw`ssh dev "ssh prod 'grep x /var/log/a.log > /tmp/x'"`,
    '["prod"]',
  );
  assert.strictEqual(nestedProduction.status, 2, nestedProduction.stderr);
  assert.match(nestedProduction.stderr, /production SSH host/i);
  const nestedUnknown = productionSshRun(
    'pre-bash-dispatch.sh',
    String.raw`ssh dev "ssh \"\$HOST\" grep x /var/log/a.log"`,
    '["prod"]',
  );
  assert.strictEqual(nestedUnknown.status, 2, nestedUnknown.stderr);
  assert.match(nestedUnknown.stderr, /destination is unresolved/i);
  for (const command of [
    'ssh "$HOST" grep x /var/log/a.log',
    "ssh \"$(printf prod)\" 'grep x /var/log/a.log'",
    'ssh -Z prod grep x /var/log/a.log',
  ]) {
    const result = productionSshRun('pre-bash-dispatch.sh', command, '["prod"]');
    assert.strictEqual(result.status, 2, `${command}: ${result.stderr}`);
    assert.match(result.stderr, /destination is unresolved|unrecognized SSH option/i);
  }
  const invalidEntry = productionSshRun('pre-bash-guard.sh', 'ssh prod grep x /var/log/a.log', '["bad host"]');
  assert.strictEqual(invalidEntry.status, 2, invalidEntry.stderr);
  assert.match(invalidEntry.stderr, /invalid production_ssh_hosts configuration/i);
});

test('production SSH policy composes with credential and Git checks', () => {
  const credential = productionSshRun('pre-bash-guard.sh', "ssh prod 'cat .env'", '["prod"]');
  assert.strictEqual(credential.status, 2, credential.stderr);
  assert.match(credential.stderr, /credential|protected/i);
  const git = productionSshRun('pre-bash-dispatch.sh', "ssh prod 'git commit --no-verify -m x'", '["prod"]');
  assert.strictEqual(git.status, 2, git.stderr);
  assert.match(git.stderr, /production SSH host/i);
  assert.match(git.stderr, /no-verify/i);
});

run('pre-bash-guard-production-ssh');
