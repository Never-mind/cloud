/**
 * 飞书消息发送（应用身份 / 机器人）。
 *
 * 与登录共用同一个自建应用（FEISHU_APP_ID / FEISHU_APP_SECRET），但发消息走的是
 * tenant_access_token，不是用户 token。飞书后台需要：
 *   1) 权限管理里勾选「以应用的身份发消息」（im:message:send_as_bot）；
 *   2) 应用功能里启用机器人；
 *   3) 可用范围包含收件人，并且发布新版本，否则权限不生效。
 */
import { FEISHU_API_BASE, getFeishuCredentials } from "./feishu-auth-config";

type TenantTokenCache = { token: string; expiresAt: number };

// tenant_access_token 有效期 2 小时，进程内缓存，提前 5 分钟过期。
const cacheGlobal = globalThis as typeof globalThis & { __feishuTenantToken?: TenantTokenCache };
const TOKEN_SAFETY_WINDOW_MS = 5 * 60 * 1000;

export async function getFeishuTenantAccessToken() {
  const cached = cacheGlobal.__feishuTenantToken;
  if (cached && cached.expiresAt > Date.now()) return cached.token;

  const { appId, appSecret } = getFeishuCredentials();
  const response = await fetch(`${FEISHU_API_BASE}/open-apis/auth/v3/tenant_access_token/internal`, {
    method: "POST",
    signal: AbortSignal.timeout(30_000),
    headers: { "Content-Type": "application/json; charset=utf-8" },
    body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
  });
  const data = (await response.json().catch(() => ({}))) as {
    code?: number;
    msg?: string;
    tenant_access_token?: string;
    expire?: number;
  };
  if (!response.ok || data.code !== 0 || !data.tenant_access_token) {
    throw new Error(`获取飞书 tenant_access_token 失败：${data.msg ?? response.status}`);
  }
  const expiresIn = Number(data.expire ?? 7200) * 1000;
  cacheGlobal.__feishuTenantToken = {
    token: data.tenant_access_token,
    expiresAt: Date.now() + Math.max(expiresIn - TOKEN_SAFETY_WINDOW_MS, 60_000),
  };
  return data.tenant_access_token;
}

export type FeishuSendResult = { ok: true; messageId: string } | { ok: false; error: string };
export type FeishuFileSendResult = { ok: true; messageId: string; fileKey: string } | { ok: false; error: string };
export type FeishuFileUploadInput = {
  bytes: Buffer;
  fileName: string;
  fileType?: string;
  fileExtension?: string;
};

const FEISHU_FILE_MAX_BYTES = 30 * 1024 * 1024;

function normalizedReceiver(openId: string) {
  const receiver = String(openId ?? "").trim();
  if (!receiver) return { ok: false as const, error: "该用户未绑定飞书（缺少 open_id）" };
  if (!/^ou_[0-9a-zA-Z]+$/.test(receiver)) return { ok: false as const, error: `飞书 open_id 格式不正确：${receiver}` };
  return { ok: true as const, receiver };
}

function safeFeishuFileName(value: string) {
  return String(value ?? "")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/[\\/]/g, "_")
    .trim()
    .slice(0, 255);
}

function resolveFeishuFileMeta(input: FeishuFileUploadInput) {
  const mime = String(input.fileType ?? "").trim().toLowerCase();
  const extension = String(
    input.fileExtension
    ?? input.fileName.match(/\.([A-Za-z0-9]{1,12})$/)?.[1]
    ?? "",
  ).replace(/^\./, "").toLowerCase();
  if (mime.includes("pdf") || extension === "pdf") {
    return { apiFileType: "pdf", mimeType: mime || "application/pdf" };
  }
  const mimeByExtension: Record<string, string> = {
    xml: "application/xml",
    xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    xls: "application/vnd.ms-excel",
    csv: "text/csv",
    txt: "text/plain",
  };
  return {
    apiFileType: "stream",
    mimeType: mime || mimeByExtension[extension] || "application/octet-stream",
  };
}

async function sendFeishuMessageToUser(
  openId: string,
  msgType: "text" | "interactive" | "file",
  content: string,
): Promise<FeishuSendResult> {
  const normalized = normalizedReceiver(openId);
  if (!normalized.ok) return normalized;
  const receiver = normalized.receiver;

  try {
    const token = await getFeishuTenantAccessToken();
    const response = await fetch(`${FEISHU_API_BASE}/open-apis/im/v1/messages?receive_id_type=open_id`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        receive_id: receiver,
        msg_type: msgType,
        content,
      }),
    });
    const data = (await response.json().catch(() => ({}))) as {
      code?: number;
      msg?: string;
      data?: { message_id?: string };
    };
    if (!response.ok || data.code !== 0) {
      const hint = Number(data.code) === 99991672 || Number(data.code) === 99991663
        ? "（应用缺少发消息权限或机器人未启用，请在飞书后台开启后发布新版本）"
        : "";
      return { ok: false, error: `${data.msg ?? `HTTP ${response.status}`}${hint}` };
    }
    return { ok: true, messageId: String(data.data?.message_id ?? "") };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "飞书发送失败" };
  }
}

