# Python build-resolver guide

Use this guide only when the Python, FastAPI, or pytest module is active.

## Detect and diagnose

Find the nearest `pyproject.toml`. Prefer `uv run <tool>` with `uv.lock`,
`poetry run <tool>` with `poetry.lock`, or the bare tool in an already active
virtual environment.

```sh
ruff check . 2>&1 | head -40
ruff format --check . 2>&1 | head -20
mypy . 2>&1 | head -40             # or: pyright 2>&1 | head -40
pytest -x -q 2>&1 | tail -40
python -c 'import sys; print(sys.version)'
sed -n '1,60p' pyproject.toml
```

Forbidden shortcuts: blanket `# noqa`, `# type: ignore`, `--no-verify`, or
deleting an assertion merely to make the command green. Stop for a missing
system library, restricted package index, or real dependency upgrade.
