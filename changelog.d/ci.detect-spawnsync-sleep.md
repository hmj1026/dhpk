scope: ci
note: Detect `spawnSync` and `execFileSync` calls targeting `sleep` or `/bin/sleep` as `fixed-wait` hits in `validate-test-patterns` and record the three existing hits in the allowlist (#2136).
