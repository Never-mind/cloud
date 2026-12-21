import { processFeishuBotPending } from "./feishu-bot-service";
import { feishuBotEnv } from "./feishu-bot-config";

type WorkerState = { timer?: ReturnType<typeof setTimeout>; stopped: boolean; stop: () => void };
const runtime = globalThis as typeof globalThis & { __feishuBotWorker?: WorkerState };
const DEFAULT_INTERVAL_MS = 60_000;

function disabled(value: string | undefined) {
  return /^(0|false|off)$/i.test(value?.trim() || "");
}

export function feishuBotWorkerEnabled() {
  return process.env.NODE_ENV !== "test"
    && process.env.NEXT_PHASE !== "phase-production-build"
    && Boolean(process.env.FEISHU_APP_ID?.trim())
    && Boolean(process.env.FEISHU_APP_SECRET?.trim())
    && Boolean(feishuBotEnv("FEISHU_BOT_VERIFY_TOKEN"))
    && !disabled(feishuBotEnv("FEISHU_BOT_ENABLED"))
    && !disabled(feishuBotEnv("FEISHU_BOT_AUTO_SYNC"));
}

export function startFeishuBotWorker() {
  if (!feishuBotWorkerEnabled()) return;
  if (runtime.__feishuBotWorker) return runtime.__feishuBotWorker.stop;
  const raw = Number(feishuBotEnv("FEISHU_BOT_AUTO_SYNC_INTERVAL_SECONDS") || "60");
  const seconds = Number.isFinite(raw) && raw >= 10 ? Math.floor(raw) : 60;
  const state: WorkerState = {
    stopped: false,
    stop: () => {
      state.stopped = true;
      if (state.timer) clearTimeout(state.timer);
      if (runtime.__feishuBotWorker === state) delete runtime.__feishuBotWorker;
    },
  };
  runtime.__feishuBotWorker = state;
  const schedule = (delay: number) => {
    state.timer = setTimeout(() => void tick(), delay);
    state.timer.unref?.();
  };
  const tick = async () => {
    try {
      const count = await processFeishuBotPending(10);
      if (count) console.info("[feishu-bot-worker]", `processed=${count}`);
    } catch (error) {
      console.error("[feishu-bot-worker] failed; will retry", error instanceof Error ? error.message : "Unknown error");
    } finally {
      if (!state.stopped) schedule(seconds * 1000);
    }
  };
  console.info(`[feishu-bot-worker] enabled; interval=${seconds}s; firstRun=5s`);
  schedule(5_000);
  return state.stop;
}
