import { queryRows, type Row } from "./db";
import { updateCloudRow } from "./cloud-service";
import { recordOperationLog } from "./operation-log";
import type { OperationActor } from "./operation-actor";

export const CLOUD_RECEIPT_ACTION_TYPE = "cloud_update_receipt_from_invoice";
const MAX_MATCHED_ROWS = 10;

export type CloudReceiptIntent = {
  period: string;
  customerQuery: string;
  markCollected: boolean;
  receiptDate: string;
  message: string;
};

export type CloudReceiptOperation = {
  rowId: string;
  batchCode: string;
  customer: string;
  invoiceNo: string;
  currency: string;
  invoiceTotalAmount: number;
  patch: Row;
  before: {
    collectionCurrency: string;
    collectionNetAmount: number | null;
    collectionTaxRate: number | null;
    collectionTaxAmount: number | null;
    collectionTotalAmount: number | null;
    collectionDate: string;
    collected: boolean;
  };
};

export type CloudReceiptPlan = {
  version: 1;
  actionType: typeof CLOUD_RECEIPT_ACTION_TYPE;
  intent: CloudReceiptIntent;
  operations: CloudReceiptOperation[];
  totalAmount: number | null;
  totalCurrency: string | null;
};

export type CloudReceiptSelection = {
  scope: "all" | "row";
  rowId?: string;
};

export type CloudReceiptExecutionResult = {
  period: string;
  customerQuery: string;
  receiptDate: string;
  markCollected: boolean;
  updated: Array<{
    rowId: string;
    batchCode: string;
    customer: string;
    invoiceNo: string;
    currency: string;
    collectionTotalAmount: number;
    collected: boolean;
  }>;
};

function text(value: unknown) {
  return String(value ?? "").trim();
}

function normalizeKey(value: unknown) {
  return text(value).normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}

function numeric(value: unknown): number | null {
  const raw = text(value).replace(/,/g, "");
  if (!raw) return null;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : null;
}

function positive(value: unknown): number | null {
  const parsed = numeric(value);
  return parsed !== null && parsed > 0 ? parsed : null;
}

function rateValue(value: unknown): number | null {
  const raw = text(value).replace(/,/g, "");
  if (!raw) return null;
  const percent = raw.endsWith("%");
  const parsed = Number(percent ? raw.slice(0, -1) : raw);
  if (!Number.isFinite(parsed)) return null;
  return percent || parsed > 1 ? parsed / 100 : parsed;
}

function round(value: number, digits = 6) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function dateText(value: unknown) {
  const match = text(value).match(/^\d{4}-\d{2}-\d{2}/);
  return match?.[0] ?? "";
}

export function localDateInMexico(now = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Mexico_City",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const value = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((part) => part.type === type)?.value ?? "";
  return `${value("year")}-${value("month")}-${value("day")}`;
}

function normalizePeriod(year: string, month: string) {
  const monthNumber = Number(month);
  if (monthNumber < 1 || monthNumber > 12) return "";
  return `${year}${String(monthNumber).padStart(2, "0")}`;
}

export function parseCloudPeriod(value: unknown) {
  const message = text(value).normalize("NFKC");
  return parsePeriod(message)?.period ?? "";
}

/**
 * 解析一句华为云指令中的全部账期，保留区间写法：
 * - 2026年9月至10月
 * - 2026-09、2026-10
 * - 202609~202610
 */
