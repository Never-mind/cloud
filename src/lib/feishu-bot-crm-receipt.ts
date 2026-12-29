import { queryRows, type Row } from "./db";
import {
  allocateReceiptToRows,
  getReceiptAllocationPlan,
  normalizeCrmMonth,
  normalizeCrmPartyName,
  splitInvoiceAmount,
  syncCrmInvoices,
  type CrmSyncSummary,
} from "./crm-invoice-sync-service";
import { recordOperationLog } from "./operation-log";
import type { OperationActor } from "./operation-actor";

export const CRM_RECEIPT_ALLOCATION_ACTION_TYPE = "crm_receipt_allocation";
const MAX_ALLOCATION_RECEIPTS = 5;
const MAX_ALLOCATION_ROWS = 50;
const AMOUNT_EPSILON = 0.011;

export type CrmReceiptAllocationIntent = {
  periods: string[];
  customerQuery: string;
  message: string;
};

export type CrmReceiptAllocationRow = {
  rowId: string;
  period: string;
  account: string;
  invoiceNo: string;
  amount: number;
  ratio: number;
  rowReceivableAmount: number;
  rowInvoiceAmount: number | null;
};

export type CrmReceiptAllocationPreviewItem = {
  crmReceiptId: number;
  receiptRecordId: string;
  customerId: string;
  customerName: string;
  arrivalMonth: string;
  currency: string;
  receiptAmount: number;
  bankSerialNo: string;
  basis: "system_suggestion" | "existing_serial_match";
  note: string;
  allocations: CrmReceiptAllocationRow[];
};

export type CrmReceiptAllocationSkipped = {
  crmReceiptId?: number;
  customerName: string;
  bankSerialNo: string;
  amount?: number;
  reason: "already_allocated" | "manual_required";
  detail: string;
};

export type CrmReceiptAllocationPlan = {
  version: 1;
  actionType: typeof CRM_RECEIPT_ALLOCATION_ACTION_TYPE;
  months: string[];
  customerQuery: string;
  syncRunId: string;
  generatedAt: string;
  items: CrmReceiptAllocationPreviewItem[];
  skipped: CrmReceiptAllocationSkipped[];
};

export type CrmReceiptAllocationPreparation = {
  summary: CrmSyncSummary;
  plan: CrmReceiptAllocationPlan;
  matchedCount: number;
};

export type CrmReceiptAllocationExecutionItem = {
  crmReceiptId: number;
  customerName: string;
  bankSerialNo: string;
  currency: string;
  receiptAmount: number;
  ok: boolean;
  alreadyApplied: boolean;
  allocations: Array<{ rowId: string; period: string; account: string; amount: number }>;
  skipped: Array<{ rowId: string; period: string; account: string; reason: string }>;
  error?: string;
};

export type CrmReceiptAllocationExecutionResult = {
  ok: boolean;
  items: CrmReceiptAllocationExecutionItem[];
  errors: string[];
};

type AllocationPlanData = Awaited<ReturnType<typeof getReceiptAllocationPlan>>;

function text(value: unknown) {
  return String(value ?? "").trim();
}

function numeric(value: unknown) {
  const parsed = Number(String(value ?? "").replace(/,/g, ""));
  return Number.isFinite(parsed) ? parsed : null;
}

