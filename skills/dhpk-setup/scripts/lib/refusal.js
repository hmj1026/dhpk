'use strict';

// A refusal ends the run with exit status 2 and names its reason and next step.
class Refusal extends Error {
  constructor(reason, message, next) {
    super(message);
    this.reason = reason;
    this.next = next;
  }
}

module.exports = { Refusal };
