import { EventDispatcher, LoggerLevel, WSClient } from "@larksuiteoapi/node-sdk";
import { feishuBotEnv, getFeishuBotConfig } from "./feishu-bot-config";
import { handleFeishuBotLongConnectionEvent } from "./feishu-bot-service";

type LongConnectionState = {
  client: WSClient;
  stop: () => void;
};

const runtime = globalThis as typeof globalThis & {
  __feishuBotLongConnection?: LongConnectionState;
};

function disabled(value: string | undefined) {
  return /^(0|false|off)$/i.test(value?.trim() || "");
}

export function isFeishuBotLongConnectionEnabled() {
  if (disabled(feishuBotEnv("FEISHU_BOT_LONG_CONNECTION"))) return false;
  if (disabled(feishuBotEnv("FEISHU_BOT_ENABLED"))) return false;
  return Boolean(
    feishuBotEnv("FEISHU_APP_ID").trim()
    && feishuBotEnv("FEISHU_APP_SECRET").trim()
    && feishuBotEnv("FEISHU_BOT_VERIFY_TOKEN").trim(),
  );
}

function scheduleTask(task?: () => Promise<void>) {
  if (!task) return;
  const timer = setTimeout(() => {
    void task().catch((error) => {
      console.error("[feishu-bot-long-connection] 后台任务失败", error);
    });
  }, 0);
  (timer as ReturnType<typeof setTimeout> & { unref?: () => void }).unref?.();
}

export function startFeishuBotLongConnection() {
  if (
    process.env.NODE_ENV === "test"
    || process.env.NEXT_PHASE === "phase-production-build"
    || !isFeishuBotLongConnectionEnabled()
  ) return;
  if (runtime.__feishuBotLongConnection) return runtime.__feishuBotLongConnection.stop;

  let config: ReturnType<typeof getFeishuBotConfig>;
  try {
    config = getFeishuBotConfig();
  } catch (error) {
    console.error(
      "[feishu-bot-long-connection] 配置不完整，已跳过启动",
      error instanceof Error ? error.message : String(error),
    );
    return;
  }
  const dispatcher = new EventDispatcher({ loggerLevel: LoggerLevel.error }).register({
    "im.message.receive_v1": async (data: Record<string, unknown>) => {
      const result = await handleFeishuBotLongConnectionEvent("im.message.receive_v1", data);
      scheduleTask(result.task);
      return result.body;
    },
    "card.action.trigger": async (data: Record<string, unknown>) => {
      const result = await handleFeishuBotLongConnectionEvent("card.action.trigger", data);
      scheduleTask(result.task);
      return result.body;
    },
  });
  const client = new WSClient({
    appId: config.appId,
    appSecret: config.appSecret,
    autoReconnect: true,
    loggerLevel: LoggerLevel.error,
    onReady: () => console.info("[feishu-bot-long-connection] ready"),
    onReconnecting: () => console.warn("[feishu-bot-long-connection] reconnecting"),
    onReconnected: () => console.info("[feishu-bot-long-connection] reconnected"),
    onError: (error: unknown) => {
      console.error(
        "[feishu-bot-long-connection] error",
        error instanceof Error ? error.message : String(error),
      );
    },
  });
  void client.start({ eventDispatcher: dispatcher }).catch((error: unknown) => {
    console.error(
      "[feishu-bot-long-connection] start failed",
      error instanceof Error ? error.message : String(error),
    );
  });
  const state: LongConnectionState = {
    client,
    stop: () => {
      client.close();
      if (runtime.__feishuBotLongConnection === state) delete runtime.__feishuBotLongConnection;
    },
  };
  runtime.__feishuBotLongConnection = state;
  console.info("[feishu-bot-long-connection] enabled");
  return state.stop;
}
