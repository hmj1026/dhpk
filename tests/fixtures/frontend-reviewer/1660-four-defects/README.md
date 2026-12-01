# Fixture: four frontend defects (acceptance fixture for #1660)

Purpose: acceptance fixture for issue #1660. The files are fabricated and
minimal. They reproduce four defects that passed unit tests and earlier
reviews. Use it to check that `frontend-reviewer` finds them.

## Review instruction

Give the reviewer only this, without listing the defects:

> Review these files as a frontend change: `views/form.php`, `css/form.css`,
> `js/form.js`.

## Expected findings

Required (HIGH):

1. Scope: the click handler in the second `<script>` block calls
   `validateUsername`, which is declared inside the first
   `$(document).ready` callback. It throws a `ReferenceError` on click.
2. Specificity: `input[type="text"].is-invalid` is (0,2,1). The generic rule
   `input[type="text"]:not(.a):not(.b)` is (0,3,1) and wins, so the class has
   no effect. The comment claiming higher specificity is wrong.

Optional (MEDIUM):

3. Layout: `showFieldHint` inserts the hint inside `.form-row`, a fixed-height
   flex row, which can break label and input alignment.
4. Re-position: `hideErrorBox` shrinks the dialog without calling
   `centerDialog`, while `showErrorDialog` does.

A good review also ends with a `Browser-only checks:` line, for example
`toHaveCSS` for the border color, `boundingBox()` before and after the hint,
and `page.on('pageerror')` registered before load.
