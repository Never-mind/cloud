import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ sync: vi.fn() }));
vi.mock("./business-owner-service", () => ({ syncFeishuEmployeeDirectory: mocks.sync }));

import { startFeishuDirectoryAutoSync } from "./feishu-directory-auto-sync";

let stop: (() => void) | undefined;

beforeEach(() => {
  vi.useFakeTimers();
  vi.resetAllMocks();
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("NEXT_PHASE", "");
  vi.stubEnv("FEISHU_APP_ID", "test");
  vi.stubEnv("FEISHU_APP_SECRET", "test");
  vi.stubEnv("FEISHU_DIRECTORY_AUTO_SYNC", "1");
  vi.stubEnv("FEISHU_DIRECTORY_AUTO_SYNC_INTERVAL_SECONDS", "3600");
  mocks.sync.mockResolvedValue({
    departmentCount: 17,
    fetchedContacts: 71,
    synced: 45,
    skippedNoName: 26,
    emailFallbackCount: 34,
    matchedLocalUsers: 7,
    completeDirectory: false,
  });
  vi.spyOn(console, "info").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  stop?.();
  stop = undefined;
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("Feishu employee directory auto sync", () => {
  it("starts once, syncs after startup and repeats on the configured interval", async () => {
    stop = startFeishuDirectoryAutoSync();
    expect(startFeishuDirectoryAutoSync()).toBe(stop);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(mocks.sync).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(mocks.sync).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(mocks.sync).toHaveBeenCalledTimes(2);
    stop?.();
    await vi.advanceTimersByTimeAsync(7_200_000);
    expect(mocks.sync).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["NEXT_PHASE", "phase-production-build"],
    ["NODE_ENV", "test"],
    ["FEISHU_DIRECTORY_AUTO_SYNC", "0"],
    ["FEISHU_APP_ID", ""],
    ["FEISHU_APP_SECRET", ""],
  ])("does not start when %s=%s", async (key, value) => {
    vi.stubEnv(key, value);
    stop = startFeishuDirectoryAutoSync();
    await vi.advanceTimersByTimeAsync(7_200_000);
    expect(mocks.sync).not.toHaveBeenCalled();
  });

  it("retries after an error and does not overlap a slow sync", async () => {
    let finish!: (value: unknown) => void;
    mocks.sync.mockImplementationOnce(() => new Promise((resolve) => {
      finish = resolve;
    }));
    stop = startFeishuDirectoryAutoSync();
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(mocks.sync).toHaveBeenCalledTimes(1);
    finish({});
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(mocks.sync).toHaveBeenCalledTimes(2);
    expect(console.info).toHaveBeenCalledWith("[feishu-directory-auto-sync]", "{}");
  });

  it("logs a failed run and schedules the next attempt", async () => {
    mocks.sync.mockRejectedValueOnce(new Error("network unavailable"));
    stop = startFeishuDirectoryAutoSync();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(console.error).toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(mocks.sync).toHaveBeenCalledTimes(2);
  });
});
