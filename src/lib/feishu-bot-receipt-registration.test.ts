import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  queryRows: vi.fn(),
  execute: vi.fn(),
  updateServiceFeeRepayment: vi.fn(),
  updateCloudRow: vi.fn(),
  updateSettlementInvoice: vi.fn(),
  recordOperationLog: vi.fn(),
}));

vi.mock("./db", () => ({ queryRows: mocks.queryRows, execute: mocks.execute }));
vi.mock("./service-fee-service", () => ({ updateServiceFeeRepayment: mocks.updateServiceFeeRepayment }));
vi.mock("./cloud-service", () => ({ updateCloudRow: mocks.updateCloudRow }));
vi.mock("./settlement-project-service", () => ({ updateSettlementInvoice: mocks.updateSettlementInvoice }));
vi.mock("./operation-log", () => ({ recordOperationLog: mocks.recordOperationLog }));

import {
  buildReceiptIntentFromImageFacts,
  buildReceiptRegistrationConfirmationCard,
  executeReceiptRegistrationPlan,
  formatReceiptRegistrationResult,
  mergeReceiptImageFacts,
  parseReceiptRegistrationIntent,
  resolveReceiptRegistrationPlan,
} from "./feishu-bot-receipt-registration";

const powerRow = {
  snapshotNo: "FWF-CL-USD202609",
  countryCode: "CL",
  period: "202609",
  serviceFeeTotal: "24716.9000",
  serviceFeeCurrency: "USD",
  repaymentStatus: "未回款",
  repaymentCurrency: "CLP",
  repaymentAmount: null,
  repaymentAmountExcludingTax: null,
  repaymentVatRate: "0.190000",
  repaymentDate: null,
  receivingUnitId: "unit-1",
  payerCustomerId: "customer-1",
  bankSerialNo: null,
  invoiceNo: "共 3 张发票",
  invoiceCurrency: "CLP",
  invoiceAmountExcludingTax: "20216880.0000",
  invoiceAmountIncludingTax: "24058087.0000",
  invoiceVatRate: "0.190000",
  invoiceReceivingUnitId: "unit-1",
  invoicePayerCustomerId: "customer-1",
  customerName: "Sparkoo",
};

beforeEach(() => {
  mocks.queryRows.mockReset();
  mocks.execute.mockReset();
  mocks.updateServiceFeeRepayment.mockReset();
  mocks.updateCloudRow.mockReset();
  mocks.updateSettlementInvoice.mockReset();
  mocks.recordOperationLog.mockReset();
});

describe("receipt registration parsing", () => {
  it("extracts a power snapshot number from a Markdown link and uses invoice amount", () => {
    const message = "帮我把这一条算力对账单[FWF-CL-USD202609](http://127.0.0.1:5174/finance/service-fee-snapshot-items?snapshotNo=FWF-CL-USD202609)改为已回款，回款金额按发票金额开";
    expect(parseReceiptRegistrationIntent(message, { today: "2026-12-30" })).toMatchObject({
      module: "power",
      snapshotNo: "FWF-CL-USD202609",
      amountMode: "invoice",
      receiptDate: "2026-12-30",
    });
  });

  it("supports explicit amount, currency, date, and receipt number", () => {
    expect(parseReceiptRegistrationIntent(
      "算力对账单 FWF-CL-USD202609 改为已回款，回款金额 1234.56 USD，回款日期 2026-12-28，回款编号 FBSN-CL-202609",
      { today: "2026-12-30" },
    )).toMatchObject({
      module: "power",
      snapshotNo: "FWF-CL-USD202609",
      amountMode: "explicit",
      amount: 1234.56,
      currency: "USD",
      receiptDate: "2026-12-28",
      bankSerialNo: "FBSN-CL-202609",
    });
  });

  it("merges image facts into a follow-up text command", () => {
    const intent = parseReceiptRegistrationIntent("算力 FWF-CL-USD202609 已回款", {
      today: "2026-12-30",
      imageFacts: {
        amount: 24058087,
        currency: "CLP",
        receiptDate: "2026-12-29",
        bankSerialNo: "FBSN-CL-202609",
      },
    });
    expect(intent).toMatchObject({
      amount: 24058087,
      currency: "CLP",
      receiptDate: "2026-12-29",
      bankSerialNo: "FBSN-CL-202609",
    });
    expect(mergeReceiptImageFacts(intent, { amount: 1 })).toMatchObject({ amount: 24058087 });
  });

  it("builds an explicit intent directly when an image contains all target fields", () => {
    expect(buildReceiptIntentFromImageFacts({
      module: "power",
      snapshotNo: "FWF-CL-USD202609",
      amount: 24058087,
      currency: "CLP",
      receiptDate: "2026-12-29",
      bankSerialNo: "FBSN-CL-202609",
    }, { today: "2026-12-30" })).toMatchObject({
      snapshotNo: "FWF-CL-USD202609",
      amountMode: "explicit",
      amount: 24058087,
      receiptDate: "2026-12-29",
    });
  });
});