export function parseCloudPeriods(value: unknown) {
  const message = text(value).normalize("NFKC");
  const periods = new Set<string>();
  const add = (year: string, month: string) => {
    const period = normalizePeriod(year, month);
    if (period) periods.add(period);
  };

  for (const match of message.matchAll(/(20\d{2})年(\d{1,2})月\s*(?:到|至|~|－|-)\s*(?:(\d{1,2})月|(20\d{2})年(\d{1,2})月)/gu)) {
    const year = match[1];
    const startMonth = Number(match[2]);
    const endYear = match[4] || year;
    const endMonth = Number(match[3] || match[5]);
    const start = Number(normalizePeriod(year, String(startMonth)).slice(4, 6) || 0);
    const end = Number(normalizePeriod(endYear, String(endMonth)).slice(4, 6) || 0);
    if (start && end && (year !== endYear || start <= end)) {
      for (let cursor = start; cursor <= end; cursor += 1) add(year, String(cursor));
    }
  }
  for (const match of message.matchAll(/(20\d{2})[-/](\d{1,2})\s*(?:到|至|~)\s*(?:(20\d{2})[-/])?(\d{1,2})(?!\d)/gu)) {
    const startYear = match[1];
    const endYear = match[3] || startYear;
    const startMonth = Number(match[2]);
    const endMonth = Number(match[4]);
    if (startYear === endYear && startMonth <= endMonth) {
      for (let cursor = startMonth; cursor <= endMonth; cursor += 1) add(startYear, String(cursor));
    } else {
      add(startYear, String(startMonth));
      add(endYear, String(endMonth));
    }
  }
  for (const match of message.matchAll(/(20\d{2})(\d{2})\s*(?:到|至|~)\s*(20\d{2})(\d{2})(?!\d)/gu)) {
    const startYear = match[1];
    const startMonth = Number(match[2]);
    const endYear = match[3];
    const endMonth = Number(match[4]);
    if (startYear === endYear && startMonth <= endMonth) {
      for (let cursor = startMonth; cursor <= endMonth; cursor += 1) add(startYear, String(cursor));
    } else {
      add(startYear, String(startMonth));
      add(endYear, String(endMonth));
    }
  }
  for (const match of message.matchAll(/(20\d{2})年(\d{1,2})月|(20\d{2})[-/](\d{1,2})(?![-/.]\d)|(?:^|[^\d])(20\d{2})(\d{2})(?!\d)/gu)) {
    add(match[1] || match[3] || match[5], match[2] || match[4] || match[6]);
  }
  return [...periods].sort();
}

function parsePeriod(message: string) {
  const compact = message.match(/(?:^|[^\d])(20\d{2})(\d{2})(?!\d)/);
  if (compact) {
    const period = normalizePeriod(compact[1], compact[2]);
    if (period) {
      const digits = `${compact[1]}${compact[2]}`;
      const start = (compact.index ?? 0) + compact[0].lastIndexOf(digits);
      return { period, start, end: start + digits.length };
    }
  }
  const monthOnly = message.match(/(20\d{2})年(\d{1,2})月/);
  if (monthOnly) {
    const period = normalizePeriod(monthOnly[1], monthOnly[2]);
    if (period) {
      const start = monthOnly.index ?? 0;
      return { period, start, end: start + monthOnly[0].length };
    }
  }
  const separated = message.match(/(20\d{2})[-/](\d{1,2})(?![-/.]\d)/);
  if (separated) {
    const period = normalizePeriod(separated[1], separated[2]);
    if (period) {
      const start = separated.index ?? 0;
      return { period, start, end: start + separated[0].length };
    }
  }
  return null;
}

function parseReceiptDate(message: string, fallback: string) {
  const explicit = message.match(/(20\d{2})[-/.年](\d{1,2})[-/.月](\d{1,2})日?/);
  if (explicit) {
    const year = Number(explicit[1]);
    const month = Number(explicit[2]);
    const day = Number(explicit[3]);
    const parsed = new Date(Date.UTC(year, month - 1, day));
    if (
      month >= 1 && month <= 12
      && parsed.getUTCFullYear() === year
      && parsed.getUTCMonth() === month - 1
      && parsed.getUTCDate() === day
    ) {
      return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
    }
  }
  if (/今天/.test(message)) return fallback;
  return fallback;
}

