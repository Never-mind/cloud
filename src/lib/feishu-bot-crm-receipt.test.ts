import { describe, expect, it } from "vitest";
import {
  buildCrmReceiptAllocationConfirmationCard,
  calculateCrmReceiptAllocationPreview,
  crmReceiptMatchesCustomer,
  formatCrmReceiptAllocationPreparationSummary,
  groupCrmReceiptsForAllocation,
  type CrmReceiptAllocationPlan,
} from "./feishu-bot-crm-receipt";

type ReceiptPlanData = Parameters<typeof calculateCrmReceiptAllocationPreview>[0];

function receiptPlan(overrides: Partial<ReceiptPlanData> = {}): ReceiptPlanData {
  return {
    receipt: {
      id: "record-1",
      crmReceiptId: 3001,
      customerId: "customer-1",
      customerName: "Hengshan",
      customerShortName: "HengShan",
      payerName: "HENGSHAN INVESTMENT LIMITED",
      arrivalMonth: "2026-10",
      currency: "USD",
      receiptAmount: "100.0000",
      bankSerialNo: "SERIAL-001",
      allocationCount: 0,
    },
    allocations: [],
    candidates: [
      {
        rowId: "row-1",
        period: "202610",
        account: "account-1",
        customer: "Hengshan",
        receivableAmount: 33.33,
        invoiceNo: "INV-1",
        invoiceTotalAmount: "33.33",
        collected: 0,
        collectionTotalAmount: null,
        suggested: true,
      },
      {
        rowId: "row-2",
        period: "202610",
        account: "account-2",
        customer: "Hengshan",
        receivableAmount: 66.67,
        invoiceNo: "INV-2",
        invoiceTotalAmount: "66.67",
        collected: 0,
        collectionTotalAmount: null,
        suggested: true,
      },
    ],
    linkedInvoices: [],
    suggestionRowIds: ["row-1", "row-2"],
    ...overrides,
  } as ReceiptPlanData;
}

describe("crm receipt matching and grouping", () => {
  it("matches CRM customer names, payer names and local customer names", () => {
    expect(crmReceiptMatchesCustomer({ payerName: "HENGSHAN INVESTMENT LIMITED" }, "hengshan")).toBe(true);
    expect(crmReceiptMatchesCustomer({ customerName: "Hengshan Mexico" }, "hengshan")).toBe(true);
    expect(crmReceiptMatchesCustomer({ payerName: "Xtransfer" }, "hengshan")).toBe(false);
  });

  it("deduplicates the same bank serial and skips a serial that already has allocations", () => {
    const grouped = groupCrmReceiptsForAllocation([
      {
        crmReceiptId: 2488,
        customerName: "Hengshan",
        bankSerialNo: "1513IT6011856330",
        receiptAmount: "9592.38",
        allocationCount: 2,
      },
      {
        crmReceiptId: 2940,
        customerName: "Hengshan",
        bankSerialNo: "1513IT6011856330",
        receiptAmount: "9592.38",
        allocationCount: 0,
      },
      {
        crmReceiptId: 2943,
        customerName: "Hengshan",
        bankSerialNo: "1513IT6011964697",
        receiptAmount: "11146.90",
        allocationCount: 0,
      },
    ]);
    expect(grouped.skipped).toEqual([
      expect.objectContaining({
        reason: "already_allocated",
        bankSerialNo: "1513IT6011856330",
      }),
    ]);
    expect(grouped.candidates).toEqual([
      expect.objectContaining({ crmReceiptId: 2943 }),
    ]);
  });
});

