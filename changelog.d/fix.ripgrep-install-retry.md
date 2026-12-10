scope: ci
note: Add a fallback Ubuntu archive apt source when a hosted runner starts without one, and keep the retry for other apt failures, so the ripgrep installation in the shared test-environment action no longer fails on such a runner.
