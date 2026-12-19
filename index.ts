/**
 * Auto-bash — replaces the `bash` tool with one that decides for itself whether
 * a command runs in the foreground or in the background.
 *
 * Why this exists: the harness used to run every command in the foreground, so
 * a build or a test suite held the prompt for minutes, and the standing rule
 * against blocking was a rule the model had to remember to obey at the moment
 * it was least inclined to. Moving the decision into the tool removes it from
 * the model entirely. There is one bash tool, it does the right thing, and its
 * description says so.
 *
 * Short commands run through the built-in bash implementation unchanged, so
 * truncation, PI_* environment variables, timeouts and rendering are the ones
 * the rest of the harness already expects. Long commands are started detached
 * with their streams redirected to log files, and the tool returns a handle
 * instead of waiting. When the process exits, the session is woken with a
 * message holding the exit code and the tail of both streams.
 *
 * The classifier is Ollama Cloud's `clef:27b`, a decision model served only at
 * `/v1/systemone`: no text output, just a chosen label with probabilities and a
 * confidence. One command per call, ~0.5 s.
 *
 * When the classifier cannot answer — no key, network down, non-200, unexpected
 * body — the command is treated as long. That direction is deliberate: a
 * mis-backgrounded `ls` costs one wake and a `cat` of a log file, while a
 * mis-foregrounded build costs the prompt.
 */

