import { queryRows, type Row } from "./db";
import {
  buildInvoicePrefill,
  previewGeneratedInvoice,
  saveInvoice,
} from "./invoice-service";
import {
  buildInvoiceDraftFromPrefill,
  invoiceBaseFingerprint,
  readIssuedInvoiceForSending,
} from "./feishu-bot-invoice-issue";
import {
  executeCloudReceiptPlan,
  localDateInMexico,
  parseCloudPeriod,
  parseCloudPeriods,
  parseCloudReceiptIntent,
  resolveCloudReceiptPlan,
  type CloudReceiptIntent,
  type CloudReceiptPlan,
} from "./feishu-bot-cloud-receipt";
import { sendFeishuFileToUser } from "./feishu-message-service";
import { recordOperationLog } from "./operation-log";
import type { OperationActor } from "./operation-actor";

export const HUAWEI_CLOUD_BATCH_ACTION_TYPE = "huawei_cloud_batch";
const CLOUD_ROW_INVOICE_PLAN_TYPE = "cloud_row_local_invoice";

export type CloudRowInvoiceIntent = {
  period: string;
  periods?: string[];
  customerQuery: string;
  sendFile: boolean;
  message: string;
};

export type CloudRowInvoicePlan = {
  version: 1;
  planType: typeof CLOUD_ROW_INVOICE_PLAN_TYPE;
  intent: CloudRowInvoiceIntent;
  rowIds: string[];
  rows: Array<{
    id: string;
    period: string;
    batchCode: string;
    account: string;
    customer: string;
    currency: string;
    net: string;
    tax: string;
    total: string;
  }>;
  baseFingerprint: string;
  baseDraft: ReturnType<typeof buildInvoiceDraftFromPrefill>;
  preview: {
    customerName: string;
    sellerName: string;
    invoiceDate: string;
    dueDate: string;
    currency: string;
    exchangeRate: string;
    amountExcludingTax: string;
    taxRate: string;
    taxAmount: string;
    amountIncludingTax: string;
    lines: Array<{ periodLabel: string; description: string; amount: string }>;
    warnings: string[];
  };
};

export type HuaweiCloudBatchPlan = {
  version: 1;
  actionType: typeof HUAWEI_CLOUD_BATCH_ACTION_TYPE;
  originalMessage: string;
  receiptPlans: CloudReceiptPlan[];
  invoicePlans: CloudRowInvoicePlan[];
};

export type ParsedHuaweiCloudBatch = {
  originalMessage: string;
  items: Array<{ index: number; text: string }>;
  receiptIntents: CloudReceiptIntent[];
  invoiceIntents: CloudRowInvoiceIntent[];
  unsupported: Array<{ index: number; text: string }>;
};

export type HuaweiCloudBatchExecutionResult = {
  ok: boolean;
  receiptResults: Array<{
    period: string;
    customerQuery: string;
    ok: boolean;
    updatedCount?: number;
    summary?: string;
    error?: string;
  }>;
  invoiceResults: Array<{
    period: string;
    customerQuery: string;
    ok: boolean;
    invoiceId?: string;
    invoiceNo?: string;
    currency?: string;
    amountIncludingTax?: string;
    fileName?: string;
    sent?: boolean;
    messageId?: string;
    fileKey?: string;
    error?: string;
  }>;
  errors: string[];
};

function text(value: unknown) {
  return String(value ?? "").trim();
}

function numeric(value: unknown): number | null {
  const parsed = Number(text(value).replace(/,/g, ""));
  return Number.isFinite(parsed) ? parsed : null;
}

