import { NextRequest, NextResponse } from "next/server";
import { handleFeishuBotWebhook } from "@/lib/feishu-bot-service";
import { isFeishuBotEnabled } from "@/lib/feishu-bot-config";
import { getFeishuBotLlmConfig } from "@/lib/feishu-bot-llm";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function scheduleTask(task?: () => Promise<void>) {
  if (!task) return;
  setTimeout(() => {
    void task().catch((error) => {
      console.error("[feishu-bot] 后台任务失败", error);
    });
  }, 0);
}

export async function GET() {
  const llmConfig = getFeishuBotLlmConfig();
  return NextResponse.json({
    ok: true,
    enabled: isFeishuBotEnabled(),
    configured: Boolean((process.env.FEISHU_APP_ID ?? "").trim()
      && (process.env.FEISHU_APP_SECRET ?? "").trim()
      && (process.env.FEISHU_BOT_VERIFY_TOKEN ?? "").trim()),
    encrypted: Boolean((process.env.FEISHU_BOT_ENCRYPT_KEY ?? "").trim()),
    llmConfigured: Boolean(llmConfig),
    llmModel: llmConfig?.model ?? "",
  });
}

export async function POST(request: NextRequest) {
  const rawBody = await request.text();
  try {
    const result = await handleFeishuBotWebhook(rawBody, {
      timestamp: request.headers.get("x-lark-request-timestamp"),
      nonce: request.headers.get("x-lark-request-nonce"),
      signature: request.headers.get("x-lark-signature"),
      contentType: request.headers.get("content-type"),
    });
    scheduleTask(result.task);
    return NextResponse.json(result.body, { status: result.status });
  } catch (error) {
    const message = error instanceof Error ? error.message : "飞书机器人事件处理失败";
    console.error("[feishu-bot] 接收事件失败", error);
    return NextResponse.json(
      { error: message },
      { status: /未配置|未启用/.test(message) ? 503 : 400 },
    );
  }
}
