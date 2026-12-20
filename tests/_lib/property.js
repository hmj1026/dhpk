'use strict';

// A 32-bit linear congruential generator. Reset per property so a seed
// reproduces a failure independently of suite ordering.
function randomInt(seed) {
  if (!/^\d+$/.test(seed) || Number(seed) > 0xffffffff) {
    throw new Error('DHPK_PROPERTY_SEED must be an unsigned 32-bit integer');
  }
  let state = Number(seed);
  return max => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return Math.floor(state / 2 ** 32 * max);
  };
}

// Synchronous assertions only. Each shrink candidate must be strictly
// smaller than its parent. Follow the first failure until none remain.
function check(name, count, generate, verify, shrink = () => [], seed = process.env.DHPK_PROPERTY_SEED ?? '2301') {
  const int = randomInt(seed);
  for (let index = 0; index < count; index++) {
    let value = generate(int, index);
    try {
      verify(value);
    } catch (error) {
      let cause = error;
      while (shrink(value).some(candidate => {
        try {
          verify(candidate);
          return false;
        } catch (failure) {
          value = candidate;
          cause = failure;
          return true;
        }
      })) {
        // Continue from the smaller failing case.
      }
      throw new Error(`${name}: ${cause.message} DHPK_PROPERTY_SEED=${seed} case=${JSON.stringify(value)}`, { cause });
    }
  }
}

module.exports = { check };