function extractCustomer(message: string, period: ReturnType<typeof parsePeriod>) {
  if (!period) return "";
  const after = message.slice(period.end).trim().replace(/^[，,。；;：:\s]+/, "");
  const cutMatch = after.match(/(?:的(?:对账|账单)?|根据|按照|按发票|填写|填实收|实收|然后|并(?:将|把)?|将该记录|将该|改为|改成|标记|设置为)/);
  const afterCustomer = (cutMatch ? after.slice(0, cutMatch.index) : after)
    .replace(/^的+/, "")
    .replace(/^(?:客户|供应商|对账单?)/, "")
    .replace(/^(?:华为云对账|华为云|对账|账单)+/, "")
    .replace(/[，,。；;：:\s]+$/, "");
  if (afterCustomer) return afterCustomer;

  const before = message.slice(0, period.start);
  const beforeCustomer = before
    .replace(/^.*?(?:帮我把|帮我|请把|请将|把|将|给)/, "")
    .replace(/(?:的)?(?:华为云对账|华为云|对账单?|账单|客户).*$/, "")
    .replace(/^的+/, "")
    .replace(/的$/, "")
    .trim();
  return beforeCustomer;
}

export function parseCloudReceiptIntent(
  content: string,
  options: { now?: Date; today?: string } = {},
): CloudReceiptIntent | null {
  const rawMessage = text(content);
  const message = rawMessage.normalize("NFKC");
  if (!/(?:华为云对账|华为云|huawei\s*cloud)/i.test(message)) return null;
  if (!/实收/.test(message)) return null;
  if (!/(?:根据|按照|按|用).{0,8}发票|发票金额/.test(message)) return null;
  const period = parsePeriod(message);
  if (!period) return null;
  const customerQuery = extractCustomer(message, period);
  if (!customerQuery) return null;

  const onlyFill = /只(?:填写|填|更新|修改)?实收|不要(?:改|修改|标记).*收款/.test(message);
  const markCollected = !onlyFill && /(?:改为|改成|标记为|标记|设为|设置为).{0,6}(?:已收款|已收)|标记已收款|改为已收款|已收款/.test(message);
  return {
    period: period.period,
    customerQuery,
    markCollected,
    receiptDate: parseReceiptDate(message, options.today ?? localDateInMexico(options.now)),
    message: rawMessage,
  };
}

function rowMatchesCustomer(row: Row, customerQuery: string) {
  const target = normalizeKey(customerQuery);
  if (target.length < 2) return false;
  return [
    row.customer,
    row.collectionPayer,
    row.collectionPayee,
    row.invoicePayer,
    row.invoicePayee,
    row.collectionEntity,
    row.account,
    row.owner,
    row.batchCode,
    row.supplierName,
    row.invoiceNo,
  ].some((value) => {
    const candidate = normalizeKey(value);
    return candidate && candidate.includes(target);
  });
}

export function cloudRowMatchesCustomer(row: Row, customerQuery: string) {
  return rowMatchesCustomer(row, customerQuery);
}

function invoiceAmounts(row: Row) {
  let net = numeric(row.invoiceNetAmount);
  let tax = numeric(row.invoiceTaxAmount);
  let rate = rateValue(row.invoiceTaxRate);
  let total = numeric(row.invoiceTotalAmount);

  if (total === null && net !== null && tax !== null) total = net + tax;
  if (total !== null && net === null && tax === null) {
    if (rate === null) return null;
    net = total / (1 + rate);
    tax = total - net;
  } else if (net !== null && total !== null && tax === null) {
    tax = total - net;
  } else if (net !== null && rate !== null && (tax === null || total === null)) {
    tax = net * rate;
    total = net + tax;
  }
  if (net === null || tax === null || total === null || total <= 0) return null;
  if (net < 0 || tax < 0 || Math.abs(net + tax - total) > 0.011) return null;
  if (rate === null) rate = net > 0 ? tax / net : 0;
  return {
    net: round(net),
    tax: round(tax),
    total: round(total),
    rate: round(rate),
  };
}

