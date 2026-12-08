import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cachedInternalServiceFeeRead,
  clearInternalServiceFeeReadCacheForTests,
  invalidateInternalServiceFeeReadCache,
} from "./internal-service-fee-cache";

describe("管理费只读缓存", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    clearInternalServiceFeeReadCacheForTests();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("TTL 内复用结果，过期后重新读取", async () => {
    const load = vi.fn()
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 2 });

    await expect(cachedInternalServiceFeeRead("summary", 60_000, load)).resolves.toEqual({ count: 1 });
    await expect(cachedInternalServiceFeeRead("summary", 60_000, load)).resolves.toEqual({ count: 1 });
    expect(load).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(60_001);
    await expect(cachedInternalServiceFeeRead("summary", 60_000, load)).resolves.toEqual({ count: 2 });
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("同一缓存的并发请求只执行一次", async () => {
    const load = vi.fn().mockResolvedValue({ count: 3 });
    const [left, right] = await Promise.all([
      cachedInternalServiceFeeRead("options", 60_000, load),
      cachedInternalServiceFeeRead("options", 60_000, load),
    ]);

    expect(left).toEqual({ count: 3 });
    expect(right).toEqual({ count: 3 });
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("写入后立即失效", async () => {
    const load = vi.fn()
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 2 });

    await cachedInternalServiceFeeRead("summary", 60_000, load);
    invalidateInternalServiceFeeReadCache();
    await expect(cachedInternalServiceFeeRead("summary", 60_000, load)).resolves.toEqual({ count: 2 });
  });
});