/**
 * 给单个用户发私聊文本消息。
 * 返回结构化结果而不是抛错：批量发送时要记录"谁失败了、为什么"，不能因为一个人没绑飞书就中断整批。
 */
export async function sendFeishuTextToUser(openId: string, text: string): Promise<FeishuSendResult> {
  return sendFeishuMessageToUser(openId, "text", JSON.stringify({ text }));
}

export async function sendFeishuCardToUser(openId: string, card: Record<string, unknown>): Promise<FeishuSendResult> {
  return sendFeishuMessageToUser(openId, "interactive", JSON.stringify(card));
}

/**
 * 给单个用户发送飞书文件消息。
 * 先通过 im/v1/files 上传文件换取 file_key，再以 msg_type=file 发到私聊。
 */
export async function sendFeishuFileToUser(
  openId: string,
  input: FeishuFileUploadInput,
): Promise<FeishuFileSendResult> {
  const normalized = normalizedReceiver(openId);
  if (!normalized.ok) return normalized;
  const fileName = safeFeishuFileName(input.fileName);
  if (!fileName) return { ok: false, error: "飞书文件名不能为空" };
  const bytes = input.bytes;
  if (!bytes?.length) return { ok: false, error: "待发送的飞书文件为空" };
  if (bytes.length > FEISHU_FILE_MAX_BYTES) {
    return { ok: false, error: `待发送的飞书文件超过${Math.round(FEISHU_FILE_MAX_BYTES / 1024 / 1024)}MB限制` };
  }
  const { apiFileType, mimeType } = resolveFeishuFileMeta({ ...input, fileName });
  try {
    const token = await getFeishuTenantAccessToken();
    const form = new FormData();
    const uploadBuffer = new ArrayBuffer(bytes.byteLength);
    new Uint8Array(uploadBuffer).set(bytes);
    form.append("file_type", apiFileType);
    form.append("file_name", fileName);
    form.append("file", new Blob([uploadBuffer], { type: mimeType }), fileName);
    const uploadResponse = await fetch(`${FEISHU_API_BASE}/open-apis/im/v1/files`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: form,
      signal: AbortSignal.timeout(60_000),
    });
    const uploadData = (await uploadResponse.json().catch(() => ({}))) as {
      code?: number;
      msg?: string;
      data?: { file_key?: string };
    };
    const fileKey = String(uploadData.data?.file_key ?? "").trim();
    if (!uploadResponse.ok || uploadData.code !== 0 || !fileKey) {
      const hint = Number(uploadData.code) === 99991672 || Number(uploadData.code) === 99991663
        ? "（应用缺少上传文件权限，请在飞书后台确认 im:resource 并发布新版本）"
        : "";
      return {
        ok: false,
        error: `上传飞书文件失败：${uploadData.msg ?? `HTTP ${uploadResponse.status}`}${hint}`,
      };
    }
    const sent = await sendFeishuMessageToUser(
      normalized.receiver,
      "file",
      JSON.stringify({ file_key: fileKey }),
    );
    if (!sent.ok) return { ok: false, error: `飞书文件发送失败：${sent.error}` };
    return { ok: true, messageId: sent.messageId, fileKey };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "飞书文件发送失败" };
  }
}

export async function downloadFeishuMessageResource(
  messageId: string,
  fileKey: string,
  type: "file" | "image" = "file",
  maxBytes = 0,
) {
  const token = await getFeishuTenantAccessToken();
  const response = await fetch(
    `${FEISHU_API_BASE}/open-apis/im/v1/messages/${encodeURIComponent(messageId)}/resources/${encodeURIComponent(fileKey)}?type=${type}`,
    {
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(60_000),
    },
  );
  if (!response.ok) {
    const data = (await response.json().catch(() => ({}))) as { msg?: string };
    throw new Error(`下载飞书消息文件失败：${data.msg ?? `HTTP ${response.status}`}`);
  }
  const declaredLength = Number(response.headers.get("content-length") ?? 0);
  if (maxBytes > 0 && declaredLength > maxBytes) {
    throw new Error(`下载的飞书文件超过${Math.round(maxBytes / 1024 / 1024)}MB限制`);
  }
  const reader = response.body?.getReader();
  if (reader) {
    const chunks: Uint8Array[] = [];
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (maxBytes > 0 && total > maxBytes) {
        await reader.cancel();
        throw new Error(`下载的飞书文件超过${Math.round(maxBytes / 1024 / 1024)}MB限制`);
      }
      chunks.push(value);
    }
    return {
      bytes: Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))),
      contentType: response.headers.get("content-type") || "application/octet-stream",
    };
  }
  return {
    bytes: Buffer.from(await response.arrayBuffer()),
    contentType: response.headers.get("content-type") || "application/octet-stream",
  };
}