function buildCloudReceiptPatch(row: Row, intent: CloudReceiptIntent) {
  const amounts = invoiceAmounts(row);
  if (!amounts) {
    throw new Error(
      `批次 ${text(row.batchCode) || text(row.id)} 缺少完整且一致的发票金额，不能自动填写实收`,
    );
  }
  const currency = text(row.invoiceCurrency || row.collectionCurrency).toUpperCase();
  if (!currency) throw new Error(`批次 ${text(row.batchCode) || text(row.id)} 缺少发票币种`);
  const exchangeRate = positive(row.invoiceExchangeRate)
    ?? positive(row.collectionExchangeRate)
    ?? (currency === "USD" ? 1 : null);
  if (exchangeRate === null) {
    throw new Error(`批次 ${text(row.batchCode) || text(row.id)} 的发票币种为 ${currency}，但缺少可用汇率`);
  }

  const existingTotal = numeric(row.collectionTotalAmount);
  const existingCurrency = text(row.collectionCurrency).toUpperCase();
  if (existingTotal !== null && existingTotal > 0 && Math.abs(existingTotal - amounts.total) > 0.011) {
    throw new Error(
      `批次 ${text(row.batchCode) || text(row.id)} 已有实收 ${existingTotal}，与发票金额 ${amounts.total} 不一致，请先人工核对`,
    );
  }
  if (existingCurrency && existingCurrency !== currency) {
    throw new Error(
      `批次 ${text(row.batchCode) || text(row.id)} 已有实收币种 ${existingCurrency}，与发票币种 ${currency} 不一致，请先人工核对`,
    );
  }

  const payer = text(row.collectionPayer) || text(row.invoicePayer) || text(row.customer);
  const payee = text(row.collectionPayee) || text(row.invoicePayee) || text(row.collectionEntity);
  const patch: Row = {
    collectionCurrency: currency,
    collectionExchangeRate: exchangeRate,
    collectionNetAmount: amounts.net,
    collectionTaxRate: amounts.rate,
    collectionTaxAmount: amounts.tax,
    collectionTotalAmount: amounts.total,
    collectionDate: intent.receiptDate,
  };
  if (payer) patch.collectionPayer = payer;
  if (payee) patch.collectionPayee = payee;
  if (!text(row.collectionPayerCustomerId) && text(row.invoicePayerCustomerId)) {
    patch.collectionPayerCustomerId = text(row.invoicePayerCustomerId);
  }
  if (!text(row.collectionPayeeUndertakingUnitId) && text(row.invoicePayeeUndertakingUnitId)) {
    patch.collectionPayeeUndertakingUnitId = text(row.invoicePayeeUndertakingUnitId);
  }
  if (intent.markCollected) patch.collected = 1;
  return {
    amounts,
    currency,
    patch,
    operation: {
      rowId: text(row.id),
      batchCode: text(row.batchCode),
      customer: text(row.customer),
      invoiceNo: text(row.invoiceNo),
      currency,
      invoiceTotalAmount: amounts.total,
      patch,
      before: {
        collectionCurrency: text(row.collectionCurrency),
        collectionNetAmount: numeric(row.collectionNetAmount),
        collectionTaxRate: rateValue(row.collectionTaxRate),
        collectionTaxAmount: numeric(row.collectionTaxAmount),
        collectionTotalAmount: existingTotal,
        collectionDate: dateText(row.collectionDate),
        collected: Boolean(Number(row.collected)),
      },
    } satisfies CloudReceiptOperation,
  };
}

export function buildCloudReceiptPlan(intent: CloudReceiptIntent, rows: Row[]): CloudReceiptPlan {
  if (rows.length > MAX_MATCHED_ROWS) {
    throw new Error(`匹配到 ${rows.length} 条对账记录，请补充批次号后重试`);
  }
  if (!rows.length) {
    throw new Error(`没有找到华为云对账 ${intent.period} / ${intent.customerQuery} 的记录`);
  }
  const operations = rows.map((row) => buildCloudReceiptPatch(row, intent).operation);
  const currencies = [...new Set(operations.map((operation) => operation.currency))];
  return {
    version: 1,
    actionType: CLOUD_RECEIPT_ACTION_TYPE,
    intent,
    operations,
    totalCurrency: currencies.length === 1 ? currencies[0] : null,
    totalAmount: currencies.length === 1
      ? round(operations.reduce((sum, operation) => sum + operation.invoiceTotalAmount, 0))
      : null,
  };
}

