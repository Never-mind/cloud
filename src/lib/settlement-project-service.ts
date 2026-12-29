import { COST_PAYMENT_PROJECT_LABEL_SQL } from "./cost-payment-project";
import { normalizeBankSerialNo } from "./bank-serial-no";
import { randomUUID } from "node:crypto";
import * as XLSX from "xlsx";
import { execute, queryRows, type Row } from "./db";
import { normalizeDateOnlyValue } from "./date-only";
import { normalizeTemporalFields } from "./display-format";
import type { OperationActor } from "./operation-actor";
import { appendTableInFilter, getTableSort, listSqlFilterOptions } from "./table-query";
import { customerDisplaySql } from "./customer-display";
import { attachEffectiveBusinessOwners, inheritProjectOwnerFromLead } from "./business-owner-service";
import { listCustomerOpportunities } from "./customer-opportunity-link";

const SETTLEMENT_CURRENCIES = ["CNY", "USD", "MXN"] as const;
type SettlementCurrency = (typeof SETTLEMENT_CURRENCIES)[number];
const SETTLEMENT_PRICE_TYPES = ["tax_included", "tax_excluded"] as const;
type SettlementPriceType = (typeof SETTLEMENT_PRICE_TYPES)[number];
const SETTLEMENT_STATUSES = ["purchasing", "procurement_completed", "accepting", "acceptance_completed", "closed"] as const;
type SettlementProjectStatus = (typeof SETTLEMENT_STATUSES)[number];
type SettlementExpenseType = "first_mile_freight" | "customs_fee" | "labor_fee" | "equipment_service_fee" | "other";
type SettlementInvoiceType = "income" | "cost";

type SettlementProject = {
  id: string;
  projectNo: string;
  quotationId: string;
  quotationNo: string;
  opportunityId: string | null;
  opportunityName: string | null;
  leadOwnerName?: string | null;
  businessOwnerOpenId?: string;
  businessOwnerName?: string;
  businessOwnerSource?: string;
  businessOwners?: Array<{ ownerOpenId: string; ownerName: string; source: string; isPrimary: boolean }>;
  projectName: string | null;
  customerId: string | null;
  customerName: string | null;
  contractingUnitId: string | null;
  contractingUnitName: string | null;
  remark: string | null;
  exchangeRateUsd: number;
  exchangeRateMxn: number;
  quotedPurchaseCostUsd: number;
  purchasedCostUsd: number;
  quotedSalesRevenueUsd: number;
  receivedRevenueTaxIncludedUsd: number;
  receivedRevenueUsd: number;
  grossProfitUsd: number;
  status: SettlementProjectStatus;
  procurementCompletedAt: string | null;
  acceptanceStartedAt: string | null;
  closedAt: string | null;
  createdByUserId: string | null;
  createdByName: string | null;
  updatedByUserId: string | null;
  updatedByName: string | null;
  confirmedByUserId: string | null;
  confirmedByName: string | null;
  confirmedAt: string | null;
  createdAt: string;
  updatedAt: string;
};

type SettlementItem = {
  id: string;
  projectId: string;
  /** 报价明细ID；客户变更追加的行为空 */
  quotationItemId: string | null;
  /** quotation 报价单 / customer_change 客户变更 */
  source: string;
  productId: string | null;
  productCode: string;
  productName: string;
  brand: string | null;
  plannedQty: number;
  purchaseQty: number;
  purchaseUnitPrice: number;
  currency: SettlementCurrency;
  priceType: SettlementPriceType;
  taxRate: number;
  quotedWarehouseCostUsd: number;
  quotedSalesRevenueUsd: number;
  purchasedCostUsd: number;
  invoiceNo: string | null;
  ordered: boolean;
  orderedAt: string | null;
  /** 客户取消时间：取消行不计入结算收入/成本，但已发生的采购成本仍留在实际成本里 */
  cancelledAt: string | null;
  cancelReason: string | null;
  /** 追加变更行时的依据 */
  changeNote: string | null;
  createdAt: string;
  updatedAt: string;
};

type SettlementExpense = {
  id: string;
  projectId: string;
  type: SettlementExpenseType;
  description: string | null;
  amount: number;
  currency: SettlementCurrency;
  priceType: SettlementPriceType;
  taxRate: number;
  costUsd: number;
  invoiceNo: string | null;
  createdAt: string;
  updatedAt: string;
};

type SettlementSale = {
  id: string;
  projectId: string;
  /** 由收入发票自动生成的销售收入，记录来源发票，保证确认动作幂等。 */
  sourceInvoiceId?: string | null;
  description: string | null;
  amount: number;
  currency: SettlementCurrency;
  priceType: SettlementPriceType;
  taxRate: number;
  receivedRevenueTaxIncludedUsd: number;
  receivedRevenueUsd: number;
  invoiceNo: string | null;
  receivedAt: string | null;
  bankSerialNo?: string | null;
  createdAt: string;
  updatedAt: string;
};

type SettlementInvoice = {
  id: string;
  projectId: string;
  type: SettlementInvoiceType;
  accountPeriod: string | null;
  accountingDate: string | null;
  companyEntity: string | null;
  invoiceEntity: string | null;
  companyEntityId: string | null;
  invoiceEntityId: string | null;
  invoiceEntityType: "supplier" | "customer" | null;
  invoiceDate: string | null;
  invoiceNo: string | null;
  /** 发票税务唯一标识（CFDI UUID），只用于查重，列表不展示 */
  taxUuid: string | null;
  invoiceTotal: number;
  invoiceTaxExcludedTotal: number;
  taxRate: number;
  invoiceTaxAmount: number;
  currency: SettlementCurrency;
  exchangeRate: number;
  usdAmount: number;
  receivableDate: string | null;
  actualReceiptDate: string | null;
  bankSerialNo?: string | null;
  isPaid: boolean;
  isInvoiced: boolean;
  paymentApprovalStatus: string | null;
  paymentApprovalNo: string | null;
  paymentApprovalCostProject?: string | null;
  paymentConfirmedAt: string | null;
  attachments?: SettlementAttachment[];
  createdAt: string;
  updatedAt: string;
};

type SettlementAttachment = {
  id: string;
  projectId: string;
  invoiceId: string | null;
  fileName: string;
  fileType: string | null;
  fileSize: number;
  dataUrl?: string;
  description: string | null;
  uploadedByUserId: string | null;
  uploadedByName: string | null;
  uploadedAt: string;
  createdAt: string;
  updatedAt: string;
};

/**
 * 报价原值 / 客户变更 / 结算合计的拆分：
 *   - 报价原值：报价单带来的行（含被客户取消的行，那是报价当时的原值）；
 *   - 客户变更：追加的行（正）减掉被取消的报价行（负），是净变更；
 *   - 结算合计 = 报价原值 + 客户变更 = 当前有效的行。
 */
export type SettlementChangeSummary = {
  quoteRevenueUsd: number;
  quoteCostUsd: number;
  changeRevenueUsd: number;
  changeCostUsd: number;
  settledRevenueUsd: number;
  settledCostUsd: number;
  /** 追加的客户变更行数（已取消的不算） */
  changeItemCount: number;
  /** 被客户取消的行数 */
  cancelledItemCount: number;
  /** 取消行的报价收入合计（用来展示「取消 −X」） */
  cancelledRevenueUsd: number;
  /** 取消行已经发生的采购成本（已采购才有） */
  cancelledCostUsd: number;
};

export type SettlementDetail = {
  project: SettlementProject;
  items: SettlementItem[];
  summary: SettlementChangeSummary;
  unpurchasedItems: SettlementItem[];
  purchasedItems: SettlementItem[];
  expenses: SettlementExpense[];
  sales: SettlementSale[];
  invoices: SettlementInvoice[];
  attachments: SettlementAttachment[];
};

