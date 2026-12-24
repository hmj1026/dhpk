'use strict';

// Require this first in a test file whose subject is the unchanged installer:
// the file then drives it, in this process and in its children, without the
// ADR-0045 refusal. tests/retired-install-routes.test.js covers the refusal.

const { ungatedEnv } = require('./ungated-preload');

process.env.NODE_OPTIONS = ungatedEnv(process.env).NODE_OPTIONS;