export async function resolveCloudReceiptPlan(intent: CloudReceiptIntent) {
  const rows = await queryRows<Row>(
    `SELECT id,period,batchCode,customer,collectionEntity,
            collectionPayer,collectionPayee,collectionCurrency,collectionExchangeRate,
            collectionPayerCustomerId,collectionPayeeUndertakingUnitId,
            collectionNetAmount,collectionTaxRate,collectionTaxAmount,collectionTotalAmount,
            collectionDate,collected,invoiceNo,invoiceCurrency,invoiceNetAmount,invoiceTaxRate,
            invoiceTaxAmount,invoiceTotalAmount,invoiceExchangeRate,invoicePayer,invoicePayee,
            invoicePayerCustomerId,invoicePayeeUndertakingUnitId,
            account,owner,supplierName,confirmed
       FROM merge_cloud_rows
      WHERE period=:period
      ORDER BY batchCode,id`,
    { period: intent.period },
  );
  return buildCloudReceiptPlan(intent, rows.filter((row) => rowMatchesCustomer(row, intent.customerQuery)));
}

function amountText(value: unknown) {
  const parsed = Number(value);
  return Number.isFinite(parsed)
    ? parsed.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })
    : text(value);
}

export function buildCloudReceiptConfirmationCard(plan: CloudReceiptPlan, token: string) {
  const lines = plan.operations.map((operation, index) => {
    const subject = `**${index + 1}. ${operation.customer || "未命名客户"}**`;
    const collected = plan.intent.markCollected ? "\n- 收款状态：改为已收款" : "";
    const mergedInvoice = /共\s*\d+\s*张发票/.test(operation.invoiceNo)
      ? "\n- 提示：该行发票号为合并发票金额，请核对"
      : "";
    return (
      `${subject}\n` +
      `- 批次：${operation.batchCode || "-"}\n` +
      `- 发票号：${operation.invoiceNo || "-"}\n` +
      `- 发票金额：${operation.currency} ${amountText(operation.invoiceTotalAmount)}\n` +
      `- 实收金额：${operation.currency} ${amountText(operation.invoiceTotalAmount)}\n` +
      `- 收款日期：${plan.intent.receiptDate}${collected}${mergedInvoice}`
    );
  });
  const totalLine = plan.totalCurrency
    ? `\n\n**合计**：${plan.totalCurrency} ${amountText(plan.totalAmount)}`
    : "";
  const actions: Array<Record<string, unknown>> = [
    {
      tag: "button",
      text: { tag: "plain_text", content: plan.operations.length === 1 ? "确认执行" : `确认全部（${plan.operations.length}条）` },
      type: "primary",
      value: { action: "confirm_cloud_action", token, scope: "all" },
    },
  ];
  if (plan.operations.length > 1 && plan.operations.length <= 3) {
    plan.operations.forEach((operation, index) => {
      actions.push({
        tag: "button",
        text: { tag: "plain_text", content: `仅第${index + 1}条` },
        type: "default",
        value: { action: "confirm_cloud_action", token, scope: "row", rowId: operation.rowId },
      });
    });
  }
  actions.push({
    tag: "button",
    text: { tag: "plain_text", content: "取消" },
    type: "default",
    value: { action: "cancel_bot_action", token },
  });

  return {
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      template: "blue",
      title: { tag: "plain_text", content: "华为云实收待确认" },
    },
    elements: [
      {
        tag: "div",
        text: {
          tag: "lark_md",
          content:
            `**操作**：根据发票金额填写客户实收${plan.intent.markCollected ? "并标记为已收款" : ""}\n` +
            `**账期**：${plan.intent.period}\n` +
            `**客户查询**：${plan.intent.customerQuery}\n\n` +
            lines.join("\n\n") +
            totalLine,
        },
      },
      { tag: "action", actions },
    ],
  };
}

