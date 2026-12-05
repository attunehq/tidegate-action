import { setTimeout } from "node:timers/promises";
import { main } from "../main.ts";
import { actionsRunner } from "../runner.ts";

const runner = actionsRunner(process.env, (line) => process.stdout.write(`${line}\n`));
try {
  process.exitCode = (await main({ runner, sleep: (ms) => setTimeout(ms) })) === "success" ? 0 : 1;
} catch (error) {
  runner.error(
    `The action failed unexpectedly: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
  );
  process.exitCode = 1;
}