import { spawn } from "node:child_process";
import { closeSync, mkdirSync, openSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createBashToolDefinition, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

/** Decision model: labels only, no generation. */
const CLASSIFIER_MODEL = "clef:27b";
const CLASSIFIER_URL = "https://ollama.com/v1/systemone";
/** Long enough for a cold classification, short enough not to be a stall. */
const CLASSIFIER_TIMEOUT_MS = 6000;
/** Bytes of each stream carried in the completion message. */
const TAIL_BYTES = 2000;
/**
 * Heartbeat interval for running jobs. Most bash calls are expected to exit, so
 * silence from a job usually means it is stuck rather than intentional, and a
 * stuck job would otherwise block the session with nothing to show for it. The
 * cost of the beat is one turn per interval per running job, which is why a job
 * that is meant to outlive the session (a server, follow-mode output) can turn
 * it off.
 */
const HEARTBEAT_MS = 60_000;

const bashSchema = Type.Object({
  command: Type.String({ description: "The bash command to execute" }),
  timeout: Type.Optional(
    Type.Number({
      description:
        "Foreground only: seconds to allow before the command is killed. Ignored for commands that are backgrounded.",
    }),
  ),
  heartbeat: Type.Optional(
    Type.Boolean({
      description:
        "Background only: report every 60 s that the job is still running. Defaults to true, because a command that never exits by accident would otherwise hang the session with no signal. Set false when launching something that is meant to keep running, such as a server or follow-mode output.",
    }),
  ),
  async: Type.Optional(
    Type.Boolean({
      description:
        "Force the command into the background, skipping the classifier. Use when you know the work is unbounded and want to start it without spending a classification round trip. Cannot force a command into the foreground; omit it to let the classifier decide.",
    }),
  ),
});

type Verdict = "short" | "long";

/** What the classifier returned, kept whole so a bad verdict can be explained later. */
interface Classification {
  verdict: Verdict;
  confidence: number | null;
  /** Per-label probabilities, absent when the classifier did not answer. */
  probabilities: Record<string, number> | null;
  /** Round-trip time of the classification request itself, in milliseconds. */
  latencyMs: number | null;
  /** Why this verdict was reached, shown in the result so the choice is auditable. */
  reason: string;
}

interface Job {
  id: string;
  pid: number | undefined;
  command: string;
  outputPath: string;
  startedAt: number;
  heartbeatTimer: NodeJS.Timeout | null;
  heartbeatCount: number;
}

const jobs = new Map<string, Job>();

/**
 * How many commands are still running in the background.
 *
 * A backgrounded command ends the agent's turn immediately; the turn resumes
 * only when the job exits. Anything that needs to know whether the session is
 * really finished -- the project watcher, before it hands over the next ticket
 * -- has to ask this, because a settled turn means "not thinking", not "not
 * working". Published on the global object rather than imported: extensions are
 * separate packages, and both of these load into the same session process.
 * Absent when this extension is not installed, which the reader treats as zero.
 */
declare global {
	var __piBackgroundJobs: (() => number) | undefined;
}

globalThis.__piBackgroundJobs = () => jobs.size;

/**
 * Logs go under the system temp directory, not the agent directory. These are
 * disposable transcripts of one run: keeping them beside the session data means
 * they accumulate forever with nothing to tell the reader which are still
 * relevant, whereas /tmp is swept by the OS and `rm -rf /tmp/pi-auto-bash`
 * clears the lot without hunting a pattern.
 */
function logDirectory(): string {
  // Literal /tmp rather than os.tmpdir(): on macOS the latter resolves to a
  // per-user /var/folders/... path with a boot-specific component in it, which
  // is long enough to be noise in every message and awkward to type while
  // debugging. /tmp exists on every POSIX system and is swept by the OS.
  const base = process.platform === "win32" ? tmpdir() : "/tmp";
  const directory = join(base, "pi-auto-bash");
  mkdirSync(directory, { recursive: true });
  return directory;
}

function tail(path: string): string {
  try {
    const text = readFileSync(path, "utf8");
    if (!text) return "";
    return text.length > TAIL_BYTES ? `…${text.slice(-TAIL_BYTES)}` : text;
  } catch {
    return "";
  }
}

/**
 * Format a classification as the lines the model sees. Used both when a command
 * is backgrounded and when it is classified short, so a wrong verdict can be
 * interrogated in either direction without re-running anything.
 */
function describeClassification(classification: Classification): string {
  const { verdict, confidence, probabilities, latencyMs, reason } = classification;
  const lines = [`Classification: ${verdict} (${reason})`];
  const parts: string[] = [`model ${CLASSIFIER_MODEL}`];
  if (confidence !== null) parts.push(`confidence ${confidence.toFixed(2)}`);
  if (latencyMs !== null) parts.push(`latency ${latencyMs} ms`);
  lines.push(`  ${parts.join(", ")}`);
  if (probabilities) {
    const spread = Object.entries(probabilities)
      .map(([label, p]) => `${label} ${p.toFixed(3)}`)
      .join(", ");
    lines.push(`  probabilities: ${spread}`);
  }
  return lines.join("\n");
}

/**
 * One-line form of a classification, appended to a short command's own output.
 * It rides inside the tool result rather than in a separate hidden message: a
 * second message arriving alongside the one the model asked for reads as a
 * second thing to answer, and the stats are one record, not output to act on.
 * The three-line form above is kept for the backgrounded path, where the model
 * reads the same stats next to a job handle it has to act on.
 */
function summarizeClassification(classification: Classification): string {
  const { confidence, probabilities, latencyMs } = classification;
  const parts: string[] = [
    confidence === null ? CLASSIFIER_MODEL : `${CLASSIFIER_MODEL} ${confidence.toFixed(2)}`,
  ];
  if (latencyMs !== null) parts.push(`${latencyMs} ms`);
  if (probabilities) {
    const spread = Object.entries(probabilities)
      // The leading zero is dropped so the spread reads as a ratio.
      .map(([label, p]) => `${label} ${p.toFixed(3).replace(/^0/, "")}`)
      .join(" / ");
    parts.push(spread);
  }
  return `Diagnostics: classified short (${parts.join(", ")}).`;
}

/**
 * Ask the decision model whether this command is short or long.
 *
 * The criteria are written as definitions rather than examples on purpose: the
 * model classifies far better from "unbounded work" than from a list of command
 * names it has to pattern-match. No project size is described, because a bare
 * `pytest` means "the whole suite" and any assumption about how big that is
 * would be about this machine rather than about the command.
 */
async function classify(command: string): Promise<Classification> {
  const key = process.env.OLLAMA_API_KEY?.trim();
  if (!key) {
    return {
      verdict: "long",
      confidence: null,
      probabilities: null,
      latencyMs: null,
      reason: "no OLLAMA_API_KEY; backgrounded",
    };
  }

  const body = {
    model: CLASSIFIER_MODEL,
    state: { command },
    questions: {
      duration: {
        type: "choice",
        instructions: "How long does this shell command take to run on a developer laptop?",
        criteria: {
          short:
            "finishes within a couple of seconds and handles a bounded amount: a directory listing, one file, one bounded query",
          long:
            "takes more than about five seconds, or the amount of work is unbounded: a test suite, an install, a build, a compile, a dump, a restore, a recursive copy or scan, a server, follow-mode output that never ends, or any loop that waits",
        },
      },
    },
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CLASSIFIER_TIMEOUT_MS);
  const startedAt = Date.now();
  try {
    const response = await fetch(CLASSIFIER_URL, {
      method: "POST",
      headers: {
        authorization: `Bearer ${key}`,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const latencyMs = Date.now() - startedAt;
    if (!response.ok) {
      return {
        verdict: "long",
        confidence: null,
        probabilities: null,
        latencyMs,
        reason: `classifier answered ${response.status}; backgrounded`,
      };
    }
    const payload = (await response.json()) as {
      answers?: Record<
        string,
        { choice?: unknown; confidence?: unknown; probabilities?: unknown }
      >;
    };
    const answer = payload.answers?.duration;
    if (!answer || typeof answer.choice !== "string") {
      return {
        verdict: "long",
        confidence: null,
        probabilities: null,
        latencyMs,
        reason: "classifier gave no label; backgrounded",
      };
    }
    const confidence = typeof answer.confidence === "number" ? answer.confidence : null;
    // The payload carries per-label probabilities alongside the chosen label.
    // Kept only when every value is a number, so a shape change yields absent
    // stats rather than a half-parsed object.
    let probabilities: Record<string, number> | null = null;
    const raw = answer.probabilities;
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      const entries = Object.entries(raw as Record<string, unknown>);
      if (entries.length > 0 && entries.every(([, value]) => typeof value === "number")) {
        probabilities = Object.fromEntries(entries) as Record<string, number>;
      }
    }
    if (answer.choice === "short") {
      return { verdict: "short", confidence, probabilities, latencyMs, reason: "classifier: short" };
    }
    return { verdict: "long", confidence, probabilities, latencyMs, reason: "classifier: long" };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      verdict: "long",
      confidence: null,
      probabilities: null,
      latencyMs: Date.now() - startedAt,
      reason: `classifier unreachable (${message}); backgrounded`,
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Start the command detached and arrange for the session to be woken when it
 * exits.
 *
 * `stdio` gets one log file rather than pipes: a pipe is tied to this process,
 * so a command that outlives Pi would die on EPIPE the first time it wrote.
 * Both streams share that descriptor, which is what makes the log read in the
 * order things happened -- a warning lands next to the output that provoked it
 * instead of in a parallel file the reader has to interleave by hand.
 * `detached` puts the child in its own process group so it survives the session
 * and can be killed as a unit.
 */
function startJob(
  pi: ExtensionAPI,
  command: string,
  cwd: string,
  heartbeat: boolean,
): Job {
  const id = `job-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const outputPath = join(logDirectory(), `${id}.log`);

  const out = openSync(outputPath, "w");
  const shell = process.env.SHELL?.trim() || "/bin/sh";

  let child;
  try {
    child = spawn(shell, ["-c", command], {
      cwd,
      detached: true,
      stdio: ["ignore", out, out],
      env: process.env,
    });
  } finally {
    // The child holds its own descriptor; this parent-side copy is closed so a
    // restarted session does not leak it.
    closeSync(out);
  }

  const job: Job = {
    id,
    pid: child.pid,
    command,
    outputPath,
    startedAt: Date.now(),
    heartbeatTimer: null,
    heartbeatCount: 0,
  };
  jobs.set(id, job);

  /**
   * Stop the beat. Called on every terminal path -- exit, spawn error -- so a
   * finished job cannot keep waking the session from beyond its own log.
   */
  const stopHeartbeat = () => {
    if (job.heartbeatTimer !== null) {
      clearInterval(job.heartbeatTimer);
      job.heartbeatTimer = null;
    }
  };

  if (heartbeat) {
    job.heartbeatTimer = setInterval(() => {
      job.heartbeatCount += 1;
      const elapsed = Math.round((Date.now() - job.startedAt) / 1000);
      // The log tail is included because "still running" without evidence is a
      // prompt to go and read the file, which is exactly what the beat exists
      // to avoid. Output since the last beat is the evidence.
      const out = tail(outputPath);
      const parts = [
        `Background command still running after ${elapsed}s (${id}, beat ${job.heartbeatCount}).`,
        `$ ${command}`,
        `Output: ${outputPath}`,
      ];
      if (out) parts.push(`--- output (tail) ---\n${out.trimEnd()}`);
      pi.sendMessage(
        { customType: "auto-bash", content: parts.join("\n"), display: true },
        { deliverAs: "followUp", triggerTurn: true },
      );
    }, HEARTBEAT_MS);
  }

  child.on("error", (error: Error) => {
    stopHeartbeat();
    jobs.delete(id);
    pi.sendMessage(
      {
        customType: "auto-bash",
        content: `Background job ${id} could not start: ${error.message}`,
        display: true,
      },
      { deliverAs: "followUp", triggerTurn: true },
    );
  });

  child.on("exit", (code: number | null, signal: NodeJS.Signals | null) => {
    stopHeartbeat();
    jobs.delete(id);
    const elapsed = ((Date.now() - job.startedAt) / 1000).toFixed(1);
    const outcome =
      signal !== null ? `killed by ${signal}` : code === 0 ? "exit 0" : `exit ${code}`;
    const out = tail(outputPath);
    const parts = [
      `Background command finished: ${outcome} after ${elapsed}s (${id}).`,
      `$ ${command}`,
    ];
    if (job.heartbeatCount > 0) {
      parts.push(`Sent ${job.heartbeatCount} heartbeat(s) while it ran.`);
    }
    if (out) parts.push(`--- output (tail) ---\n${out.trimEnd()}`);
    if (code !== 0) {
      parts.push(
        "It failed. Address the cause before running it again; rerunning the same command unchanged will fail the same way.",
      );
    }
    pi.sendMessage(
      { customType: "auto-bash", content: parts.join("\n"), display: true },
      { deliverAs: "followUp", triggerTurn: true },
    );
  });

  // Kept referenced on purpose: an unref'd child gives no exit event, and the
  // exit event is the whole wake mechanism.
  return job;
}

export default function (pi: ExtensionAPI) {
  pi.registerTool({
    name: "bash",
    label: "bash",
    description:
      "Execute a bash command. Commands that finish quickly return their output directly. Commands that may run for a while are started in the background automatically: the call returns `(async)` immediately, the job details arrive as a separate note, and you are woken when the command exits. A backgrounded command also reports every 60 seconds that it is still running, unless `heartbeat: false` is passed. You do not choose which happens, and you never need to wait, sleep or poll for a command to finish. Passing `async: true` forces the background path and skips classification; it cannot force a command into the foreground.",
    promptSnippet: "Execute bash commands (ls, grep, find, etc.)",
    promptGuidelines: [
      "A result of `(async)` means the command is still running in the background and you will be woken with its exit status and the tail of its output. Do not poll its log file in the meantime.",
      "Never use sleep, timeout or a wait loop to wait for anything. If a command needs time, it is already backgrounded.",
      "Pass `heartbeat: false` when launching something meant to keep running, such as a server or follow-mode output, so it does not report every minute.",
      "Pass `async: true` when you already know the work is unbounded (a load, a restore, a whole-suite run) to skip classification and background it immediately. It cannot move a command back into the foreground.",
      "Every backgrounded command carries a hidden note holding the classifier's verdict, the reason for it, confidence, probabilities and latency. A short-classified command carries the same stats as one `Diagnostics:` line appended to its output. Refer to either only when asked how a command was classified.",
    ],
    parameters: bashSchema,

    async execute(toolCallId, params, signal, onUpdate, ctx) {
      const command = params.command.trim();
      const forced = params.async === true;

      // A forced call says so instead of reporting statistics it never
      // gathered, and skips the request. A forced call also cannot be forced
      // into the foreground: the parameter only ever moves work off the prompt.
      // An empty command is a no-op, and every engine answers it in
      // milliseconds; classifying it spends a round trip to learn nothing.
      const classification: Classification = forced
        ? {
            verdict: "long",
            confidence: null,
            probabilities: null,
            latencyMs: null,
            reason: "forced by async: true",
          }
        : command
          ? await classify(command)
          : {
              verdict: "short",
              confidence: null,
              probabilities: null,
              latencyMs: null,
              reason: "empty command",
            };

      // A forced call with no command would start a shell that exits at once,
      // so the empty-command no-op wins over the force.
      if (classification.verdict === "short") {
        // Built here rather than before classification: a backgrounded command
        // never calls the built-in implementation, so constructing it up front
        // would allocate a definition that is immediately discarded.
        const tool = createBashToolDefinition(ctx.cwd);
        const result = await tool.execute(toolCallId, params, signal, onUpdate, ctx);
        // The verdict is invisible in the output: a short command looks like a
        // plain foreground run, so a misclassification to "short" leaves no
        // trace to ask about later. The line goes into the result itself, as one
        // more text block after the command's own output -- a separate hidden
        // message would arrive as a second thing in the transcript, and the
        // model has to spend a turn working out that it is not one.
        if (!command) return result;
        return {
          ...result,
          content: [
            ...result.content,
            { type: "text" as const, text: summarizeClassification(classification) },
          ],
        };
      }

      const heartbeat = params.heartbeat ?? true;
      const job = startJob(pi, command, ctx.cwd, heartbeat);

      // The handle is for the model, not the reader. A backgrounded command is a
      // two-line event in the transcript -- the command, then `(async)` -- and
      // the job id, pid, log path and stop instruction travel as a hidden
      // custom message so they reach the model without filling the screen with
      // bookkeeping the user has no use for. `steer` puts it in the queue that
      // is drained before the next model request, so the model has the handle
      // before it decides anything else.
      pi.sendMessage(
        {
          customType: "auto-bash",
          display: false,
          content: [
            forced
              ? "Command backgrounded (async: true)."
              : "Command backgrounded automatically.",
            describeClassification(classification),
            "It is running detached; you will be woken with its exit status and the tail of its output.",
            "",
            `Job:       ${job.id}`,
            `PID:       ${job.pid ?? "unknown"}`,
            `Output:    ${job.outputPath}`,
            `Heartbeat: ${heartbeat ? `every ${HEARTBEAT_MS / 1000}s` : "off"}`,
            "",
            "Stop here. Do not poll, sleep or read the log file; the completion message is coming.",
          ].join("\n"),
        },
        { deliverAs: "steer" },
      );

      return {
        content: [{ type: "text" as const, text: "(async)" }],
        // No fullOutputPath: `details` is render-only metadata that never reaches
        // the model, and the log path already travels in the hidden handle
        // above. An empty object keeps the shape the builtin renderer expects
        // while it draws a result with no truncation and no saved file.
        details: {},
      };
    },

    // No renderCall/renderResult: the built-in bash renderer draws this tool,
    // so a foreground command looks exactly as it always has.
  });
}
