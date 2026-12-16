scope: ci
note: Let the tag-triggered Release workflow accept the release PR's passing full-suite CI run for the identical tree and run the suite in shards otherwise, record the tested tree in the CI plan and shard reports, and fail a test that reads the history of the checkout it runs in.