type SettlementPage<T> = {
  items: T[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
};

type SettlementInput = {
  amount?: unknown;
  purchaseUnitPrice?: unknown;
  currency?: unknown;
  priceType?: unknown;
  taxRate?: unknown;
};

type ProjectQuotation = {
  id: string;
  quotationNo: string;
  projectName: string | null;
  customerId: string | null;
  customerName: string | null;
  contractingUnitId: string | null;
  contractingUnitName: string | null;
  sourcePoId: string | null;
  opportunityId: string | null;
  remark: string | null;
  currency: string | null;
  exchangeRateUsd: number | null;
  exchangeRateMxn: number | null;
  status: string | null;
};

type ProjectQuotationItem = {
  id: string;
  productCode: string;
  productName: string;
  productMasterId: string | null;
  productModelId: string | null;
  productSpecId: string | null;
  quantity: number | null;
  unitPrice: number | null;
  amount: number | null;
  currency: string | null;
  brand: string | null;
  purchaseCurrency: string | null;
  purchaseUnitPrice: number | null;
  ddpTotalUsd: number | null;
  revenueUsd: number | null;
};

function text(value: unknown) {
  return value === null || value === undefined ? "" : String(value).trim();
}

function numeric(value: unknown, fallback = 0) {
  const parsed = Number(String(value ?? "").replace(/,/g, ""));
  return Number.isFinite(parsed) ? parsed : fallback;
}

function round(value: number) {
  return Math.round(value * 10_000) / 10_000;
}

function validCurrency(value: unknown): value is SettlementCurrency {
  return SETTLEMENT_CURRENCIES.includes(String(value) as SettlementCurrency);
}

function validPriceType(value: unknown): value is SettlementPriceType {
  return SETTLEMENT_PRICE_TYPES.includes(String(value) as SettlementPriceType);
}

export function normalizeSettlementStatus(value: unknown): SettlementProjectStatus {
  if (value === "open") return "purchasing";
  if (value === "completed") return "closed";
  return SETTLEMENT_STATUSES.includes(String(value) as SettlementProjectStatus)
    ? value as SettlementProjectStatus
    : "purchasing";
}

function settlementStatusLabel(value: unknown) {
  return {
    purchasing: "采购中",
    procurement_completed: "采购完成",
    accepting: "验收中",
    acceptance_completed: "验收完成",
    closed: "已完结",
  }[normalizeSettlementStatus(value)];
}

function pageParams(params: URLSearchParams) {
  const pageSize = Math.min(100, Math.max(1, Math.floor(numeric(params.get("pageSize"), 20))));
  const requestedPage = Math.max(1, Math.floor(numeric(params.get("page"), 1)));
  return { pageSize, requestedPage };
}

function convertToUsd(amount: number, currency: string, project: Pick<SettlementProject, "exchangeRateUsd" | "exchangeRateMxn">) {
  if (currency === "USD") return amount;
  if (currency === "MXN") return project.exchangeRateMxn ? amount * project.exchangeRateMxn : 0;
  return project.exchangeRateUsd ? amount / project.exchangeRateUsd : 0;
}

export function settlementAmounts(input: SettlementInput, project: Pick<SettlementProject, "exchangeRateUsd" | "exchangeRateMxn">) {
  const amount = numeric(input.amount);
  const taxRate = numeric(input.taxRate) / 100;
  const included = String(input.priceType) === "tax_included" ? amount : amount * (1 + taxRate);
  const excluded = String(input.priceType) === "tax_included" ? (1 + taxRate ? amount / (1 + taxRate) : 0) : amount;
  return {
    taxIncludedUsd: round(convertToUsd(included, text(input.currency) || "USD", project)),
    taxExcludedUsd: round(convertToUsd(excluded, text(input.currency) || "USD", project)),
  };
}

async function getProject(projectId: string) {
  const customerDisplay = customerDisplaySql("c", "p.customerName", "p.customerId");
  const rows = await queryRows<SettlementProject>(
    `SELECT p.*, ${customerDisplay} AS customerName,
            COALESCE(NULLIF(u.shortName, ''), NULLIF(u.entityName, ''), NULLIF(u.name, ''), NULLIF(p.contractingUnitName, ''), p.contractingUnitId, '') AS contractingUnitName
       FROM merge_po_settlement_projects p
       LEFT JOIN merge_common_customers c
         ON c.customerId = p.customerId OR c.customerCode = p.customerId
       LEFT JOIN merge_common_undertaking_units u
         ON u.undertakingUnitId = p.contractingUnitId
         OR u.undertakingUnitCode = p.contractingUnitId
         OR u.entityCode = p.contractingUnitId
      WHERE p.id = :id LIMIT 1`,
    { id: projectId },
  );
  const project = rows[0];
  if (!project) throw new Error("项目结算不存在");
  return normalizeProject(project);
}

function normalizeProject(project: SettlementProject): SettlementProject {
  return normalizeTemporalFields({
    ...project,
    status: normalizeSettlementStatus(project.status),
    exchangeRateUsd: numeric(project.exchangeRateUsd, 1),
    exchangeRateMxn: numeric(project.exchangeRateMxn, 1),
    quotedPurchaseCostUsd: numeric(project.quotedPurchaseCostUsd),
    purchasedCostUsd: numeric(project.purchasedCostUsd),
    quotedSalesRevenueUsd: numeric(project.quotedSalesRevenueUsd),
    receivedRevenueTaxIncludedUsd: numeric(project.receivedRevenueTaxIncludedUsd),
    receivedRevenueUsd: numeric(project.receivedRevenueUsd),
    grossProfitUsd: numeric(project.grossProfitUsd),
  }, { datetime: SETTLEMENT_PROJECT_DATE_TIME_FIELDS });
}

const SETTLEMENT_PROJECT_DATE_TIME_FIELDS = [
  "acceptanceCompletedAt", "acceptanceStartedAt", "closedAt", "confirmedAt",
  "createdAt", "procurementCompletedAt", "updatedAt",
];

function normalizeItem(item: SettlementItem): SettlementItem {
  return {
    ...item,
    ordered: Boolean(item.ordered),
    plannedQty: numeric(item.plannedQty),
    purchaseQty: numeric(item.purchaseQty),
    purchaseUnitPrice: numeric(item.purchaseUnitPrice),
    taxRate: numeric(item.taxRate),
    quotedWarehouseCostUsd: numeric(item.quotedWarehouseCostUsd),
    quotedSalesRevenueUsd: numeric(item.quotedSalesRevenueUsd),
    purchasedCostUsd: numeric(item.purchasedCostUsd),
  };
}

function normalizeExpense(expense: SettlementExpense): SettlementExpense {
  return { ...expense, amount: numeric(expense.amount), taxRate: numeric(expense.taxRate), costUsd: numeric(expense.costUsd) };
}

function normalizeSale(sale: SettlementSale): SettlementSale {
  return {
    ...sale,
    amount: numeric(sale.amount),
    taxRate: numeric(sale.taxRate),
    receivedRevenueTaxIncludedUsd: numeric(sale.receivedRevenueTaxIncludedUsd),
    receivedRevenueUsd: numeric(sale.receivedRevenueUsd),
  };
}

function normalizeInvoice(invoice: SettlementInvoice): SettlementInvoice {
  return {
    ...invoice,
    isPaid: Boolean(invoice.isPaid),
    isInvoiced: Boolean(invoice.isInvoiced),
    invoiceTotal: numeric(invoice.invoiceTotal),
    invoiceTaxExcludedTotal: numeric(invoice.invoiceTaxExcludedTotal),
    taxRate: numeric(invoice.taxRate),
    invoiceTaxAmount: numeric(invoice.invoiceTaxAmount),
    exchangeRate: numeric(invoice.exchangeRate, 1),
    usdAmount: numeric(invoice.usdAmount),
  };
}

function normalizeAttachment(attachment: SettlementAttachment): SettlementAttachment {
  return { ...attachment, fileSize: numeric(attachment.fileSize) };
}

function actorFields(actor: OperationActor | null, mode: "create" | "update" | "confirm") {
  if (!actor) return {};
  return mode === "create"
    ? { createdByUserId: actor.userId, createdByName: actor.displayName, updatedByUserId: actor.userId, updatedByName: actor.displayName }
    : mode === "confirm"
      ? { confirmedByUserId: actor.userId, confirmedByName: actor.displayName, confirmedAt: new Date() }
      : { updatedByUserId: actor.userId, updatedByName: actor.displayName };
}

async function updateProjectActor(projectId: string, actor: OperationActor | null) {
  if (!actor) return;
  await execute(
    `UPDATE merge_po_settlement_projects
        SET updatedByUserId = :userId, updatedByName = :userName
      WHERE id = :id`,
    { id: projectId, userId: actor.userId, userName: actor.displayName },
  );
}

export function incomeInvoiceSaleSnapshot(
  invoice: Pick<SettlementInvoice, "id" | "type" | "invoiceEntity" | "invoiceNo" | "invoiceDate" | "accountingDate" | "actualReceiptDate" | "updatedAt" | "invoiceTotal" | "invoiceTaxExcludedTotal" | "taxRate" | "currency" | "exchangeRate" | "bankSerialNo">,
  now = new Date(),
) {
  const exchangeRate = numeric(invoice.exchangeRate, 1) || 1;
  return {
    sourceInvoiceId: invoice.id,
    description: `收入确认：${invoice.invoiceNo || "未填发票号"}${invoice.invoiceEntity ? `（${invoice.invoiceEntity}）` : ""}`,
    amount: round(numeric(invoice.invoiceTotal)),
    currency: validCurrency(invoice.currency) ? invoice.currency : "USD",
    priceType: "tax_included" as const,
    taxRate: round(numeric(invoice.taxRate)),
    receivedRevenueTaxIncludedUsd: round(numeric(invoice.invoiceTotal) / exchangeRate),
    receivedRevenueUsd: round(numeric(invoice.invoiceTaxExcludedTotal) / exchangeRate),
    invoiceNo: invoice.invoiceNo,
    receivedAt: normalizeDateOnlyValue(invoice.actualReceiptDate)
      || normalizeDateOnlyValue(invoice.accountingDate)
      || localDateOnly(now),
    bankSerialNo: normalizeBankSerialNo(invoice.bankSerialNo),
  };
}

export function nextFabricatedBankSerialNo(projectNo: string, existingSerialNos: Array<string | null | undefined>) {
  const prefix = `FBSN-${projectNo}-`;
  const maxSequence = existingSerialNos.reduce((max, value) => {
    const textValue = String(value ?? "").trim();
    if (!textValue.startsWith(prefix)) return max;
    const suffix = textValue.slice(prefix.length);
    return /^\d+$/.test(suffix) ? Math.max(max, Number(suffix)) : max;
  }, 0);
  return `${prefix}${maxSequence + 1}`;
}

/**
 * 收入发票确认（isPaid=true）后同步一条销售收入明细。
 *
 * 老数据里已有手工销售收入与发票金额一致时优先认领该行，不再重复新增；
 * 新数据通过 sourceInvoiceId 一一绑定，重复点击确认或修改发票金额时只更新原行。
 */
export async function syncConfirmedIncomeInvoiceSales(projectId: string) {
  const [projectRows, invoices, existingSales] = await Promise.all([
    queryRows<Pick<SettlementProject, "projectNo">>(
      "SELECT projectNo FROM merge_po_settlement_projects WHERE id = :projectId LIMIT 1",
      { projectId },
    ),
    queryRows<SettlementInvoice>(
      `SELECT * FROM merge_po_settlement_invoices
        WHERE projectId = :projectId AND type = 'income'
        ORDER BY createdAt, id`,
      { projectId },
    ),
    queryRows<SettlementSale>(
      `SELECT * FROM merge_po_settlement_sales
        WHERE projectId = :projectId
        ORDER BY createdAt, id`,
      { projectId },
    ),
  ]);
  const paidInvoices = invoices.filter((invoice) => Boolean(invoice.isPaid) && numeric(invoice.invoiceTotal) > 0);
  const paidInvoiceIds = new Set(paidInvoices.map((invoice) => String(invoice.id)));
  const usedSaleIds = new Set<string>();
  const projectNo = text(projectRows[0]?.projectNo) || projectId;
  const existingBankSerialNos = [...invoices, ...existingSales].map((row) => row.bankSerialNo);
  const linkedSalesByInvoice = new Map(
    existingSales
      .filter((sale) => sale.sourceInvoiceId)
      .map((sale) => [String(sale.sourceInvoiceId), sale] as const),
  );

  for (const invoice of paidInvoices) {
    let bankSerialNo = normalizeBankSerialNo(invoice.bankSerialNo);
    if (!bankSerialNo) {
      bankSerialNo = nextFabricatedBankSerialNo(projectNo, existingBankSerialNos);
      existingBankSerialNos.push(bankSerialNo);
      await execute(
        "UPDATE merge_po_settlement_invoices SET bankSerialNo=:bankSerialNo WHERE id=:id AND projectId=:projectId",
        { id: invoice.id, projectId, bankSerialNo },
      );
      invoice.bankSerialNo = bankSerialNo;
    }
    const snapshot = incomeInvoiceSaleSnapshot(invoice);
    let sale = linkedSalesByInvoice.get(String(invoice.id));
    if (!sale) {
      const candidates = existingSales.filter((candidate) => {
        if (candidate.sourceInvoiceId || usedSaleIds.has(String(candidate.id))) return false;
        if (candidate.currency !== snapshot.currency) return false;
        if (Math.abs(numeric(candidate.receivedRevenueTaxIncludedUsd) - snapshot.receivedRevenueTaxIncludedUsd) > 0.011) return false;
        if (Math.abs(numeric(candidate.taxRate) - snapshot.taxRate) > 0.0001) return false;
        return !invoice.invoiceNo || !candidate.invoiceNo || candidate.invoiceNo === invoice.invoiceNo;
      });
      if (candidates.length > 1) {
        throw new Error(`发票 ${invoice.invoiceNo || invoice.id} 对应到多条金额相同的销售收入，请先核对后重试`);
      }
      sale = candidates[0];
    }

    if (sale) {
      usedSaleIds.add(String(sale.id));
      await execute(
        `UPDATE merge_po_settlement_sales
            SET sourceInvoiceId=:sourceInvoiceId,
                description=COALESCE(NULLIF(description, ''), :description),
                amount=:amount,
                currency=:currency,
                priceType=:priceType,
                taxRate=:taxRate,
                receivedRevenueTaxIncludedUsd=:includedUsd,
                receivedRevenueUsd=:excludedUsd,
                invoiceNo=:invoiceNo,
                receivedAt=:receivedAt,
                bankSerialNo=COALESCE(:bankSerialNo, NULLIF(bankSerialNo, ''))
          WHERE id=:id AND projectId=:projectId`,
        { id: sale.id, projectId, includedUsd: snapshot.receivedRevenueTaxIncludedUsd, excludedUsd: snapshot.receivedRevenueUsd, ...snapshot },
      );
    } else {
      const id = randomUUID();
      usedSaleIds.add(id);
      await execute(
        `INSERT INTO merge_po_settlement_sales
          (id,projectId,sourceInvoiceId,description,amount,currency,priceType,taxRate,
           receivedRevenueTaxIncludedUsd,receivedRevenueUsd,invoiceNo,receivedAt,bankSerialNo)
         VALUES
          (:id,:projectId,:sourceInvoiceId,:description,:amount,:currency,:priceType,:taxRate,
           :includedUsd,:excludedUsd,:invoiceNo,:receivedAt,:bankSerialNo)`,
        { id, projectId, includedUsd: snapshot.receivedRevenueTaxIncludedUsd, excludedUsd: snapshot.receivedRevenueUsd, ...snapshot },
      );
      existingSales.push({ ...(snapshot as unknown as SettlementSale), id, projectId, createdAt: "", updatedAt: "" });
    }
  }

  for (const sale of existingSales) {
    if (sale.sourceInvoiceId && paidInvoiceIds.has(String(sale.sourceInvoiceId))) continue;
    if (sale.sourceInvoiceId) {
      await execute(
        "DELETE FROM merge_po_settlement_sales WHERE id=:id AND projectId=:projectId",
        { id: sale.id, projectId },
      );
    }
  }
  return { confirmedIncomeInvoiceCount: paidInvoices.length };
}

async function recalculateProject(projectId: string, actor: OperationActor | null = null) {
  const project = await getProject(projectId);
  const quotationRows = await queryRows<Pick<ProjectQuotation, "exchangeRateUsd" | "exchangeRateMxn">>(
    "SELECT exchangeRateUsd, exchangeRateMxn FROM merge_po_quotations WHERE id = :quotationId LIMIT 1",
    { quotationId: project.quotationId },
  );
  const quotation = quotationRows[0];
  const quotationItems = await queryRows<Pick<ProjectQuotationItem, "id" | "ddpTotalUsd" | "revenueUsd">>(
    "SELECT id, ddpTotalUsd, revenueUsd FROM merge_po_quotation_items WHERE quotationId = :quotationId",
    { quotationId: project.quotationId },
  );
  const quotationItemsById = new Map(quotationItems.map((item) => [String(item.id), item]));
  const exchangeRateUsd = quotation ? numeric(quotation.exchangeRateUsd, project.exchangeRateUsd) : project.exchangeRateUsd;
  const exchangeRateMxn = quotation ? numeric(quotation.exchangeRateMxn, project.exchangeRateMxn) : project.exchangeRateMxn;
  if (exchangeRateUsd !== project.exchangeRateUsd || exchangeRateMxn !== project.exchangeRateMxn) {
    await execute(
      "UPDATE merge_po_settlement_projects SET exchangeRateUsd=:exchangeRateUsd, exchangeRateMxn=:exchangeRateMxn WHERE id=:id",
      { id: projectId, exchangeRateUsd, exchangeRateMxn },
    );
    project.exchangeRateUsd = exchangeRateUsd;
    project.exchangeRateMxn = exchangeRateMxn;
  }
  const items = (await queryRows<SettlementItem>("SELECT * FROM merge_po_settlement_items WHERE projectId = :projectId ORDER BY lineNo, createdAt, id", { projectId })).map(normalizeItem);
  const expenses = (await queryRows<SettlementExpense>("SELECT * FROM merge_po_settlement_expenses WHERE projectId = :projectId ORDER BY createdAt, id", { projectId })).map(normalizeExpense);
  await syncConfirmedIncomeInvoiceSales(projectId);
  const sales = (await queryRows<SettlementSale>("SELECT * FROM merge_po_settlement_sales WHERE projectId = :projectId ORDER BY receivedAt, createdAt, id", { projectId })).map(normalizeSale);

  for (const item of items) {
    const quotationItem = quotationItemsById.get(String(item.quotationItemId));
    if (quotationItem) {
      const quotedWarehouseCostUsd = quotationItem.ddpTotalUsd === null || quotationItem.ddpTotalUsd === undefined
        ? item.quotedWarehouseCostUsd
        : round(numeric(quotationItem.ddpTotalUsd));
      const quotedSalesRevenueUsd = quotationItem.revenueUsd === null || quotationItem.revenueUsd === undefined
        ? item.quotedSalesRevenueUsd
        : round(numeric(quotationItem.revenueUsd));
      if (item.quotedWarehouseCostUsd !== quotedWarehouseCostUsd || item.quotedSalesRevenueUsd !== quotedSalesRevenueUsd) {
        await execute(
          `UPDATE merge_po_settlement_items
              SET quotedWarehouseCostUsd=:quotedWarehouseCostUsd, quotedSalesRevenueUsd=:quotedSalesRevenueUsd
            WHERE id=:id AND projectId=:projectId`,
          { id: item.id, projectId, quotedWarehouseCostUsd, quotedSalesRevenueUsd },
        );
        item.quotedWarehouseCostUsd = quotedWarehouseCostUsd;
        item.quotedSalesRevenueUsd = quotedSalesRevenueUsd;
      }
    }
    const amounts = settlementAmounts({ amount: item.purchaseQty * item.purchaseUnitPrice, currency: item.currency, priceType: item.priceType, taxRate: item.taxRate }, project);
    if (round(item.purchasedCostUsd) !== amounts.taxExcludedUsd) {
      await execute("UPDATE merge_po_settlement_items SET purchasedCostUsd = :value WHERE id = :id", { id: item.id, value: amounts.taxExcludedUsd });
      item.purchasedCostUsd = amounts.taxExcludedUsd;
    }
  }
  for (const expense of expenses) {
    const costUsd = settlementAmounts(expense, project).taxExcludedUsd;
    if (round(expense.costUsd) !== costUsd) {
      await execute("UPDATE merge_po_settlement_expenses SET costUsd = :value WHERE id = :id", { id: expense.id, value: costUsd });
      expense.costUsd = costUsd;
    }
  }
  for (const sale of sales) {
    /**
     * 发票自动生成的收入以发票汇率锁定 USD 金额；手工销售收入仍按项目汇率重算。
     * 这样发票币种和项目报价币种不同时，也不会在每次打开项目时发生金额漂移。
     */
    const amounts = sale.sourceInvoiceId
      ? { taxIncludedUsd: sale.receivedRevenueTaxIncludedUsd, taxExcludedUsd: sale.receivedRevenueUsd }
      : settlementAmounts(sale, project);
    if (round(sale.receivedRevenueTaxIncludedUsd) !== amounts.taxIncludedUsd || round(sale.receivedRevenueUsd) !== amounts.taxExcludedUsd) {
      await execute(
        `UPDATE merge_po_settlement_sales
            SET receivedRevenueTaxIncludedUsd = :includedUsd, receivedRevenueUsd = :excludedUsd
          WHERE id = :id`,
        { id: sale.id, includedUsd: amounts.taxIncludedUsd, excludedUsd: amounts.taxExcludedUsd },
      );
      sale.receivedRevenueTaxIncludedUsd = amounts.taxIncludedUsd;
      sale.receivedRevenueUsd = amounts.taxExcludedUsd;
    }
  }

  // 客户取消的行不计入结算口径；但已经采购的成本仍然算在实际成本里（钱确实花了）
  const activeItems = items.filter((item) => !item.cancelledAt);
  const quotedPurchaseCostUsd = round(activeItems.reduce((sum, item) => sum + item.quotedWarehouseCostUsd, 0));
  const purchasedCostUsd = round(items.filter((item) => item.ordered).reduce((sum, item) => sum + item.purchasedCostUsd, 0) + expenses.reduce((sum, item) => sum + item.costUsd, 0));
  const quotedSalesRevenueUsd = round(activeItems.reduce((sum, item) => sum + item.quotedSalesRevenueUsd, 0));
  const receivedRevenueTaxIncludedUsd = round(sales.reduce((sum, item) => sum + item.receivedRevenueTaxIncludedUsd, 0));
  const receivedRevenueUsd = round(sales.reduce((sum, item) => sum + item.receivedRevenueUsd, 0));
  // 验收中及之后的状态由状态流转按钮控制，重算时不能覆盖（否则"验收完成"会被打回采购完成）。
  const status = project.status === "accepting" || project.status === "acceptance_completed" || project.status === "closed"
    ? project.status
    : items.length > 0 && items.every((item) => item.ordered) ? "procurement_completed" : "purchasing";
  const statusFields: Row = { status };
  if (status === "procurement_completed" && !project.procurementCompletedAt) statusFields.procurementCompletedAt = new Date();
  await execute(
    `UPDATE merge_po_settlement_projects
        SET quotedPurchaseCostUsd = :quotedPurchaseCostUsd,
            purchasedCostUsd = :purchasedCostUsd,
            quotedSalesRevenueUsd = :quotedSalesRevenueUsd,
            receivedRevenueTaxIncludedUsd = :receivedRevenueTaxIncludedUsd,
            receivedRevenueUsd = :receivedRevenueUsd,
            grossProfitUsd = :grossProfitUsd,
            status = :status
            ${statusFields.procurementCompletedAt ? ", procurementCompletedAt = :procurementCompletedAt" : ""}
            ${actor ? ", updatedByUserId = :updatedByUserId, updatedByName = :updatedByName" : ""}
      WHERE id = :id`,
    {
      id: projectId,
      quotedPurchaseCostUsd,
      purchasedCostUsd,
      quotedSalesRevenueUsd,
      receivedRevenueTaxIncludedUsd,
      receivedRevenueUsd,
      grossProfitUsd: round(receivedRevenueUsd - purchasedCostUsd),
      ...statusFields,
      ...(actor ? { updatedByUserId: actor.userId, updatedByName: actor.displayName } : {}),
    },
  );
  return getProject(projectId);
}

/** 把明细拆成「报价原值 / 客户变更 / 结算合计」三块，指标区和角标都用它。 */
export function buildChangeSummary(items: SettlementItem[]): SettlementChangeSummary {
  const active = items.filter((item) => !item.cancelledAt);
  const quotationItems = items.filter((item) => item.source !== "customer_change");
  const changeItems = items.filter((item) => item.source === "customer_change" && !item.cancelledAt);
  const cancelled = items.filter((item) => item.cancelledAt);
  const sum = (rows: SettlementItem[], pick: (item: SettlementItem) => number) => round(rows.reduce((total, item) => total + pick(item), 0));
  const settledRevenueUsd = sum(active, (item) => item.quotedSalesRevenueUsd);
  const settledCostUsd = sum(active, (item) => item.quotedWarehouseCostUsd);
  const quoteRevenueUsd = sum(quotationItems, (item) => item.quotedSalesRevenueUsd);
  const quoteCostUsd = sum(quotationItems, (item) => item.quotedWarehouseCostUsd);
  return {
    quoteRevenueUsd,
    quoteCostUsd,
    changeRevenueUsd: round(settledRevenueUsd - quoteRevenueUsd),
    changeCostUsd: round(settledCostUsd - quoteCostUsd),
    settledRevenueUsd,
    settledCostUsd,
    changeItemCount: changeItems.length,
    cancelledItemCount: cancelled.length,
    cancelledRevenueUsd: sum(cancelled, (item) => item.quotedSalesRevenueUsd),
    cancelledCostUsd: sum(cancelled, (item) => item.purchasedCostUsd),
  };
}

async function detailRows(projectId: string) {
  const [items, expenses, sales, invoices, attachments] = await Promise.all([
    queryRows<SettlementItem>("SELECT * FROM merge_po_settlement_items WHERE projectId = :projectId ORDER BY createdAt, id", { projectId }),
    queryRows<SettlementExpense>("SELECT * FROM merge_po_settlement_expenses WHERE projectId = :projectId ORDER BY createdAt, id", { projectId }),
    queryRows<SettlementSale>("SELECT * FROM merge_po_settlement_sales WHERE projectId = :projectId ORDER BY receivedAt, createdAt, id", { projectId }),
    queryRows<SettlementInvoice>(
      `SELECT invoice.*,
              paymentApproval.status AS paymentApprovalStatus,
              paymentApproval.serialNumber AS paymentApprovalNo,
              ${COST_PAYMENT_PROJECT_LABEL_SQL} AS paymentApprovalCostProject,
              paymentApproval.paymentConfirmedAt
         FROM merge_po_settlement_invoices invoice
         LEFT JOIN merge_common_feishu_approvals paymentApproval
           ON paymentApproval.id = invoice.paymentApprovalId
        WHERE invoice.projectId = :projectId
        ORDER BY invoice.invoiceDate, invoice.createdAt, invoice.id`,
      { projectId },
    ),
    queryRows<SettlementAttachment>("SELECT id, projectId, invoiceId, fileName, fileType, fileSize, description, uploadedByUserId, uploadedByName, uploadedAt, createdAt, updatedAt FROM merge_po_settlement_attachments WHERE projectId = :projectId ORDER BY uploadedAt DESC, id DESC", { projectId }),
  ]);
  const normalizedAttachments = attachments.map(normalizeAttachment);
  const attachmentsByInvoice = new Map<string, SettlementAttachment[]>();
  for (const attachment of normalizedAttachments) {
    if (!attachment.invoiceId) continue;
    const list = attachmentsByInvoice.get(attachment.invoiceId) ?? [];
    list.push(attachment);
    attachmentsByInvoice.set(attachment.invoiceId, list);
  }
  return {
    items: items.map(normalizeItem),
    expenses: expenses.map(normalizeExpense),
    sales: sales.map(normalizeSale),
    invoices: invoices.map((invoice) => ({ ...normalizeInvoice(invoice), attachments: attachmentsByInvoice.get(invoice.id) ?? [] })),
    attachments: normalizedAttachments,
  };
}

export async function getSettlementProjectDetail(projectId: string): Promise<SettlementDetail> {
  const project = await recalculateProject(projectId);
  const [opportunity] = project.opportunityId
    ? await queryRows<{ ownerName: string | null; name: string | null }>(
      "SELECT ownerName,name FROM merge_common_crm_opportunities WHERE id=:id LIMIT 1",
      { id: project.opportunityId },
    )
    : [];
  const [ownedProject] = await attachEffectiveBusinessOwners(
    "project",
    "settlement_project",
    [{
      ...project,
      opportunityName: opportunity?.name ?? null,
      leadOwnerName: opportunity?.ownerName ?? null,
    }],
    (row) => ({ customerId: text(row.customerId), leadOwnerName: text(row.leadOwnerName) }),
  );
  const rows = await detailRows(projectId);
  // 已取消的行不进「未采购/已采购」两个待办列表（它们只是留档）
  const visibleItems = rows.items.filter((item) => !item.cancelledAt);
  return {
    project: ownedProject,
    ...rows,
    summary: buildChangeSummary(rows.items),
    unpurchasedItems: visibleItems.filter((item) => !item.ordered),
    purchasedItems: visibleItems.filter((item) => item.ordered),
  };
}

export async function updateSettlementProjectOpportunity(
  projectId: string,
  opportunityIdValue: unknown,
  actor: OperationActor | null,
) {
  const projectKey = text(projectId);
  const opportunityId = text(opportunityIdValue);
  const [project] = await queryRows<Row>(
    "SELECT id,customerId,quotationId,opportunityId FROM merge_po_settlement_projects WHERE id=:projectId LIMIT 1",
    { projectId: projectKey },
  );
  if (!project) throw new Error("项目结算不存在");

  let opportunity: Row | undefined;
  if (opportunityId) {
    [opportunity] = await queryRows<Row>(
      "SELECT id,name,customerId,prospectId FROM merge_common_crm_opportunities WHERE id=:id LIMIT 1",
      { id: opportunityId },
    );
    if (!opportunity) throw new Error("所选CRM商机不存在");
    const opportunityCustomerId = text(opportunity.customerId);
    const projectCustomerId = text(project.customerId);
    if (opportunityCustomerId && projectCustomerId && opportunityCustomerId !== projectCustomerId) {
      throw new Error("所选CRM商机不属于该项目客户");
    }
  }

  const nextOpportunityId = opportunityId || null;
  const prospectId = text(opportunity?.prospectId);
  const actorParams = actor ? { userId: actor.userId, userName: actor.displayName } : {};
  await execute(
    `UPDATE merge_po_settlement_projects
        SET opportunityId=:opportunityId, updatedAt=CURRENT_TIMESTAMP${actor ? ", updatedByUserId=:userId, updatedByName=:userName" : ""}
      WHERE id=:projectId`,
    { projectId: projectKey, opportunityId: nextOpportunityId, ...actorParams },
  );

  const quotationId = text(project.quotationId);
  let sourcePoId = "";
  if (quotationId) {
    const [quotation] = await queryRows<Row>(
      "SELECT id,sourcePoId FROM merge_po_quotations WHERE id=:id LIMIT 1",
      { id: quotationId },
    );
    sourcePoId = text(quotation?.sourcePoId);
    await execute(
      `UPDATE merge_po_quotations
          SET opportunityId=:opportunityId,
              prospectId=COALESCE(NULLIF(:prospectId,''), prospectId),
              updatedAt=CURRENT_TIMESTAMP${actor ? ", updatedByUserId=:userId, updatedByName=:userName" : ""}
        WHERE id=:id`,
      { id: quotationId, opportunityId: nextOpportunityId, prospectId, ...actorParams },
    );
  }
  if (sourcePoId) {
    await execute(
      `UPDATE merge_po_customer_pos
          SET opportunityId=:opportunityId,
              prospectId=COALESCE(NULLIF(:prospectId,''), prospectId),
              updatedAt=CURRENT_TIMESTAMP${actor ? ", updatedByUserId=:userId, updatedByName=:userName" : ""}
        WHERE id=:id`,
      { id: sourcePoId, opportunityId: nextOpportunityId, prospectId, ...actorParams },
    );
  }

  return getSettlementProjectDetail(projectKey);
}

const quotedPurchaseCostExpression = "CASE WHEN EXISTS (SELECT 1 FROM merge_po_quotation_items quoteItemExists WHERE quoteItemExists.quotationId = p.quotationId) THEN COALESCE((SELECT SUM(quoteItem.ddpTotalUsd) FROM merge_po_quotation_items quoteItem WHERE quoteItem.quotationId = p.quotationId), 0) ELSE p.quotedPurchaseCostUsd END";
const quotedSalesRevenueExpression = "CASE WHEN EXISTS (SELECT 1 FROM merge_po_quotation_items quoteItemExists WHERE quoteItemExists.quotationId = p.quotationId) THEN COALESCE((SELECT SUM(quoteItem.revenueUsd) FROM merge_po_quotation_items quoteItem WHERE quoteItem.quotationId = p.quotationId), 0) ELSE p.quotedSalesRevenueUsd END";
const projectCustomerDisplay = customerDisplaySql("c", "p.customerName", "p.customerId");
const quotationCustomerDisplay = customerDisplaySql("c", "q.customerId");

const settlementRuleOwnerWhereSql = `ownerDefault.moduleKey='project' AND ownerDefault.enabled=1
  AND ((ownerDefault.scopeType='customer' AND ownerDefault.scopeId=p.customerId)
    OR (ownerDefault.scopeType='module' AND ownerDefault.scopeId='*'))`;
const settlementRuleOwnerOrderSql = `CASE ownerDefault.scopeType
    WHEN 'account' THEN 0 WHEN 'customer' THEN 1 WHEN 'country' THEN 2 ELSE 3 END,
  ownerDefault.updatedAt DESC,ownerDefault.id`;
const settlementLeadEmployeeCountSql = `(SELECT COUNT(*)
  FROM merge_common_feishu_employees leadEmployee
  WHERE leadEmployee.active=1 AND leadEmployee.isResigned=0
    AND LOWER(REPLACE(leadEmployee.name, ' ', '')) = LOWER(REPLACE(TRIM(COALESCE(opportunity.ownerName, '')), ' ', '')))`;
const settlementOwnerNameSql = `COALESCE(
  (SELECT COALESCE(NULLIF(employee.name, ''), assignment.ownerNameSnapshot, assignment.ownerOpenId)
     FROM merge_common_business_owner_assignments assignment
     LEFT JOIN merge_common_feishu_employees employee ON employee.openId=assignment.ownerOpenId
    WHERE assignment.entityType='settlement_project' AND assignment.entityId=p.id
    ORDER BY assignment.isPrimary DESC,assignment.createdAt,assignment.ownerOpenId
    LIMIT 1),
  (SELECT COALESCE(NULLIF(employee.name, ''), ownerDefault.ownerNameSnapshot, ownerDefault.ownerOpenId)
     FROM merge_common_business_owner_defaults ownerDefault
     LEFT JOIN merge_common_feishu_employees employee ON employee.openId=ownerDefault.ownerOpenId
    WHERE ${settlementRuleOwnerWhereSql}
    ORDER BY ${settlementRuleOwnerOrderSql}
    LIMIT 1),
  CASE
    WHEN ${settlementLeadEmployeeCountSql} = 1 THEN (
      SELECT leadEmployee.name
        FROM merge_common_feishu_employees leadEmployee
       WHERE leadEmployee.active=1 AND leadEmployee.isResigned=0
         AND LOWER(REPLACE(leadEmployee.name, ' ', '')) = LOWER(REPLACE(TRIM(COALESCE(opportunity.ownerName, '')), ' ', ''))
       LIMIT 1
    )
    ELSE '待分配'
  END
)`;
const settlementOwnerOpenIdSql = `COALESCE(
  (SELECT assignment.ownerOpenId
     FROM merge_common_business_owner_assignments assignment
    WHERE assignment.entityType='settlement_project' AND assignment.entityId=p.id
    ORDER BY assignment.isPrimary DESC,assignment.createdAt,assignment.ownerOpenId
    LIMIT 1),
  (SELECT ownerDefault.ownerOpenId
     FROM merge_common_business_owner_defaults ownerDefault
    WHERE ${settlementRuleOwnerWhereSql}
    ORDER BY ${settlementRuleOwnerOrderSql}
    LIMIT 1),
  CASE
    WHEN ${settlementLeadEmployeeCountSql} = 1 THEN (
      SELECT leadEmployee.openId
        FROM merge_common_feishu_employees leadEmployee
       WHERE leadEmployee.active=1 AND leadEmployee.isResigned=0
         AND LOWER(REPLACE(leadEmployee.name, ' ', '')) = LOWER(REPLACE(TRIM(COALESCE(opportunity.ownerName, '')), ' ', ''))
       LIMIT 1
    )
    ELSE ''
  END
)`;

const settlementListExpressions: Record<string, string> = {
  projectNo: "p.projectNo",
  quotationNo: "p.quotationNo",
  projectName: "p.projectName",
  customerName: projectCustomerDisplay,
  contractingUnitName: "COALESCE(NULLIF(u.shortName, ''), NULLIF(u.entityName, ''), NULLIF(u.name, ''), NULLIF(p.contractingUnitName, ''), p.contractingUnitId, '')",
  status: "p.status",
  businessOwnerName: settlementOwnerNameSql,
  quotedPurchaseCostUsd: quotedPurchaseCostExpression,
  purchasedCostUsd: "p.purchasedCostUsd",
  quotedSalesRevenueUsd: quotedSalesRevenueExpression,
  receivedRevenueTaxIncludedUsd: "p.receivedRevenueTaxIncludedUsd",
  receivedRevenueUsd: "p.receivedRevenueUsd",
  grossProfitUsd: "p.grossProfitUsd",
  createdAt: "p.createdAt",
  updatedAt: "p.updatedAt",
};

const settlementListFrom = `merge_po_settlement_projects p
  LEFT JOIN merge_common_customers c ON c.customerId = p.customerId OR c.customerCode = p.customerId
  LEFT JOIN merge_common_crm_opportunities opportunity ON opportunity.id = p.opportunityId
  LEFT JOIN merge_common_undertaking_units u
    ON u.undertakingUnitId = p.contractingUnitId
    OR u.undertakingUnitCode = p.contractingUnitId
    OR u.entityCode = p.contractingUnitId`;

function settlementListConditions(params: URLSearchParams, values: Row) {
  const conditions = ["1 = 1"];
  const keyword = text(params.get("queryKeyword") ?? params.get("keyword"));
  const status = text(params.get("status"));
  if (keyword) {
    conditions.push(`(p.projectNo LIKE :keyword OR p.quotationNo LIKE :keyword OR p.projectName LIKE :keyword OR ${projectCustomerDisplay} LIKE :keyword OR COALESCE(NULLIF(u.shortName, ''), NULLIF(u.entityName, ''), NULLIF(u.name, ''), NULLIF(p.contractingUnitName, ''), p.contractingUnitId, '') LIKE :keyword OR ${settlementListExpressions.businessOwnerName} LIKE :keyword OR p.remark LIKE :keyword)`);
    values.keyword = `%${keyword}%`;
  }
  if (SETTLEMENT_STATUSES.includes(status as SettlementProjectStatus)) {
    conditions.push("p.status = :status");
    values.status = status;
  }
  return conditions;
}

export async function listSettlementProjectFilterOptions(
  params: URLSearchParams,
  options?: { currentOwnerOpenId?: string },
) {
  const values: Row = {};
  const field = params.get("field");
  const optionKeyword = text(params.get("keyword")).toLowerCase();
  const queryParams = new URLSearchParams(params);
  if (field === "status") queryParams.delete("keyword");
  const conditions = settlementListConditions(queryParams, values);
  appendSettlementMineCondition(conditions, values, params, options);
  const result = await listSqlFilterOptions({
    from: settlementListFrom,
    expressions: settlementListExpressions,
    searchParams: queryParams,
    conditions,
    params: values,
  });
  return {
    options: result.options
      .map((option) => field === "status" ? { ...option, label: settlementStatusLabel(option.value) } : option)
      .filter((option) => !optionKeyword || option.value.toLowerCase().includes(optionKeyword) || String((option as { label?: string }).label ?? "").toLowerCase().includes(optionKeyword)),
  };
}

function appendSettlementMineCondition(
  conditions: string[],
  values: Row,
  params: URLSearchParams,
  options?: { currentOwnerOpenId?: string },
) {
  if (params.get("mine") !== "1") return;
  const ownerOpenId = String(options?.currentOwnerOpenId ?? "").trim();
  if (!ownerOpenId) {
    conditions.push("1 = 0");
    return;
  }
  conditions.push(`${settlementOwnerOpenIdSql}=:mineOwnerOpenId`);
  values.mineOwnerOpenId = ownerOpenId;
}

export async function listSettlementProjects(
  params: URLSearchParams,
  options?: { currentOwnerOpenId?: string },
) {
  const { pageSize, requestedPage } = pageParams(params);
  const values: Row = {};
  const conditions = settlementListConditions(params, values);
  for (const [field, expression] of Object.entries(settlementListExpressions)) {
    appendTableInFilter(conditions, values, expression, field, params);
  }
  appendSettlementMineCondition(conditions, values, params, options);
  const where = `WHERE ${conditions.join(" AND ")}`;
  const [{ total }] = await queryRows<{ total: number }>(
    `SELECT COUNT(DISTINCT p.id) AS total FROM ${settlementListFrom} ${where}`,
    values,
  );
  const normalizedTotal = numeric(total);
  const totalPages = Math.max(1, Math.ceil(normalizedTotal / pageSize));
  const page = Math.min(requestedPage, totalPages);
  const rows = await queryRows<SettlementProject>(
    `SELECT p.*, ${quotedPurchaseCostExpression} AS quotedPurchaseCostUsd,
            ${quotedSalesRevenueExpression} AS quotedSalesRevenueUsd,
            ${projectCustomerDisplay} AS customerName,
            opportunity.name AS opportunityName,
            opportunity.ownerName AS leadOwnerName,
            COALESCE(NULLIF(u.shortName, ''), NULLIF(u.entityName, ''), NULLIF(u.name, ''), NULLIF(p.contractingUnitName, ''), p.contractingUnitId, '') AS contractingUnitName
       FROM ${settlementListFrom}
      ${where} ${getTableSort(params, settlementListExpressions) || "ORDER BY p.createdAt DESC, p.id DESC"} LIMIT :limit OFFSET :offset`,
    { ...values, limit: pageSize, offset: (page - 1) * pageSize },
  );
  const items = rows.map(normalizeProject);
  return {
    items: await attachEffectiveBusinessOwners(
      "project",
      "settlement_project",
      items,
      (row) => ({ customerId: text(row.customerId), leadOwnerName: text(row.leadOwnerName) }),
    ),
    total: normalizedTotal,
    page,
    pageSize,
    totalPages,
  } satisfies SettlementPage<SettlementProject>;
}

export async function ensureSettlementProjectForQuotation(quotationId: string, actor: OperationActor | null = null) {
  const quotations = await queryRows<ProjectQuotation>(
    `SELECT q.id, q.quotationNo, q.projectName, q.customerId, ${quotationCustomerDisplay} AS customerName,
            q.contractingUnitId,
            COALESCE(NULLIF(u.shortName, ''), NULLIF(u.entityName, ''), NULLIF(u.name, ''), q.contractingUnitId, '') AS contractingUnitName,
            q.sourcePoId, q.opportunityId, q.remark, q.currency, q.exchangeRateUsd, q.exchangeRateMxn, q.status
       FROM merge_po_quotations q
       LEFT JOIN merge_common_customers c ON c.customerId = q.customerId OR c.customerCode = q.customerId
       LEFT JOIN merge_common_undertaking_units u
         ON u.undertakingUnitId = q.contractingUnitId
         OR u.undertakingUnitCode = q.contractingUnitId
         OR u.entityCode = q.contractingUnitId
      WHERE q.id = :id OR q.quotationNo = :id LIMIT 1`,
    { id: quotationId },
  );
  const quotation = quotations[0];
  if (!quotation) throw new Error("报价单不存在");
  if (quotation.status !== "confirmed") throw new Error("只有已确认报价单才能生成项目结算");
  let quotationOpportunityId = text(quotation.opportunityId);
  if (!quotationOpportunityId && text(quotation.customerId)) {
    const opportunities = await listCustomerOpportunities(quotation.customerId);
    if (opportunities.length === 1) quotationOpportunityId = text(opportunities[0].id);
  }
  const existing = await queryRows<SettlementProject>("SELECT * FROM merge_po_settlement_projects WHERE quotationId = :quotationId LIMIT 1", { quotationId: quotation.id });
  if (existing[0]) {
    if ((!text(existing[0].projectName) && text(quotation.projectName)) || (quotationOpportunityId && !existing[0].opportunityId)) {
      await execute(
        "UPDATE merge_po_settlement_projects SET projectName=COALESCE(NULLIF(projectName,''),:projectName),opportunityId=COALESCE(opportunityId,:opportunityId) WHERE id=:id",
        { id: existing[0].id, projectName: quotation.projectName, opportunityId: quotationOpportunityId || null },
      );
    }
    return recalculateProject(existing[0].id);
  }

  const items = await queryRows<ProjectQuotationItem>(
    `SELECT qi.*, product.brand AS brand,
            COALESCE(NULLIF(product.suggestedPurchaseUnitPrice, 0), 0) AS purchaseUnitPrice,
            CASE WHEN product.id IS NOT NULL THEN 'CNY' ELSE COALESCE(NULLIF(qi.currency, ''), 'USD') END AS purchaseCurrency
       FROM merge_po_quotation_items qi
       LEFT JOIN merge_po_product_masters product ON product.id = qi.productMasterId
      WHERE qi.quotationId = :quotationId ORDER BY qi.lineNo, qi.id`,
    { quotationId: quotation.id },
  );
  const projectNoPrefix = `PJ-${new Date().toISOString().slice(0, 10).replace(/-/g, "")}`;
  const existingNumbers = await queryRows<{ projectNo: string }>("SELECT projectNo FROM merge_po_settlement_projects WHERE projectNo LIKE :prefix", { prefix: `${projectNoPrefix}-%` });
  const used = new Set(existingNumbers.map((row) => row.projectNo));
  let sequence = 1;
  while (used.has(`${projectNoPrefix}-${String(sequence).padStart(4, "0")}`)) sequence += 1;
  const projectNo = `${projectNoPrefix}-${String(sequence).padStart(4, "0")}`;
  const projectId = randomUUID();
  const audit = actorFields(actor, "create");
  await execute(
    `INSERT INTO merge_po_settlement_projects
      (id, projectNo, quotationId, quotationNo, projectName, customerId, customerName, contractingUnitId, contractingUnitName, opportunityId, remark,
       exchangeRateUsd, exchangeRateMxn, quotedPurchaseCostUsd, quotedSalesRevenueUsd, status,
       createdByUserId, createdByName, updatedByUserId, updatedByName)
     VALUES
      (:id, :projectNo, :quotationId, :quotationNo, :projectName, :customerId, :customerName, :contractingUnitId, :contractingUnitName, :opportunityId, :remark,
        :exchangeRateUsd, :exchangeRateMxn, 0, 0, 'purchasing', :createdByUserId, :createdByName, :updatedByUserId, :updatedByName)`,
    {
      id: projectId,
      projectNo,
      quotationId: quotation.id,
      quotationNo: quotation.quotationNo,
      projectName: quotation.projectName,
      customerId: quotation.customerId,
      customerName: quotation.customerName,
      contractingUnitId: quotation.contractingUnitId,
      contractingUnitName: quotation.contractingUnitName,
      opportunityId: quotationOpportunityId || null,
      remark: quotation.remark,
      exchangeRateUsd: numeric(quotation.exchangeRateUsd) || 1,
      exchangeRateMxn: numeric(quotation.exchangeRateMxn) || 1,
      createdByUserId: audit.createdByUserId ?? null,
      createdByName: audit.createdByName ?? null,
      updatedByUserId: audit.updatedByUserId ?? null,
      updatedByName: audit.updatedByName ?? null,
    },
  );
  for (const item of items) {
    const quantity = numeric(item.quantity);
    const quotedSalesRevenueUsd = item.revenueUsd === null || item.revenueUsd === undefined
      ? numeric(item.amount) || quantity * numeric(item.unitPrice)
      : numeric(item.revenueUsd);
    const quotedWarehouseCostUsd = item.ddpTotalUsd === null || item.ddpTotalUsd === undefined
      ? settlementAmounts({ amount: quantity * numeric(item.purchaseUnitPrice), currency: item.purchaseCurrency || "USD", priceType: "tax_excluded", taxRate: 0 }, { exchangeRateUsd: numeric(quotation.exchangeRateUsd) || 1, exchangeRateMxn: numeric(quotation.exchangeRateMxn) || 1 }).taxExcludedUsd
      : numeric(item.ddpTotalUsd);
    await execute(
      `INSERT INTO merge_po_settlement_items
        (id, projectId, quotationItemId, lineNo, productId, productCode, productName, brand, plannedQty, purchaseQty, purchaseUnitPrice,
         currency, priceType, taxRate, quotedWarehouseCostUsd, quotedSalesRevenueUsd, purchasedCostUsd, ordered)
       VALUES
        (:id, :projectId, :quotationItemId, :lineNo, :productId, :productCode, :productName, :brand, :plannedQty, 0, :purchaseUnitPrice,
         :currency, 'tax_excluded', 0, :quotedWarehouseCostUsd, :quotedSalesRevenueUsd, 0, 0)`,
      {
        id: randomUUID(), projectId, quotationItemId: item.id, lineNo: items.indexOf(item) + 1, productId: item.productSpecId || item.productModelId || item.productMasterId,
        productCode: item.productCode, productName: item.productName, brand: item.brand, plannedQty: quantity,
        purchaseUnitPrice: numeric(item.purchaseUnitPrice), currency: validCurrency(item.purchaseCurrency) ? item.purchaseCurrency : "USD",
        quotedWarehouseCostUsd, quotedSalesRevenueUsd,
      },
    );
  }
  try {
    await inheritProjectOwnerFromLead(projectId, actor);
  } catch (error) {
    // 项目创建不因负责人目录尚未迁移而失败；列表仍会按线索负责人动态显示。
    console.warn("[settlement] 初始化负责人失败:", error instanceof Error ? error.message : error);
  }
  return recalculateProject(projectId);
}

function assertEditable(project: SettlementProject) {
  if (project.status === "closed") throw new Error("已完结项目不能修改");
}

function assertPurchasingEditable(project: SettlementProject) {
  assertEditable(project);
  if (project.status !== "purchasing" && project.status !== "procurement_completed") throw new Error("只有采购阶段可以修改采购明细");
}

function inputValues(input: SettlementInput, defaults: { currency: SettlementCurrency; priceType: SettlementPriceType }) {
  const currency = validCurrency(input.currency) ? input.currency : defaults.currency;
  const priceType = validPriceType(input.priceType) ? input.priceType : defaults.priceType;
  const taxRate = Math.max(0, numeric(input.taxRate));
  return { amount: numeric(input.amount ?? input.purchaseUnitPrice), currency, priceType, taxRate };
}

async function touchAndRecalculate(projectId: string, actor: OperationActor | null) {
  await updateProjectActor(projectId, actor);
  return getSettlementProjectDetail(projectId);
}

export async function orderSettlementItems(projectId: string, inputItems: Array<Record<string, unknown>>, actor: OperationActor | null) {
  const project = await getProject(projectId);
  assertPurchasingEditable(project);
  const items = await queryRows<SettlementItem>("SELECT * FROM merge_po_settlement_items WHERE projectId = :projectId", { projectId });
  const byId = new Map(items.map((item) => [item.id, item]));
  for (const input of inputItems) {
    const itemId = text(input.itemId);
    const item = byId.get(itemId);
    if (!item || Boolean(item.ordered) || item.cancelledAt) continue;
    const values = inputValues(input, { currency: "USD", priceType: "tax_excluded" });
    const purchaseQty = text(input.purchaseQty) === "" ? numeric(item.plannedQty) : numeric(input.purchaseQty);
    if (values.amount < 0 || purchaseQty <= 0) throw new Error("采购数量和单价必须有效");
    const amounts = settlementAmounts({ amount: Math.trunc(purchaseQty) * values.amount, currency: values.currency, priceType: values.priceType, taxRate: values.taxRate }, project);
    await execute(
      `UPDATE merge_po_settlement_items
          SET purchaseQty = :purchaseQty, purchaseUnitPrice = :purchaseUnitPrice, currency = :currency,
              priceType = :priceType, taxRate = :taxRate, purchasedCostUsd = :purchasedCostUsd,
              invoiceNo = :invoiceNo, ordered = 1, orderedAt = CURRENT_TIMESTAMP
        WHERE id = :id AND projectId = :projectId`,
      { id: itemId, projectId, purchaseQty: Math.trunc(purchaseQty), purchaseUnitPrice: values.amount, currency: values.currency, priceType: values.priceType, taxRate: values.taxRate, purchasedCostUsd: amounts.taxExcludedUsd, invoiceNo: text(input.invoiceNo) || null },
    );
  }
  return touchAndRecalculate(projectId, actor);
}

export async function updateSettlementItem(projectId: string, itemId: string, input: Record<string, unknown>, actor: OperationActor | null) {
  const project = await getProject(projectId);
  assertPurchasingEditable(project);
  const item = (await queryRows<SettlementItem>("SELECT * FROM merge_po_settlement_items WHERE id = :id AND projectId = :projectId LIMIT 1", { id: itemId, projectId }))[0];
  if (!item || !Boolean(item.ordered)) throw new Error("已采购明细不存在");
  const values = inputValues(input, { currency: validCurrency(item.currency) ? item.currency : "USD", priceType: validPriceType(item.priceType) ? item.priceType : "tax_excluded" });
  if (numeric(input.purchaseQty) <= 0 || values.amount < 0) throw new Error("采购数量和单价必须有效");
  const amounts = settlementAmounts({ amount: Math.trunc(numeric(input.purchaseQty)) * values.amount, currency: values.currency, priceType: values.priceType, taxRate: values.taxRate }, project);
  await execute(
    `UPDATE merge_po_settlement_items SET purchaseQty=:purchaseQty, purchaseUnitPrice=:purchaseUnitPrice, currency=:currency,
      priceType=:priceType, taxRate=:taxRate, purchasedCostUsd=:purchasedCostUsd, invoiceNo=:invoiceNo
      WHERE id=:id AND projectId=:projectId`,
    { id: itemId, projectId, purchaseQty: Math.trunc(numeric(input.purchaseQty)), purchaseUnitPrice: values.amount, currency: values.currency, priceType: values.priceType, taxRate: values.taxRate, purchasedCostUsd: amounts.taxExcludedUsd, invoiceNo: text(input.invoiceNo) || null },
  );
  return touchAndRecalculate(projectId, actor);
}

export async function returnSettlementItem(projectId: string, itemId: string, actor: OperationActor | null) {
  const project = await getProject(projectId);
  assertPurchasingEditable(project);
  await execute("UPDATE merge_po_settlement_items SET ordered=0, orderedAt=NULL, purchasedCostUsd=0 WHERE id=:id AND projectId=:projectId", { id: itemId, projectId });
  return touchAndRecalculate(projectId, actor);
}
async function getSettlementItemOrThrow(projectId: string, itemId: string) {
  const item = (await queryRows<SettlementItem>("SELECT * FROM merge_po_settlement_items WHERE id = :id AND projectId = :projectId LIMIT 1", { id: itemId, projectId }))[0];
  if (!item) throw new Error("项目明细不存在");
  return item;
}

/**
 * 客户变更：在项目里追加一行。
 * 报价单确认后是锁定的，客户加设备走这里；追加的行标 source=customer_change，
 * 预计收入/成本由业务填写（报价单里没有这台设备），之后和报价设备一样走采购流程。
 */
export async function addSettlementChangeItem(projectId: string, input: Record<string, unknown>, actor: OperationActor | null) {
  const project = await getProject(projectId);
  assertPurchasingEditable(project);
  const productName = text(input.productName);
  if (!productName) throw new Error("请填写设备/服务名称");
  const plannedQty = numeric(input.plannedQty) > 0 ? numeric(input.plannedQty) : 1;
  const revenueUsd = round(numeric(input.quotedSalesRevenueUsd));
  const costUsd = round(numeric(input.quotedWarehouseCostUsd));
  if (revenueUsd < 0 || costUsd < 0) throw new Error("预计收入与预计成本不能为负数");
  const maxLine = (await queryRows<{ maxLine: number | null }>("SELECT MAX(lineNo) AS maxLine FROM merge_po_settlement_items WHERE projectId = :projectId", { projectId }))[0];
  await execute(
    `INSERT INTO merge_po_settlement_items
      (id, projectId, quotationItemId, source, lineNo, productId, productCode, productName, brand, plannedQty, purchaseQty, purchaseUnitPrice,
       currency, priceType, taxRate, quotedWarehouseCostUsd, quotedSalesRevenueUsd, purchasedCostUsd, ordered, changeNote)
     VALUES (:id,:projectId,NULL,'customer_change',:lineNo,:productId,:productCode,:productName,NULL,:plannedQty,0,0,
       :currency,'tax_excluded',0,:costUsd,:revenueUsd,0,0,:changeNote)`,
    {
      id: randomUUID(), projectId, lineNo: Math.trunc(numeric(maxLine?.maxLine)) + 1,
      productId: text(input.productId) || null,
      productCode: text(input.productCode) || "CUSTOMER-CHANGE",
      productName, plannedQty,
      currency: validCurrency(input.currency) ? input.currency : "USD",
      costUsd, revenueUsd,
      changeNote: text(input.changeNote) || null,
    },
  );
  return touchAndRecalculate(projectId, actor);
}

/** 编辑客户变更行；报价带来的行不能在这里改（它跟着报价单）。 */
export async function updateSettlementChangeItem(projectId: string, itemId: string, input: Record<string, unknown>, actor: OperationActor | null) {
  const project = await getProject(projectId);
  assertPurchasingEditable(project);
  const item = await getSettlementItemOrThrow(projectId, itemId);
  if (item.source !== "customer_change") throw new Error("报价单带来的明细不能修改，客户变更请用「新增明细行」");
  if (item.cancelledAt) throw new Error("已取消的明细不能修改，请先撤销取消");
  if (Boolean(item.ordered)) throw new Error("已采购的明细不能修改");
  const productName = text(input.productName) || item.productName;
  const plannedQty = numeric(input.plannedQty) > 0 ? numeric(input.plannedQty) : item.plannedQty;
  const revenueUsd = round(numeric(input.quotedSalesRevenueUsd));
  const costUsd = round(numeric(input.quotedWarehouseCostUsd));
  if (revenueUsd < 0 || costUsd < 0) throw new Error("预计收入与预计成本不能为负数");
  await execute(
    `UPDATE merge_po_settlement_items
        SET productName=:productName, plannedQty=:plannedQty, currency=:currency,
            quotedWarehouseCostUsd=:costUsd, quotedSalesRevenueUsd=:revenueUsd, changeNote=:changeNote
      WHERE id=:id AND projectId=:projectId`,
    {
      id: itemId, projectId, productName, plannedQty,
      currency: validCurrency(input.currency) ? input.currency : item.currency,
      costUsd, revenueUsd,
      changeNote: text(input.changeNote) || item.changeNote,
    },
  );
  return touchAndRecalculate(projectId, actor);
}

/** 删除客户变更行：只有未采购的变更行能删；报价带来的行请用「标记客户取消」。 */
export async function deleteSettlementChangeItem(projectId: string, itemId: string, actor: OperationActor | null) {
  const project = await getProject(projectId);
  assertPurchasingEditable(project);
  const item = await getSettlementItemOrThrow(projectId, itemId);
  if (item.source !== "customer_change") throw new Error("报价单带来的明细不能删除，如需取消请用「标记客户取消」");
  if (Boolean(item.ordered)) throw new Error("已采购的明细不能删除，请用「标记客户取消」");
  await execute("DELETE FROM merge_po_settlement_items WHERE id=:id AND projectId=:projectId", { id: itemId, projectId });
  return touchAndRecalculate(projectId, actor);
}

/**
 * 标记客户取消：这一行不再计入结算收入/预计成本，但已经采购花掉的钱仍留在实际成本里。
 * 已采购的行也允许取消（客户取消但货已经买了），这正是要看见的亏损。
 */
export async function cancelSettlementItem(projectId: string, itemId: string, input: Record<string, unknown>, actor: OperationActor | null) {
  const project = await getProject(projectId);
  assertEditable(project);
  const item = await getSettlementItemOrThrow(projectId, itemId);
  if (item.cancelledAt) return touchAndRecalculate(projectId, actor);
  await execute("UPDATE merge_po_settlement_items SET cancelledAt = NOW(), cancelReason = :reason WHERE id = :id AND projectId = :projectId", { id: itemId, projectId, reason: text(input.reason) || null });
  return touchAndRecalculate(projectId, actor);
}

/** 撤销客户取消，这一行重新计入结算。 */
export async function restoreSettlementItem(projectId: string, itemId: string, actor: OperationActor | null) {
  const project = await getProject(projectId);
  assertEditable(project);
  await getSettlementItemOrThrow(projectId, itemId);
  await execute("UPDATE merge_po_settlement_items SET cancelledAt = NULL, cancelReason = NULL WHERE id = :id AND projectId = :projectId", { id: itemId, projectId });
  return touchAndRecalculate(projectId, actor);
}

export async function addSettlementExpense(projectId: string, input: Record<string, unknown>, actor: OperationActor | null) {
  const project = await getProject(projectId); assertEditable(project);
  const values = inputValues(input, { currency: "CNY", priceType: "tax_included" });
  const type = text(input.type) || "other";
  const amounts = settlementAmounts(values, project);
  await execute(
    `INSERT INTO merge_po_settlement_expenses (id,projectId,type,description,amount,currency,priceType,taxRate,costUsd,invoiceNo)
     VALUES (:id,:projectId,:type,:description,:amount,:currency,:priceType,:taxRate,:costUsd,:invoiceNo)`,
    { id: randomUUID(), projectId, type, description: text(input.description) || null, ...values, costUsd: amounts.taxExcludedUsd, invoiceNo: text(input.invoiceNo) || null },
  );
  return touchAndRecalculate(projectId, actor);
}

export async function updateSettlementExpense(projectId: string, expenseId: string, input: Record<string, unknown>, actor: OperationActor | null) {
  const project = await getProject(projectId); assertEditable(project);
  const expense = (await queryRows<SettlementExpense>("SELECT * FROM merge_po_settlement_expenses WHERE id=:id AND projectId=:projectId LIMIT 1", { id: expenseId, projectId }))[0];
  if (!expense) throw new Error("成本费用不存在");
  const values = inputValues(input, { currency: validCurrency(expense.currency) ? expense.currency : "CNY", priceType: validPriceType(expense.priceType) ? expense.priceType : "tax_included" });
  const amounts = settlementAmounts(values, project);
  await execute(
    `UPDATE merge_po_settlement_expenses SET type=:type,description=:description,amount=:amount,currency=:currency,priceType=:priceType,taxRate=:taxRate,costUsd=:costUsd,invoiceNo=:invoiceNo WHERE id=:id AND projectId=:projectId`,
    { id: expenseId, projectId, type: text(input.type) || "other", description: text(input.description) || null, ...values, costUsd: amounts.taxExcludedUsd, invoiceNo: text(input.invoiceNo) || null },
  );
  return touchAndRecalculate(projectId, actor);
}

export async function deleteSettlementExpense(projectId: string, expenseId: string, actor: OperationActor | null) {
  const project = await getProject(projectId); assertEditable(project);
  await execute("DELETE FROM merge_po_settlement_expenses WHERE id=:id AND projectId=:projectId", { id: expenseId, projectId });
  return touchAndRecalculate(projectId, actor);
}

export async function addSettlementSale(projectId: string, input: Record<string, unknown>, actor: OperationActor | null) {
  const project = await getProject(projectId); assertEditable(project);
  const values = inputValues(input, { currency: "USD", priceType: "tax_included" });
  const amounts = settlementAmounts(values, project);
  await execute(
    `INSERT INTO merge_po_settlement_sales (id,projectId,description,amount,currency,priceType,taxRate,receivedRevenueTaxIncludedUsd,receivedRevenueUsd,invoiceNo,receivedAt,bankSerialNo)
     VALUES (:id,:projectId,:description,:amount,:currency,:priceType,:taxRate,:includedUsd,:excludedUsd,:invoiceNo,:receivedAt,:bankSerialNo)`,
    { id: randomUUID(), projectId, description: text(input.description) || null, ...values, includedUsd: amounts.taxIncludedUsd, excludedUsd: amounts.taxExcludedUsd, invoiceNo: text(input.invoiceNo) || null, bankSerialNo: normalizeBankSerialNo(input.bankSerialNo), receivedAt: text(input.receivedAt) || new Date().toISOString().slice(0, 10) },
  );
  return touchAndRecalculate(projectId, actor);
}

export async function updateSettlementSale(projectId: string, saleId: string, input: Record<string, unknown>, actor: OperationActor | null) {
  const project = await getProject(projectId); assertEditable(project);
  const sale = (await queryRows<SettlementSale>("SELECT * FROM merge_po_settlement_sales WHERE id=:id AND projectId=:projectId LIMIT 1", { id: saleId, projectId }))[0];
  if (!sale) throw new Error("销售收入不存在");
  if (sale.sourceInvoiceId) throw new Error("该销售收入由收入发票自动生成，请在发票管理中修改或取消收入确认");
  const values = inputValues(input, { currency: validCurrency(sale.currency) ? sale.currency : "USD", priceType: validPriceType(sale.priceType) ? sale.priceType : "tax_included" });
  const amounts = settlementAmounts(values, project);
  await execute(
    `UPDATE merge_po_settlement_sales SET description=:description,amount=:amount,currency=:currency,priceType=:priceType,taxRate=:taxRate,receivedRevenueTaxIncludedUsd=:includedUsd,receivedRevenueUsd=:excludedUsd,invoiceNo=:invoiceNo,receivedAt=:receivedAt,bankSerialNo=:bankSerialNo WHERE id=:id AND projectId=:projectId`,
    { id: saleId, projectId, description: text(input.description) || null, ...values, includedUsd: amounts.taxIncludedUsd, excludedUsd: amounts.taxExcludedUsd, invoiceNo: text(input.invoiceNo) || null, bankSerialNo: normalizeBankSerialNo(input.bankSerialNo === undefined ? sale.bankSerialNo : input.bankSerialNo), receivedAt: text(input.receivedAt) || null },
  );
  return touchAndRecalculate(projectId, actor);
}

export async function deleteSettlementSale(projectId: string, saleId: string, actor: OperationActor | null) {
  const project = await getProject(projectId); assertEditable(project);
  const sale = (await queryRows<SettlementSale>("SELECT id,sourceInvoiceId FROM merge_po_settlement_sales WHERE id=:id AND projectId=:projectId LIMIT 1", { id: saleId, projectId }))[0];
  if (sale?.sourceInvoiceId) throw new Error("该销售收入由收入发票自动生成，请在发票管理中取消收入确认");
  await execute("DELETE FROM merge_po_settlement_sales WHERE id=:id AND projectId=:projectId", { id: saleId, projectId });
  return touchAndRecalculate(projectId, actor);
}

async function invoiceValues(_projectId: string, input: Record<string, unknown>) {
  if (text(input.currency) && !validCurrency(input.currency)) throw new Error("结算发票币种仅支持 CNY、USD、MXN");
  if (text(input.exchangeRate) && (!Number.isFinite(Number(input.exchangeRate)) || Number(input.exchangeRate) <= 0)) throw new Error("发票汇率必须大于 0");
  const type: SettlementInvoiceType = text(input.type) === "income" ? "income" : "cost";
  const currency: SettlementCurrency = validCurrency(input.currency) ? input.currency : "CNY";
  const invoiceTotal = text(input.invoiceTotal) ? Number(input.invoiceTotal) : 0;
  const taxRate = text(input.taxRate) ? Number(input.taxRate) : 0;
  const invoiceTaxExcludedTotal = text(input.amountExcludingTax ?? input.invoiceTaxExcludedTotal) !== ""
    ? Number(input.amountExcludingTax ?? input.invoiceTaxExcludedTotal) : round(invoiceTotal / (1 + taxRate / 100 || 1));
  const invoiceTaxAmount = text(input.taxAmount ?? input.invoiceTaxAmount) !== ""
    ? Number(input.taxAmount ?? input.invoiceTaxAmount) : round(invoiceTotal - invoiceTaxExcludedTotal);
  if (![invoiceTaxExcludedTotal, invoiceTaxAmount, invoiceTotal, taxRate].every(Number.isFinite) || invoiceTaxExcludedTotal < 0 || invoiceTaxAmount < 0 || invoiceTotal < 0 || taxRate < 0 || taxRate > 100) throw new Error("发票金额或税率无效");
  if (Math.abs(invoiceTaxExcludedTotal + invoiceTaxAmount - invoiceTotal) > 0.011) throw new Error("未税金额 + 税金与含税金额不一致");
  const exchangeRate = numeric(input.exchangeRate, 1) || 1;
  const usdAmount = round((type === "cost" ? -1 : 1) * invoiceTaxExcludedTotal / exchangeRate);
  const invoiceEntityType = text(input.invoiceEntityType) === "supplier" || text(input.invoiceEntityType) === "customer" ? text(input.invoiceEntityType) as "supplier" | "customer" : null;
  const accountPeriod = normalizeDateOnlyValue(input.accountPeriod);
  const accountingDate = normalizeDateOnlyValue(input.accountingDate);
  const invoiceDate = normalizeDateOnlyValue(input.invoiceDate);
  const receivableDate = normalizeDateOnlyValue(input.receivableDate);
  const actualReceiptDate = normalizeDateOnlyValue(input.actualReceiptDate);
  const companyEntityId = text(input.companyEntityId) || null;
  const invoiceEntityId = text(input.invoiceEntityId) || null;
  const [companyEntityName, invoiceEntityName] = await Promise.all([
    companyEntityId ? resolveSettlementPartnerName("undertaking", companyEntityId) : null,
    invoiceEntityId ? resolveSettlementPartnerName(invoiceEntityType === "customer" ? "customer" : invoiceEntityType === "supplier" ? "supplier" : "any", invoiceEntityId) : null,
  ]);
  return { type, accountPeriod, accountingDate, companyEntity: companyEntityName || text(input.companyEntity) || null, invoiceEntity: invoiceEntityName || text(input.invoiceEntity) || null, companyEntityId, invoiceEntityId, invoiceEntityType, invoiceDate, invoiceNo: text(input.invoiceNo) || null, taxUuid: text(input.taxUuid) || null, invoiceTotal, invoiceTaxExcludedTotal, taxRate, invoiceTaxAmount, currency, exchangeRate, usdAmount, isPaid: input.isPaid ? 1 : 0, isInvoiced: input.isInvoiced ? 1 : 0, receivableDate, actualReceiptDate, bankSerialNo: normalizeBankSerialNo(input.bankSerialNo) };
}

async function resolveSettlementPartnerName(kind: "undertaking" | "supplier" | "customer" | "any", value: string) {
  const queries: Array<Promise<Row[]>> = [];
  if (kind === "undertaking") {
    queries.push(queryRows<Row>(
      `SELECT COALESCE(NULLIF(shortName, ''), NULLIF(entityName, ''), NULLIF(name, ''), NULLIF(undertakingUnitCode, '')) AS displayName
         FROM merge_common_undertaking_units
        WHERE undertakingUnitId = :value OR undertakingUnitCode = :value OR entityCode = :value
        LIMIT 1`,
      { value },
    ));
  } else if (kind === "supplier" || kind === "any") {
    queries.push(queryRows<Row>(
      `SELECT COALESCE(NULLIF(shortName, ''), NULLIF(nameCn, ''), NULLIF(nameEn, ''), NULLIF(supplierCode, '')) AS displayName
         FROM merge_common_suppliers
        WHERE supplierId = :value OR supplierCode = :value
        LIMIT 1`,
      { value },
    ));
  }
  if (kind === "customer" || kind === "any") {
    queries.push(queryRows<Row>(
      `SELECT COALESCE(NULLIF(shortName, ''), NULLIF(nameCn, ''), NULLIF(name, ''), NULLIF(customerCode, '')) AS displayName
         FROM merge_common_customers
        WHERE customerId = :value OR customerCode = :value
        LIMIT 1`,
      { value },
    ));
  }
  for (const query of queries) {
    const row = (await query)[0];
    if (row?.displayName) return text(row.displayName);
  }
  return "";
}

export async function addSettlementInvoice(projectId: string, input: Record<string, unknown>, actor: OperationActor | null) {
  const project = await getProject(projectId); assertEditable(project);
  const taxUuid = text(input.taxUuid);
  if (taxUuid) {
    const duplicated = (await queryRows<{ invoiceNo: string | null }>(
      "SELECT invoiceNo FROM merge_po_settlement_invoices WHERE projectId = :projectId AND taxUuid = :taxUuid LIMIT 1",
      { projectId, taxUuid },
    ))[0];
    if (duplicated) throw new Error(`这张发票已经录过了${duplicated.invoiceNo ? `（发票号 ${duplicated.invoiceNo}）` : ""}，不需要重复上传`);
  }
  const values = await invoiceValues(projectId, input);
  if (values.invoiceNo) {
    const duplicate = await queryRows("SELECT id FROM merge_po_settlement_invoices WHERE projectId = :projectId AND invoiceNo = :invoiceNo AND type = :type AND (invoiceEntityId <=> :invoiceEntityId) LIMIT 1", { projectId, invoiceNo: values.invoiceNo, type: values.type, invoiceEntityId: values.invoiceEntityId });
    if (duplicate.length) throw new Error("该往来方的发票已存在，请核对后修改原记录");
  }
  const id = randomUUID();
  await execute(
    `INSERT INTO merge_po_settlement_invoices (id,projectId,type,accountPeriod,accountingDate,companyEntity,invoiceEntity,companyEntityId,invoiceEntityId,invoiceEntityType,invoiceDate,invoiceNo,taxUuid,invoiceTotal,invoiceTaxExcludedTotal,taxRate,invoiceTaxAmount,currency,exchangeRate,usdAmount,isPaid,isInvoiced,receivableDate,actualReceiptDate,bankSerialNo)
     VALUES (:id,:projectId,:type,:accountPeriod,:accountingDate,:companyEntity,:invoiceEntity,:companyEntityId,:invoiceEntityId,:invoiceEntityType,:invoiceDate,:invoiceNo,:taxUuid,:invoiceTotal,:invoiceTaxExcludedTotal,:taxRate,:invoiceTaxAmount,:currency,:exchangeRate,:usdAmount,:isPaid,:isInvoiced,:receivableDate,:actualReceiptDate,:bankSerialNo)`,
    { id, projectId, ...values },
  );
  // 识别发票时文件要跟着这条记录一起进附件（走和手工上传附件同一条链路，含 OBS）
  const attachment = input.attachment as Record<string, unknown> | undefined;
  if (attachment && text(attachment.fileName) && text(attachment.dataUrl)) {
    try { await addSettlementAttachment(projectId, attachment, actor, id); }
    catch (error) {
      await execute("DELETE FROM merge_po_settlement_attachments WHERE invoiceId = :id AND projectId = :projectId", { id, projectId });
      await execute("DELETE FROM merge_po_settlement_invoices WHERE id = :id AND projectId = :projectId", { id, projectId });
      throw error;
    }
  }
  return touchAndRecalculate(projectId, actor);
}

/** 发票识别要用项目的汇率把外币折算成 USD，这里只读不重算。 */
export async function getSettlementProjectIssueContext(projectId: string) {
  const project = await getProject(projectId);
  return { exchangeRateUsd: project.exchangeRateUsd, exchangeRateMxn: project.exchangeRateMxn };
}

/** 本地日期 → YYYY-MM-DD（开票默认值统一按服务器本地时间取）。 */
function localDateOnly(date: Date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function addDaysToDateOnly(dateOnly: string, days: number) {
  const base = new Date(`${dateOnly}T00:00:00`);
  if (Number.isNaN(base.getTime())) return dateOnly;
  return localDateOnly(new Date(base.getTime() + days * 86400000));
}

/**
 * 集采开票的金额默认值：
 *   - 未开满 → 按未开票余额（预计收入 − 已开票，未税 USD）；
 *   - 没开过票、或已经开满 → 按全额预计收入打底（用户可在弹层里改）。
 * 税率沿用项目上一张收入发票的税率，没有则按墨西哥主体常用的 16% 打底。
 */
export function settlementInvoiceDraftDefaults(input: { revenueNet: number; issuedNet: number; previousTaxRate?: number | null }) {
  const revenueNet = round(numeric(input.revenueNet));
  const issuedNet = round(numeric(input.issuedNet));
  const remainingNet = round(revenueNet - issuedNet);
  const previousTaxRate = numeric(input.previousTaxRate);
  const taxRate = previousTaxRate > 0 ? previousTaxRate : 16;
  const netAmount = remainingNet > 0.005 ? remainingNet : revenueNet;
  return { revenueNet, issuedNet, remainingNet, netAmount, taxRate, invoiceTotal: Math.round(netAmount * (1 + taxRate / 100) * 100) / 100 };
}

/**
 * 项目结算「开具发票 / 上传外部发票」的准备步骤。
 *
 * 集采的开票口径是「按项目预计收入开票」，而开票链路（预填、本地开票、飞书审批、票面附件回填）
 * 全都挂在 settlement_invoice 这一条收入发票行上，所以这里负责保证"有一行可以开票"：
 *   - 项目下已有未开票的收入发票行 → 直接复用它；
 *   - 没有 → 按「销售收入（未税 USD）」与未开票余额自动建一条收入发票草稿行（未开票）。
 * 金额、税率、币种在开票弹层里都还能改，这里只解决"从哪一行开"。
 */
export async function prepareSettlementIssueInvoice(projectId: string, actor: OperationActor | null) {
  const project = await recalculateProject(projectId);
  assertEditable(project);
  const incomeInvoices = await queryRows<SettlementInvoice>(
    `SELECT * FROM merge_po_settlement_invoices
      WHERE projectId = :projectId AND type = 'income'
      ORDER BY createdAt DESC, id`,
    { projectId },
  );
  const pending = incomeInvoices.find((invoice) => !invoice.isInvoiced);
  if (pending) return { invoiceId: pending.id, created: false };

  // 未税口径：预计收入取项目上的销售收入，已开票取已开票收入发票的 USD 未税金额。
  const issuedNet = round(incomeInvoices.reduce((sum, invoice) => sum + (invoice.isInvoiced ? numeric(invoice.usdAmount) : 0), 0));
  const previousTaxRate = incomeInvoices.map((invoice) => numeric(invoice.taxRate)).find((rate) => rate > 0) ?? null;
  const defaults = settlementInvoiceDraftDefaults({ revenueNet: project.quotedSalesRevenueUsd, issuedNet, previousTaxRate });
  const invoiceDate = localDateOnly(new Date());
  const values = await invoiceValues(projectId, {
    type: "income",
    currency: "USD",
    exchangeRate: 1,
    taxRate: defaults.taxRate,
    invoiceTotal: defaults.invoiceTotal,
    accountPeriod: `${invoiceDate.slice(0, 7)}-01`,
    invoiceDate,
    receivableDate: addDaysToDateOnly(invoiceDate, 30),
    companyEntityId: project.contractingUnitId,
    invoiceEntityId: project.customerId,
    invoiceEntityType: "customer",
    isPaid: false,
    isInvoiced: false,
  });
  const invoiceId = randomUUID();
  await execute(
    `INSERT INTO merge_po_settlement_invoices (id,projectId,type,accountPeriod,accountingDate,companyEntity,invoiceEntity,companyEntityId,invoiceEntityId,invoiceEntityType,invoiceDate,invoiceNo,invoiceTotal,invoiceTaxExcludedTotal,taxRate,invoiceTaxAmount,currency,exchangeRate,usdAmount,isPaid,isInvoiced,receivableDate,actualReceiptDate,bankSerialNo)
     VALUES (:id,:projectId,:type,:accountPeriod,:accountingDate,:companyEntity,:invoiceEntity,:companyEntityId,:invoiceEntityId,:invoiceEntityType,:invoiceDate,:invoiceNo,:invoiceTotal,:invoiceTaxExcludedTotal,:taxRate,:invoiceTaxAmount,:currency,:exchangeRate,:usdAmount,:isPaid,:isInvoiced,:receivableDate,:actualReceiptDate,:bankSerialNo)`,
    { id: invoiceId, projectId, ...values },
  );
  await touchAndRecalculate(projectId, actor);
  return { invoiceId, created: true, ...defaults };
}

export async function updateSettlementInvoice(projectId: string, invoiceId: string, input: Record<string, unknown>, actor: OperationActor | null) {
  const project = await getProject(projectId); assertEditable(project);
  const invoice = (await queryRows<SettlementInvoice>("SELECT * FROM merge_po_settlement_invoices WHERE id=:id AND projectId=:projectId LIMIT 1", { id: invoiceId, projectId }))[0];
  if (!invoice) throw new Error("发票不存在");
  const values = await invoiceValues(projectId, { ...input, bankSerialNo: input.bankSerialNo === undefined ? invoice.bankSerialNo : input.bankSerialNo });
  await execute(
    `UPDATE merge_po_settlement_invoices SET type=:type,accountPeriod=:accountPeriod,accountingDate=:accountingDate,companyEntity=:companyEntity,invoiceEntity=:invoiceEntity,companyEntityId=:companyEntityId,invoiceEntityId=:invoiceEntityId,invoiceEntityType=:invoiceEntityType,invoiceDate=:invoiceDate,invoiceNo=:invoiceNo,taxUuid=:taxUuid,invoiceTotal=:invoiceTotal,invoiceTaxExcludedTotal=:invoiceTaxExcludedTotal,taxRate=:taxRate,invoiceTaxAmount=:invoiceTaxAmount,currency=:currency,exchangeRate=:exchangeRate,usdAmount=:usdAmount,isPaid=:isPaid,isInvoiced=:isInvoiced,receivableDate=:receivableDate,actualReceiptDate=:actualReceiptDate,bankSerialNo=:bankSerialNo WHERE id=:id AND projectId=:projectId`,
    { id: invoiceId, projectId, ...values },
  );
  return touchAndRecalculate(projectId, actor);
}

export async function deleteSettlementInvoice(projectId: string, invoiceId: string, actor: OperationActor | null) {
  const project = await getProject(projectId); assertEditable(project);
  await execute("DELETE FROM merge_po_settlement_attachments WHERE invoiceId=:invoiceId AND projectId=:projectId", { invoiceId, projectId });
  await execute("DELETE FROM merge_po_settlement_invoices WHERE id=:id AND projectId=:projectId", { id: invoiceId, projectId });
  return touchAndRecalculate(projectId, actor);
}

export async function addSettlementAttachment(projectId: string, input: Record<string, unknown>, actor: OperationActor | null, invoiceId: string | null = null) {
  const project = await getProject(projectId);
  const fileName = text(input.fileName);
  const dataUrl = text(input.dataUrl);
  if (!fileName || !dataUrl) throw new Error("附件文件不能为空");
  if (invoiceId) {
    const invoice = (await queryRows("SELECT id FROM merge_po_settlement_invoices WHERE id=:invoiceId AND projectId=:projectId LIMIT 1", { invoiceId, projectId }))[0];
    if (!invoice) throw new Error("发票不存在");
  }
  /**
   * 集采附件：文件内容外置到 OBS（`cloud/集采/<项目名-编号>/`），数据库只留索引；
   * OBS 未启用时保持原来的 base64 入库方式。
   */
  const attachmentId = randomUUID();
  const fileType = text(input.fileType) || "application/octet-stream";
  const fileSize = Math.max(0, numeric(input.fileSize));
  const { resolveSettlementContext, storeFile } = await import("./file-storage-service");
  const match = dataUrl.match(/^data:([^;,]+)?;base64,([\s\S]*)$/);
  const stored = await storeFile({
    context: await resolveSettlementContext(projectId),
    attachmentId,
    fileName,
    fileType,
    bytes: match ? Buffer.from(match[2], "base64") : Buffer.from(dataUrl, "utf8"),
    isInvoice: Boolean(invoiceId) || /发票|invoice/i.test(fileName),
  });
  await execute(
    `INSERT INTO merge_po_settlement_attachments (id,projectId,invoiceId,fileName,fileType,fileSize,dataUrl,storageProvider,storageKey,description,uploadedByUserId,uploadedByName)
     VALUES (:id,:projectId,:invoiceId,:fileName,:fileType,:fileSize,:dataUrl,:storageProvider,:storageKey,:description,:userId,:userName)`,
    {
      id: attachmentId, projectId, invoiceId,
      fileName: stored.fileName,
      fileType,
      fileSize,
      dataUrl: stored.provider === "db" ? dataUrl : null,
      storageProvider: stored.provider,
      storageKey: stored.storageKey,
      description: text(input.description) || null,
      userId: actor?.userId ?? null,
      userName: actor?.displayName ?? null,
    },
  );
  return touchAndRecalculate(projectId, actor);
}

export async function deleteSettlementAttachment(projectId: string, attachmentId: string, actor: OperationActor | null) {
  const project = await getProject(projectId);
  const rows = await queryRows<SettlementAttachment>("SELECT * FROM merge_po_settlement_attachments WHERE id=:id AND projectId=:projectId LIMIT 1", { id: attachmentId, projectId });
  if (rows[0]) {
    const { deleteFileObject } = await import("./file-storage-service");
    await deleteFileObject(rows[0] as unknown as Record<string, unknown>);
  }
  await execute("DELETE FROM merge_po_settlement_attachments WHERE id=:id AND projectId=:projectId", { id: attachmentId, projectId });
  return touchAndRecalculate(projectId, actor);
}

export async function findSettlementAttachment(projectId: string, invoiceId: string | null, attachmentId: string) {
  const rows = await queryRows<SettlementAttachment>("SELECT * FROM merge_po_settlement_attachments WHERE id=:id AND projectId=:projectId LIMIT 1", { id: attachmentId, projectId });
  const attachment = rows[0];
  if (!attachment || (invoiceId && attachment.invoiceId !== invoiceId)) throw new Error("附件不存在");
  return { ...normalizeAttachment(attachment), dataUrl: attachment.dataUrl || "" };
}

export async function changeSettlementStatus(projectId: string, nextStatus: SettlementProjectStatus, actor: OperationActor | null) {
  const project = await getProject(projectId);
  const status = normalizeSettlementStatus(nextStatus);
  if (status === project.status) return getSettlementProjectDetail(projectId);
  if (project.status === "purchasing") {
    if (status !== "procurement_completed") throw new Error("当前状态只能进入采购完成");
    const detail = await getSettlementProjectDetail(projectId);
    if (!detail.items.length || detail.items.some((item) => !item.ordered)) throw new Error("所有采购明细完成后才能进入采购完成");
  } else if (project.status === "procurement_completed") {
    if (status !== "accepting") throw new Error("当前状态只能进入验收中");
  } else if (project.status === "accepting") {
    if (status !== "acceptance_completed") throw new Error("当前状态只能进入验收完成");
  } else if (project.status === "acceptance_completed") {
    if (status !== "closed") throw new Error("当前状态只能进入已完结");
  } else {
    throw new Error("项目结算状态流转不合法");
  }
  const fields: Row = { id: projectId, status };
  const assignments = ["status = :status"];
  if (status === "procurement_completed") { assignments.push("procurementCompletedAt = CURRENT_TIMESTAMP"); }
  if (status === "accepting") { assignments.push("acceptanceStartedAt = CURRENT_TIMESTAMP"); }
  if (status === "acceptance_completed") { assignments.push("acceptanceCompletedAt = CURRENT_TIMESTAMP"); }
  if (status === "closed") { assignments.push("closedAt = CURRENT_TIMESTAMP"); Object.assign(fields, actorFields(actor, "confirm")); assignments.push("confirmedByUserId=:confirmedByUserId", "confirmedByName=:confirmedByName", "confirmedAt=:confirmedAt"); }
  if (actor) assignments.push("updatedByUserId=:updatedByUserId", "updatedByName=:updatedByName");
  await execute(`UPDATE merge_po_settlement_projects SET ${assignments.join(", ")} WHERE id=:id`, { ...fields, ...(actor ? { updatedByUserId: actor.userId, updatedByName: actor.displayName } : {}) });
  return getSettlementProjectDetail(projectId);
}

export async function deleteSettlementProject(projectId: string, actor: OperationActor | null) {
  const project = await getProject(projectId); assertEditable(project);
  await execute("DELETE FROM merge_po_settlement_attachments WHERE projectId=:projectId", { projectId });
  await execute("DELETE FROM merge_po_settlement_invoices WHERE projectId=:projectId", { projectId });
  await execute("DELETE FROM merge_po_settlement_sales WHERE projectId=:projectId", { projectId });
  await execute("DELETE FROM merge_po_settlement_expenses WHERE projectId=:projectId", { projectId });
  await execute("DELETE FROM merge_po_settlement_items WHERE projectId=:projectId", { projectId });
  await execute("DELETE FROM merge_po_settlement_projects WHERE id=:projectId", { projectId });
  void actor;
}

function projectExportRow(project: SettlementProject) {
  return {
    项目单号: project.projectNo,
    报价单号: project.quotationNo,
    客户: project.customerName || "",
    承接单位: project.contractingUnitName || "",
    负责人: project.businessOwnerName || "待分配",
    项目名称: project.projectName || project.remark || "",
    "采购成本（未税 USD）": project.quotedPurchaseCostUsd,
    "已采购成本（未税 USD）": project.purchasedCostUsd,
    "销售收入（未税 USD）": project.quotedSalesRevenueUsd,
    "已销售收入（含税 USD）": project.receivedRevenueTaxIncludedUsd,
    "已销售收入（未税 USD）": project.receivedRevenueUsd,
    "项目毛利（未税 USD）": project.grossProfitUsd,
    状态: settlementStatusLabel(project.status),
    创建人: project.createdByName || "",
    修改人: project.updatedByName || "",
    确认人: project.confirmedByName || "",
  };
}

function workbookBuffer(sheets: Record<string, Array<Record<string, unknown>>>) {
  const workbook = XLSX.utils.book_new();
  for (const [name, rows] of Object.entries(sheets)) XLSX.utils.book_append_sheet(workbook, XLSX.utils.json_to_sheet(rows), name.slice(0, 31));
  return XLSX.write(workbook, { type: "buffer", bookType: "xlsx" });
}

export async function exportSettlementProjects(
  params: URLSearchParams,
  options?: { currentOwnerOpenId?: string },
) {
  const query = new URLSearchParams(params);
  query.delete("page");
  query.delete("pageSize");
  query.set("pageSize", "100");
  const items: SettlementProject[] = [];
  let page = 1;
  let total = 0;
  do {
    query.set("page", String(page));
    const result = await listSettlementProjects(query, options);
    items.push(...result.items);
    total = result.total;
    page += 1;
    if (!result.items.length) break;
  } while (items.length < total);
  return workbookBuffer({ 项目结算: items.map(projectExportRow) });
}

export async function exportSettlementProject(projectId: string) {
  const detail = await getSettlementProjectDetail(projectId);
  return workbookBuffer({
    项目结算: [projectExportRow(detail.project)],
    采购明细: detail.items.map((item) => ({ 产品编码: item.productCode, 产品名称: item.productName, 品牌: item.brand || "", 计划数量: item.plannedQty, 采购数量: item.purchaseQty, 采购单价: item.purchaseUnitPrice, 币种: item.currency, 价格方式: item.priceType === "tax_included" ? "含税价" : "未税价", 税率: item.taxRate, "已采购成本（未税 USD）": item.purchasedCostUsd, 发票号: item.invoiceNo || "" })),
    其他成本费用: detail.expenses.map((item) => ({ 类型: item.type, 说明: item.description || "", 金额: item.amount, 币种: item.currency, 价格方式: item.priceType === "tax_included" ? "含税价" : "未税价", 税率: item.taxRate, "成本（未税 USD）": item.costUsd, 发票号: item.invoiceNo || "" })),
    销售收入: detail.sales.map((item) => ({ 说明: item.description || "", 金额: item.amount, 币种: item.currency, 价格方式: item.priceType === "tax_included" ? "含税价" : "未税价", 税率: item.taxRate, "收入（含税 USD）": item.receivedRevenueTaxIncludedUsd, "收入（未税 USD）": item.receivedRevenueUsd, 收款日期: item.receivedAt || "", 银行流水号: item.bankSerialNo || "", 发票号: item.invoiceNo || "" })),
    发票管理: detail.invoices.map((item) => ({ 类型: item.type === "income" ? "收入" : "成本", 账期: item.accountPeriod || "", 应收日期: item.receivableDate || "", 实收日期: item.actualReceiptDate || "", 银行流水号: item.bankSerialNo || "", 发票号: item.invoiceNo || "", 发票总额: item.invoiceTotal, 发票未税金额: item.invoiceTaxExcludedTotal, 税率: item.taxRate, 发票税额: item.invoiceTaxAmount, 币种: item.currency, 汇率: item.exchangeRate, "USD金额": item.usdAmount, 是否支付: item.isPaid ? "是" : "否", 是否开票: item.isInvoiced ? "是" : "否" })),
    附件管理: detail.attachments.map((item) => ({ 文件名: item.fileName, 类型: item.fileType || "", 大小: item.fileSize, 说明: item.description || "", 上传人: item.uploadedByName || "", 上传时间: item.uploadedAt })),
  });
}

const settlementItemImportFields = [
  ["明细ID", "系统明细ID，建议保留，用于精确匹配"],
  ["产品编码", "按产品编码匹配未采购明细"],
  ["产品名称", "仅供核对，导入时以系统明细为准"],
  ["品牌", "仅供核对，导入时以系统明细为准"],
  ["报价数量（系统）", "系统报价数量，导入时不会覆盖"],
  ["采购数量", "留空时默认使用报价数量"],
  ["采购币种", "支持 CNY、USD、MXN"],
  ["采购单价", "采购单价，可为0"],
  ["价格方式", "填写未税价或含税价"],
  ["税率（%）", "采购税率百分比"],
  ["发票号", "可选"],
] as const;

function settlementItemExportRow(item: SettlementItem) {
  return {
    明细ID: item.id,
    产品编码: item.productCode,
    产品名称: item.productName,
    品牌: item.brand || "",
    "报价数量（系统）": item.plannedQty,
    采购数量: item.purchaseQty || item.plannedQty,
    采购币种: item.currency,
    采购单价: item.purchaseUnitPrice,
    价格方式: item.priceType === "tax_included" ? "含税价" : "未税价",
    "税率（%）": item.taxRate,
    发票号: item.invoiceNo || "",
  };
}

function settlementWorkbook(sheetName: string, rows: Array<Record<string, unknown>>) {
  const workbook = XLSX.utils.book_new();
  const worksheet = XLSX.utils.json_to_sheet(rows);
  worksheet["!cols"] = Object.keys(rows[0] ?? {}).map((label) => ({ wch: Math.max(14, label.length + 6) }));
  XLSX.utils.book_append_sheet(workbook, worksheet, sheetName);
  return XLSX.write(workbook, { type: "buffer", bookType: "xlsx" });
}

export async function exportUnpurchasedSettlementItems(projectId: string) {
  const detail = await getSettlementProjectDetail(projectId);
  const rows = detail.unpurchasedItems.map(settlementItemExportRow);
  return settlementWorkbook("未采购商品", rows.length ? rows : [Object.fromEntries(settlementItemImportFields.map(([label]) => [label, ""]))]);
}

export function settlementItemsTemplate() {
  const headers = Object.fromEntries(settlementItemImportFields.map(([label]) => [label, ""]));
  const notes = Object.fromEntries(settlementItemImportFields.map(([label, note]) => [label, note]));
  return settlementWorkbook("未采购商品", [headers, notes]);
}

type SettlementItemImportFailure = { rowNumber: number; primaryKey: string; error: string };

export async function importUnpurchasedSettlementItems(projectId: string, sourceRows: Array<Record<string, unknown>>, actor: OperationActor | null) {
  const project = await getProject(projectId);
  assertPurchasingEditable(project);
  const items = await queryRows<SettlementItem>(
    "SELECT * FROM merge_po_settlement_items WHERE projectId = :projectId ORDER BY lineNo, createdAt, id",
    { projectId },
  );
  const byId = new Map(items.map((item) => [item.id, item]));
  const byCode = new Map<string, SettlementItem[]>();
  for (const item of items) {
    if (!item.ordered && text(item.productCode)) byCode.set(text(item.productCode), [...(byCode.get(text(item.productCode)) ?? []), item]);
  }

  const failed: SettlementItemImportFailure[] = [];
  let success = 0;
  for (const [index, source] of sourceRows.entries()) {
    const itemId = text(source["明细ID"] ?? source.itemId ?? source.id);
    const productCode = text(source["产品编码"] ?? source.productCode);
    const primaryKey = itemId || productCode;
    try {
      if (!primaryKey) throw new Error("明细ID和产品编码至少填写一个");
      const codeMatches = productCode ? (byCode.get(productCode) ?? []) : [];
      const target = itemId ? byId.get(itemId) : codeMatches.length === 1 ? codeMatches[0] : undefined;
      if (itemId && (!target || target.projectId !== projectId)) throw new Error("未找到对应的项目结算明细");
      if (target?.ordered) throw new Error("已采购明细不能通过未采购模板导入");
      if (!target && codeMatches.length > 1) throw new Error("该产品编码对应多条未采购明细，请保留明细ID");
      if (!target) throw new Error("未找到对应的未采购明细");

      const importedQuantity = source["采购数量"] ?? source.purchaseQty;
      const purchaseQty = String(importedQuantity ?? "").trim() === "" ? numeric(target.plannedQty) : numeric(importedQuantity);
      if (purchaseQty <= 0) throw new Error("采购数量必须大于0");
      const importedCurrency = text(source["采购币种"] ?? source.currency);
      const currency = importedCurrency || (validCurrency(target.currency) ? target.currency : "USD");
      if (!validCurrency(currency)) throw new Error("采购币种只能填写CNY、USD或MXN");
      const importedPriceType = text(source["价格方式"] ?? source.priceType);
      const priceType = !importedPriceType || importedPriceType === "未税价" || importedPriceType === "tax_excluded"
        ? "tax_excluded"
        : importedPriceType === "含税价" || importedPriceType === "tax_included" ? "tax_included" : "";
      if (!priceType) throw new Error("价格方式只能填写未税价或含税价");
      const importedPrice = source["采购单价"] ?? source.purchaseUnitPrice;
      const purchaseUnitPrice = String(importedPrice ?? "").trim() === "" ? numeric(target.purchaseUnitPrice) : numeric(importedPrice);
      if (purchaseUnitPrice < 0) throw new Error("采购单价不能小于0");
      const importedTaxRate = source["税率（%）"] ?? source.taxRate;
      const taxRate = String(importedTaxRate ?? "").trim() === "" ? numeric(target.taxRate) : numeric(importedTaxRate);
      if (taxRate < 0) throw new Error("税率不能小于0");
      const invoiceNo = String(source["发票号"] ?? source.invoiceNo ?? "").trim() || target.invoiceNo || null;
      await execute(
        `UPDATE merge_po_settlement_items
            SET purchaseQty=:purchaseQty, purchaseUnitPrice=:purchaseUnitPrice, currency=:currency,
                priceType=:priceType, taxRate=:taxRate, invoiceNo=:invoiceNo
          WHERE id=:id AND projectId=:projectId AND ordered=0`,
        { id: target.id, projectId, purchaseQty: Math.trunc(purchaseQty), purchaseUnitPrice, currency, priceType, taxRate, invoiceNo },
      );
      success += 1;
    } catch (error) {
      failed.push({ rowNumber: index + 2, primaryKey, error: error instanceof Error ? error.message : String(error) });
    }
  }
  if (success) await touchAndRecalculate(projectId, actor);
  return { total: sourceRows.length, success, failed };
}