function amountText(value: unknown) {
  const parsed = numeric(value);
  return parsed === null
    ? text(value)
    : parsed.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function stripTrailingSlash(value: string) {
  return value.replace(/\\+\s*$/u, "").trim();
}

function extractCloudCustomer(message: string) {
  const raw = message.normalize("NFKC");
  const match = raw.match(/(20\d{2})(?:年(\d{1,2})月|[-/](\d{1,2})(?![-/.]\d)|(\d{2})(?!\d))/);
  if (!match || match.index === undefined) return "";
  const after = raw.slice(match.index + match[0].length)
    .replace(/^\s*(?:到|至|~|－|-)\s*(?:(?:20\d{2})年)?\d{1,2}月\s*/u, "")
    .replace(/^(?:\s*[、,，和及]\s*(?:(?:20\d{2})年|20\d{2}[-/])?\d{1,2}月?)+\s*/u, "")
    .replace(/^[，,。；;：:\s的]+/u, "");
  const cut = after.match(/(?:的)?(?:华为云|使用|本地|直接|系统|开票|开具|发票|记录|对账|账单|客户)/u);
  const afterCustomer = (cut ? after.slice(0, cut.index) : after)
    .replace(/^的+/u, "")
    .replace(/[，,。；;：:\s]+$/u, "")
    .trim();
  if (afterCustomer.length >= 2) return afterCustomer;

  const before = raw.slice(0, match.index)
    .replace(/^.*?(?:帮我把|帮我|请把|请将|给|为|把|对)/u, "")
    .replace(/(?:华为云|使用|本地|开票|发票|记录|对账|账单|客户)+$/u, "")
    .replace(/^的+|的$/gu, "")
    .trim();
  return before.length >= 2 ? before : "";
}

export function parseCloudRowLocalInvoiceIntent(
  content: string,
  _options: { today?: string } = {},
): CloudRowInvoiceIntent | null {
  const message = text(content).normalize("NFKC");
  if (!message || !/(?:华为云|huawei\s*cloud)/i.test(message)) return null;
  if (!/(?:使用)?本地开票|本地.{0,8}(?:开|开具).{0,8}发票/u.test(message)) return null;
  if (/飞书审批|走审批|审批开票/u.test(message) && !/本地开票/u.test(message)) return null;
  const periods = parseCloudPeriods(message);
  const period = periods[0] || parseCloudPeriod(message);
  if (!period) return null;
  const customerQuery = extractCloudCustomer(message);
  if (!customerQuery) return null;
  return {
    period,
    periods,
    customerQuery,
    sendFile: /(?:开票后|开具后).{0,12}(?:发我|发给我|发送)|发票.{0,12}(?:发我|发给我|这里发我|发送给我)/u.test(message),
    message,
  };
}

function splitNumberedItems(content: string) {
  const normalized = text(content).normalize("NFKC")
    .replace(/\\+\s*(?=\r?\n|\d+\s*[、.．)）])/gu, "\n");
  const lines = normalized.split(/\r?\n/).map(stripTrailingSlash).filter(Boolean);
  const items: Array<{ index: number; text: string }> = [];
  let current: { index: number; text: string } | null = null;
  for (const line of lines) {
    const match = line.match(/^(\d+)\s*[、.．)）]\s*(.*)$/u);
    if (match) {
      if (current) items.push(current);
      current = { index: Number(match[1]), text: text(match[2]) };
      continue;
    }
    if (current) current.text = `${current.text} ${line}`.trim();
  }
  if (current) items.push(current);
  return items.filter((item) => item.text);
}

export function parseHuaweiCloudBatchCommand(
  content: string,
  options: { today?: string } = {},
): ParsedHuaweiCloudBatch | null {
  const originalMessage = text(content);
  if (!originalMessage || !/(?:华为云|huawei\s*cloud)/i.test(originalMessage)) return null;
  const hasBatchHeader = /以下操作|操作如下|帮我.{0,12}操作/u.test(originalMessage);
  const items = splitNumberedItems(originalMessage);
  if (items.length < 2 || (!hasBatchHeader && !items.every((item) => item.index > 0))) return null;

  const receiptIntents: CloudReceiptIntent[] = [];
  const invoiceIntents: CloudRowInvoiceIntent[] = [];
  const unsupported: Array<{ index: number; text: string }> = [];
  for (const item of items) {
    const isReceipt = /(?:已收款|登记.{0,6}收款|收款金额)/u.test(item.text)
      && /(?:发票金额|根据.{0,6}发票|按.{0,6}发票)/u.test(item.text)
      && !/本地开票/u.test(item.text);
    const receiptIntent = isReceipt
      ? parseCloudReceiptIntent(`华为云对账实收 ${item.text}`, options)
      : null;
    if (receiptIntent) {
      receiptIntents.push(receiptIntent);
      continue;
    }
    const invoiceIntent = parseCloudRowLocalInvoiceIntent(item.text, options);
    if (invoiceIntent) {
      invoiceIntents.push(invoiceIntent);
      continue;
    }
    unsupported.push(item);
  }
  return {
    originalMessage,
    items,
    receiptIntents,
    invoiceIntents,
    unsupported,
  };
}