describe("crm receipt allocation preview", () => {
  it("splits the receipt by invoice or receivable weight and preserves the total", () => {
    const preview = calculateCrmReceiptAllocationPreview(receiptPlan());
    expect(preview).toMatchObject({
      ok: true,
      basis: "system_suggestion",
      allocations: [
        expect.objectContaining({ rowId: "row-1", amount: 33.33, ratio: 0.3333 }),
        expect.objectContaining({ rowId: "row-2", amount: 66.67, ratio: 0.6667 }),
      ],
    });
    if (preview.ok) {
      expect(preview.allocations.reduce((sum, row) => sum + row.amount, 0)).toBe(100);
    }
  });

  it("refuses to guess when there is no suggestion or a suggested row is already collected", () => {
    expect(calculateCrmReceiptAllocationPreview(receiptPlan({
      suggestionRowIds: [],
    }))).toEqual({ ok: false, reason: "系统未形成可靠的分摊建议" });
    expect(calculateCrmReceiptAllocationPreview(receiptPlan({
      candidates: [
        {
          rowId: "row-1",
          period: "202610",
          account: "account-1",
          customer: "Hengshan",
          receivableAmount: 100,
          invoiceNo: "INV-1",
          invoiceTotalAmount: "100",
          collected: 1,
          collectionTotalAmount: "100",
          suggested: true,
        },
      ],
      suggestionRowIds: ["row-1"],
    }))).toEqual({
      ok: false,
      reason: "建议账单行 202610 / account-1 已有其他实收",
    });
  });
});

describe("crm receipt confirmation card", () => {
  const plan: CrmReceiptAllocationPlan = {
    version: 1,
    actionType: "crm_receipt_allocation",
    months: ["2026-10"],
    customerQuery: "Hengshan",
    syncRunId: "run-1",
    generatedAt: "2026-12-21T18:00:00.000Z",
    items: [{
      crmReceiptId: 2943,
      receiptRecordId: "record-1",
      customerId: "customer-1",
      customerName: "Hengshan",
      arrivalMonth: "2026-10",
      currency: "USD",
      receiptAmount: 11146.9,
      bankSerialNo: "1513IT6011964697",
      basis: "system_suggestion",
      note: "按系统建议分摊行及开票/应收权重计算",
      allocations: [{
        rowId: "row-1",
        period: "202610",
        account: "account-1",
        invoiceNo: "INV-1",
        amount: 11146.9,
        ratio: 1,
        rowReceivableAmount: 11146.9,
        rowInvoiceAmount: 11146.9,
      }],
    }],
    skipped: [{
      crmReceiptId: 2488,
      customerName: "Hengshan",
      bankSerialNo: "1513IT6011856330",
      amount: 9592.38,
      reason: "already_allocated",
      detail: "银行流水 1513IT6011856330 已有分摊，已跳过以避免重复登记",
    }],
  };

  it("renders the receipt, allocation rows, skipped serials and confirmation buttons", () => {
    const card = JSON.stringify(buildCrmReceiptAllocationConfirmationCard(plan, "action-token"));
    expect(card).toContain("CRM 回款分摊待确认");
    expect(card).toContain("Hengshan");
    expect(card).toContain("1513IT6011964697");
    expect(card).toContain("11,146.90");
    expect(card).toContain("已有分摊");
    expect(card).toContain("confirm_crm_receipt_allocation");
    expect(card).toContain("cancel_bot_action");
  });

  it("explains why no bill rows are modified when only manual work remains", () => {
    const message = formatCrmReceiptAllocationPreparationSummary({
      summary: {
        runId: "run-1",
        status: "success",
        triggerType: "manual",
        businessLineId: 2,
        months: ["2026-10"],
        dryRun: false,
        invoiceFetched: 0,
        invoiceCreated: 0,
        invoiceUpdated: 0,
        invoiceVoided: 0,
        receiptFetched: 2,
        receiptCreated: 1,
        receiptUpdated: 1,
        backfilled: 0,
        mismatch: 0,
        unmatched: 0,
        attachmentDownloaded: 0,
        attachmentFailed: 0,
        attachmentLinked: 0,
        allocationSuggested: 0,
        receiptSuggested: 0,
        errors: [],
        startedAt: "2026-12-21T18:00:00.000Z",
        finishedAt: "2026-12-21T18:00:01.000Z",
      },
      plan: {
        ...plan,
        items: [],
        skipped: [{
          crmReceiptId: 2943,
          customerName: "Hengshan",
          bankSerialNo: "1513IT6011964697",
          amount: 11146.9,
          reason: "manual_required",
          detail: "系统未形成可靠的分摊建议",
        }],
      },
      matchedCount: 2,
    }, "http://127.0.0.1:5174");
    expect(message).toContain("未修改任何账单实收");
    expect(message).toContain("系统未形成可靠的分摊建议");
    expect(message).toContain("/cloud/reconciliation");
  });
});
