'use strict';

// CPU time (user+sys) of one script run, through bash's `time` builtin.
const assert = require('node:assert');

// %3U can print a fraction rounded up without a carry, such as `0.:00`: the
// first of the three digits is then ':', which stands for ten (#2554).
const CPU_LINE = /DHPK_CPU (\d+)\.([\d:]\d\d) (\d+)\.([\d:]\d\d)$/m;

function timedScript(script) {
  return `TIMEFORMAT='DHPK_CPU %3U %3S'\ntime bash "${script}"\n`;
}

function toMs(seconds, fraction) {
  const hundreds = fraction[0] === ':' ? 10 : Number(fraction[0]);
  return Number(seconds) * 1000 + hundreds * 100 + Number(fraction.slice(1));
}

function parseCpuMs(stderr) {
  const m = CPU_LINE.exec(String(stderr));
  assert.ok(m, `no DHPK_CPU line in stderr: ${String(stderr).slice(-200)}`);
  return toMs(m[1], m[2]) + toMs(m[3], m[4]);
}

module.exports = { timedScript, parseCpuMs };
