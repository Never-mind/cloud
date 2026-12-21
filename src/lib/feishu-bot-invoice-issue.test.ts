import { describe, expect, it } from "vitest";
import {
  LOCAL_INVOICE_ACTION_TYPE,
  applyLocalInvoiceOverrides,
  buildApprovalInvoiceStatusCard,
  buildApprovalInvoiceSubmittedCard,
  buildLocalInvoiceConfirmationCard,
  buildLocalInvoiceResultCard,
  parseLocalInvoiceIssueIntent,
  type LocalInvoiceIssuePlan,
} from "./feishu-bot-invoice-issue";
import type { InvoiceDraftInput } from "./invoice-service";

function baseDraft(): InvoiceDraftInput {
  return {
    source: "generated",
    sourceType: "settlement_invoice",
    sourceId: "income-source",
    period: "202612",
    customerId: "customer-1",
    undertakingUnitId: "unit-1",
    customerName: "Hengshan Mexico S.A. de C.V.",
    sellerName: "LUZ NEWMEDIA, S.A. DE C.V.",
    invoiceDate: "2026-12-14",
    dueDate: "2027-01-13",
    paymentTermDays: 30,
    currency: "USD",
    exchangeRate: "1",
    amountExcludingTax: "100.00",
    taxRate: "16",
    taxAmount: "16.00",
    amountIncludingTax: "116.00",
    lines: [{ periodLabel: "2026-12", description: "测试项目 2026-12", amount: "116.00" }],
  };
}

describe("feishu bot local invoice intent", () => {
  it("parses a project name, gross amount and currency from natural language", () => {
    expect(parseLocalInvoiceIssueIntent(
      "给极兔网络巡检本地开一张发票，金额101 CNY",
    )).toMatchObject({
      mode: "local",
      projectNo: "",
      projectQuery: "极兔网络巡检",
      amount: 101,
      amountKind: "gross",
      currency: "CNY",
    });
    expect(parseLocalInvoiceIssueIntent("极兔巡检开票101")).toMatchObject({
      mode: "local",
      projectQuery: "极兔巡检",
      amount: 101,
      amountKind: "gross",
    });
  });

  it("parses project number, net amount, tax rate and dates", () => {
    expect(parseLocalInvoiceIssueIntent(
      "给PJ-20261110-0001开票，未税金额100人民币，税率13%，开票日期2026-12-14，约定收款日2027-01-20",
    )).toMatchObject({
      mode: "local",
      projectNo: "PJ-20261110-0001",
      amount: 100,
      amountKind: "net",
      currency: "CNY",
      taxRate: 13,
      invoiceDate: "2026-12-14",
      dueDate: "2027-01-20",
    });
  });

  it("keeps approval invoicing separate from local invoicing", () => {
    expect(parseLocalInvoiceIssueIntent("给极兔巡检走飞书审批开票，金额101 USD")).toMatchObject({
      mode: "approval",
      amount: 101,
      currency: "USD",
    });
  });

  it("does not treat invoice queries or cost-invoice uploads as local issuance", () => {
    expect(parseLocalInvoiceIssueIntent("查看开票记录")).toBeNull();
    expect(parseLocalInvoiceIssueIntent("如何开发票")).toBeNull();
    expect(parseLocalInvoiceIssueIntent("录入成本发票 PJ-20261201-0001")).toBeNull();
  });
});

describe("feishu bot local invoice overrides", () => {
  it("derives net and tax when the user supplies a gross amount", () => {
    const draft = applyLocalInvoiceOverrides(
      baseDraft(),
      { amount: 101, amountKind: "gross", currency: "CNY" },
      { exchangeRateUsd: 6.6592, exchangeRateMxn: 0.06 },
    );
    expect(draft).toMatchObject({
      currency: "CNY",
      exchangeRate: "6.6592",
      amountExcludingTax: "87.07",
      taxRate: "16",
      taxAmount: "13.93",
      amountIncludingTax: "101.00",
    });
    expect(draft.lines?.[0]?.amount).toBe("101.00");
  });

  it("keeps the gross amount when only the tax rate changes", () => {
    const draft = applyLocalInvoiceOverrides(baseDraft(), { taxRate: 10 });
    expect(draft).toMatchObject({
      amountExcludingTax: "105.45",
      taxRate: "10",
      taxAmount: "10.55",
      amountIncludingTax: "116.00",
    });
  });

  it("rejects a due date before the invoice date", () => {
    expect(() => applyLocalInvoiceOverrides(baseDraft(), {
      invoiceDate: "2026-12-14",
      dueDate: "2026-12-13",
    })).toThrow("约定收款日不能早于开票日期");
  });
});

