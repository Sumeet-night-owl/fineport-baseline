// Exit codes (FIN-18). Scripts and CI tell "retry later" (1) apart from
// "fix your setup" (2) by these.
export const EXIT = Object.freeze({
  /** Every prompt has an ok answer. */
  OK: 0,
  /** The run finished, but some prompts failed. Running again retries them. */
  SOME_FAILED: 1,
  /** Stopped: bad input, missing key, a fatal API error, or a refused resume. */
  STOPPED: 2,
  /** Interrupted with Ctrl-C. */
  INTERRUPTED: 130,
});