function cloudRowCurrency(row: Row) {
  return (
    text(row.invoiceCurrency)
    || text(row.collectionCurrency)
    || "USD"
  ).toUpperCase();
}

function cloudInvoiceRowMatchesCustomer(row: Row, customerQuery: string) {
  const target = text(customerQuery)
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, "");
  if (target.length < 2) return false;
  return [row.customer, row.invoicePayer, row.collectionPayer].some((value) => {
    const candidate = text(value)
      .normalize("NFKC")
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]/gu, "");
    return candidate && candidate.includes(target);
  });
}

function cloudRowAmounts(row: Row) {
  const hasInvoiceGroup = Boolean(text(row.invoiceTotalAmount));
  const net = numeric(
    hasInvoiceGroup
      ? row.invoiceNetAmount
      : text(row.customerReceivableNetAmount) || text(row.customerReceivable),
  );
  const tax = numeric(
    hasInvoiceGroup
      ? row.invoiceTaxAmount
      : row.customerReceivableTaxAmount,
  ) ?? 0;
  const total = numeric(
    hasInvoiceGroup
      ? row.invoiceTotalAmount
      : text(row.customerReceivableTotalAmount) || text(row.customerReceivable) || row.customerReceivableNetAmount,
  );
  const finalNet = net ?? (total !== null && total >= 0 ? Math.max(0, total - tax) : null);
  const finalTotal = total ?? (finalNet !== null ? finalNet + tax : null);
  return { net: finalNet, tax, total: finalTotal };
}

function invoicePeriods(intent: Pick<CloudRowInvoiceIntent, "period" | "periods">) {
  return [...new Set((intent.periods?.length ? intent.periods : [intent.period]).map(text).filter(Boolean))].sort();
}

function periodDisplay(periods: string[]) {
  return periods.map((period) => /^\d{6}$/.test(period) ? `${period.slice(0, 4)}-${period.slice(4)}` : period).join("、");
}

async function loadCloudRows(periods: string[]) {
  return queryRows<Row>(
    `SELECT id,period,batchCode,customer,account,customerId,
            collectionPayer,collectionPayee,collectionEntity,collectionCurrency,
            invoicePayer,invoicePayee,invoiceCurrency,invoiceExchangeRate,collectionExchangeRate,
            invoiceNo,collectionInvoice,confirmed,owner,supplierName,
            invoiceNetAmount,invoiceTaxRate,invoiceTaxAmount,invoiceTotalAmount,invoiceDate,
            receivableDate,customerReceivable,customerTaxRate,customerReceivableNetAmount,
            customerReceivableTaxAmount,customerReceivableTotalAmount,
            invoicePayerCustomerId,invoicePayeeUndertakingUnitId,undertakingUnitId
       FROM merge_cloud_rows
      WHERE period IN (:periods)
      ORDER BY batchCode,id`,
    { periods },
  );
}

