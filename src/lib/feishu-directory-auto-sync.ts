import { syncFeishuEmployeeDirectory } from "./business-owner-service";

type SyncState = { timer?: ReturnType<typeof setTimeout>; stopped: boolean; stop: () => void };
const runtime = globalThis as typeof globalThis & { __feishuDirectoryAutoSync?: SyncState };
const DEFAULT_INTERVAL_SECONDS = 30 * 60;
const FIRST_RUN_DELAY_MS = 10_000;

function positiveSeconds(value: string | undefined, fallback: number) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function startFeishuDirectoryAutoSync() {
  if (
    process.env.NODE_ENV === "test"
    || process.env.NEXT_PHASE === "phase-production-build"
    || /^(0|false|off)$/i.test(process.env.FEISHU_DIRECTORY_AUTO_SYNC?.trim() || "")
    || !process.env.FEISHU_APP_ID?.trim()
    || !process.env.FEISHU_APP_SECRET?.trim()
  ) return;
  if (runtime.__feishuDirectoryAutoSync) return runtime.__feishuDirectoryAutoSync.stop;

  const intervalSeconds = positiveSeconds(process.env.FEISHU_DIRECTORY_AUTO_SYNC_INTERVAL_SECONDS, DEFAULT_INTERVAL_SECONDS);
  const state: SyncState = {
    stopped: false,
    stop: () => {
      state.stopped = true;
      if (state.timer) clearTimeout(state.timer);
      if (runtime.__feishuDirectoryAutoSync === state) delete runtime.__feishuDirectoryAutoSync;
    },
  };
  runtime.__feishuDirectoryAutoSync = state;
  const schedule = (delay: number) => {
    state.timer = setTimeout(() => {
      void tick();
    }, delay);
    state.timer.unref?.();
  };
  const tick = async () => {
    try {
      const result = await syncFeishuEmployeeDirectory(null);
      console.info("[feishu-directory-auto-sync]", JSON.stringify(result));
    } catch (error) {
      console.error("[feishu-directory-auto-sync] failed; will retry", error instanceof Error ? error.message : "Unknown error");
    } finally {
      if (!state.stopped) schedule(intervalSeconds * 1000);
    }
  };
  console.info(`[feishu-directory-auto-sync] enabled; interval=${intervalSeconds}s; firstRun=${FIRST_RUN_DELAY_MS / 1000}s`);
  schedule(FIRST_RUN_DELAY_MS);
  return state.stop;
}