export function selectCloudReceiptOperations(plan: CloudReceiptPlan, selection: CloudReceiptSelection) {
  if (selection.scope === "all") return plan.operations;
  const selected = plan.operations.filter((operation) => operation.rowId === selection.rowId);
  if (!selected.length) throw new Error("选择的对账记录不在待确认列表中");
  return selected;
}

export async function executeCloudReceiptPlan(
  plan: CloudReceiptPlan,
  selection: CloudReceiptSelection,
  actor: OperationActor,
  actionId: string,
): Promise<CloudReceiptExecutionResult> {
  const selected = selectCloudReceiptOperations(plan, selection);
  const currentRows = new Map<string, Row>();
  for (const operation of selected) {
    const rows = await queryRows<Row>(
      "SELECT * FROM merge_cloud_rows WHERE id=:id AND period=:period LIMIT 1",
      { id: operation.rowId, period: plan.intent.period },
    );
    const row = rows[0];
    if (!row) throw new Error(`对账记录 ${operation.rowId} 已不存在或账期已变化`);
    const current = buildCloudReceiptPatch(row, plan.intent);
    if (
      Math.abs(current.amounts.total - operation.invoiceTotalAmount) > 0.011 ||
      current.currency !== operation.currency
    ) {
      throw new Error(`对账记录 ${operation.rowId} 的发票金额或币种已变化，请重新发起指令`);
    }
    currentRows.set(operation.rowId, row);
  }

  const updated: Array<{
    rowId: string;
    batchCode: string;
    customer: string;
    invoiceNo: string;
    currency: string;
    collectionTotalAmount: number;
    collected: boolean;
  }> = [];
  for (const operation of selected) {
    const row = currentRows.get(operation.rowId);
    if (!row) continue;
    const fresh = buildCloudReceiptPatch(row, plan.intent);
    const saved = await updateCloudRow(operation.rowId, fresh.patch, actor);
    updated.push({
      rowId: operation.rowId,
      batchCode: text(saved?.batchCode ?? operation.batchCode),
      customer: text(saved?.customer ?? operation.customer),
      invoiceNo: text(saved?.invoiceNo ?? operation.invoiceNo),
      currency: text(saved?.collectionCurrency ?? operation.currency),
      collectionTotalAmount: numeric(saved?.collectionTotalAmount) ?? fresh.amounts.total,
      collected: Boolean(Number(saved?.collected)),
    });
    await recordOperationLog({
      actor,
      domainKey: "cloud",
      moduleKey: "huawei-cloud",
      action: "update",
      entityType: "cloud-row",
      entityId: operation.rowId,
      requestId: `feishu-bot:${actionId}`,
      detail: {
        result: "success",
        source: "feishu-bot",
        operation: "fill_collection_from_invoice",
        period: plan.intent.period,
        customerQuery: plan.intent.customerQuery,
        markCollected: plan.intent.markCollected,
        before: operation.before,
        after: fresh.patch,
        invoiceTotalAmount: operation.invoiceTotalAmount,
      },
    });
  }
  return {
    period: plan.intent.period,
    customerQuery: plan.intent.customerQuery,
    receiptDate: plan.intent.receiptDate,
    markCollected: plan.intent.markCollected,
    updated,
  };
}

export function formatCloudReceiptExecutionSummary(result: CloudReceiptExecutionResult) {
  const lines = result.updated.map((row, index) =>
    `${index + 1}. ${row.batchCode || row.rowId} / ${row.invoiceNo || "-"}：`
    + `${row.currency} ${amountText(row.collectionTotalAmount)}，${row.collected ? "已收款" : "实收已更新"}`,
  );
  const currencies = [...new Set(result.updated.map((row) => row.currency))];
  const total = currencies.length === 1
    ? `\n合计：${currencies[0]} ${amountText(result.updated.reduce((sum, row) => sum + row.collectionTotalAmount, 0))}`
    : "";
  return (
    `华为云对账实收已更新。\n` +
    `账期：${result.period}\n` +
    `客户：${result.customerQuery}\n` +
    `收款日期：${result.receiptDate}\n` +
    lines.join("\n") +
    total
  );
}
