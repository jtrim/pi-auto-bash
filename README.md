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

The decision is the tool's, but it is not final: `async: true` skips the
classifier and always runs the command in the background. That exists for the
case the agent can see and the classifier cannot — a load, a restore, a command
whose length is unbounded by construction. It cannot force a command into the
foreground, because a mis-foregrounded build is the failure the extension exists
to prevent.

Wakes are never suppressed. A backgrounded command always produces a message the
agent can respond to when it exits, and that message starts a turn.

A running job reports every 60 seconds that it is still running. Most bash calls
are expected to exit, so silence from a job usually means it is stuck rather than
intentional, and a stuck job would otherwise block the session with nothing to
show for it. Because the beat costs one turn per running job per interval, a
command that is meant to outlive the session — a server, follow-mode output — can
pass `heartbeat: false` to silence it.

Every decision is inspectable. Each call, whether it ran in the foreground or was
backgrounded, carries a hidden `Classification:` note recording the verdict, the
model's confidence, the per-label probabilities the classifier returned, and the
round-trip latency, so a wrong verdict can be asked about later without re-running
the command. A forced call says so instead of reporting statistics it never
gathered.

Classification uses `clef:27b` on Ollama Cloud's `/v1/systemone`, one call per
command, roughly half a second. Any failure to classify backgrounds the command:
a mis-backgrounded `ls` costs one wake and a short log, a mis-foregrounded build
costs the prompt.

## Parameters

- `command` — the command to run.
- `timeout` — foreground only; seconds before the command is killed. Ignored for
  backgrounded commands.
- `heartbeat` — background only; defaults to `true`. Set `false` for a command
  that is meant to keep running.
- `async` — defaults to absent. `true` skips the classifier and runs the command
  in the background.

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
  `node run.mjs "make"`, `node run.mjs --wait "make"`,
  `node run.mjs --wait --no-heartbeat "npm start"`,
  `node run.mjs --wait --async "ls"`
