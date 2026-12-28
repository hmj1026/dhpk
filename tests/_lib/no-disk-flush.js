'use strict';

// A simulated crash ends the operation, not the kernel, so a flush to the disk
// changes no result, and it took most of the time of these suites. The suites
// that start the real programs still flush. The descriptor must stay valid.

const fs = require('node:fs');

fs.fsyncSync = (descriptor) => { fs.fstatSync(descriptor); };
