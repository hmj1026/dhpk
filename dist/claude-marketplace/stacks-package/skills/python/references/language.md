
# Python Pro (3.10+)

Framework-agnostic guidance for modern, type-checked Python services. Assumes the
consumer project's configured tooling baseline (ruff for lint+format, pyright or mypy for
types, `uv run` as the default runner — all overridable). For web-API specifics see
the local fastapi.md procedure; for tests see the local testing.md procedure.

## Typing discipline

- **Annotate every public function** (params + return) (`ANN`, see `static.md`).
- Run the type checker as a gate, not a suggestion. Prefer **pyright strict**;
  mypy is the alternative. Don't add `# type: ignore` without a reason comment.
- Model data with `@dataclass(slots=True)` or **pydantic** models, not bare dicts.
  Pydantic at the I/O boundary (request/response, config); dataclasses for internal
  value objects.
- Use `typing.Protocol` for structural interfaces and dependency-injection seams
  (host-testable code) instead of inheritance.

## Async-await discipline

- Never call blocking I/O inside an `async def` coroutine (`ASYNC`) — it stalls the
  event loop. Wrap unavoidable blocking calls in `await asyncio.to_thread(...)`.
- Don't mix sync and async DB sessions. With SQLAlchemy 2.0 async, every query is
  `await session.execute(...)`; never hold a session across `await` boundaries it
  doesn't own.
- Guard external calls with timeouts (`asyncio.wait_for`, httpx `timeout=`); an
  unbounded `await` is a latent hang (e.g., isolating untrusted file-parsing jobs).
- Use `asyncio.TaskGroup` (3.11+) or `asyncio.gather` for fan-out; propagate
  cancellation rather than swallowing `CancelledError`.

## Errors & logging

- Use the `logging` module, not `print()` (`T201`); `print` is for CLIs and scripts only.
- Define a project exception hierarchy (`class AppError(Exception)` → specific
  subclasses). Raise specific, catch specific. Log with context and re-raise or convert;
  do not swallow (`S110`, `BLE001`). (See the silent-failure-hunter agent.)
- Validate inputs at the boundary and fail fast with a descriptive message; don't
  let a `None` or malformed value propagate three layers deep.

## Structure & idioms

- One responsibility per module; keep `__init__.py` thin. Layer
  Controller/Router → Service → Repository (or your stack's equivalent).
- Dependency-inject collaborators (clients, sessions, clocks) so they're swappable
  in tests — don't reach for module-level singletons inside business logic.
- Prefer comprehensions and generators over manual loops for transforms.
- Keep functions small; if a function needs a comment to explain a block, that
  block usually wants to be its own named function.

## Tooling baseline (what the hooks enforce)

- `ruff check` (lint) + `ruff format` (formatting) — single tool, fast. Rule
  selection: see `static.md`.
- Type checker on every commit (pyright/mypy). Coverage floor via pytest-cov.
- The consumer project tooling's pre-commit gate runs ruff + format-check + type-check on
  staged `.py`; `[skip-python-lint]` bypasses in an emergency.

## When NOT to Use

Not for non-Python work, frontend tasks, or codebases pinned to Python <=3.9
(the `X | None`, `slots=True`, and `TaskGroup` idioms here assume 3.10/3.11+).
For ruff/pyright config see `static.md`; for web-API specifics see
`fastapi.md`; for tests see `testing.md`.

## Output

Python that meets the checklist above: every public function annotated, data
modelled with dataclasses/pydantic, no blocking I/O in `async def` — and that
passes ruff + the type checker clean.

## Verification

- `ruff check` and `ruff format --check` report no findings.
- `pyright` (strict) or `mypy` passes; no new `# type: ignore` without a reason.
- `pytest --cov` meets the coverage floor.
