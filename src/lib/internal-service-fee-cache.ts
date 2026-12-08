type CacheEntry = {
  expiresAt: number;
  value: unknown;
};

const cache = new Map<string, CacheEntry>();
const inFlight = new Map<string, Promise<unknown>>();

/**
 * 只用于管理费的汇总和筛选候选值。明细及金额仍实时查库。
 * 同一进程内合并并发读取，避免多个页面请求重复打远程数据库。
 */
export async function cachedInternalServiceFeeRead<T>(
  key: string,
  ttlMs: number,
  load: () => Promise<T>,
): Promise<T> {
  const now = Date.now();
  const cached = cache.get(key);
  if (cached && cached.expiresAt > now) return cached.value as T;
  if (cached) cache.delete(key);

  const pending = inFlight.get(key);
  if (pending) return pending as Promise<T>;

  const request = load()
    .then((value) => {
      cache.set(key, { expiresAt: Date.now() + ttlMs, value });
      return value;
    })
    .finally(() => {
      inFlight.delete(key);
    });
  inFlight.set(key, request);
  return request;
}

export function invalidateInternalServiceFeeReadCache() {
  cache.clear();
}

export function clearInternalServiceFeeReadCacheForTests() {
  cache.clear();
  inFlight.clear();
}
