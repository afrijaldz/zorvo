
## On a page

- Use real elements even in a static mockup: `<button>` for an action, `<a href>` for a link, an `<input>` with its `<label>` for a field. Never a clickable `<div>`.
- An icon-only button gets an `aria-label`. A decorative SVG gets `aria-hidden="true"`; one that carries meaning gets `role="img"` and an `aria-label`.
- Touch targets are at least 44 px. Text meant for print is at least 12 pt.

## Checking

Zorvo shows the result as soon as you call `show_artifact`, and the user checks it there. Check your source against this guide instead of opening it in a browser, taking screenshots or installing tools, unless the user asks you to.
