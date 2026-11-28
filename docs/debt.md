# Debt

Known shortcuts and deferred work that isn't a bug and isn't a decision. One entry each: what, why it's deferred, and what would trigger fixing it.

Entry format:
```markdown
## <short name>
- **What:** ...
- **Why deferred:** ...
- **Trigger:** ...
```

## One unidentified test failure on Node 24 (FIN-17)
- **What:** On 2026-11-27, one local full-suite run on Node 24 reported 1 failure out of 337. Which test it was wasn't captured: that run's output was filtered down to the pass and fail counts. It didn't happen again in 13 more local runs (6 of them under load, with two suites running at once) or in CI.
- **Why deferred:** Without the test name or its output, there's nothing to fix yet. The likeliest suspects are the timing-based tests added in FIN-17 (the stalled-download, Ctrl-C-mid-download and Ctrl-C CLI tests), because they wait on real timers.
- **Trigger:** The next failure of any test that passes when re-run. Keep the full output (`node --test test/*.test.js 2>&1 | tee run.log`), name the test here, and make it independent of timing.
