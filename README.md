# pi-auto-bash

A Pi extension that replaces the built-in `bash` tool with one that decides for
itself whether a command runs in the foreground or in the background.

The problem it solves is behavioural, not technical. An agent that must judge
"will this take long enough to background" gets that judgement wrong exactly when
it is least inclined to think about it, and the harness has no way to enforce the
rule because it cannot see the command. Moving the decision into the tool removes
it from the agent: there is one bash tool, it classifies the command, and its
result says what happened.

## Behaviour

A command that finishes quickly runs in the foreground through Pi's own bash
implementation, so truncation, `PI_*` environment variables, timeouts and
rendering are unchanged.

A command that may take a while is started detached with stdout and stderr
sharing one log file under `/tmp/pi-auto-bash/`. The tool returns `(async)`
immediately and the job id, pid and log path arrive in a hidden message, so the
transcript shows the command and one short result. When the process exits, the
session is woken with its exit status, the command and the tail of its output.

Wakes are throttled to three per minute. A fast-failing command otherwise wakes
the session, the failure reads as something to fix, the command is rerun, and each
rerun produces another wake — a loop with no human in it.

Classification uses `clef:27b` on Ollama Cloud's `/v1/systemone`, one call per
command, roughly half a second. Any failure to classify backgrounds the command:
a mis-backgrounded `ls` costs one wake and a short log, a mis-foregrounded build
costs the prompt.

## Requirements

- Pi, with the extension registered in `settings.json`
- `OLLAMA_API_KEY` in the environment

## Install

```sh
pi install /path/to/pi-auto-bash
```

The extension registers the name `bash`, so any other extension that overrides
`bash` must not be loaded alongside it. In particular `pi-tool-display` supplies
its own `bash` renderer; set `registerToolOverrides.bash` to `false` in its config
to let this one own the name.

## Layout

- `index.ts` — the extension
- `run.mjs` — local harness that loads the extension with a fake `pi` and drives
  `execute()` directly, so classification, the foreground path and the background
  job can be exercised without a model or a TUI:
  `node run.mjs "make"`, `node run.mjs --wait "make"`
