/**
 * Local harness for the extension: loads index.ts, captures the registered
 * tool, and drives execute() directly with a fake context and a fake pi. No
 * model, no TUI, so the classification, the foreground delegation and the
 * background job each get exercised on their own.
 *
 *   node run.mjs <command>        one call, print the result
 *   node run.mjs --wait <command> keep the process alive until the job wakes
 *   add --no-heartbeat to exercise the suppression parameter
 *   add --async to bypass the classifier and force the background path
 */

const { default: extension } = await import("./index.ts");

const messages = [];
let wakeArrived;
const woke = new Promise((resolve) => {
  wakeArrived = resolve;
});
const pi = {
  registerTool(tool) {
    pi.tool = tool;
  },
  sendMessage(message, options) {
    messages.push({ message, options });
    console.log(`\n[wake] display=${options?.display ?? "true"} deliverAs=${options?.deliverAs} triggerTurn=${options?.triggerTurn}`);
    console.log(`display=${message.display} :: ${message.content}`);
    wakeArrived();
  },
};

extension(pi);
if (!pi.tool) throw new Error("extension registered no tool");

const args = process.argv.slice(2);
const wait = args[0] === "--wait";
if (wait) args.shift();
const heartbeatOff = args[0] === "--no-heartbeat";
if (heartbeatOff) args.shift();
const forcedAsync = args[0] === "--async";
if (forcedAsync) args.shift();
const command = args.join(" ");

const params = { command };
if (heartbeatOff) params.heartbeat = false;
if (forcedAsync) params.async = true;

const ctx = {
  cwd: process.cwd(),
  model: { provider: "test", id: "test" },
  sessionManager: {
    getSessionId: () => "harness-session",
    getSessionFile: () => undefined,
  },
};
const started = Date.now();
const result = await pi.tool.execute("call-1", params, undefined, undefined, ctx);
const elapsed = ((Date.now() - started) / 1000).toFixed(2);

console.log(`tool: ${pi.tool.name}  (elapsed ${elapsed}s)`);
console.log("details:", JSON.stringify(result.details));

const text = result.content.map((part) => part.text).join("\n");
const backgrounded = text.trim() === "(async)";
console.log(`verdict: ${backgrounded ? "LONG (backgrounded)" : "SHORT (foreground)"}`);
console.log("---");
console.log(text.slice(0, 3000));

if (backgrounded && wait) {
  console.log("--- waiting for the wake ---");
  // Unref'd so the cap does not keep the process alive after the wake lands.
  const timeout = new Promise((resolve) => setTimeout(resolve, 120000).unref());
  await Promise.race([woke, timeout]);
  if (messages.length === 0) {
    console.log("NO WAKE ARRIVED");
    process.exitCode = 1;
  }
  // No process.exit(): console.log to a redirected stream is buffered, and an
  // explicit exit truncates the very output being inspected.
}
