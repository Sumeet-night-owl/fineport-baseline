export const HELP = `fineport-baseline: save your fine-tuned OpenAI model's answers before it's shut down.

Usage:
  export OPENAI_API_KEY=sk-...
  npx fineport-baseline --model ft:gpt-4o-mini-2024-07-18:acme::abc123 --prompts prompts.jsonl
  # answers are saved in ./fineport-baseline/

  npx fineport-baseline inventory
  # lists your fine-tunes, when they shut down and whether their training
  # files still exist (read-only, no charges). See inventory --help.

Required:
  --model <id>            your fine-tuned model id (starts with ft:)
  --prompts <file>        JSONL file, one prompt per line

Options:
  --out <dir>             output folder (default ./fineport-baseline, created if missing)
  --system <file>         system prompt for {"prompt": ...} lines. A BOM and one
                          final newline are removed; nothing else is changed.
  --temperature <0|keep>  0 (default), or keep each line's own temperature
  --seed <int>            add this seed to every request
  --logprobs              also record token log probabilities (top 5)
  --concurrency <n>       requests at the same time, 1-16 (default 4)
  --max-retries <n>       retries per prompt, 0-20 (default 6)
  --timeout <sec>         per-request timeout, 5-600 (default 60)
  --skip-files            don't look up the fine-tuning job or download its files
  --repeat <n>            re-send n random answered prompts to measure how often
                          the model disagrees with itself, 0-500 (default 100, 0 = off)
  --max-wait <sec>        longest retry wait OpenAI may ask for, 0-3600 (default 300)
  -h, --help              show this help
  -v, --version           show the version

Environment:
  OPENAI_API_KEY          required; only ever sent to api.openai.com, never saved
  OPENAI_ORG_ID           optional, sent as the OpenAI-Organization header
  OPENAI_PROJECT_ID       optional, sent as the OpenAI-Project header

More: https://github.com/Sumeet-night-owl/fineport-baseline#readme
`;

export const INVENTORY_HELP = `fineport-baseline inventory: list your fine-tuned models, when they shut down,
and whether their training and validation files still exist at OpenAI.

Read-only and free: it only reads your fine-tuning jobs, models and file
details. It sends no chat requests and downloads nothing.

Usage:
  export OPENAI_API_KEY=sk-...
  npx fineport-baseline inventory
  # the list is also saved in ./fineport-inventory/inventory.json

Options:
  --out <dir>             output folder (default ./fineport-inventory, created if missing)
  --json                  print inventory.json to stdout instead of the table
  -h, --help              show this help

Environment:
  OPENAI_API_KEY          required; only ever sent to api.openai.com, never saved
  OPENAI_ORG_ID           optional, sent as the OpenAI-Organization header
  OPENAI_PROJECT_ID       optional, sent as the OpenAI-Project header

A restricted key needs read access to fine-tuning jobs, models and files
(api.fine_tuning.jobs.read, api.model.read, api.files.read).

More: https://github.com/Sumeet-night-owl/fineport-baseline#not-sure-what-you-have-run-inventory-first
`;
