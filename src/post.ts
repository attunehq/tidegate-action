import { describe } from "./http.ts";
import { STATE } from "./main.ts";
import { billedMinutes } from "./meter.ts";
import type { Runner } from "./runner.ts";
import { settle } from "./tidegate.ts";

export interface Deps {
  readonly runner: Runner;
  readonly sleep: (milliseconds: number) => Promise<void>;
  /** The time now, in epoch milliseconds. */
  readonly now: () => number;
}

/**
 * The post step, which runs last in the job, whatever became of it: settle the reservation with
 * the minutes GitHub bills. It never fails the job. A reservation left unsettled stays charged
 * at its estimate, which `timeout-minutes` keeps at or above what the job ran.
 */
export async function post({ runner, sleep, now }: Deps): Promise<void> {
  const reservationId = runner.state(STATE.reservationId);
  if (reservationId === "") return;
  try {
    const meter = runner.state(STATE.meter);
    const startedAt = Number(runner.state(STATE.startedAt));
    const minutes = billedMinutes(startedAt, now());
    const result = await settle(
      {
        url: (runner.input("url") || "https://tidegate.attune.inc").replace(/\/+$/, ""),
        organization: runner.input("organization"),
        key: runner.input("key"),
        sleep,
      },
      { id: reservationId, quantities: { [meter]: minutes } },
    );
    switch (result._tag) {
      case "Settled":
        runner.info(`Tidegate settled ${reservationId} at ${minutes} minutes of ${meter}.`);
        return;
      case "AlreadySettled":
        runner.notice(
          `Tidegate had already settled ${reservationId}, with other minutes; it keeps that settlement.`,
        );
        return;
      case "Failed":
        runner.warning(
          `Couldn't settle ${reservationId} at ${minutes} minutes, so it stays charged at its estimate. ${result.reason}`,
        );
        return;
    }
  } catch (error) {
    runner.warning(
      `Couldn't settle ${reservationId}, so it stays charged at its estimate. ${describe(error)}`,
    );
  }
}
