# Gotchas

Rules that are easy to break and expensive to get wrong. Read this before changing code. One line each, with a link to the ADR or bug record that explains it. Keep the list under ~15 lines.

- Any value from the prompts file shown in a terminal message (ids, roles, model ids) goes through `printable()` in src/printable.js, so control characters in a file can't rewrite the terminal. Never show prompt text at all.