export async function resolveCloudRowInvoicePlan(intent: CloudRowInvoiceIntent): Promise<CloudRowInvoicePlan> {
  const periods = invoicePeriods(intent);
  const candidates = (await loadCloudRows(periods))
    .filter((row) => cloudInvoiceRowMatchesCustomer(row, intent.customerQuery));
  if (!candidates.length) {
    throw new Error(`没有找到华为云 ${periodDisplay(periods)} / ${intent.customerQuery} 的对账记录`);
  }
  if (candidates.length > 20) {
    throw new Error(`匹配到 ${candidates.length} 条华为云对账记录，请补充更精确的客户或批次信息`);
  }
  const issued = candidates.filter((row) => (
    text(row.collectionInvoice) === "issued"
    || Boolean(text(row.invoiceNo))
  ));
  if (issued.length) {
    const accounts = issued.map((row) => text(row.account) || text(row.batchCode) || text(row.id)).join("、");
    throw new Error(
      `${periodDisplay(periods)} / ${intent.customerQuery} 中有 ${issued.length} 条记录已经开票（${accounts}），为避免重复开票已停止，请到华为云对账页面单独核对`,
    );
  }

  const currencies = new Set(candidates.map(cloudRowCurrency));
  if (currencies.size !== 1) {
    throw new Error(`匹配记录的币种不一致（${[...currencies].join("、")}），不能合并成一张本地发票`);
  }
  const customerIds = new Set(candidates.map((row) => text(row.invoicePayerCustomerId) || text(row.customerId)).filter(Boolean));
  if (customerIds.size > 1) {
    throw new Error("匹配记录对应多个客户档案，不能自动合并开票，请补充更精确的客户名称");
  }
  const unitIds = new Set(candidates.map((row) => text(row.invoicePayeeUndertakingUnitId) || text(row.undertakingUnitId)).filter(Boolean));
  if (unitIds.size > 1) {
    throw new Error("匹配记录对应多个开票主体，不能自动合并开票，请到对账页面逐条处理");
  }

  const rowIds = candidates.map((row) => text(row.id));
  const rowSummaries = candidates.map((row) => {
    const amounts = cloudRowAmounts(row);
    if (amounts.net === null || amounts.total === null || amounts.net < 0 || amounts.total <= 0) {
      throw new Error(
        `记录 ${text(row.account) || text(row.batchCode) || text(row.id)} 缺少可开票的客户应收金额，不能自动开票`,
      );
    }
    return {
      id: text(row.id),
      period: text(row.period),
      batchCode: text(row.batchCode),
      account: text(row.account),
      customer: text(row.customer),
      currency: cloudRowCurrency(row),
      net: amounts.net.toFixed(2),
      tax: amounts.tax.toFixed(2),
      total: amounts.total.toFixed(2),
    };
  });

  const prefill = await buildInvoicePrefill(
    rowIds.length > 1
      ? { sourceType: "cloud_row", sourceIds: rowIds }
      : { sourceType: "cloud_row", sourceId: rowIds[0] },
  );
  const prefillRow = prefill as unknown as Row;
  const warnings = Array.isArray(prefillRow.warnings) ? prefillRow.warnings.map(text) : [];
  const prefillMissing = Array.isArray(prefillRow.missing) ? prefillRow.missing.map(text) : [];
  if (prefillMissing.length) throw new Error(`开票资料不完整：${prefillMissing.join("、")}`);
  const finalDraft = buildInvoiceDraftFromPrefill(prefill, "cloud_row");
  if (numeric(finalDraft.amountIncludingTax) === null || Number(finalDraft.amountIncludingTax) <= 0) {
    throw new Error("匹配记录的应收金额为 0，不能生成收入发票");
  }
  await previewGeneratedInvoice(finalDraft);
  const finalCurrency = text(finalDraft.currency).toUpperCase();
  if (currencies.size === 1 && !currencies.has(finalCurrency)) {
    throw new Error(`对账记录币种 ${[...currencies][0]} 与预填发票币种 ${finalCurrency} 不一致`);
  }
  if (rowIds.length > 1) finalDraft.allocationSourceIds = rowIds;
  const previewLines = (finalDraft.lines ?? []).map((line) => ({
    periodLabel: text(line.periodLabel),
    description: text(line.description),
    amount: text(line.amount),
  }));
  return {
    version: 1,
    planType: CLOUD_ROW_INVOICE_PLAN_TYPE,
    intent,
    rowIds,
    rows: rowSummaries,
    baseFingerprint: invoiceBaseFingerprint(finalDraft),
    baseDraft: finalDraft,
    preview: {
      customerName: text(finalDraft.customerName),
      sellerName: text(finalDraft.sellerName),
      invoiceDate: text(finalDraft.invoiceDate),
      dueDate: text(finalDraft.dueDate),
      currency: finalCurrency,
      exchangeRate: text(finalDraft.exchangeRate),
      amountExcludingTax: text(finalDraft.amountExcludingTax),
      taxRate: text(finalDraft.taxRate),
      taxAmount: text(finalDraft.taxAmount),
      amountIncludingTax: text(finalDraft.amountIncludingTax),
      lines: previewLines,
      warnings,
    },
  };
}

