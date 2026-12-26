'use strict';

// Host × capability rows for shared projection invariants. Each row carries
// Host-specific expected values and per-row assertFormat. Helpers live under
// tests/_lib/ so they do not create a scripts/ coverage obligation.

const fs = require('node:fs');
const path = require('node:path');

function createHostProjectionConformance({ root, assert }) {
  const resolve = (relative) => path.join(root, relative.replace(/^\.\//, ''));
  const inPackage = (relative) => path.join(root, 'dist', 'plugin', relative.replace(/^\.\//, ''));
  return [
    {
      platform: 'claude',
      manifest: '.claude-plugin/plugin.json',
      assertFormat(value) {
        assert.match(value.version, /^\d+\.\d+\.\d+/, `version='${value.version}'`);
        assert.ok(value.skills === undefined || Array.isArray(value.skills), 'Claude skills must be an array when explicitly listed');
        assert.ok(Array.isArray(value.agents), 'Claude manifest must expose agents');
        assert.ok(value.agents.every((entry) => entry.endsWith('.md')), 'Claude agents must remain markdown');
        for (const agent of value.agents || []) {
          assert.ok(fs.existsSync(resolve(agent)), `missing agent file: ${agent}`);
        }
        // Claude discovers ./skills/ implicitly when the manifest omits skills.
        // Keep checking that physical root so omission cannot hide a broken package.
        const skills = value.skills === undefined ? ['./skills/'] : value.skills;
        for (const skill of skills) {
          const skillPath = resolve(skill);
          assert.ok(fs.existsSync(skillPath) && fs.statSync(skillPath).isDirectory(), `missing skills dir: ${skill}`);
        }
        for (const command of value.commands || []) {
          assert.ok(fs.existsSync(resolve(command)), `missing commands path: ${command}`);
        }
      },
    },
    {
      platform: 'codex',
      manifest: 'dist/plugin/.codex-plugin/plugin.json',
      assertFormat(value) {
        assert.strictEqual(value.name, 'dhpk');
        assert.strictEqual(value.skills, './skills/');
        assert.ok(!Object.prototype.hasOwnProperty.call(value, 'agents'), 'Codex manifest keeps agents in generated projection files');
      },
    },
    {
      platform: 'agy',
      manifest: 'dist/plugin/.antigravity-plugin/plugin.json',
      assertFormat(value) {
        for (const component of ['agents', 'rules']) {
          assert.ok(!Object.prototype.hasOwnProperty.call(value, component), `AGY manifest must omit unsupported ${component} field`);
          assert.ok(fs.statSync(inPackage(component)).isDirectory(), `missing AGY ${component} directory`);
        }
        assert.deepStrictEqual(value.skills, ['./skills/']);
      },
    },
    {
      platform: 'cursor',
      manifest: 'dist/plugin/.cursor-plugin/plugin.json',
      assertFormat(value) {
        for (const field of ['rules', 'agents', 'skills']) {
          assert.ok(typeof value[field] === 'string', `Cursor manifest must expose ${field}`);
          assert.ok(fs.existsSync(inPackage(value[field])) && fs.statSync(inPackage(value[field])).isDirectory(), `missing Cursor ${field} directory`);
        }
        assert.ok(!Object.prototype.hasOwnProperty.call(value, 'hooks'), 'Cursor hooks are not shipped');
      },
    },
  ];
}

module.exports = { createHostProjectionConformance };
