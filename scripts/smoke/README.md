# Live smoke test (FIN-25)

Runs the tool against the real OpenAI API once, before publishing, and writes a report with no key in it. A person runs this with their own key. It costs a few cents and takes about 20 minutes, most of it setting up the second key.

## What it does

- Installs the package exactly as npm would ship it (`npm pack`) from a clean `main`, and records the commit.
- Runs the tool through FIN-25's scenarios with ten synthetic prompts:
  1. a normal run
  2. a resume
  3. one edited line
  4. `--logprobs`
  5. `--seed`
  6. a made-up model
  7. a restricted key
- Probes the endpoints the tool reads:
  - the chat response headers
  - the fine-tuning jobs list, with and without the project header
  - two tiny `purpose=fine-tune` files that it **uploads, reads, lists and then deletes**, even if something fails part-way
- Writes `scratch/smoke-<time>/smoke-report.md`: statuses, error types, codes and messages, header names (values only for `retry-after*`), the tool's output and exit codes.
- Checks the report and every file it wrote for both keys (as text, base64 and hex). If it finds one, it deletes the report and stops.

It only uploads and deletes its own two test files. It doesn't touch anything else in your account.

## Checklist

1. **Start from what will ship.** In `fineport-baseline/`, switch to `main`, run `git pull`, and make sure `git status` shows no changes. The script refuses to run otherwise.

2. **Pick the model.** Choose a cheap base model that's currently available for Chat Completions, for example `gpt-4.1-mini`. Check OpenAI's models page on the day.

3. **Create a restricted key** in the OpenAI dashboard (API keys, then Create new secret key):
   - Permissions: **Restricted**.
   - Allow calling models (Chat Completions / "Model capabilities").
   - Leave **Fine-tuning** and **Files** at **None**.

   The labels in the dashboard may differ slightly. Revoke the key when you're done.

4. **Set both keys without saving them in your shell history.** Paste each key, then press Enter:

   ```sh
   printf 'OpenAI key: '; read -rs OPENAI_API_KEY; echo; export OPENAI_API_KEY
   printf 'Restricted key: '; read -rs OPENAI_API_KEY_RESTRICTED; echo; export OPENAI_API_KEY_RESTRICTED
   ```

   ```powershell
   # Windows PowerShell
   $env:OPENAI_API_KEY = [Net.NetworkCredential]::new('', (Read-Host -AsSecureString 'OpenAI key')).Password
   $env:OPENAI_API_KEY_RESTRICTED = [Net.NetworkCredential]::new('', (Read-Host -AsSecureString 'Restricted key')).Password
   ```

   Set `OPENAI_PROJECT_ID` too if your fine-tunes live in a specific project. The jobs-list check then compares results with and without it.

5. **Run it:**

   ```sh
   node scripts/smoke/smoke.mjs --model gpt-4.1-mini
   ```

6. **Read the report** it names at the end, then paste it into the FIN-25 conversation. The prompts are synthetic and the report contains no key.

7. **Clean up:**
   - Close the terminal, or run `unset OPENAI_API_KEY OPENAI_API_KEY_RESTRICTED`.
   - Revoke the restricted key.
   - Delete `scratch/` when you no longer need it.

If the last lines of the report's probe table say a file was **NOT deleted**, delete it in the dashboard (Storage, then Files). The names start with `fineport-smoke-`.
