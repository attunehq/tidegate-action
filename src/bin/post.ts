import { setTimeout } from "node:timers/promises";
import { post } from "../post.ts";
import { actionsRunner } from "../runner.ts";

// The post step never fails the job: `post` warns on every failure it can name, and this
// catches the rest.
const runner = actionsRunner(process.env, (line) => process.stdout.write(`${line}\n`));
try {
  await post({ runner, sleep: (ms) => setTimeout(ms), now: () => Date.now() });
} catch (error) {
  runner.warning(
    `The action's post step failed unexpectedly: ${error instanceof Error ? error.message : String(error)}`,
  );
}
process.exitCode = 0;
