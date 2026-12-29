import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  queryRows: vi.fn(),
  getReceiptAllocationPlan: vi.fn(),
  allocateReceiptToRows: vi.fn(),
  syncCrmInvoices: vi.fn(),
  recordOperationLog: vi.fn(),
}));

vi.mock("./db", () => ({
  queryRows: mocks.queryRows,
}));

vi.mock("./crm-invoice-sync-service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./crm-invoice-sync-service")>();
  return {
    ...actual,
    syncCrmInvoices: mocks.syncCrmInvoices,
    getReceiptAllocationPlan: mocks.getReceiptAllocationPlan,
    allocateReceiptToRows: mocks.allocateReceiptToRows,
  };
});

vi.mock("./operation-log", () => ({
  recordOperationLog: mocks.recordOperationLog,
}));

import {
  executeCrmReceiptAllocationPlan,
  resolveCrmReceiptAllocationPreview,
  type CrmReceiptAllocationPlan,
} from "./feishu-bot-crm-receipt";

const receiptRow = {
  id: "receipt-record",
  crmReceiptId: 2943,
  customerId: "customer-1",
  customerName: "Hengshan",
  arrivalMonth: "2026-10",
  currency: "USD",
  receiptAmount: "11146.9000",
  bankSerialNo: "1513IT6011964697",
  allocationCount: 0,
};

const liveRows = [
  {
    id: "row-1",
    period: "202609",
    account: "account-1",
    customerId: "customer-1",
    invoiceNo: "INV-1",
    invoiceTotalAmount: "3266.5900",
    customerReceivableTotalAmount: "3266.5926",
    customerReceivable: "3024.6228",
    collected: 1,
    collectionCurrency: "USD",
    collectionTotalAmount: "3266.5900",
    bankSerialNo: "1513IT6011964697",
  },
  {
    id: "row-2",
    period: "202609",
    account: "account-2",
    customerId: "customer-1",
    invoiceNo: "INV-2",
    invoiceTotalAmount: "7880.3100",
    customerReceivableTotalAmount: "7880.3097",
    customerReceivable: "7296.5831",
    collected: 1,
    collectionCurrency: "USD",
    collectionTotalAmount: "7880.3100",
    bankSerialNo: "1513IT6011964697",
  },
];

const currentPlan = {
  receipt: receiptRow,
  allocations: [],
  candidates: [],
  linkedInvoices: [],
  suggestionRowIds: [],
};

const plan: CrmReceiptAllocationPlan = {
  version: 1,
  actionType: "crm_receipt_allocation",
  months: ["2026-10"],
  customerQuery: "Hengshan",
  syncRunId: "run-1",
  generatedAt: "2026-12-21T18:00:00.000Z",
  items: [{
    crmReceiptId: 2943,
    receiptRecordId: "receipt-record",
    customerId: "customer-1",
    customerName: "Hengshan",
    arrivalMonth: "2026-10",
    currency: "USD",
    receiptAmount: 11146.9,
    bankSerialNo: "1513IT6011964697",
    basis: "existing_serial_match",
    note: "账单行已存在相同银行流水且实收金额合计与 CRM 回款一致",
    allocations: [
      {
        rowId: "row-1",
        period: "202609",
        account: "account-1",
        invoiceNo: "INV-1",
        amount: 3266.59,
        ratio: 0.293049,
        rowReceivableAmount: 3266.59,
        rowInvoiceAmount: 3266.59,
      },
      {
        rowId: "row-2",
        period: "202609",
        account: "account-2",
        invoiceNo: "INV-2",
        amount: 7880.31,
        ratio: 0.706951,
        rowReceivableAmount: 7880.31,
        rowInvoiceAmount: 7880.31,
      },
    ],
  }],
  skipped: [],
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.queryRows.mockResolvedValue(liveRows);
  mocks.getReceiptAllocationPlan.mockResolvedValue(currentPlan);
  mocks.allocateReceiptToRows.mockResolvedValue({
    ok: true,
    crmReceiptId: 2943,
    allocations: plan.items[0].allocations,
    skipped: [],
  });
  mocks.recordOperationLog.mockResolvedValue(undefined);
});

describe("crm receipt existing serial allocation", () => {
  it("recognizes bill rows that already carry the same bank serial and amount total", async () => {
    const preview = await resolveCrmReceiptAllocationPreview(currentPlan);
    expect(preview).toMatchObject({
      ok: true,
      basis: "existing_serial_match",
      allocations: [
        expect.objectContaining({ rowId: "row-1", amount: 3266.59 }),
        expect.objectContaining({ rowId: "row-2", amount: 7880.31 }),
      ],
    });
  });

  it("confirms explicit allocation without overwriting the existing amounts", async () => {
    const result = await executeCrmReceiptAllocationPlan({
      plan,
      actor: { userId: "user-1", email: "neo@example.com", displayName: "Neo" },
      actionId: "action-1",
    });
    expect(result).toMatchObject({
      ok: true,
      items: [{
        crmReceiptId: 2943,
        ok: true,
        alreadyApplied: false,
        allocations: [
          { rowId: "row-1", amount: 3266.59 },
          { rowId: "row-2", amount: 7880.31 },
        ],
      }],
    });
    expect(mocks.allocateReceiptToRows).toHaveBeenCalledWith({
      crmReceiptId: 2943,
      allocations: [
        { rowId: "row-1", amount: 3266.59 },
        { rowId: "row-2", amount: 7880.31 },
      ],
      actor: { userId: "user-1", email: "neo@example.com", displayName: "Neo" },
    });
    expect(mocks.recordOperationLog).toHaveBeenCalledTimes(2);
  });

  it("stops before writing if the bank serial changed after the preview", async () => {
    mocks.queryRows.mockResolvedValue([
      { ...liveRows[0], bankSerialNo: "CHANGED-SERIAL" },
      liveRows[1],
    ]);
    const result = await executeCrmReceiptAllocationPlan({
      plan,
      actor: { userId: "user-1", email: "neo@example.com", displayName: "Neo" },
      actionId: "action-1",
    });
    expect(result.ok).toBe(false);
    expect(result.errors.join("")).toContain("银行流水已变化");
    expect(mocks.allocateReceiptToRows).not.toHaveBeenCalled();
  });
});
