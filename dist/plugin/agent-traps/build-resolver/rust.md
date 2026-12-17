# Rust build-resolver guide

Cargo failures are eligible without a Rust module. A `Cargo.toml` defines the
build unit; preserve the exact package, feature, and target arguments from the
failed command.

## Diagnose

```sh
cargo build --message-format=short 2>&1 | head -60
cargo clippy --all-targets 2>&1 | head -40
cargo test --no-run 2>&1 | head -40
cargo tree -d 2>&1 | head -40
rustc --version; cargo --version
sed -n '1,60p' Cargo.toml
```

Forbidden shortcuts: new `unsafe`, unjustified `#[allow(...)]`, `.unwrap()` to
dodge a type, or `unsafe impl Send`. `cargo clean` is only for known stale or
corrupt project-local output; it cannot repair a dependency conflict.
