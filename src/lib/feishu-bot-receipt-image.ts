import { getFeishuBotLlmConfig } from "./feishu-bot-llm";
import type { ReceiptImageFacts, ReceiptModule } from "./feishu-bot-receipt-registration";

type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

const SUPPORTED_CURRENCIES = new Set(["USD", "CNY", "MXN", "BRL", "CLP", "SGD", "HKD", "EUR"]);

function text(value: unknown) {
  return String(value ?? "").trim();
}

function clean(value: unknown, max = 120) {
  const normalized = text(value).normalize("NFKC").replace(/\s+/gu, " ").trim();
  return normalized.length <= max ? normalized : "";
}

function objectValue(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function normalizePeriod(value: unknown) {
  const raw = text(value).normalize("NFKC");
  const match = raw.match(/^(20\d{2})[-/.年]?(\d{1,2})月?$/u);
  if (!match) return "";
  const month = Number(match[2]);
  return month >= 1 && month <= 12 ? `${match[1]}${String(month).padStart(2, "0")}` : "";
}

function normalizeDate(value: unknown) {
  const match = text(value).match(/^(20\d{2})[-/.年](\d{1,2})[-/.月](\d{1,2})日?/u);
  if (!match) return "";
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year
    || date.getUTCMonth() !== month - 1
    || date.getUTCDate() !== day
  ) return "";
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function normalizeCurrency(value: unknown) {
  const raw = text(value).normalize("NFKC").toUpperCase();
  if (!raw) return "";
  const currency = raw === "RMB" ? "CNY" : raw;
  return SUPPORTED_CURRENCIES.has(currency) ? currency : "";
}

function normalizeAmount(value: unknown) {
  if (value === null || value === undefined || value === "") return undefined;
  const parsed = Number(String(value).replace(/,/g, ""));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

export function parseReceiptImageFacts(content: string): ReceiptImageFacts | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(
      text(content)
        .replace(/^```(?:json)?\s*/i, "")
        .replace(/\s*```$/u, "")
        .trim(),
    );
  } catch {
    return null;
  }
  const raw = objectValue(parsed);
  if (!raw) return null;
  const moduleRaw = text(raw.module).toLowerCase();
  const module = ["cloud", "power", "project"].includes(moduleRaw)
    ? moduleRaw as ReceiptModule
    : undefined;
  const facts: ReceiptImageFacts = {
    ...(module ? { module } : {}),
    ...(clean(raw.snapshotNo, 80) ? { snapshotNo: clean(raw.snapshotNo, 80).toUpperCase() } : {}),
    ...(normalizePeriod(raw.period) ? { period: normalizePeriod(raw.period) } : {}),
    ...(clean(raw.countryCode, 8) ? { countryCode: clean(raw.countryCode, 8).toUpperCase() } : {}),
    ...(clean(raw.customerQuery, 120) ? { customerQuery: clean(raw.customerQuery, 120) } : {}),
    ...(clean(raw.accountQuery, 120) ? { accountQuery: clean(raw.accountQuery, 120) } : {}),
    ...(clean(raw.batchCode, 120) ? { batchCode: clean(raw.batchCode, 120) } : {}),
    ...(clean(raw.projectNo, 80) ? { projectNo: clean(raw.projectNo, 80).toUpperCase() } : {}),
    ...(clean(raw.projectQuery, 120) ? { projectQuery: clean(raw.projectQuery, 120) } : {}),
    ...(clean(raw.invoiceNo, 120) ? { invoiceNo: clean(raw.invoiceNo, 120) } : {}),
    ...(normalizeAmount(raw.amount) !== undefined ? { amount: normalizeAmount(raw.amount) } : {}),
    ...(normalizeCurrency(raw.currency) ? { currency: normalizeCurrency(raw.currency) } : {}),
    ...(normalizeDate(raw.receiptDate) ? { receiptDate: normalizeDate(raw.receiptDate) } : {}),
    ...(clean(raw.bankSerialNo, 160) ? { bankSerialNo: clean(raw.bankSerialNo, 160) } : {}),
  };
  return Object.keys(facts).length ? facts : null;
}

export async function extractReceiptImageFacts(input: {
  bytes: Buffer;
  contentType: string;
  today: string;
  fetchImpl?: FetchLike;
}): Promise<ReceiptImageFacts | null> {
  const config = getFeishuBotLlmConfig();
  if (!config) throw new Error("图片识别需要配置大模型服务");
  const mime = text(input.contentType).startsWith("image/")
    ? text(input.contentType).split(";")[0]
    : "image/png";
  const dataUrl = `data:${mime};base64,${input.bytes.toString("base64")}`;
  const system = `你是企业飞书回款凭证识别器。只读取图片中实际可见的信息，不猜测、不编造。只返回一个 JSON object，不要 Markdown 或解释。
当前业务日期：${input.today}。
字段：
- module: cloud（华为云）、power（算力服务费）、project（集采项目），无法判断填 null
- snapshotNo: 形如 FWF-CL-USD202609 的编号
- period: YYYY-MM
- countryCode: BR/CL/MX 等
- customerQuery / accountQuery / batchCode / invoiceNo
- projectNo / projectQuery
- amount: 图片中实际到账/实收/付款金额，正数；不要把余额、应收、发票总额误当成到账金额
- currency: USD/CNY/MXN/BRL/CLP/SGD/HKD/EUR
- receiptDate: YYYY-MM-DD，到账日期或交易日期
- bankSerialNo: 回款编号、银行流水号、交易参考号或附言编号
JSON 示例：{"module":null,"snapshotNo":null,"period":null,"countryCode":null,"customerQuery":null,"accountQuery":null,"batchCode":null,"projectNo":null,"projectQuery":null,"invoiceNo":null,"amount":null,"currency":null,"receiptDate":null,"bankSerialNo":null}`;
  const response = await (input.fetchImpl ?? fetch)(`${config.baseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${config.apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: config.model,
      messages: [
        { role: "system", content: system },
        {
          role: "user",
          content: [
            { type: "text", text: "识别这张回款凭证中的业务归属、金额、币种、到账日期和回款编号。" },
            { type: "image_url", image_url: { url: dataUrl } },
          ],
        },
      ],
      response_format: { type: "json_object" },
      stream: false,
      temperature: 0,
      max_tokens: 1800,
    }),
    signal: AbortSignal.timeout(config.timeoutMs),
  });
  if (!response.ok) throw new Error(`图片识别接口返回 HTTP ${response.status}`);
  const payload = await response.json() as {
    choices?: Array<{ message?: { content?: unknown } }>;
  };
  const content = payload.choices?.[0]?.message?.content;
  if (typeof content !== "string" || !content.trim()) return null;
  return parseReceiptImageFacts(content);
}
