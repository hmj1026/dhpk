scope: ci
note: Run the test-pattern ratchet and the test-duration budget validators in the `preflight` job on every plan mode, so a pull request that adds a fixed wait or a slow test is checked even when the plan does not select the validator's own test.
