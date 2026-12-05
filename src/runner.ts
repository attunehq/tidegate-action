import { randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";

/** The step's environment, as the runner gives it. */
export type Env = Readonly<Record<string, string | undefined>>;

/** How a step ends: the runner marks the job failed when a step exits non-zero. */
export type Exit = "success" | "failure";

/**
 * What the action says to the GitHub Actions runner: its inputs, the log and its annotations,
 * outputs, state for the post step, and the job summary. The runner reads these from files
 * and the log; the protocol is GitHub's "workflow commands".
 */
export interface Runner {
  readonly env: Env;
  /** An input, trimmed; empty when unset. */
  input(name: string): string;
  /** State the main step saved, read in the post step; empty when unset. */
  state(name: string): string;
  info(message: string): void;
  notice(message: string): void;
  warning(message: string): void;
  error(message: string): void;
  setOutput(name: string, value: string): void;
  saveState(name: string, value: string): void;
  appendSummary(markdown: string): void;
}

/** The runner of a real step, writing to `write` (stdout) and the runner's command files. */
export function actionsRunner(env: Env, write: (line: string) => void): Runner {
  const annotate = (command: string, message: string) =>
    write(`::${command} title=Tidegate::${escapeData(message)}`);
  const fileCommand = (variable: string, name: string, value: string) => {
    const path = env[variable];
    if (!path) {
      throw new Error(`The runner gave no ${variable}; this action needs a current runner.`);
    }
    // GitHub's multiline form: a delimiter that appears in neither the name nor the value.
    const delimiter = `ghadelimiter_${randomUUID()}`;
    appendFileSync(path, `${name}<<${delimiter}\n${value}\n${delimiter}\n`);
  };
  return {
    env,
    input: (name) => (env[`INPUT_${name.replaceAll(" ", "_").toUpperCase()}`] ?? "").trim(),
    state: (name) => env[`STATE_${name}`] ?? "",
    info: write,
    notice: (message) => annotate("notice", message),
    warning: (message) => annotate("warning", message),
    error: (message) => annotate("error", message),
    setOutput: (name, value) => fileCommand("GITHUB_OUTPUT", name, value),
    saveState: (name, value) => fileCommand("GITHUB_STATE", name, value),
    appendSummary: (markdown) => {
      const path = env.GITHUB_STEP_SUMMARY;
      // A summary is a courtesy; a runner without one still gets the annotation.
      if (path) appendFileSync(path, `${markdown}\n`);
    },
  };
}

/** A workflow command's message, escaped so it stays one command. */
function escapeData(message: string): string {
  return message.replaceAll("%", "%25").replaceAll("\r", "%0D").replaceAll("\n", "%0A");
}
