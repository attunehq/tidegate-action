import { describe, expect, it } from "vitest";
import { billedMinutes, chooseMeter, type RunnerFacts } from "./meter.ts";

const standard = (os: string, arch: string, ...labels: string[]): RunnerFacts => ({
  os,
  arch,
  group: "GitHub Actions",
  labels,
});

describe("chooseMeter", () => {
  it.each([
    [standard("Linux", "X64", "ubuntu-latest"), "github.actions-linux.minutes"],
    [standard("Linux", "X64", "ubuntu-slim"), "github.actions-linux-slim.minutes"],
    [standard("Linux", "ARM64", "ubuntu-24.04-arm"), "github.actions-linux-arm.minutes"],
    [standard("Windows", "X64", "windows-latest"), "github.actions-windows.minutes"],
    [standard("Windows", "ARM64", "windows-11-arm"), "github.actions-windows-arm.minutes"],
    [standard("macOS", "ARM64", "macos-latest"), "github.actions-macos.minutes"],
    [standard("macOS", "X64", "macos-15-intel"), "github.actions-macos.minutes"],
    [standard("macOS", "X64", "macos-15-large"), "github.macos-l.minutes"],
    [standard("macOS", "X64", "macos-latest-large"), "github.macos-l.minutes"],
    [standard("macOS", "ARM64", "macos-15-xlarge"), "github.macos-xl.minutes"],
    [standard("macOS", "ARM64", "macos-latest-xlarge"), "github.macos-xl.minutes"],
    // GitHub sometimes hasn't reported the job's runner group as it starts: its labels decide.
    [{ ...standard("Linux", "X64", "ubuntu-latest"), group: null }, "github.actions-linux.minutes"],
    [{ ...standard("Linux", "X64", "ubuntu-24.04"), group: "" }, "github.actions-linux.minutes"],
    [
      { ...standard("Linux", "ARM64", "ubuntu-24.04-arm"), group: null },
      "github.actions-linux-arm.minutes",
    ],
    [
      { ...standard("Windows", "X64", "windows-2025"), group: null },
      "github.actions-windows.minutes",
    ],
    [{ ...standard("macOS", "ARM64", "macos-26-xlarge"), group: null }, "github.macos-xl.minutes"],
  ])("meters %o on %s", (facts, meter) => {
    expect(chooseMeter(facts)).toEqual({ _tag: "Meter", meter });
  });

  it.each([
    [{ ...standard("Linux", "X64", "ubuntu-latest-l"), group: "Default" }],
    // Unreported, and labels no standard runner has: a larger runner's, or a self-hosted one's.
    [{ ...standard("Linux", "X64", "ubuntu-latest-l"), group: null }],
    [{ ...standard("Linux", "X64", "self-hosted", "linux"), group: "" }],
    [{ ...standard("macOS", "ARM64", "xcode-27-xlarge"), group: null }],
    [{ ...standard("Linux", "X64"), group: null }],
    [standard("Linux", "ARM", "ubuntu-latest")],
    [standard("FreeBSD", "X64", "freebsd")],
  ])("asks for a meter for %o", (facts) => {
    const choice = chooseMeter(facts);
    expect(choice._tag).toBe("Unknown");
  });
});

describe("billedMinutes", () => {
  const start = Date.parse("2026-12-04T10:00:00Z");
  it.each([
    [0, 1],
    [1, 1],
    [59_999, 1],
    [60_000, 1],
    [60_001, 2],
    [7 * 60_000 + 30_000, 8],
    // A clock a little behind GitHub's still bills a minute.
    [-5_000, 1],
  ])("bills a job that ran %i ms as %i minutes", (ran, minutes) => {
    expect(billedMinutes(start, start + ran)).toBe(minutes);
  });
});