export async function resolveHuaweiCloudBatchPlan(parsed: ParsedHuaweiCloudBatch): Promise<HuaweiCloudBatchPlan> {
  if (parsed.unsupported.length) {
    const labels = parsed.unsupported.map((item) => `第${item.index}项“${item.text}”`).join("；");
    throw new Error(`以下内容暂时无法理解，本次未执行任何操作：${labels}`);
  }
  const receiptPlans: CloudReceiptPlan[] = [];
  for (const intent of parsed.receiptIntents) receiptPlans.push(await resolveCloudReceiptPlan(intent));
  const invoicePlans: CloudRowInvoicePlan[] = [];
  for (const intent of parsed.invoiceIntents) invoicePlans.push(await resolveCloudRowInvoicePlan(intent));
  if (!receiptPlans.length && !invoicePlans.length) throw new Error("没有识别到可执行的华为云操作");
  return {
    version: 1,
    actionType: HUAWEI_CLOUD_BATCH_ACTION_TYPE,
    originalMessage: parsed.originalMessage,
    receiptPlans,
    invoicePlans,
  };
}

export async function executeCloudRowInvoicePlan(input: {
  plan: CloudRowInvoicePlan;
  actor: OperationActor;
  operationKey: string;
}) {
  const remark = `feishu-bot:${input.operationKey}`;
  const existing = await queryRows<Row>(
    "SELECT id FROM merge_common_invoices WHERE remark=:remark LIMIT 1",
    { remark },
  );
  let invoiceId = text(existing[0]?.id);
  if (!invoiceId) {
    const current = await resolveCloudRowInvoicePlan(input.plan.intent);
    if (
      current.rowIds.join(",") !== input.plan.rowIds.join(",")
      || current.baseFingerprint !== input.plan.baseFingerprint
    ) {
      throw new Error("华为云对账记录或开票资料在确认前发生变化，请重新发起");
    }
    const draft = {
      ...input.plan.baseDraft,
      ...(input.plan.rowIds.length > 1 ? { allocationSourceIds: input.plan.rowIds } : {}),
      remark,
    };
    const saved = await saveInvoice(draft, {
      userId: text(input.actor.userId),
      name: text(input.actor.displayName),
    });
    invoiceId = text(saved?.id);
    if (!invoiceId) throw new Error("发票写入后未返回记录ID");
  }
  const loaded = await readIssuedInvoiceForSending(invoiceId);
  return { invoiceId, ...loaded };
}