function round2(value: number) {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

function amountText(value: unknown) {
  const parsed = numeric(value);
  return parsed === null
    ? text(value)
    : parsed.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function receiptLabel(row: Row) {
  return text(row.customerName)
    || text(row.customerShortName)
    || text(row.payerName)
    || "未命名客户";
}

function normalizedSerial(value: unknown) {
  return text(value).normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}

export function crmReceiptMatchesCustomer(row: Row, customerQuery: string) {
  const query = normalizeCrmPartyName(customerQuery);
  if (query.length < 2) return false;
  return [
    row.customerName,
    row.customerShortName,
    row.payerName,
    row.customerId,
  ].some((value) => {
    const candidate = normalizeCrmPartyName(value);
    if (!candidate) return false;
    return candidate.includes(query) || (candidate.length >= 4 && query.includes(candidate));
  });
}

export function groupCrmReceiptsForAllocation(rows: Row[]) {
  const groups = new Map<string, Row[]>();
  for (const row of rows) {
    const serial = normalizedSerial(row.bankSerialNo);
    const key = serial ? `serial:${serial}` : `receipt:${text(row.crmReceiptId)}`;
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  const candidates: Row[] = [];
  const skipped: CrmReceiptAllocationSkipped[] = [];

  for (const group of groups.values()) {
    const allocated = group.filter((row) => Number(row.allocationCount ?? 0) > 0);
    if (allocated.length) {
      const row = allocated[0];
      const serial = text(row.bankSerialNo);
      skipped.push({
        crmReceiptId: Number(row.crmReceiptId),
        customerName: receiptLabel(row),
        bankSerialNo: serial,
        amount: numeric(row.receiptAmount) ?? 0,
        reason: "already_allocated",
        detail: serial
          ? `银行流水 ${serial} 已有分摊，已跳过以避免重复登记`
          : "该回款已有分摊，已跳过以避免重复登记",
      });
      continue;
    }
    const canonical = [...group].sort((left, right) => {
      const leftMapped = text(left.customerId) ? 1 : 0;
      const rightMapped = text(right.customerId) ? 1 : 0;
      if (leftMapped !== rightMapped) return rightMapped - leftMapped;
      return Number(right.crmReceiptId ?? 0) - Number(left.crmReceiptId ?? 0);
    })[0];
    if (canonical) candidates.push(canonical);
  }
  return { candidates, skipped };
}

export function calculateCrmReceiptAllocationPreview(plan: AllocationPlanData): {
  ok: true;
  basis: "system_suggestion";
  note: string;
  allocations: CrmReceiptAllocationRow[];
} | {
  ok: false;
  reason: string;
} {
  const receipt = plan.receipt;
  const amount = numeric(receipt.receiptAmount) ?? 0;
  const currency = text(receipt.currency).toUpperCase();
  if (!text(receipt.customerId)) return { ok: false, reason: "该回款尚未匹配本地客户" };
  if (amount <= 0) return { ok: false, reason: "回款金额无效" };
  if (!currency) return { ok: false, reason: "回款币种为空" };
  if (Number(receipt.allocationCount ?? 0) > 0 || plan.allocations.length > 0) {
    return { ok: false, reason: "该回款已经分摊" };
  }
  const suggestedIds = [...new Set(plan.suggestionRowIds.map(text).filter(Boolean))];
  if (!suggestedIds.length) return { ok: false, reason: "系统未形成可靠的分摊建议" };
  const suggestedSet = new Set(suggestedIds);
  const candidates = plan.candidates
    .filter((candidate) => suggestedSet.has(text(candidate.rowId)))
    .map((candidate) => ({ ...candidate, rowId: text(candidate.rowId) }));
  if (candidates.length !== suggestedIds.length) {
    return { ok: false, reason: "系统建议的账单行已不存在或已变化" };
  }
  const collectedConflict = candidates.find((candidate) => Number(candidate.collected ?? 0) === 1);
  if (collectedConflict) {
    return { ok: false, reason: `建议账单行 ${text(collectedConflict.period)} / ${text(collectedConflict.account)} 已有其他实收` };
  }
  const weights = candidates.map((candidate) => {
    const invoiceAmount = numeric(candidate.invoiceTotalAmount) ?? 0;
    return invoiceAmount > 0 ? invoiceAmount : Math.max(0, Number(candidate.receivableAmount ?? 0));
  });
  const shares = splitInvoiceAmount(amount, weights);
  const total = shares.reduce((sum, value) => sum + value, 0);
  if (Math.abs(total - amount) >= AMOUNT_EPSILON) {
    return { ok: false, reason: "分摊合计与回款金额不一致" };
  }
  const allocations = candidates
    .map((candidate, index) => {
      const share = shares[index] ?? 0;
      const invoiceAmount = numeric(candidate.invoiceTotalAmount);
      return {
        rowId: candidate.rowId,
        period: text(candidate.period),
        account: text(candidate.account),
        invoiceNo: text(candidate.invoiceNo),
        amount: round2(share),
        ratio: total > 0 ? Number((share / total).toFixed(6)) : 0,
        rowReceivableAmount: round2(Number(candidate.receivableAmount ?? 0)),
        rowInvoiceAmount: invoiceAmount !== null && invoiceAmount > 0 ? round2(invoiceAmount) : null,
      };
    })
    .filter((allocation) => allocation.amount > 0);
  if (!allocations.length) return { ok: false, reason: "分摊结果没有有效金额" };
  return {
    ok: true,
    basis: "system_suggestion",
    note: "按系统建议分摊行及开票/应收权重计算",
    allocations,
  };
}

export async function findExistingSerialAllocationPreview(plan: AllocationPlanData): Promise<{
  ok: true;
  basis: "existing_serial_match";
  note: string;
  allocations: CrmReceiptAllocationRow[];
} | null> {
  const receipt = plan.receipt;
  const customerId = text(receipt.customerId);
  const receiptAmount = numeric(receipt.receiptAmount) ?? 0;
  const receiptCurrency = text(receipt.currency).toUpperCase();
  const serial = normalizedSerial(receipt.bankSerialNo);
  if (!customerId || receiptAmount <= 0 || !receiptCurrency || !serial) return null;
  if (Number(receipt.allocationCount ?? 0) > 0 || plan.allocations.length > 0) return null;

  const rows = await queryRows<Row>(
    `SELECT id,period,account,customerId,invoiceNo,invoiceTotalAmount,
            customerReceivableTotalAmount,customerReceivable,collected,
            collectionCurrency,collectionTotalAmount,bankSerialNo
       FROM merge_cloud_rows
      WHERE customerId=:customerId
      ORDER BY period DESC,account`,
    { customerId },
  );
  const matches = rows.filter((row) => (
    Number(row.collected ?? 0) === 1
    && normalizedSerial(row.bankSerialNo) === serial
    && (!text(row.collectionCurrency) || text(row.collectionCurrency).toUpperCase() === receiptCurrency)
  ));
  if (!matches.length) return null;
  const amounts = matches.map((row) => numeric(row.collectionTotalAmount) ?? 0);
  const total = amounts.reduce((sum, value) => sum + value, 0);
  if (amounts.some((amount) => amount <= 0) || Math.abs(total - receiptAmount) >= AMOUNT_EPSILON) {
    return null;
  }
  const allocations = matches.map((row, index) => {
    const receivable = numeric(row.customerReceivableTotalAmount)
      ?? numeric(row.customerReceivable)
      ?? 0;
    const invoiceAmount = numeric(row.invoiceTotalAmount);
    return {
      rowId: text(row.id),
      period: text(row.period),
      account: text(row.account),
      invoiceNo: text(row.invoiceNo),
      amount: round2(amounts[index]),
      ratio: Number((amounts[index] / total).toFixed(6)),
      rowReceivableAmount: round2(receivable),
      rowInvoiceAmount: invoiceAmount !== null && invoiceAmount > 0 ? round2(invoiceAmount) : null,
    };
  });
  return {
    ok: true,
    basis: "existing_serial_match",
    note: "账单行已存在相同银行流水且实收金额合计与 CRM 回款一致；确认后只补建分摊关联，不改变现有实收金额",
    allocations,
  };
}

export async function resolveCrmReceiptAllocationPreview(plan: AllocationPlanData) {
  const suggestion = calculateCrmReceiptAllocationPreview(plan);
  if (suggestion.ok) return suggestion;
  if (suggestion.reason === "系统未形成可靠的分摊建议") {
    const existing = await findExistingSerialAllocationPreview(plan);
    if (existing) return existing;
  }
  return suggestion;
}

export async function prepareCrmReceiptAllocationPlan(input: {
  periods: string[];
  customerQuery: string;
  actor?: OperationActor | null;
}): Promise<CrmReceiptAllocationPreparation> {
  const months = [...new Set(input.periods.map(normalizeCrmMonth).filter(Boolean))].slice(0, 6);
  const customerQuery = text(input.customerQuery);
  if (!months.length) throw new Error("缺少 CRM 回款同步月份");
  if (customerQuery.length < 2) throw new Error("缺少客户名称");

  const summary = await syncCrmInvoices({
    months,
    includeReceipts: true,
    downloadAttachments: false,
    triggerType: "manual",
    actor: input.actor ?? null,
  });
  if (summary.status !== "success") {
    throw new Error(summary.errors[0]?.message || "CRM 回款同步失败");
  }
  const receiptErrors = summary.errors.filter((item) => item.scope.startsWith("回款 "));
  if (receiptErrors.length) {
    throw new Error(`CRM 回款同步失败：${receiptErrors[0]?.message || "未知错误"}`);
  }

  const placeholders = months.map((_, index) => `:month${index}`).join(", ");
  const values = Object.fromEntries(months.map((month, index) => [`month${index}`, month]));
  const rows = await queryRows<Row>(
    `SELECT * FROM merge_cloud_crm_receipts
      WHERE arrivalMonth IN (${placeholders})
      ORDER BY arrivalMonth DESC, crmReceiptId DESC`,
    values,
  );
  const matched = rows.filter((row) => (
    (!row.businessLineId || Number(row.businessLineId) === summary.businessLineId)
    && crmReceiptMatchesCustomer(row, customerQuery)
  ));
  const grouped = groupCrmReceiptsForAllocation(matched);
  const items: CrmReceiptAllocationPreviewItem[] = [];
  const skipped = [...grouped.skipped];

  for (const row of grouped.candidates) {
    const crmReceiptId = Number(row.crmReceiptId);
    if (!Number.isFinite(crmReceiptId) || crmReceiptId <= 0) continue;
    try {
      const receiptPlan = await getReceiptAllocationPlan(crmReceiptId);
      const preview = await resolveCrmReceiptAllocationPreview(receiptPlan);
      if (!preview.ok) {
        skipped.push({
          crmReceiptId,
          customerName: receiptLabel(receiptPlan.receipt),
          bankSerialNo: text(receiptPlan.receipt.bankSerialNo),
          amount: numeric(receiptPlan.receipt.receiptAmount) ?? 0,
          reason: "manual_required",
          detail: preview.reason,
        });
        continue;
      }
      items.push({
        crmReceiptId,
        receiptRecordId: text(receiptPlan.receipt.id),
        customerId: text(receiptPlan.receipt.customerId),
        customerName: receiptLabel(receiptPlan.receipt),
        arrivalMonth: normalizeCrmMonth(receiptPlan.receipt.arrivalMonth),
        currency: text(receiptPlan.receipt.currency).toUpperCase(),
        receiptAmount: numeric(receiptPlan.receipt.receiptAmount) ?? 0,
        bankSerialNo: text(receiptPlan.receipt.bankSerialNo),
        basis: preview.basis,
        note: preview.note,
        allocations: preview.allocations,
      });
    } catch (error) {
      skipped.push({
        crmReceiptId,
        customerName: receiptLabel(row),
        bankSerialNo: text(row.bankSerialNo),
        amount: numeric(row.receiptAmount) ?? 0,
        reason: "manual_required",
        detail: error instanceof Error ? error.message : "分摊预览生成失败",
      });
    }
  }

  const rowCount = items.reduce((sum, item) => sum + item.allocations.length, 0);
  if (items.length > MAX_ALLOCATION_RECEIPTS || rowCount > MAX_ALLOCATION_ROWS) {
    throw new Error(`本次匹配到 ${items.length} 笔回款、${rowCount} 行分摊，超过机器人单次确认上限，请缩小客户/月份范围或到页面处理`);
  }

  return {
    summary,
    matchedCount: matched.length,
    plan: {
      version: 1,
      actionType: CRM_RECEIPT_ALLOCATION_ACTION_TYPE,
      months,
      customerQuery,
      syncRunId: summary.runId,
      generatedAt: new Date().toISOString(),
      items,
      skipped,
    },
  };
}

function plannedAllocationsMatch(
  planned: CrmReceiptAllocationRow[],
  current: Row[],
) {
  if (planned.length !== current.length) return false;
  const currentMap = new Map(current.map((row) => [text(row.rowId), numeric(row.amount)]));
  return planned.every((row) => {
    const amount = currentMap.get(row.rowId);
    return amount !== null && amount !== undefined && Math.abs(amount - row.amount) < AMOUNT_EPSILON;
  });
}

export async function executeCrmReceiptAllocationPlan(input: {
  plan: CrmReceiptAllocationPlan;
  actor: OperationActor;
  actionId: string;
}): Promise<CrmReceiptAllocationExecutionResult> {
  const results: CrmReceiptAllocationExecutionItem[] = [];
  const errors: string[] = [];
  if (
    input.plan.actionType !== CRM_RECEIPT_ALLOCATION_ACTION_TYPE
    || !Array.isArray(input.plan.items)
    || !input.plan.items.length
  ) {
    throw new Error("待确认的 CRM 回款分摊计划无效");
  }

  for (const item of input.plan.items) {
    try {
      const current = await getReceiptAllocationPlan(item.crmReceiptId);
      const receipt = current.receipt;
      if (
        Math.abs((numeric(receipt.receiptAmount) ?? 0) - item.receiptAmount) >= AMOUNT_EPSILON
        || text(receipt.currency).toUpperCase() !== item.currency
        || text(receipt.customerId) !== item.customerId
      ) {
        throw new Error("回款金额、币种或客户在确认期间发生变化，请重新发起");
      }
      if (current.allocations.length || Number(receipt.allocationCount ?? 0) > 0) {
        if (plannedAllocationsMatch(item.allocations, current.allocations)) {
          results.push({
            crmReceiptId: item.crmReceiptId,
            customerName: item.customerName,
            bankSerialNo: item.bankSerialNo,
            currency: item.currency,
            receiptAmount: item.receiptAmount,
            ok: true,
            alreadyApplied: true,
            allocations: item.allocations.map((row) => ({
              rowId: row.rowId,
              period: row.period,
              account: row.account,
              amount: row.amount,
            })),
            skipped: [],
          });
          continue;
        }
        throw new Error("该回款已经产生其他分摊，请先到页面核对");
      }
      if (item.basis === "system_suggestion") {
        const currentSuggestion = [...new Set(current.suggestionRowIds.map(text).filter(Boolean))].sort();
        const plannedIds = item.allocations.map((row) => text(row.rowId)).sort();
        if (
          currentSuggestion.length !== plannedIds.length
          || currentSuggestion.some((rowId, index) => rowId !== plannedIds[index])
        ) {
          throw new Error("系统建议分摊行在确认期间发生变化，请重新发起");
        }
      }
      const candidateMap = new Map(current.candidates.map((candidate) => [text(candidate.rowId), candidate]));
      const rowIds = [...new Set(item.allocations.map((row) => text(row.rowId)).filter(Boolean))];
      const rowPlaceholders = rowIds.map((_, index) => `:row${index}`).join(", ");
      const rowValues = Object.fromEntries(rowIds.map((rowId, index) => [`row${index}`, rowId]));
      const liveRows = rowIds.length
        ? await queryRows<Row>(
          `SELECT id, period, account, customerId, invoiceNo, invoiceTotalAmount,
                  customerReceivableTotalAmount, customerReceivable, collected,
                  collectionCurrency, collectionTotalAmount, bankSerialNo
             FROM merge_cloud_rows WHERE id IN (${rowPlaceholders})`,
          rowValues,
        )
        : [];
      const liveRowMap = new Map(liveRows.map((row) => [text(row.id), row]));
      for (const planned of item.allocations) {
        const liveRow = liveRowMap.get(planned.rowId);
        if (!liveRow) throw new Error(`账单行 ${planned.period} / ${planned.account} 已不存在`);
        if (text(liveRow.customerId) !== item.customerId) {
          throw new Error(`账单行 ${planned.period} / ${planned.account} 客户归属已变化`);
        }
        const rowCurrency = text(liveRow.collectionCurrency).toUpperCase();
        if (rowCurrency && rowCurrency !== item.currency) {
          throw new Error(`账单行 ${planned.period} / ${planned.account} 币种冲突`);
        }
        const receivable = numeric(liveRow.customerReceivableTotalAmount)
          ?? numeric(liveRow.customerReceivable)
          ?? 0;
        const invoiceAmount = numeric(liveRow.invoiceTotalAmount) ?? 0;
        if (Math.abs(receivable - planned.rowReceivableAmount) >= AMOUNT_EPSILON) {
          throw new Error(`账单行 ${planned.period} / ${planned.account} 应收金额已变化`);
        }
        if (Math.abs(invoiceAmount - (planned.rowInvoiceAmount ?? 0)) >= AMOUNT_EPSILON) {
          throw new Error(`账单行 ${planned.period} / ${planned.account} 开票金额已变化`);
        }
        if (item.basis === "system_suggestion") {
          if (!candidateMap.has(planned.rowId)) {
            throw new Error(`账单行 ${planned.period} / ${planned.account} 已不在系统建议中`);
          }
          if (Number(liveRow.collected ?? 0) === 1) {
            throw new Error(`账单行 ${planned.period} / ${planned.account} 已被其他回款登记`);
          }
        } else {
          if (Number(liveRow.collected ?? 0) !== 1) {
            throw new Error(`账单行 ${planned.period} / ${planned.account} 的既有实收状态已变化`);
          }
          if (normalizedSerial(liveRow.bankSerialNo) !== normalizedSerial(item.bankSerialNo)) {
            throw new Error(`账单行 ${planned.period} / ${planned.account} 的银行流水已变化`);
          }
          const currentAmount = numeric(liveRow.collectionTotalAmount) ?? 0;
          if (Math.abs(currentAmount - planned.amount) >= AMOUNT_EPSILON) {
            throw new Error(`账单行 ${planned.period} / ${planned.account} 的实收金额已变化`);
          }
        }
      }

      const saved = await allocateReceiptToRows({
        crmReceiptId: item.crmReceiptId,
        allocations: item.allocations.map((row) => ({ rowId: row.rowId, amount: row.amount })),
        actor: input.actor,
      });
      const skipped = (saved.skipped ?? []).map((row) => ({
        rowId: text(row.rowId),
        period: text(row.period),
        account: text(row.account),
        reason: text(row.reason),
      }));
      const ok = skipped.length === 0;
      if (!ok) {
        errors.push(`${item.customerName} ${item.currency} ${amountText(item.receiptAmount)}：${skipped.map((row) => row.reason).join("；")}`);
      } else {
        for (const allocation of item.allocations) {
          await recordOperationLog({
            actor: input.actor,
            domainKey: "cloud",
            moduleKey: "huawei-cloud",
            action: "update",
            entityType: "cloud-row",
            entityId: allocation.rowId,
            requestId: `feishu-bot:${input.actionId}:${item.crmReceiptId}`,
            detail: {
              result: "success",
              source: "feishu-bot",
              operation: "allocate_crm_receipt",
              crmReceiptId: item.crmReceiptId,
              bankSerialNo: item.bankSerialNo,
              receiptAmount: item.receiptAmount,
              receiptCurrency: item.currency,
              period: allocation.period,
              account: allocation.account,
              allocatedAmount: allocation.amount,
            },
          });
        }
      }
      results.push({
        crmReceiptId: item.crmReceiptId,
        customerName: item.customerName,
        bankSerialNo: item.bankSerialNo,
        currency: item.currency,
        receiptAmount: item.receiptAmount,
        ok,
        alreadyApplied: false,
        allocations: item.allocations.map((row) => ({
          rowId: row.rowId,
          period: row.period,
          account: row.account,
          amount: row.amount,
        })),
        skipped,
        ...(ok ? {} : { error: "部分分摊行被跳过" }),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "回款分摊失败";
      errors.push(`${item.customerName} ${item.currency} ${amountText(item.receiptAmount)}：${message}`);
      results.push({
        crmReceiptId: item.crmReceiptId,
        customerName: item.customerName,
        bankSerialNo: item.bankSerialNo,
        currency: item.currency,
        receiptAmount: item.receiptAmount,
        ok: false,
        alreadyApplied: false,
        allocations: [],
        skipped: [],
        error: message,
      });
    }
  }

  return {
    ok: errors.length === 0 && results.every((item) => item.ok),
    items: results,
    errors,
  };
}

export function buildCrmReceiptAllocationConfirmationCard(
  plan: CrmReceiptAllocationPlan,
  token: string,
) {
  const sections = plan.items.map((item, index) => {
    const allocations = item.allocations.map((allocation, rowIndex) => (
      `  ${rowIndex + 1}. ${allocation.period}｜${allocation.account || "-"}｜${item.currency} ${amountText(allocation.amount)}`
    )).join("\n");
    return (
      `**${index + 1}. ${item.customerName}｜${item.currency} ${amountText(item.receiptAmount)}**\n` +
      `- 到账月份：${item.arrivalMonth || "-"}\n` +
      `- 银行流水：${item.bankSerialNo || "-"}\n` +
      `- 分摊依据：${item.note}\n` +
      `- 将分摊到 ${item.allocations.length} 行：\n${allocations}`
    );
  });
  const skippedLines = plan.skipped.map((item) => (
    `- ${item.customerName}${item.bankSerialNo ? `（${item.bankSerialNo}）` : ""}：${item.detail}`
  ));
  const skippedSection = skippedLines.length
    ? `\n\n**未自动处理**\n${skippedLines.join("\n")}`
    : "";

  return {
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      template: "blue",
      title: { tag: "plain_text", content: "CRM 回款分摊待确认" },
    },
    elements: [
      {
        tag: "div",
        text: {
          tag: "lark_md",
          content:
            `**操作**：从 CRM/BI 同步回款并按系统建议分摊到账单实收\n` +
            `**同步月份**：${plan.months.join("、")}\n` +
            `**客户查询**：${plan.customerQuery}\n\n` +
            sections.join("\n\n") +
            skippedSection +
            "\n\n确认后才会写入账单实收；不会自动覆盖已有分摊。",
        },
      },
      {
        tag: "action",
        actions: [
          {
            tag: "button",
            text: { tag: "plain_text", content: plan.items.length === 1 ? "确认分摊" : `确认分摊（${plan.items.length}笔）` },
            type: "primary",
            value: { action: "confirm_crm_receipt_allocation", token },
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

export function formatCrmReceiptAllocationPreparationSummary(
  preparation: CrmReceiptAllocationPreparation,
  webUrl?: string,
) {
  const { plan, matchedCount, summary } = preparation;
  const linkNote = webUrl
    ? `\n页面处理：${webUrl.replace(/\/+$/u, "")}/cloud/reconciliation`
    : "";
  if (!matchedCount) {
    return `已完成 CRM 回款同步（${plan.months.join("、")}），但没有找到客户「${plan.customerQuery}」的回款记录，未修改任何账单实收。${linkNote}`;
  }
  if (!plan.items.length) {
    const details = plan.skipped.slice(0, 10).map((item) => (
      `- ${item.customerName}${item.bankSerialNo ? `（${item.bankSerialNo}）` : ""}：${item.detail}`
    ));
    return (
      `已完成 CRM 回款同步（${plan.months.join("、")}），匹配到 ${matchedCount} 条回款，但没有可直接确认的分摊方案，未修改任何账单实收。\n` +
      details.join("\n") +
      `\n请进入「华为云对账 → 账期发票（CRM）→ 回款分摊」手工选择账单行。${linkNote}`
    );
  }
  return `已完成 CRM 回款同步，匹配 ${matchedCount} 条，可确认分摊 ${plan.items.length} 笔；同步新增 ${summary.receiptCreated} 条、更新 ${summary.receiptUpdated} 条。`;
}

export function formatCrmReceiptAllocationExecutionResult(
  result: CrmReceiptAllocationExecutionResult,
  webUrl?: string,
) {
  const lines = result.items.map((item, index) => {
    if (!item.ok) {
      return `${index + 1}. ${item.customerName}｜${item.currency} ${amountText(item.receiptAmount)}：失败，${item.error || "未知错误"}`;
    }
    const rows = item.allocations.map((row) => `${row.period}/${row.account} ${item.currency} ${amountText(row.amount)}`).join("；");
    return `${index + 1}. ${item.customerName}｜${item.currency} ${amountText(item.receiptAmount)}：${item.alreadyApplied ? "此前已完成分摊" : "分摊成功"}\n${rows}`;
  });
  const linkNote = webUrl
    ? `\n查看账单：${webUrl.replace(/\/+$/u, "")}/cloud/reconciliation`
    : "";
  return (
    `${result.ok ? "CRM 回款分摊已完成。" : "CRM 回款分摊部分失败。"}\n` +
    lines.join("\n") +
    linkNote
  );
}
