# Gotchas

Rules that are easy to break and expensive to get wrong. Read this before changing code. One line each, with a link to the ADR or bug record that explains it. Keep the list under ~15 lines.

- Any value from the prompts file shown in a terminal message (ids, roles, model ids) goes through `printable()` in src/printable.js, so control characters in a file can't rewrite the terminal. Never show prompt text at all.
- Write invisible or control characters in source as `\u` escapes, never literally. Editing tools can turn a typed `\u200b` into the real character; test/printable.test.js scans every tracked file and fails if one gets in.
- manifest.json is written only once a run has started (after the resume checks and openStore), never on a refused or invalid run: it must keep describing the runs that really happened. test/manifest.test.js checks it byte for byte.
- No `console.*` anywhere, `process.env` only in the bin, and the API key read only in the two lines test/key-safety.test.js pins (presence check in src/config.js, value in the bin). New output files or request paths need a scenario there.
- A download only counts once it's complete: write to `.part`, check the size against the metadata, flush, rename (src/downloads.js, BASE-0009). A body that ends after the idle timer fired is a stall, not a finished file: Node 18 can end it cleanly.
