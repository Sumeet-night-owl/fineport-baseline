# fineport-baseline

[![npm provenance](https://img.shields.io/badge/npm-provenance-blue)](https://www.npmjs.com/package/fineport-baseline)

OpenAI shuts down GPT-4o, GPT-4o mini, GPT-4.1 and GPT-4.1 mini on **Jan 14, 2027**, and fine-tunes of those models go with them. Save your fine-tuned model's answers while you still can.

fineport-baseline sends your real prompts to your fine-tuned model once and saves every answer, with enough detail to compare a replacement model against it later. It runs on your machine, talks only to OpenAI, and has no dependencies.

> Source for the date: OpenAI's [deprecations page](https://developers.openai.com/api/docs/deprecations), checked 2026-11-28. It lists `gpt-4o-2024-08-06`, `gpt-4o-2024-11-20`, `gpt-4o-mini-2024-07-18`, `gpt-4.1-2025-04-14` and `gpt-4.1-mini-2025-04-14` with a shutdown date of 2027-01-14, and says: "Fine-tuned versions of the models listed above follow the same shutdown schedule as their underlying base models." New self-serve fine-tuning jobs can't be created after 2026-12-15.

Not affiliated with or endorsed by OpenAI.

## Quick start

You need Node.js 18 or newer and your fine-tuned model's id (it starts with `ft:`).

1. Set your OpenAI key in the terminal you'll run it from. These ask for the key without showing it, and keep it out of your shell history:

   ```sh
   # macOS / Linux: paste the key, then press Enter
   printf 'OpenAI key: '; read -rs OPENAI_API_KEY; echo; export OPENAI_API_KEY
   ```

   ```powershell
   # Windows PowerShell
   $env:OPENAI_API_KEY = [Net.NetworkCredential]::new('', (Read-Host -AsSecureString 'OpenAI key')).Password
   ```

   `export OPENAI_API_KEY=sk-...` works too, but it can leave the key in your shell's history file.

2. Put your prompts in `prompts.jsonl`, one per line (see [Preparing prompts.jsonl](#preparing-promptsjsonl)):

   ```jsonl
   {"id": "ticket-1042", "messages": [{"role": "system", "content": "You are Acme's support assistant."}, {"role": "user", "content": "My invoice shows the wrong VAT number."}]}
   ```

3. Run it, with your own model id in place of the example:

   ```sh
   npx fineport-baseline@0.1.1 --model ft:gpt-4o-mini-2024-07-18:acme::abc123 --prompts prompts.jsonl
   ```

The answers are saved in `./fineport-baseline/`. If the run stops for any reason, run the same command again: it continues where it left off and doesn't pay for answers it already has.

## Not sure what you have? Run `inventory` first

```sh
npx fineport-baseline@0.1.1 inventory
```

It lists every fine-tuned model your key can see, its base model, when it shuts down, and whether its training and validation files still exist at OpenAI. It then tells you what to save before the shutdown. It needs only your key (no prompts file), sends no chat requests so it costs nothing, and downloads nothing.

The list is also saved in `./fineport-inventory/inventory.json` (format: [FORMAT.md](FORMAT.md#inventoryjson)). Use `--out <dir>` for another folder, or `--json` to print it instead of the table. File names appear only in that file, never on the terminal, since they can name customers or projects.

- **A model marked "job not visible to this key"** is one your key can use but whose fine-tuning job it can't see, usually because it was trained in another project. Set `OPENAI_PROJECT_ID` (and `OPENAI_ORG_ID`) to that project to see its files.
- **A restricted key** needs read access to fine-tuning jobs, models and files. Anything it can't read is skipped with a warning naming the missing permission.
- **Last used:** not available. OpenAI only shows when a model was last used with an admin key, which this tool doesn't ask for.
- **Shutdown dates** come from a table built into the tool, checked against OpenAI's [deprecations page](https://developers.openai.com/docs/deprecations) on the date in `inventory.json` (`shutdown_table.checked`).

## Why save a baseline

Once your fine-tune is shut down, nobody can ask it anything again. If you later move to another model, the only way to know whether the new one is as good is to compare it with what the old one actually said. This folder is that record.

Think of it as a **snapshot**, not a perfectly repeatable test. OpenAI models aren't fully deterministic, even at temperature 0, so asking the same prompt twice can give two different answers. That's why the tool also re-asks a random sample of your prompts (`--repeat`, 100 by default) and records how often the model disagrees with itself. A replacement that differs from the old model about as often as the old model differed from itself is doing about as well as can be measured.

## Preparing prompts.jsonl

One JSON object per line. Blank lines are skipped. Two shapes are accepted, and you can mix them.

**Chat lines**, the same body your app sends to the Chat Completions API:

```jsonl
{"id": "ticket-1042", "messages": [{"role": "system", "content": "You are Acme's support assistant."}, {"role": "user", "content": "My invoice shows the wrong VAT number."}]}
{"id": "ticket-1043", "messages": [{"role": "user", "content": "Summarise this order as JSON."}], "response_format": {"type": "json_object"}, "max_tokens": 300, "metadata": {"source": "prod-2026-11", "priority": "high"}}
```

- Every field except `id` and `metadata` is sent to OpenAI as it is (`response_format`, `max_tokens`, `tools`, `stop` and so on), so the answers match what your app gets. The only changes: `model` is set to `--model`; `stream` is turned off; `temperature` is set to 0 and `top_p` removed, unless you pass `--temperature keep`; and `--seed` / `--logprobs` add their fields. No token limit is ever added.
- `id` is optional. Give one if you can: it's how you'll find an answer again. Without it, an id is made from the line's content.
- `metadata` is optional, never sent to OpenAI, and saved next to the answer (for your own labels).
- `n` must be 1 or left out: one answer per prompt is recorded.

**Prompt lines**, just the user's text:

```jsonl
{"id": "faq-7", "prompt": "How do I reset my password?"}
```

With `--system system.txt`, the file's text is sent as the system message before each prompt line. Without it, prompt lines are sent with no system message. Chat lines carry their own system message, so `--system` doesn't change them.

**Training-file lines.** If a line ends with an assistant message, like the lines of a fine-tuning training file, that last message is not sent. It's saved as the `reference` answer next to the model's new answer:

```jsonl
{"messages": [{"role": "user", "content": "What's your refund window?"}, {"role": "assistant", "content": "30 days from delivery."}]}
```

Training examples make a weak baseline, though (see below), and the tool warns when more than 20% of the lines look like them.

Mistakes in the file are reported with line numbers before anything is sent, and never quote your prompt text.

## What makes a good baseline

- **100 or more real production prompts** your model never trained on. Prompts it trained on show what it memorised, not how it behaves.
- **The same setup as your app:** the same system prompt, `response_format`, `max_tokens` and tools. A baseline recorded with different settings compares a different model.
- **The awkward cases too:** the long ones, the edge cases, the ones that matter most to your customers, not just the easy ones.

## Options

<!-- options -->
| Option | What it does |
| -- | -- |
| `--model <id>` | Required. Your fine-tuned model id (starts with `ft:`). |
| `--prompts <file>` | Required. The JSONL file, one prompt per line. |
| `--out <dir>` | Output folder. Default `./fineport-baseline`, created if missing. |
| `--system <file>` | System prompt for `{"prompt": ...}` lines. A BOM and one final newline are removed; nothing else is changed. |
| `--temperature <0\|keep>` | `0` (default), or `keep` each line's own temperature. |
| `--seed <int>` | Add this seed to every request. |
| `--logprobs` | Also record token log probabilities (top 5). |
| `--concurrency <n>` | Requests at the same time, 1-16 (default 4). |
| `--max-retries <n>` | Retries per prompt, 0-20 (default 6). |
| `--timeout <sec>` | Per-request timeout, 5-600 (default 60). |
| `--skip-files` | Don't look up the fine-tuning job or download its files. |
| `--repeat <n>` | Re-send n random answered prompts once each to measure how often the model disagrees with itself, 0-500 (default 100, 0 = off). |
| `--max-wait <sec>` | Longest retry wait OpenAI may ask for, 0-3600 (default 300). |
| `-h`, `--help` | Show the help. |
| `-v`, `--version` | Show the version. |
<!-- /options -->

Environment variables:

| Variable | |
| -- | -- |
| `OPENAI_API_KEY` | Required. Only ever sent to api.openai.com, never saved. |
| `OPENAI_ORG_ID` | Optional, sent as the `OpenAI-Organization` header. |
| `OPENAI_PROJECT_ID` | Optional, sent as the `OpenAI-Project` header. |

Running again into the same `--out` folder resumes. To keep one folder from mixing two setups, it stops (and sends nothing) if `--model`, `--temperature`, `--system`'s content, `--seed` or `--logprobs` differ from the earlier run. Use a new `--out` folder to record a different setup.

## What you get

```
fineport-baseline/
├── answers.jsonl               # one record per prompt: the request, the full response, timing, errors
├── repeats.jsonl               # the re-asked sample, if --repeat > 0
├── manifest.json               # settings, counts, checksums, and the result of every run
├── fine-tune-job.json          # the job that created your model (base model, training settings), if found
├── fine-tune-checkpoints.json  # the job's checkpoints, if available
├── files-list.json             # your fine-tune files, only if the job wasn't found
├── answers.removed.jsonl       # answers for prompts you later removed from the file, if any
├── training-files/             # training, validation and result files OpenAI let us download
└── .gitignore                  # contains * so the folder is never committed
```

Every file format is documented in [FORMAT.md](FORMAT.md), with JSON schemas in [schema/](schema/). The checksums in `manifest.json` detect changes to the files after the run. They aren't proof against deliberate edits: anyone who edits a file can recompute its checksum.

At the end of a run you get a short summary on the terminal. Its first lines look like this:

```
Done in 3m 12s.
  Answers:      98 ok, 2 failed, 0 skipped -> fineport-baseline/answers.jsonl
  Repeat check: 97 of 100 answers identical on re-ask.
  Job:          found ftjob-abc123 -> fine-tune-job.json
  Files:        training refused, validation saved, result saved
```

**Keep your own copy of your training file.** Whether OpenAI lets you download it depends on your account. In a test on 2026-12-01, a paid account could download a training file, and a free account was refused ("downloading of fine-tune training files is disabled for free accounts"). Even when the tool saves it, keep your own copy: without the training data, nobody can train a replacement on it.

### Exit codes

For scripts and CI:

<!-- exit-codes -->
| Code | Meaning |
| -- | -- |
| `0` | Every prompt has an answer. |
| `1` | The run finished, but some prompts failed. Run the same command again to retry them. |
| `2` | Stopped before or during the run: bad input, missing key, the key was rejected, out of credit, model not found, or the folder holds a different setup. Fix the problem and run again. |
| `130` | Interrupted with Ctrl-C. Run the same command again to continue. |
<!-- /exit-codes -->

Problems with the job lookup or the file downloads never change the exit code: your answers are what matters.

## Privacy and your key

- **It runs on your machine.** Your prompts and answers go between your computer and OpenAI only. Nothing is ever sent to Fineport, or anywhere else.
- **It only reads your OpenAI account.** Apart from sending your prompts to your model, every request it makes is a read: it never creates, changes or deletes jobs, files or models.
- **Your key only goes to OpenAI, and is never saved.** It's sent in the `Authorization` header to api.openai.com and nowhere else: not in a file, a log, an error message or the terminal output. If an error from OpenAI happens to contain your key, it's removed before anything is saved or shown.
- **`OPENAI_BASE_URL` is ignored.** The tool only talks to api.openai.com, so a proxy set in your shell can't receive your key, and the answers come from your real fine-tune.
- **Nothing from your prompts or answers is printed.** The terminal only shows counts, ids and file names, so logs and screenshots of a run don't leak your data.
- **Small, no dependencies.** It installs nothing else, and you can read all of its source in [bin/](bin/) and [src/](src/).
- **Every npm release is built by this repository's CI.** It carries a signed provenance statement that names the commit and the GitHub Actions run that built it. You can see it under Provenance on the [npm page](https://www.npmjs.com/package/fineport-baseline).

**The output folder contains your production prompts and your model's answers.** On macOS and Linux, the tool makes it readable by your user account only. On Windows it uses the folder's normal permissions. It adds a `.gitignore` so the folder isn't committed by accident, and never uploads it. Keep it somewhere safe, remove sensitive data before sharing it with anyone, and delete it when you no longer need it.

## Cost

You pay OpenAI for the calls, at your fine-tune's normal price. The tool adds no fees.

- **Number of calls ≈ prompts + min(`--repeat`, answered prompts).** With the default `--repeat 100`, a file of 100 prompts makes about **200 calls**: each prompt once, then each re-asked once. For bigger files, the repeat sample stays at 100. Use `--repeat 0` to turn it off, or a smaller number to keep the check cheaper.
- **Cost ≈ calls × tokens per call × your fine-tune's price per token.** Failed calls that are retried can add a little.
- **Re-runs cost only what's missing.** Prompts that already have an answer, and repeats already done, are not sent again.
- Looking up the fine-tuning job and downloading its files are not model calls.

## Troubleshooting

Each heading below is how the message starts, word for word (after `Warning:` or `Stopped:` where the tool adds one).

<!-- messages -->
**`OPENAI_API_KEY isn't set.`** Set it in the same terminal, then run again (see [Quick start](#quick-start)). Exit code 2.

**`Your OpenAI key was rejected (401).`** The key is wrong, revoked, or for a different organization. Check `OPENAI_API_KEY`. Exit code 2; answers already saved are kept.

**`Your OpenAI account is out of credit or has reached a spend limit`** Add credit or raise the limit in your OpenAI account, then run the same command again: it continues where it stopped. Exit code 2.

**`OpenAI can't find model`** The `--model` id is wrong, or this key's organization or project can't use it. Copy the id from OpenAI's fine-tuning dashboard. If the model is in another project, set `OPENAI_PROJECT_ID` (and `OPENAI_ORG_ID`). Exit code 2.

**`OpenAI refused the request`** A 403: the key or project isn't allowed to use the model, for example a restricted key without access to it. The message includes OpenAI's reason. Exit code 2.

**`OpenAI asked us to wait`** OpenAI's rate limit asked for a longer wait than `--max-wait` allows, so that prompt was marked failed instead of waiting. Run the same command again later, or raise `--max-wait`. Short rate-limit waits are handled automatically. New OpenAI accounts can have a low daily limit (for example 50 requests per day), and with the default repeat check 100 prompts need about 200 requests. Answers already received are kept, so run the same command again once the limit resets, or use `--repeat 0`.

**`Couldn't find the job that created this model.`** The fine-tuning job may belong to another project or organization. Set `OPENAI_PROJECT_ID` (and `OPENAI_ORG_ID`) to the ones that trained the model and run again. Your fine-tune files are listed in `files-list.json`. Your answers are saved either way.

**`Your key can't read`** A restricted key can be allowed to call your model but not to read fine-tuning jobs. Your answers are saved. To also save the job details, run again with a key that can read fine-tuning jobs and files.

**`OpenAI wouldn't give back your training file.`** OpenAI refused the download. Free accounts always are ("downloading of fine-tune training files is disabled for free accounts"), and other refusals have been reported. Find your own copy of the training JSONL and keep it with this folder.

**`OPENAI_BASE_URL is set but ignored`** Your shell has `OPENAI_BASE_URL` set, perhaps for another tool. fineport-baseline ignores it on purpose (see [Privacy](#privacy-and-your-key)). Nothing to fix.

**`Can't resume in`** The folder holds answers recorded with different settings. Use the same settings as before, or a new `--out` folder.
<!-- /messages -->

**Ctrl-C.** The first Ctrl-C stops sending new prompts and waits for the ones already sent (a file download stops at once). A second Ctrl-C quits immediately. Either way, everything received so far is saved: run the same command again to continue.

**Windows.** Set the key in PowerShell as shown in [Quick start](#quick-start). The output folder isn't restricted to your account on Windows (see [Privacy](#privacy-and-your-key)). Everything else works the same.

## Known limitations

On 2026-12-01 the tool was run against the real OpenAI API with a base model (`gpt-4.1-mini`), since new fine-tunes can no longer be created. That confirmed:

- **Requests and answers:** the request settings are accepted (`logprobs`, `seed`, `max_tokens`, `max_completion_tokens`, JSON mode, the `developer` role), every answer field the tool saves is returned, a bad line fails on its own, and re-runs send only what's missing.
- **Errors:** a wrong model id stops the run; being out of credit stops it (`429`, `credit_balance_exhausted`); rate limits are retried, and a wait longer than `--max-wait` marks the prompt failed.
- **Restricted keys:** a key without a permission gets a **401** ("Missing scopes"). The tool treats that as a warning on the job lookup and downloads, and keeps your answers.
- **Files:** a paid account could download a training file, a free account was refused, the downloaded size matched OpenAI's file details, and a deleted file gives 404.

Still unconfirmed, because they need a real fine-tuned model:

- **Fine-tuned models may differ from base models.** If your fine-tune rejects a setting or the `developer` role, those prompts fail with OpenAI's message; the rest are saved.
- **Files from a real fine-tuning job:** whether a training file that was used for a job, and its result files, can be downloaded. The test used a file the account uploaded itself.
- **Projects:** whether OpenAI's job list only shows jobs from the key's own project. If the job isn't found, try `OPENAI_PROJECT_ID`.

## Then what?

Keep this folder and your own training JSONL somewhere safe. They're what you need to choose and test a replacement.

OpenAI's deprecations page names `gpt-6-luna` as the replacement for these models. If you'd like help deciding, Fineport offers a free parity check at [https://fineport.ai](https://fineport.ai): we tune an open-weight model on your data, test a prompted GPT-6 Luna, and score both against the answers in this folder. If Luna alone is good enough, the report says so.

Before you send us any data, read the [privacy policy](https://fineport.ai/privacy/). It says what we collect, how your files reach us, where they're processed and stored, and how long we keep them.

## License

[MIT](LICENSE)
