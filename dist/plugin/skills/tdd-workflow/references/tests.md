# Good and Bad Tests

## Seam tradeoff

When proposing a seam, attach one line that names what that seam catches and
what it misses. Catches is what a test at that boundary can observe. Misses
is the behavior the seam leaves untested. Prefer the seam whose catches cover
the requested caller-visible behavior. A line whose catches name only a test
double leaves that behavior untested, so that seam cannot stand in for it.
Among seams whose catches cover the requested behavior, choose the cheapest
seam that can fail for that behavior, and state it in the catches and misses
line.

```text
checkout(cart, paymentMethod) -> confirmation — Catches: a valid cart and payment produce a confirmation the caller can read back. Misses: card-network decline codes and inventory reservation races.
```

```text
paymentService.process(cart.total) — Catches: only that the test double received the cart total. Misses: whether checkout confirms the order, persists it, or rejects a declined payment.
```

Use the checkout line when the requested behavior is confirmation. The
payment-service line is a collaborator probe. It does not replace the
checkout contract.

## Good Tests

Require one command, an explicit pass or fail, expected and actual values on
failure, the same result across reruns of the same snapshot, and a runtime
short enough to repeat during implementation. Name each missing property as
a gap. List skipped, unrun, or manually interpreted checks as not verified,
never as passed. For an unavailable tool or service, use `BLOCKED`.
Keep `NOT_RUN` for checks left unexecuted.

**Integration-style**: Test through real interfaces, not mocks of internal
parts.

```typescript
// GOOD: Tests observable behavior
test("user can checkout with valid cart", async () => {
  const cart = createCart();
  cart.add(product);
  const result = await checkout(cart, paymentMethod);
  expect(result.status).toBe("confirmed");
});
```

Characteristics:

- Tests behavior users/callers care about
- Uses public API only
- Survives internal refactors
- Describes WHAT, not HOW
- Has one logical assertion or one cohesive observable outcome

## Bad Tests

**Implementation-detail tests**: Coupled to internal structure.

```typescript
// BAD: Implementation details are not the public contract
test("checkout calls paymentService.process", async () => {
  const mockPayment = jest.mock(paymentService);
  await checkout(cart, payment);
  expect(mockPayment.process).toHaveBeenCalledWith(cart.total);
});
```

Red flags:

- Mocking internal collaborators
- Testing private methods
- Asserting call counts or call order when not user-visible behavior
- A refactor breaks the test without changing behavior
- The test name describes HOW rather than WHAT
- Verification bypasses the interface and inspects storage directly

```typescript
// BAD: Bypasses the interface to verify persistence
test("createUser saves to database", async () => {
  await createUser({ name: "Alice" });
  const row = await db.query("SELECT * FROM users WHERE name = ?", ["Alice"]);
  expect(row).toBeDefined();
});

// GOOD: Verifies the caller-visible contract
test("createUser makes the user retrievable", async () => {
  const user = await createUser({ name: "Alice" });
  const retrieved = await getUser(user.id);
  expect(retrieved.name).toBe("Alice");
});
```

**Tautological tests considered harmful**: Expected values restate the
implementation, so the test passes by construction. The same smell appears
when both sides use the same helper, or when a mock is configured to return the
value that the test immediately asserts without checking caller-visible
behavior.

```typescript
// BAD: Recomputes the production algorithm for the expectation
test("calculateTotal sums line items", () => {
  const items = [{ price: 10 }, { price: 5 }];
  const expected = items.reduce((sum, item) => sum + item.price, 0);
  expect(calculateTotal(items)).toBe(expected);
});

// GOOD: Uses an independently checked literal
test("calculateTotal sums line items", () => {
  expect(calculateTotal([{ price: 10 }, { price: 5 }])).toBe(15);
});
```

## Independent Oracles