describe("receipt registration plan and execution", () => {
  it("prepares a power receipt plan from the invoice total and renders a confirmation card", async () => {
    mocks.queryRows.mockImplementation(async (sql: string) => {
      if (sql.includes("FROM merge_power_servicefeesnapshots s")) return [powerRow];
      if (sql.includes("FROM merge_common_undertaking_units")) return [{ name: "Luz Technology SPA" }];
      if (sql.includes("FROM merge_common_customers")) return [{ name: "Sparkoo Technologies Chile SpA" }];
      return [];
    });
    const intent = parseReceiptRegistrationIntent(
      "把算力对账单 FWF-CL-USD202609 改为已回款，回款编号 FBSN-CL-202609，按发票金额",
      { today: "2026-12-30" },
    )!;
    const plan = await resolveReceiptRegistrationPlan(intent);
    expect(plan.operations).toHaveLength(1);
    expect(plan.operations[0]).toMatchObject({
      entityId: "FWF-CL-USD202609",
      currency: "CLP",
      amountTotal: 24058087,
      amountNet: 20216880,
      receiptDate: "2026-12-30",
      bankSerialNo: "FBSN-CL-202609",
    });
    expect(plan.operations[0].patch).toMatchObject({
      repaymentStatus: "已回款",
      repaymentAmount: 24058087,
      repaymentAmountExcludingTax: 20216880,
      repaymentDate: "2026-12-30",
      bankSerialNo: "FBSN-CL-202609",
    });
    const card = JSON.stringify(buildReceiptRegistrationConfirmationCard(plan, "token-1"));
    expect(card).toContain("算力服务费对账单回款待确认");
    expect(card).toContain("CLP 24,058,087.00");
    expect(card).toContain("FBSN-CL-202609");
  });

  it("executes the plan and writes an audit log", async () => {
    mocks.queryRows.mockImplementation(async (sql: string) => {
      if (sql.includes("FROM merge_power_servicefeesnapshots s")) return [powerRow];
      if (sql.includes("FROM merge_common_undertaking_units")) return [{ name: "Luz Technology SPA" }];
      if (sql.includes("FROM merge_common_customers")) return [{ name: "Sparkoo Technologies Chile SpA" }];
      return [];
    });
    const intent = parseReceiptRegistrationIntent(
      "把算力对账单 FWF-CL-USD202609 改为已回款，按发票金额",
      { today: "2026-12-30" },
    )!;
    const plan = await resolveReceiptRegistrationPlan(intent);
    mocks.updateServiceFeeRepayment.mockResolvedValue({ snapshotNo: "FWF-CL-USD202609", repaymentStatus: "已回款" });
    const result = await executeReceiptRegistrationPlan(
      plan,
      { userId: "u1", displayName: "Neo", email: "neo@example.com" },
      "action-1",
    );
    expect(mocks.updateServiceFeeRepayment).toHaveBeenCalledWith(
      "FWF-CL-USD202609",
      expect.objectContaining({ repaymentStatus: "已回款", repaymentAmount: 24058087 }),
    );
    expect(mocks.recordOperationLog).toHaveBeenCalledTimes(1);
    expect(formatReceiptRegistrationResult(result)).toContain("CLP 24,058,087.00");
  });
});