describe("feishu bot local invoice cards", () => {
  const plan: LocalInvoiceIssuePlan = {
    version: 1,
    actionType: LOCAL_INVOICE_ACTION_TYPE,
    mode: "local",
    project: { id: "project-1", projectNo: "PJ-1", projectName: "极兔网络巡检" },
    plannedSourceId: "income-source",
    baseFingerprint: "{}",
    baseDraft: baseDraft(),
    overrides: {},
    preview: {
      projectId: "project-1",
      projectNo: "PJ-1",
      projectName: "极兔网络巡检",
      customerName: "Hengshan Mexico S.A. de C.V.",
      sellerName: "LUZ NEWMEDIA, S.A. DE C.V.",
      invoiceDate: "2026-12-14",
      dueDate: "2027-01-13",
      currency: "USD",
      exchangeRate: "1",
      amountExcludingTax: "100.00",
      taxRate: "16",
      taxAmount: "16.00",
      amountIncludingTax: "116.00",
      lines: [{ periodLabel: "2026-12", description: "极兔网络巡检 2026-12", amount: "116.00" }],
      comment: "技术服务费",
      warnings: [],
    },
  };

  it("renders a confirmation card with the invoice summary and local-issue actions", () => {
    const card = buildLocalInvoiceConfirmationCard(plan, "token-1");
    const text = JSON.stringify(card);
    expect(text).toContain("本地开票待确认");
    expect(text).toContain("Hengshan Mexico S.A. de C.V.");
    expect(text).toContain("116.00");
    expect(text).toContain("confirm_local_invoice");
    expect(text).toContain("cancel_bot_action");
  });

  it("renders a resend action for both sent and send-failed results", () => {
    const sentCard = buildLocalInvoiceResultCard({
      token: "token-1",
      invoice: { invoiceNo: "WZ-202612-0001", currency: "USD", amountIncludingTax: "116" },
      fileName: "WZ-202612-0001.pdf",
      sent: true,
    });
    const failedCard = buildLocalInvoiceResultCard({
      token: "token-1",
      invoice: { invoiceNo: "WZ-202612-0001", currency: "USD", amountIncludingTax: "116" },
      fileName: "WZ-202612-0001.pdf",
      sent: false,
      error: "网络超时",
    });
    expect(JSON.stringify(sentCard)).toContain("resend_invoice_file");
    expect(JSON.stringify(sentCard)).toContain("发票已开具并发送");
    expect(JSON.stringify(failedCard)).toContain("发送失败");
    expect(JSON.stringify(failedCard)).toContain("网络超时");
  });

  it("renders an approval confirmation card instead of direct local issuance", () => {
    const card = JSON.stringify(buildLocalInvoiceConfirmationCard({
      ...plan,
      mode: "approval",
      approval: {
        branch: "mx",
        companyText: "LUZ NEWMEDIA, S.A. DE C.V.",
        warnings: [],
        blockers: [],
      },
    }, "token-approval"));
    expect(card).toContain("飞书审批开票待确认");
    expect(card).toContain("确认发起审批");
    expect(card).toContain("确认后将以你的飞书身份发起审批");
  });

  it("renders refresh and resend actions for approval result cards", () => {
    const submitted = JSON.stringify(buildApprovalInvoiceSubmittedCard({
      token: "token-approval",
      instanceCode: "INST-1",
      approvalId: "approval-1",
    }));
    expect(submitted).toContain("sync_approval_status");
    expect(submitted).toContain("INST-1");

    const completed = JSON.stringify(buildApprovalInvoiceStatusCard({
      token: "token-approval",
      instanceCode: "INST-1",
      serialNumber: "SP-1",
      status: "completed",
      invoice: { invoiceNo: "WZ-202612-0001", currency: "USD", amountIncludingTax: "116" },
      fileName: "WZ-202612-0001.pdf",
      sent: true,
    }));
    expect(completed).toContain("审批通过，发票已回传");
    expect(completed).toContain("resend_invoice_file");
  });
});