export async function executeHuaweiCloudBatchPlan(input: {
  plan: HuaweiCloudBatchPlan;
  actor: OperationActor;
  openId: string;
  actionId: string;
}): Promise<HuaweiCloudBatchExecutionResult> {
  const receiptResults: HuaweiCloudBatchExecutionResult["receiptResults"] = [];
  const invoiceResults: HuaweiCloudBatchExecutionResult["invoiceResults"] = [];
  const errors: string[] = [];

  for (const receiptPlan of input.plan.receiptPlans) {
    try {
      const executed = await executeCloudReceiptPlan(
        receiptPlan,
        { scope: "all" },
        input.actor,
        input.actionId,
      );
      const total = receiptPlan.totalCurrency
        ? `${receiptPlan.totalCurrency} ${amountText(receiptPlan.totalAmount)}`
        : "多币种";
      receiptResults.push({
        period: receiptPlan.intent.period,
        customerQuery: receiptPlan.intent.customerQuery,
        ok: true,
        updatedCount: executed.updated.length,
        summary: `已更新 ${executed.updated.length} 条记录，收款合计 ${total}`,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "华为云实收登记失败";
      errors.push(message);
      receiptResults.push({
        period: receiptPlan.intent.period,
        customerQuery: receiptPlan.intent.customerQuery,
        ok: false,
        error: message,
      });
    }
  }

  for (const [index, invoicePlan] of input.plan.invoicePlans.entries()) {
    const operationKey = `${input.actionId}:invoice:${index + 1}`;
    try {
      const executed = await executeCloudRowInvoicePlan({
        plan: invoicePlan,
        actor: input.actor,
        operationKey,
      });
      await recordOperationLog({
        actor: input.actor,
        domainKey: "cloud",
        moduleKey: "invoices",
        action: "create",
        entityType: "invoice",
        entityId: executed.invoiceId,
        requestId: `feishu-bot:${operationKey}`,
        detail: {
          result: "success",
          source: "feishu-bot",
          period: invoicePlan.intent.period,
          customerQuery: invoicePlan.intent.customerQuery,
          rowIds: invoicePlan.rowIds,
          invoiceNo: text(executed.invoice.invoiceNo),
          currency: text(executed.invoice.currency),
          amountIncludingTax: text(executed.invoice.amountIncludingTax),
        },
      });
      const sent = await sendFeishuFileToUser(input.openId, {
        bytes: executed.file.bytes,
        fileName: executed.file.fileName,
        fileType: executed.file.contentType,
      });
      if (!sent.ok) errors.push(`发票 ${text(executed.invoice.invoiceNo)} 已开具，但PDF发送失败：${sent.error}`);
      invoiceResults.push({
        period: invoicePeriods(invoicePlan.intent).join(","),
        customerQuery: invoicePlan.intent.customerQuery,
        ok: true,
        invoiceId: executed.invoiceId,
        invoiceNo: text(executed.invoice.invoiceNo),
        currency: text(executed.invoice.currency),
        amountIncludingTax: text(executed.invoice.amountIncludingTax),
        fileName: executed.file.fileName,
        sent: sent.ok,
        ...(sent.ok ? { messageId: sent.messageId, fileKey: sent.fileKey } : { error: sent.error }),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "华为云本地开票失败";
      errors.push(message);
      invoiceResults.push({
        period: invoicePeriods(invoicePlan.intent).join(","),
        customerQuery: invoicePlan.intent.customerQuery,
        ok: false,
        error: message,
      });
    }
  }
  return {
    ok: receiptResults.every((item) => item.ok)
      && invoiceResults.every((item) => item.ok && item.sent !== false)
      && errors.length === 0,
    receiptResults,
    invoiceResults,
    errors,
  };
}

export async function resendHuaweiCloudBatchInvoices(input: {
  result: HuaweiCloudBatchExecutionResult;
  openId: string;
}): Promise<HuaweiCloudBatchExecutionResult> {
  const invoiceResults: HuaweiCloudBatchExecutionResult["invoiceResults"] = [];
  const errors: string[] = [];
  for (const original of input.result.invoiceResults) {
    if (!original.ok || !original.invoiceId) {
      invoiceResults.push(original);
      continue;
    }
    try {
      const loaded = await readIssuedInvoiceForSending(original.invoiceId);
      const sent = await sendFeishuFileToUser(input.openId, {
        bytes: loaded.file.bytes,
        fileName: loaded.file.fileName,
        fileType: loaded.file.contentType,
      });
      if (!sent.ok) errors.push(`发票 ${original.invoiceNo || original.invoiceId} 发送失败：${sent.error}`);
      invoiceResults.push({
        ...original,
        sent: sent.ok,
        ...(sent.ok
          ? { messageId: sent.messageId, fileKey: sent.fileKey, error: undefined }
          : { error: sent.error }),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "发送发票PDF失败";
      errors.push(message);
      invoiceResults.push({ ...original, sent: false, error: message });
    }
  }
  const receiptResults = input.result.receiptResults;
  return {
    ok: [...receiptResults, ...invoiceResults].every((item) => item.ok)
      && invoiceResults.every((item) => item.sent !== false)
      && errors.length === 0,
    receiptResults,
    invoiceResults,
    errors,
  };
}

function receiptCardLines(plan: CloudReceiptPlan) {
  const rows = plan.operations.map((operation, index) => (
    `  ${index + 1}. ${operation.batchCode || "-"}｜${operation.customer || "未命名客户"}｜发票 ${operation.invoiceNo || "-"}｜${operation.currency} ${amountText(operation.invoiceTotalAmount)}`
  )).join("\n");
  const total = plan.totalCurrency
    ? `\n  合计：${plan.totalCurrency} ${amountText(plan.totalAmount)}`
    : "";
  return (
    `**操作：华为云实收登记**\n` +
    `- 账期：${plan.intent.period}\n` +
    `- 客户：${plan.intent.customerQuery}\n` +
    `- 根据发票金额填写实收${plan.intent.markCollected ? "并登记为已收款" : ""}，收款日期：${plan.intent.receiptDate}\n` +
    `- 涉及 ${plan.operations.length} 条记录：\n${rows}${total}`
  );
}

function invoiceCardLines(plan: CloudRowInvoicePlan) {
  const rows = plan.rows.map((row, index) => (
    `  ${index + 1}. ${row.period}｜${row.batchCode || "-"}｜${row.account || "-"}｜${row.currency} ${amountText(row.total)}`
  )).join("\n");
  const warnings = plan.preview.warnings.length
    ? `\n- 注意：${plan.preview.warnings.join("；")}`
    : "";
  return (
    `**操作：华为云对账本地开票并发送PDF**\n` +
    `- 账期：${periodDisplay(invoicePeriods(plan.intent))}\n` +
    `- 客户查询：${plan.intent.customerQuery}\n` +
    `- 合并 ${plan.rows.length} 条对账记录开具 1 张本地发票：\n${rows}\n` +
    `- 客户：${plan.preview.customerName || "-"}\n` +
    `- 开票主体：${plan.preview.sellerName || "-"}\n` +
    `- 开票日期：${plan.preview.invoiceDate}；约定收款日：${plan.preview.dueDate}\n` +
    `- 未税：${plan.preview.currency} ${amountText(plan.preview.amountExcludingTax)}；税率：${plan.preview.taxRate}%；税金：${plan.preview.currency} ${amountText(plan.preview.taxAmount)}；含税：${plan.preview.currency} ${amountText(plan.preview.amountIncludingTax)}${warnings}`
  );
}

export function buildHuaweiCloudBatchConfirmationCard(plan: HuaweiCloudBatchPlan, token: string) {
  const sections: string[] = [];
  plan.receiptPlans.forEach((receiptPlan) => sections.push(receiptCardLines(receiptPlan)));
  plan.invoicePlans.forEach((invoicePlan) => sections.push(invoiceCardLines(invoicePlan)));
  const singleInvoice = plan.receiptPlans.length === 0 && plan.invoicePlans.length === 1;
  const title = singleInvoice ? "华为云开票待确认" : "华为云组合操作待确认";
  return {
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      template: "blue",
      title: { tag: "plain_text", content: title },
    },
    elements: [
      {
        tag: "div",
        text: {
          tag: "lark_md",
          content: `${sections.join("\n\n")}\n\n确认后将按以上内容执行；开票生成的PDF会发送到当前飞书私聊。`,
        },
      },
      {
        tag: "action",
        actions: [
          {
            tag: "button",
            text: {
              tag: "plain_text",
              content: singleInvoice ? "确认开票并发送PDF" : "确认执行以上操作",
            },
            type: "primary",
            value: { action: "confirm_cloud_batch", token },
          },
          {
            tag: "button",
            text: { tag: "plain_text", content: "取消" },
            type: "default",
            value: { action: "cancel_bot_action", token },
          },
        ],
      },
    ],
  };
}

export function buildHuaweiCloudBatchResultCard(input: {
  token: string;
  result: HuaweiCloudBatchExecutionResult;
}) {
  const lines: string[] = [];
  for (const result of input.result.receiptResults) {
    lines.push(
      result.ok
        ? `**华为云实收登记：成功**\n${result.period} / ${result.customerQuery}：${result.summary || "已更新"}`
        : `**华为云实收登记：失败**\n${result.period} / ${result.customerQuery}：${result.error || "执行失败"}`,
    );
  }
  for (const result of input.result.invoiceResults) {
    if (!result.ok) {
      lines.push(`**华为云本地开票：失败**\n${result.period} / ${result.customerQuery}：${result.error || "开票失败"}`);
    } else {
      lines.push(
        `**华为云本地开票：成功**\n` +
        `发票号：${result.invoiceNo || "-"}\n` +
        `含税金额：${result.currency || ""} ${amountText(result.amountIncludingTax)}\n` +
        (result.sent ? "PDF已发送到当前飞书私聊。" : `发票已开具，但PDF发送失败：${result.error || "未知错误"}`),
      );
    }
  }
  const hasInvoice = input.result.invoiceResults.some((item) => item.ok && item.invoiceId);
  const allOk = input.result.ok;
  const actions: Array<Record<string, unknown>> = [];
  if (hasInvoice) {
    actions.push({
      tag: "button",
      text: { tag: "plain_text", content: "再次发送PDF" },
      type: allOk ? "default" : "primary",
      value: { action: "resend_invoice_file", token: input.token },
    });
  }
  return {
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      template: allOk ? "green" : lines.some((line) => line.includes("成功")) ? "orange" : "red",
      title: {
        tag: "plain_text",
        content: allOk ? "华为云操作已完成" : lines.some((line) => line.includes("成功")) ? "华为云操作部分完成" : "华为云操作失败",
      },
    },
    elements: [
      {
        tag: "div",
        text: { tag: "lark_md", content: lines.join("\n\n") || "本次没有执行结果" },
      },
      ...(actions.length ? [{ tag: "action", actions }] : []),
    ],
  };
}