An oracle is the source of a test's expected value. Acceptance compares
mutually independent observables or sources, or derives an invariant through a
different relation. Reject an assertion that restates a fixture field, even
when it passes. Derive a summary or selection list from the source data, then
compare it with another contract.

```typescript
// BAD: The fixture never passes through the code under test
test("invoice keeps its number", () => {
  const fixture = { number: "INV-7" };
  expect(fixture.number).toBe("INV-7");
});

// GOOD: The expected set comes from source data; the actual set comes from a
// report that a separate code path generated
test("report lists every overdue invoice", () => {
  const overdue = invoices.filter((invoice) => invoice.overdue).map((invoice) => invoice.id);
  expect(readReport().invoiceIds).toEqual(overdue);
});
```

A relation is an independent oracle only when it does not reuse the
production selector or algorithm; the `calculateTotal` example above fails
this test.

Write every fixture identifier, hash, commit, version, path, and count as an
independent literal. Deriving an expected value from the constants of the
module under test repeats its defect.

## Property tests

Use a property test when a rule must hold for many inputs.

1. State the property as an observable rule over a defined input domain.
   Reject checks that copy or call the production algorithm to compute expectations.
2. Require a paired property. Reject the set if an identity function, constant
   or empty result can pass. For integer sorting, require nondecreasing output
   and preservation of each value's multiplicity. Include unsorted inputs,
   duplicates and distinct nonempty lists to expose those shortcuts.
   Keep hand-written examples for named acceptance values, such as
   `sort([2, 1, 2])` returning `[1, 2, 2]`.
3. Generate cases with the existing property-testing library and use its
   shrinker to find a minimal counterexample that still violates the rule.
   Without one, run a seeded loop in the existing test framework and reduce
   failures manually by removing elements and simplifying values while the
   same failure persists. Add no dependency. Keep generated inputs inside
   the isolated test boundary.
4. Run the property for RED. Record the seed or minimal counterexample on
   failure so you can replay it. For GREEN, rerun the failing case and the
   full property after the fix. If the runner is unavailable, report
   `BLOCKED` for a missing prerequisite or `NOT_RUN` for an unexecuted check.

## Discriminating Tests

A test is evidence only when a plausible wrong implementation makes it fail.

- Prove discrimination once with a controlled mutation: break the behavior,
  observe the expected RED, restore the source, and observe GREEN.
- Cover each decision family in the changed behavior: selection, ordering,
  error precedence, and facade wiring each need an assertion that a wrong
  choice, order, precedence, or delegate would fail.
- Assert the fail-closed negative path for a wrong identifier, input, or
  output. The expected result is an explicit failure or rejection; a skip,
  default value, or swallowed error is a defect.

## One Contract, One Owner

- Name the caller-visible contract in the test name.
- Before adding a test, find the existing owner of the contract. Extend it, or
  assert only the part that it leaves unprotected.
- Assert behavior rather than the existence or type of an export or file.

## Setup Cost

Run expensive setup once per suite and share it between assertions when the
shared state is read-only or reset before each test.

## Rejection Checklist

Reject or rewrite a test when any of these holds:

- The expected value comes from the implementation's helper, algorithm, or
  constants.
- The assertion restates a fixture literal that never passed through the code
  under test.
- The asserted value is the value a mock was configured to return.
- It checks only existence or type, not behavior.
- It asserts private structure or incidental call counts.
- The fail-closed negative path is missing.
- A plausible wrong implementation still passes.
- Another test already fully asserts the same contract.
- The test asserts the wording of a document.
- The test adds input variants that reach the same decision as an existing case.
- The test waits a fixed time or asserts an elapsed-time bound instead of
  waiting on a completion signal or controlling the clock.
- The test re-checks, through a slower seam, an edge case a faster seam already
  covers; the slower seam keeps only what the faster one cannot reach.
- A large snapshot or whole-file comparison is the only assertion, so a failure
  does not say which behavior broke.
- Cases that differ only in names or data are written as separate copies
  instead of one table of cases.
