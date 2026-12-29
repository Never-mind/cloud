"use client";

import { StatusSwitch } from "./status-switch";
import { updateInvoiceReviewAmounts } from "@/lib/invoice-review";

import { ChangeEvent, ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, Banknote, Check, Download, FilePlus2, FileUp, Paperclip, Pencil, ReceiptText, Save, ScanLine, Trash2 } from "lucide-react";
import { useParams } from "next/navigation";
import { postWorkspaceMessage } from "@/lib/tab-workspace";
import { formatDisplayValue, formatMoneyValue } from "@/lib/display-format";
import { paymentApprovalStatusClass, paymentApprovalStatusLabel } from "@/lib/payment-approval-status";
import { calculateSettlementPurchaseAmounts, summarizeSettlementPurchases } from "@/lib/settlement-purchase-summary";
import { calculateSettlementEntryAmounts, summarizeSettlementEntries } from "@/lib/settlement-entry-summary";
import { AuditInfoBar, Button, IconButton, IconLink, Input, Panel, Select, UploadIconButton } from "./ui";
import { NumberInput } from "./number-input";
import { SearchSelect } from "./search-select";
import { confirmDialog } from "./app-dialog";
import { InvoiceDraftModal, type InvoiceDraftMode } from "./invoice-draft-modal";
import { InvoiceRecognizeModal } from "./invoice-recognize-modal";
import { CostPaymentApprovalModal } from "./cost-payment-approval-modal";
import { SettlementChangeModal, type SettlementChangeItem, type SettlementChangeSummary } from "./settlement-change-modal";
import type { RecognizedInvoiceForm } from "@/lib/invoice-recognition-service";
import { LoadingBlock } from "./table-state";
import { PaginationBar } from "./pagination-bar";
import { StickyTable } from "./sticky-table";
import { TableColumnMenu, type TableFilterOption, type TableSortOrder } from "./table-column-menu";
import { fetchAllEntityRows } from "@/lib/client-entity-fetch";
import { normalizeDateOnlyValue } from "@/lib/date-only";
import { BusinessOwnerPicker, type BusinessOwnerValue } from "./business-owner-picker";
import { OpportunitySearchSelect, type OpportunityOption } from "./opportunity-search-select";
import { useWorkspaceDataRefresh } from "@/lib/workspace-events";
import { FormErrorNotice } from "./form-error-notice";

type Item = {
  id: string; productCode: string; productName: string; brand: string | null; plannedQty: number; purchaseQty: number;
  purchaseUnitPrice: number; currency: string; priceType: string; taxRate: number; quotedWarehouseCostUsd: number;
  quotedSalesRevenueUsd: number; purchasedCostUsd: number; invoiceNo: string | null; ordered: boolean;
  source: string; cancelledAt: string | null; cancelReason: string | null; changeNote: string | null;
  createdAt: string; updatedAt: string;
};
type Expense = { id: string; type: string; description: string | null; amount: number; currency: string; priceType: string; taxRate: number; costUsd: number; invoiceNo: string | null; createdAt: string; updatedAt: string };
type Sale = { id: string; description: string | null; amount: number; currency: string; priceType: string; taxRate: number; receivedRevenueTaxIncludedUsd: number; receivedRevenueUsd: number; invoiceNo: string | null; receivedAt: string | null; bankSerialNo?: string | null; createdAt: string; updatedAt: string };
type Attachment = { id: string; projectId: string; invoiceId: string | null; fileName: string; fileType: string | null; fileSize: number; description: string | null; uploadedByName: string | null; uploadedAt: string; createdAt: string; updatedAt: string };
type Invoice = { id: string; type: string; accountPeriod: string | null; accountingDate: string | null; companyEntity: string | null; invoiceEntity: string | null; companyEntityId: string | null; invoiceEntityId: string | null; invoiceEntityType: "supplier" | "customer" | null; invoiceDate: string | null; invoiceNo: string | null; taxUuid: string | null; invoiceTotal: number; invoiceTaxExcludedTotal: number; taxRate: number; invoiceTaxAmount: number; currency: string; exchangeRate: number; usdAmount: number; receivableDate: string | null; actualReceiptDate: string | null; bankSerialNo?: string | null; isPaid: boolean; isInvoiced: boolean; paymentApprovalStatus?: string | null; paymentApprovalNo?: string | null; paymentApprovalCostProject?: string | null; paymentConfirmedAt?: string | null; attachments?: Attachment[]; createdAt: string; updatedAt: string };
type Project = { id: string; projectNo: string; quotationId: string; quotationNo: string; projectName: string | null; customerId: string | null; customerName: string | null; opportunityId: string | null; opportunityName: string | null; contractingUnitName: string | null; remark: string | null; exchangeRateUsd: number; exchangeRateMxn: number; quotedPurchaseCostUsd: number; purchasedCostUsd: number; quotedSalesRevenueUsd: number; receivedRevenueTaxIncludedUsd: number; receivedRevenueUsd: number; grossProfitUsd: number; status: string; businessOwnerName?: string; businessOwnerSource?: string; businessOwners?: Array<{ ownerOpenId: string; ownerName: string; source: string; isPrimary: boolean }>; createdByName: string | null; updatedByName: string | null; confirmedByName: string | null; createdAt: string; updatedAt: string; confirmedAt: string | null; procurementCompletedAt: string | null; acceptanceStartedAt: string | null; acceptanceCompletedAt: string | null; closedAt: string | null };

function projectOwnerValues(project: Project): BusinessOwnerValue[] {
  if (Array.isArray(project.businessOwners)) {
    return project.businessOwners.map((owner) => ({ openId: owner.ownerOpenId, name: owner.ownerName })).filter((owner) => owner.openId);
  }
  const ids = String((project as unknown as Record<string, unknown>).businessOwnerOpenId ?? "").split(",").filter(Boolean);
  const names = String(project.businessOwnerName ?? "").split("、");
  return ids.map((openId, index) => ({ openId, name: names[index] || openId }));
}
type Detail = { project: Project; items: Item[]; summary: SettlementChangeSummary; unpurchasedItems: Item[]; purchasedItems: Item[]; expenses: Expense[]; sales: Sale[]; invoices: Invoice[]; attachments: Attachment[] };
type TableRow = Record<string, unknown>;
type Row = TableRow & { id?: string };
type TableKey = "unpurchased" | "purchased" | "expenses" | "sales" | "invoices" | "attachments";
type TableState = { sortField: string; sortOrder: TableSortOrder; filters: Record<string, string[]> };
type PageState = Record<TableKey, number>;
type PageSizeState = Record<TableKey, number>;

type Column = { key: string; label: string; type?: string; sortable?: boolean; filterable?: boolean };

const currencies = ["CNY", "USD", "MXN"];
const blankExpense = { type: "first_mile_freight", description: "", amount: "", currency: "CNY", priceType: "tax_included", taxRate: "0", invoiceNo: "" };
const blankSale = { description: "", amount: "", currency: "USD", priceType: "tax_included", taxRate: "0", invoiceNo: "", bankSerialNo: "", receivedAt: new Date().toISOString().slice(0, 10) };
const blankInvoice = { amountExcludingTax: "", taxAmount: "", type: "cost", accountPeriod: "", accountingDate: "", companyEntity: "", invoiceEntity: "", companyEntityId: "", invoiceEntityId: "", invoiceEntityType: "", invoiceDate: "", invoiceNo: "", taxUuid: "", invoiceTotal: "", taxRate: "0", currency: "CNY", exchangeRate: "1", receivableDate: "", actualReceiptDate: "", bankSerialNo: "", isPaid: false, isInvoiced: false };

const columns: Record<TableKey, Column[]> = {
  unpurchased: [
    { key: "source", label: "来源", sortable: true, filterable: true },
    { key: "productCode", label: "产品编码", sortable: true, filterable: true }, { key: "productName", label: "产品名称", sortable: true, filterable: true }, { key: "brand", label: "品牌", sortable: true, filterable: true },
    { key: "plannedQty", label: "报价数量", type: "number", sortable: true, filterable: true }, { key: "purchaseQty", label: "采购数量", type: "number", sortable: true, filterable: true }, { key: "purchaseUnitPrice", label: "采购单价", type: "money", sortable: true, filterable: true },
    { key: "currency", label: "币种", sortable: true, filterable: true }, { key: "priceType", label: "价格方式", sortable: true, filterable: true }, { key: "taxRate", label: "税率(%)", type: "money", sortable: true, filterable: true }, { key: "invoiceNo", label: "发票号", sortable: true, filterable: true },
    { key: "createdAt", label: "创建时间", type: "datetime", sortable: true, filterable: true }, { key: "updatedAt", label: "更新时间", type: "datetime", sortable: true, filterable: true },
  ],
  purchased: [
    { key: "source", label: "来源", sortable: true, filterable: true },
    { key: "productCode", label: "产品编码", sortable: true, filterable: true }, { key: "productName", label: "产品名称", sortable: true, filterable: true }, { key: "brand", label: "品牌", sortable: true, filterable: true },
    { key: "plannedQty", label: "报价数量", type: "number", sortable: true, filterable: true }, { key: "purchaseQty", label: "采购数量", type: "number", sortable: true, filterable: true }, { key: "purchaseUnitPrice", label: "采购单价", type: "money", sortable: true, filterable: true },
    { key: "currency", label: "币种", sortable: true, filterable: true }, { key: "priceType", label: "价格方式", sortable: true, filterable: true }, { key: "taxRate", label: "税率(%)", type: "money", sortable: true, filterable: true }, { key: "invoiceNo", label: "发票号", sortable: true, filterable: true },
    { key: "createdAt", label: "创建时间", type: "datetime", sortable: true, filterable: true }, { key: "updatedAt", label: "更新时间", type: "datetime", sortable: true, filterable: true },
  ],
  expenses: [
    { key: "type", label: "费用类型", sortable: true, filterable: true }, { key: "description", label: "说明", sortable: true, filterable: true }, { key: "amount", label: "金额", type: "money", sortable: true, filterable: true }, { key: "currency", label: "币种", sortable: true, filterable: true },
    { key: "priceType", label: "价格方式", sortable: true, filterable: true }, { key: "taxRate", label: "税率(%)", type: "money", sortable: true, filterable: true }, { key: "invoiceNo", label: "发票号", sortable: true, filterable: true }, { key: "createdAt", label: "创建时间", type: "datetime", sortable: true, filterable: true }, { key: "updatedAt", label: "更新时间", type: "datetime", sortable: true, filterable: true },
  ],
  sales: [
    { key: "description", label: "收入说明", sortable: true, filterable: true }, { key: "amount", label: "金额", type: "money", sortable: true, filterable: true }, { key: "currency", label: "币种", sortable: true, filterable: true }, { key: "priceType", label: "价格方式", sortable: true, filterable: true },
    { key: "taxRate", label: "税率(%)", type: "money", sortable: true, filterable: true }, { key: "invoiceNo", label: "发票号", sortable: true, filterable: true }, { key: "receivedAt", label: "收款日期", type: "date", sortable: true, filterable: true }, { key: "bankSerialNo", label: "银行流水号", sortable: true, filterable: true }, { key: "createdAt", label: "创建时间", type: "datetime", sortable: true, filterable: true }, { key: "updatedAt", label: "更新时间", type: "datetime", sortable: true, filterable: true },
  ],
  invoices: [
    { key: "type", label: "类型", sortable: true, filterable: true }, { key: "accountPeriod", label: "账期", type: "date", sortable: true, filterable: true }, { key: "accountingDate", label: "财务记账日期", type: "date", sortable: true, filterable: true }, { key: "companyEntity", label: "承接单位", sortable: true, filterable: true }, { key: "invoiceEntity", label: "供应商/客户", sortable: true, filterable: true }, { key: "invoiceDate", label: "发票日期", type: "date", sortable: true, filterable: true }, { key: "receivableDate", label: "预计收/付款日期", type: "date", sortable: true, filterable: true }, { key: "actualReceiptDate", label: "实际收/付款日期", type: "date", sortable: true, filterable: true },
  { key: "bankSerialNo", label: "银行流水号", sortable: true, filterable: true }, { key: "invoiceNo", label: "发票号", sortable: true, filterable: true },
    { key: "currency", label: "发票币种", sortable: true, filterable: true }, { key: "paymentApprovalStatus", label: "审批状态" }, { key: "isPaid", label: "是否支付", sortable: true, filterable: true }, { key: "isInvoiced", label: "是否开票", sortable: true, filterable: true }, { key: "createdAt", label: "创建时间", type: "datetime", sortable: true, filterable: true }, { key: "updatedAt", label: "更新时间", type: "datetime", sortable: true, filterable: true },
  ],
  attachments: [
    { key: "fileName", label: "文件名", sortable: true, filterable: true }, { key: "fileType", label: "类型", sortable: true, filterable: true }, { key: "fileSize", label: "大小", type: "fileSize", sortable: true, filterable: true }, { key: "description", label: "说明", sortable: true, filterable: true }, { key: "uploadedByName", label: "上传人", sortable: true, filterable: true }, { key: "uploadedAt", label: "上传时间", type: "datetime", sortable: true, filterable: true },
  ],
};

const initialTableState = (): Record<TableKey, TableState> => Object.fromEntries((Object.keys(columns) as TableKey[]).map((key) => [key, { sortField: "", sortOrder: "", filters: {} }])) as Record<TableKey, TableState>;
const initialPageState: PageState = { unpurchased: 1, purchased: 1, expenses: 1, sales: 1, invoices: 1, attachments: 1 };
const initialPageSizeState: PageSizeState = { unpurchased: 10, purchased: 10, expenses: 10, sales: 10, invoices: 10, attachments: 10 };

const invoiceDataColumns: Column[] = [
  { key: "type", label: "类型", sortable: true, filterable: true },
  { key: "accountPeriod", label: "账期", type: "date", sortable: true, filterable: true },
  { key: "accountingDate", label: "财务记账日期", type: "date", sortable: true, filterable: true },
  { key: "companyEntity", label: "承接单位", sortable: true, filterable: true },
  { key: "invoiceEntity", label: "供应商/客户", sortable: true, filterable: true },
  { key: "invoiceDate", label: "发票日期", type: "date", sortable: true, filterable: true },
  { key: "receivableDate", label: "预计收/付款日期", type: "date", sortable: true, filterable: true },
  { key: "actualReceiptDate", label: "实际收/付款日期", type: "date", sortable: true, filterable: true },
  { key: "bankSerialNo", label: "银行流水号", sortable: true, filterable: true },
  { key: "invoiceNo", label: "发票号", sortable: true, filterable: true },
  { key: "invoiceTotal", label: "发票总额", type: "money", sortable: true, filterable: true },
  { key: "invoiceTaxExcludedTotal", label: "发票不含税总额", type: "money", sortable: true, filterable: true },
  { key: "taxRate", label: "税率(%)", type: "money", sortable: true, filterable: true },
  { key: "invoiceTaxAmount", label: "发票税金", type: "money", sortable: true, filterable: true },
  { key: "currency", label: "发票币种", sortable: true, filterable: true },
  { key: "exchangeRate", label: "发票汇率", type: "money", sortable: true, filterable: true },
  { key: "paymentApprovalStatus", label: "审批状态" },
  { key: "isPaid", label: "是否确认", sortable: true, filterable: true },
  { key: "isInvoiced", label: "是否开票", sortable: true, filterable: true },
  { key: "usdAmount", label: "USD金额", type: "money", sortable: true, filterable: true },
];

const invoiceAuditColumns: Column[] = [
  { key: "createdAt", label: "创建时间", type: "datetime", sortable: true, filterable: true },
  { key: "updatedAt", label: "更新时间", type: "datetime", sortable: true, filterable: true },
];

export function SettlementProjectDetailWorkspace() {
  const { id } = useParams<{ id: string }>();
  const projectId = decodeURIComponent(id || "");
  const [detail, setDetail] = useState<Detail | null>(null);
  const [tab, setTab] = useState<"detail" | "invoices" | "attachments">("detail");
  const [selected, setSelected] = useState<string[]>([]);
  const [itemDrafts, setItemDrafts] = useState<Record<string, Record<string, string>>>({});
  const [expenseDraft, setExpenseDraft] = useState({ ...blankExpense });
  const [saleDraft, setSaleDraft] = useState({ ...blankSale });
  const [invoiceDraft, setInvoiceDraft] = useState({ ...blankInvoice });
  const [editingExpense, setEditingExpense] = useState<Record<string, Record<string, string>>>({});
  const [editingSale, setEditingSale] = useState<Record<string, Record<string, string>>>({});
  const [editingItemRows, setEditingItemRows] = useState<Record<string, boolean>>({});
  const [editingInvoice, setEditingInvoice] = useState<Record<string, Record<string, string | boolean>>>({});
  const [invoicePartners, setInvoicePartners] = useState<{ suppliers: Row[]; customers: Row[]; undertakingUnits: Row[] }>({ suppliers: [], customers: [], undertakingUnits: [] });
  const [tableStates, setTableStates] = useState<Record<TableKey, TableState>>(initialTableState);
  const [pages, setPages] = useState<PageState>(initialPageState);
  const [pageSizes, setPageSizes] = useState<PageSizeState>(initialPageSizeState);
  const [attachmentDescription, setAttachmentDescription] = useState("");
  const [invoiceAttachmentDescriptions, setInvoiceAttachmentDescriptions] = useState<Record<string, string>>({});
  const [importingItems, setImportingItems] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  /** 集采开票弹层：来源是项目下的收入发票行（没有就先按预计收入补一条未开票收入行）。 */
  const [issueModal, setIssueModal] = useState<{ mode: InvoiceDraftMode; sourceId: string } | null>(null);
  /** 上传发票识别：识别确认后直接写进下方发票明细，不再经过顶部表单 */
  const [recognizeOpen, setRecognizeOpen] = useState(false);
  /** 客户变更登记弹层（追加行 / 标记客户取消 / 撤销取消） */
  const [changeModalOpen, setChangeModalOpen] = useState(false);

  function applyDetail(next: Detail) {
    setDetail(next);
    setItemDrafts(Object.fromEntries(next.items.map((item) => [item.id, draftItem(item)])));
    setEditingExpense({});
    setEditingSale({});
    setEditingItemRows({});
    setEditingInvoice({});
    setSelected([]);
    setPages((current) => ({ ...current, unpurchased: 1, purchased: 1, expenses: 1, sales: 1, invoices: 1, attachments: Math.min(current.attachments, 1) }));
  }

  async function load() {
    if (!projectId) return;
    try {
      const response = await fetch(`/api/po/settlement-projects/${encodeURIComponent(projectId)}`, { cache: "no-store" });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error ?? "项目结算加载失败");
      applyDetail(data as Detail);
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : "项目结算加载失败");
    }
  }

  /**
   * 集采开票入口：先保证项目下有一行可开票的收入发票（没有就按预计收入补一条未开票行），
   * 再交给统一的开票弹层（本地开票 / 飞书审批开票），和华为云、算力走同一条链路。
   */
  async function openIssueInvoice(mode: InvoiceDraftMode) {
    setBusy(true); setError("");
    try {
      const response = await fetch(`/api/po/settlement-projects/${encodeURIComponent(projectId)}/invoices/issue-draft`, { method: "POST" });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error ?? "开票准备失败");
      const invoiceId = String(data.invoiceId ?? "");
      if (!invoiceId) throw new Error("开票准备失败");
      if (data.created) await load();
      setIssueModal({ mode, sourceId: invoiceId });
    } catch (issueError) {
      setError(issueError instanceof Error ? issueError.message : "开票准备失败");
    } finally {
      setBusy(false);
    }
  }

  // 开票往来方（供应商 / 客户 / 承接单位）的简称可能在别的标签页被改过，选项要能重新拉取
  const loadInvoicePartners = useCallback(() => Promise.all([
    fetchAllEntityRows<Row>("suppliers"),
    fetchAllEntityRows<Row>("customers"),
    fetchAllEntityRows<Row>("undertaking-units"),
  ]).then(([suppliers, customers, undertakingUnits]) => setInvoicePartners({ suppliers, customers, undertakingUnits })).catch(() => undefined), []);

  useEffect(() => { void load(); void loadInvoicePartners(); }, [projectId, loadInvoicePartners]);
  useEffect(() => {
    void fetch("/api/payments/cost-approval/other/sync", { cache: "no-store" }).catch(() => undefined);
  }, []);
  useWorkspaceDataRefresh(() => { void loadInvoicePartners(); });

  async function write(url: string, method: string, body?: unknown) {
    setBusy(true);
    setError("");
    try {
      const response = await fetch(url, { method, headers: body === undefined ? undefined : { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error ?? "保存失败");
      applyDetail(data as Detail);
      return data as Detail;
    } catch (writeError) {
      setError(writeError instanceof Error ? writeError.message : "保存失败");
      throw writeError;
    } finally {
      setBusy(false);
    }
  }

  const visible = useMemo(() => {
    if (!detail) return {} as Record<TableKey, TableRow[]>;
    return {
      unpurchased: transformRows(detail.unpurchasedItems as unknown as TableRow[], tableStates.unpurchased),
      purchased: transformRows(detail.purchasedItems as unknown as TableRow[], tableStates.purchased),
      expenses: transformRows(detail.expenses as unknown as TableRow[], tableStates.expenses),
      sales: transformRows(detail.sales as unknown as TableRow[], tableStates.sales),
      invoices: transformRows(detail.invoices as unknown as TableRow[], tableStates.invoices),
      attachments: transformRows(detail.attachments.filter((item) => !item.invoiceId) as unknown as TableRow[], tableStates.attachments),
    };
  }, [detail, tableStates]);

  if (!detail) return <Panel className="p-8 text-sm text-ink-3">{error || <LoadingBlock />}</Panel>;

  const project = detail.project;
  async function updateProjectOpportunity(option: OpportunityOption | null) {
    const opportunityId = String(option?.id ?? "").trim();
    if (opportunityId === String(project.opportunityId ?? "").trim()) return;
    try {
      await write(
        `/api/po/settlement-projects/${encodeURIComponent(projectId)}/opportunity`,
        "PUT",
        { opportunityId },
      );
      setNotice(opportunityId ? "关联商机已更新，并同步到报价单和客户PO" : "已清除关联商机");
    } catch {
      // write() 已把错误显示在页面顶部
    }
  }
  const readOnly = project.status === "closed";
  const nextStatus = project.status === "purchasing" ? "procurement_completed" : project.status === "procurement_completed" ? "accepting" : project.status === "accepting" ? "acceptance_completed" : project.status === "acceptance_completed" ? "closed" : "";
  const canCompleteProcurement = project.status === "purchasing" && detail.items.length > 0 && detail.items.every((item) => item.ordered);
  const unpurchasedPage = pageInfo(visible.unpurchased, pages.unpurchased, pageSizes.unpurchased, detail.unpurchasedItems as unknown as TableRow[]);
  const purchasedPage = pageInfo(visible.purchased, pages.purchased, pageSizes.purchased, detail.purchasedItems as unknown as TableRow[]);
  const expensesPage = pageInfo(visible.expenses, pages.expenses, pageSizes.expenses, detail.expenses as unknown as TableRow[]);
  const salesPage = pageInfo(visible.sales, pages.sales, pageSizes.sales, detail.sales as unknown as TableRow[]);
  const invoicesPage = pageInfo(visible.invoices, pages.invoices, pageSizes.invoices, detail.invoices as unknown as TableRow[]);
  const attachmentsPage = pageInfo(visible.attachments, pages.attachments, pageSizes.attachments, detail.attachments.filter((item) => !item.invoiceId) as unknown as TableRow[]);
  /** 已开票金额（未税 USD）：项目下已开票的收入发票合计，用来算未开票余额。 */
  const issuedIncomeUsd = moneyNumber(detail.invoices.filter((invoice) => invoice.type === "income" && invoice.isInvoiced).reduce((sum, invoice) => sum + (Number(invoice.usdAmount) || 0), 0));
  /** 报价原值 / 客户变更 / 结算合计的拆分（后端算好，前端只展示） */
  const changeSummary = detail.summary;
  const hasCustomerChange = changeSummary.changeItemCount > 0 || changeSummary.cancelledItemCount > 0;
  const changeBadgeText = [changeSummary.changeItemCount ? `追加 ${changeSummary.changeItemCount} 行` : "", changeSummary.cancelledItemCount ? `取消 ${changeSummary.cancelledItemCount} 行` : ""].filter(Boolean).join(" · ");
  const quoteProfitUsd = moneyNumber(changeSummary.quoteRevenueUsd - changeSummary.quoteCostUsd);
  const settledProfitUsd = moneyNumber(changeSummary.settledRevenueUsd - changeSummary.settledCostUsd);
  // 未开票余额按「结算收入（含客户变更）」算，允许为负表示已超开票
  const unbilledRevenueUsd = moneyNumber(changeSummary.settledRevenueUsd - issuedIncomeUsd);
  const marginText = (revenue: number, profit: number) => revenue > 0 ? `${((profit / revenue) * 100).toFixed(1)}%` : "-";
  const metricCells = (cells: Array<{ label: string; value: string; note?: string }>) => cells.map((cell) => <div className="border border-line-soft bg-surface-2 p-3" key={cell.label}><span className="block text-xs text-ink-3">{cell.label}</span><strong className="mt-1 block text-base text-ink">{cell.value}</strong>{cell.note ? <span className="mt-1 block text-xs text-[#8a6100]">{cell.note}</span> : null}</div>);

  async function orderItems() {
    if (!selected.length) { setError("请先选择要确认采购的明细"); return; }
    await write(`/api/po/settlement-projects/${encodeURIComponent(projectId)}/order`, "POST", { items: selected.map((itemId) => ({ itemId, ...itemDrafts[itemId], purchaseQty: Number(itemDrafts[itemId]?.purchaseQty || 0), purchaseUnitPrice: Number(itemDrafts[itemId]?.purchaseUnitPrice || 0), taxRate: Number(itemDrafts[itemId]?.taxRate || 0) })) });
  }

  async function importUnpurchasedItems(file: File) {
    setImportingItems(true);
    setError("");
    try {
      const formData = new FormData();
      formData.append("file", file);
      const response = await fetch(`/api/po/settlement-projects/${encodeURIComponent(projectId)}/items/import`, { method: "POST", body: formData });
      const data = await response.json().catch(() => ({})) as { total?: number; success?: number; failed?: Array<{ rowNumber: number; error: string }>; error?: string };
      if (!response.ok) throw new Error(data.error ?? "未采购商品导入失败");
      setNotice(`未采购商品导入完成：成功 ${data.success ?? 0}/${data.total ?? 0} 条${data.failed?.length ? `，失败 ${data.failed.length} 条` : ""}`);
      if (data.failed?.length) setError(data.failed.map((row) => `第${row.rowNumber}行：${row.error}`).join("；"));
      await load();
    } catch (importError) {
      setError(importError instanceof Error ? importError.message : "未采购商品导入失败");
    } finally {
      setImportingItems(false);
    }
  }

  async function changeStatus() {
    if (!nextStatus) return;
    if (nextStatus === "closed" && !await confirmDialog("确认完结该项目结算？完结后主从数据将变为只读。")) return;
    await write(`/api/po/settlement-projects/${encodeURIComponent(projectId)}/status`, "POST", { status: nextStatus });
  }

  async function addExpense() { await write(`/api/po/settlement-projects/${encodeURIComponent(projectId)}/expenses`, "POST", toExpense(expenseDraft)); setExpenseDraft({ ...blankExpense }); }
  async function addSale() { await write(`/api/po/settlement-projects/${encodeURIComponent(projectId)}/sales`, "POST", toSale(saleDraft)); setSaleDraft({ ...blankSale }); }
  async function addInvoice() { await write(`/api/po/settlement-projects/${encodeURIComponent(projectId)}/invoices`, "POST", toInvoice(invoiceDraft)); setInvoiceDraft({ ...blankInvoice }); }

  /**
   * 识别确认后直接落库：一条发票记录 + 原文件挂到该行的发票附件下。
   * 票面里没有的字段（记账日期、实收/实付日期）保持空白，不猜值。
   */
  async function saveRecognizedInvoice(form: RecognizedInvoiceForm, file: File) {
    const { recognitionFacts, ...confirmedForm } = form;
    const attachment = {
      fileName: file.name,
      fileType: file.type,
      fileSize: file.size,
      dataUrl: await fileToDataUrl(file),
      description: "识别发票原件",
    };
    await write(`/api/po/settlement-projects/${encodeURIComponent(projectId)}/invoices`, "POST", {
      ...toInvoice({ ...blankInvoice, ...confirmedForm, isInvoiced: true, isPaid: false, receivableDate: form.receivableDate }),
      taxUuid: form.taxUuid,
      recognitionFacts,
      attachment,
    });
    setRecognizeOpen(false);
  }

  async function toggleInvoiceStatus(invoiceId: string, field: "isPaid" | "isInvoiced", checked: boolean) {
    const invoice = detail?.invoices.find((item) => item.id === invoiceId);
    if (!invoice) return;
    const next = draftInvoice(invoice);
    if (invoice.type === "income" && field === "isPaid" && checked && !next.actualReceiptDate) {
      next.actualReceiptDate = new Date().toISOString().slice(0, 10);
    }
    await write(`/api/po/settlement-projects/${encodeURIComponent(projectId)}/invoices/${encodeURIComponent(invoiceId)}`, "PUT", { ...next, [field]: checked });
  }

  async function uploadAttachment(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0]; event.target.value = "";
    if (!file) return;
    await write(`/api/po/settlement-projects/${encodeURIComponent(projectId)}/attachments`, "POST", { fileName: file.name, fileType: file.type, fileSize: file.size, dataUrl: await fileToDataUrl(file), description: attachmentDescription });
    setAttachmentDescription("");
  }

  async function uploadInvoiceAttachment(invoiceId: string, event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0]; event.target.value = "";
    if (!file) return;
    await write(`/api/po/settlement-projects/${encodeURIComponent(projectId)}/invoices/${encodeURIComponent(invoiceId)}/attachments`, "POST", { fileName: file.name, fileType: file.type, fileSize: file.size, dataUrl: await fileToDataUrl(file), description: invoiceAttachmentDescriptions[invoiceId] || "" });
    setInvoiceAttachmentDescriptions((current) => ({ ...current, [invoiceId]: "" }));
  }

  function updateTableState(key: TableKey, patch: Partial<TableState>) {
    setTableStates((current) => ({ ...current, [key]: { ...current[key], ...patch } }));
    setPages((current) => ({ ...current, [key]: 1 }));
  }

  function openRoute(route: string, title: string) { postWorkspaceMessage({ type: "cloud-power:open-tab", route, title }); }

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center gap-3">
        <button className="inline-flex items-center gap-1 text-sm text-primary hover:underline" type="button" onClick={() => openRoute("/po/settlement-projects", "项目结算")}><ArrowLeft size={15} />返回项目结算</button>
        <span className="text-line">/</span><h1 className="text-xl font-medium text-ink">{project.projectNo}</h1><span className={`rounded px-2 py-1 text-xs ${statusClass(project.status)}`}>{statusLabel(project.status)}</span>
        <BusinessOwnerPicker compact entityId={project.id} entityType="settlement_project" moduleKey="project" onChanged={() => void load()} owners={projectOwnerValues(project)} source={project.businessOwnerSource} />
        <div className="ml-auto flex gap-2"><a className="inline-flex h-9 items-center gap-1 rounded border border-line bg-white px-3 text-sm text-ink-2 hover:opacity-85" href={`/api/po/settlement-projects/${encodeURIComponent(projectId)}/export`}><Download size={15} />导出</a>{nextStatus ? <Button tone={nextStatus === "closed" ? "success" : "primary"} disabled={busy || (nextStatus === "procurement_completed" && !canCompleteProcurement)} onClick={() => void changeStatus()}><Check size={15} />{nextStatus === "procurement_completed" ? "采购完成" : nextStatus === "accepting" ? "进入验收" : nextStatus === "acceptance_completed" ? "验收完成" : "完结项目"}</Button> : null}</div>
      </div>
      <FormErrorNotice message={error} />
      {notice ? <div className="border border-success-border bg-success-soft px-3 py-2 text-sm text-success-strong">{notice}</div> : null}
      <Panel>
        <div className="border-b border-line-soft p-4"><h2 className="font-medium text-ink">项目结算主单</h2></div>
        <SettlementStatusTimeline project={project} />
        <div className="grid gap-3 p-4 lg:grid-cols-2">
          <div className="overflow-hidden rounded border border-line-soft">
            <div className="flex items-center justify-between gap-2 border-b border-line-soft bg-[#f4f9ff] px-3 py-2">
              <span className="text-xs font-medium text-[#0b64c9]">报价预计<span className="ml-1 font-normal text-ink-3">（报价单原值）</span></span>
              {hasCustomerChange
                ? <button className="inline-flex items-center gap-1 rounded-full border border-[#f0d69a] bg-[#fff8ea] px-2 py-0.5 text-xs text-[#8a6100] hover:opacity-85" title="查看客户变更明细" type="button" onClick={() => setChangeModalOpen(true)}>客户变更 {changeBadgeText} ▾</button>
                : <button className="text-xs text-primary hover:underline" title="客户加减设备在这里登记" type="button" onClick={() => setChangeModalOpen(true)}>客户变更登记</button>}
            </div>
            <div className="grid grid-cols-2 gap-3 p-3">
              {metricCells([
                { label: "预计采购成本（未税 USD）", value: money(changeSummary.quoteCostUsd), note: hasCustomerChange ? `客户变更后 ${money(changeSummary.settledCostUsd)}` : "" },
                { label: "预计销售收入（未税 USD）", value: money(changeSummary.quoteRevenueUsd), note: hasCustomerChange ? `客户变更后 ${money(changeSummary.settledRevenueUsd)}` : "" },
                { label: "预计毛利（未税 USD）", value: money(quoteProfitUsd), note: hasCustomerChange ? `客户变更后 ${money(settledProfitUsd)}` : "" },
                { label: "预计毛利率", value: marginText(changeSummary.quoteRevenueUsd, quoteProfitUsd), note: hasCustomerChange ? `变更后 ${marginText(changeSummary.settledRevenueUsd, settledProfitUsd)}` : "" },
              ])}
            </div>
          </div>
          <div className="overflow-hidden rounded border border-line-soft">
            <div className="flex items-center justify-between gap-2 border-b border-line-soft bg-[#f4fbf7] px-3 py-2">
              <span className="text-xs font-medium text-[#1f7a4d]">实际执行<span className="ml-1 font-normal text-ink-3">（已发生）</span></span>
              {hasCustomerChange ? <button className="text-xs text-primary hover:underline" type="button" onClick={() => setChangeModalOpen(true)}>查看客户变更明细</button> : null}
            </div>
            <div className="grid grid-cols-2 gap-3 p-3">
              {metricCells([
                { label: "已采购成本（未税 USD）", value: money(project.purchasedCostUsd) },
                { label: "已确认收入（未税 USD）", value: money(project.receivedRevenueUsd) },
                { label: "已开票 ／ 未开票余额（未税）", value: `${money(issuedIncomeUsd)} ／ ${money(unbilledRevenueUsd)}`, note: unbilledRevenueUsd < 0 ? "已超开票" : hasCustomerChange ? "未开票按变更后收入算" : "" },
                { label: "实际毛利（未税 USD）", value: money(project.grossProfitUsd), note: `毛利率 ${marginText(project.receivedRevenueUsd, project.grossProfitUsd)}` },
              ])}
            </div>
          </div>
        </div>
        <div className="grid gap-3 border-t border-line-soft px-4 py-3 text-sm md:grid-cols-3">
          <div><span className="block text-xs text-ink-3">实际毛利 − 报价预计毛利</span><strong className="mt-1 block">{money(moneyNumber(project.grossProfitUsd - quoteProfitUsd))}</strong></div>
          {hasCustomerChange ? <div><span className="block text-xs text-ink-3">实际毛利 − 变更后毛利</span><strong className="mt-1 block">{money(moneyNumber(project.grossProfitUsd - settledProfitUsd))}</strong></div> : null}
          <div><span className="block text-xs text-ink-3">预计毛利率 → 实际毛利率</span><strong className="mt-1 block">{marginText(changeSummary.quoteRevenueUsd, quoteProfitUsd)} → {marginText(project.receivedRevenueUsd, project.grossProfitUsd)}</strong></div>
        </div>
        <div className="grid gap-3 border-t border-line-soft p-4 text-sm md:grid-cols-3">
          <Info label="报价单号" value={project.quotationNo} link={() => openRoute(`/quotation/list?keyword=${encodeURIComponent(project.quotationNo)}`, "报价列表")} />
          <Info label="客户" value={project.customerName || "-"} />
          <div>
            <span className="mb-1 block text-xs text-ink-3">关联商机</span>
            <OpportunitySearchSelect
              clearable
              customerId={project.customerId ?? ""}
              disabled={busy}
              selectedLabel={project.opportunityName ?? ""}
              value={project.opportunityId ?? ""}
              onChange={(option) => void updateProjectOpportunity(option)}
            />
          </div>
          <Info label="承接单位" value={project.contractingUnitName || "-"} />
          <Info label="项目名称" value={project.projectName || "-"} />
          <Info label="备注" value={project.remark || "-"} />
        </div>
      </Panel>
      <div className="flex border-b border-line"><TabButton active={tab === "detail"} onClick={() => setTab("detail")}>结算详情</TabButton><TabButton active={tab === "invoices"} onClick={() => setTab("invoices")}>发票管理（{detail.invoices.length}）</TabButton><TabButton active={tab === "attachments"} onClick={() => setTab("attachments")}>附件管理（{detail.attachments.filter((item) => !item.invoiceId).length}）</TabButton></div>
      {tab === "detail" ? <fieldset className="min-w-0"><DetailSections detail={detail} itemDrafts={itemDrafts} editingItemRows={editingItemRows} selected={selected} busy={busy} importingItems={importingItems} expenseDraft={expenseDraft} saleDraft={saleDraft} editingExpense={editingExpense} editingSale={editingSale} unpurchased={unpurchasedPage} purchased={purchasedPage} expenses={expensesPage} sales={salesPage} pageSizes={pageSizes} states={tableStates} onState={updateTableState} onPage={(key, page) => setPages((current) => ({ ...current, [key]: page }))} onPageSize={(key, pageSize) => { setPageSizes((current) => ({ ...current, [key]: pageSize })); setPages((current) => ({ ...current, [key]: 1 })); }} onSelect={setSelected} onItemChange={(itemId, key, value) => setItemDrafts((current) => ({ ...current, [itemId]: { ...current[itemId], [key]: value } }))} onEditItem={(itemId) => { const item = detail.purchasedItems.find((candidate) => candidate.id === itemId); if (!item) return; setItemDrafts((current) => ({ ...current, [itemId]: draftItem(item) })); setEditingItemRows((current) => ({ ...current, [itemId]: true })); }} onOrder={() => void orderItems()} onImportItems={(file) => void importUnpurchasedItems(file)} onSaveItem={(itemId) => void write(`/api/po/settlement-projects/${encodeURIComponent(projectId)}/items/${encodeURIComponent(itemId)}`, "PUT", { ...itemDrafts[itemId], purchaseQty: Number(itemDrafts[itemId]?.purchaseQty || 0), purchaseUnitPrice: Number(itemDrafts[itemId]?.purchaseUnitPrice || 0), taxRate: Number(itemDrafts[itemId]?.taxRate || 0) })} onReturn={(itemId) => void write(`/api/po/settlement-projects/${encodeURIComponent(projectId)}/items/${encodeURIComponent(itemId)}`, "DELETE")} onExpenseChange={(id, key, value) => setEditingExpense((current) => ({ ...current, [id]: { ...current[id], [key]: value } }))} onEditExpense={(entry) => setEditingExpense((current) => ({ ...current, [entry.id]: draftExpense(entry) }))} onSaleChange={(id, key, value) => setEditingSale((current) => ({ ...current, [id]: { ...current[id], [key]: value } }))} onEditSale={(entry) => setEditingSale((current) => ({ ...current, [entry.id]: draftSale(entry) }))} onSaveExpense={(id) => void write(`/api/po/settlement-projects/${encodeURIComponent(projectId)}/expenses/${encodeURIComponent(id)}`, "PUT", toExpense(editingExpense[id]))} onDeleteExpense={(id) => void write(`/api/po/settlement-projects/${encodeURIComponent(projectId)}/expenses/${encodeURIComponent(id)}`, "DELETE")} onSaveSale={(id) => void write(`/api/po/settlement-projects/${encodeURIComponent(projectId)}/sales/${encodeURIComponent(id)}`, "PUT", toSale(editingSale[id]))} onDeleteSale={(id) => void write(`/api/po/settlement-projects/${encodeURIComponent(projectId)}/sales/${encodeURIComponent(id)}`, "DELETE")} onExpenseDraftChange={(key, value) => setExpenseDraft((current) => ({ ...current, [key]: value }))} onSaleDraftChange={(key, value) => setSaleDraft((current) => ({ ...current, [key]: value }))} onAddExpense={() => void addExpense()} onAddSale={() => void addSale()} onOpenChangeModal={() => setChangeModalOpen(true)} /></fieldset> : null}
      {tab === "invoices" ? <div className="space-y-5"><fieldset className="min-w-0"><InvoiceSection invoices={invoicesPage} allInvoices={detail.invoices} pageSize={pageSizes.invoices} draft={invoiceDraft} editing={editingInvoice} partners={invoicePartners} busy={busy} readOnly={readOnly} attachmentDescriptions={invoiceAttachmentDescriptions} onAttachmentDescriptionChange={(invoiceId, value) => setInvoiceAttachmentDescriptions((current) => ({ ...current, [invoiceId]: value }))} onUpload={uploadInvoiceAttachment} onDeleteAttachment={(attachmentId) => void write(`/api/po/settlement-projects/${encodeURIComponent(projectId)}/attachments/${encodeURIComponent(attachmentId)}`, "DELETE")} state={tableStates.invoices} onState={(patch) => updateTableState("invoices", patch)} onPage={(page) => setPages((current) => ({ ...current, invoices: page }))} onPageSize={(pageSize) => { setPageSizes((current) => ({ ...current, invoices: pageSize })); setPages((current) => ({ ...current, invoices: 1 })); }} onDraftChange={(key, value) => setInvoiceDraft((current) => ({ ...current, [key]: value }))} onEditingChange={(id, key, value, patch) => setEditingInvoice((current) => ({ ...current, [id]: { ...current[id], [key]: value, ...patch } }))} onEdit={(invoice) => setEditingInvoice((current) => ({ ...current, [invoice.id]: draftInvoice(invoice) }))} onToggle={(id, field, checked) => void toggleInvoiceStatus(id, field, checked)} onAdd={() => void addInvoice()} onIssue={(mode) => void openIssueInvoice(mode)} onRecognize={() => setRecognizeOpen(true)} onSave={(id) => void write(`/api/po/settlement-projects/${encodeURIComponent(projectId)}/invoices/${encodeURIComponent(id)}`, "PUT", toInvoice(editingInvoice[id]))} onDelete={(id) => void write(`/api/po/settlement-projects/${encodeURIComponent(projectId)}/invoices/${encodeURIComponent(id)}`, "DELETE")} /></fieldset></div> : null}
       {tab === "attachments" ? <AttachmentSection readOnly={false} attachments={attachmentsPage} state={tableStates.attachments} onState={(patch) => updateTableState("attachments", patch)} onPage={(page) => setPages((current) => ({ ...current, attachments: page }))} onPageSize={(pageSize) => { setPageSizes((current) => ({ ...current, attachments: pageSize })); setPages((current) => ({ ...current, attachments: 1 })); }} description={attachmentDescription} onDescriptionChange={setAttachmentDescription} onUpload={uploadAttachment} onDelete={(attachmentId) => void write(`/api/po/settlement-projects/${encodeURIComponent(projectId)}/attachments/${encodeURIComponent(attachmentId)}`, "DELETE")} /> : null}
       <AuditInfoBar createdBy={project.createdByName} createdAt={project.createdAt} updatedBy={project.updatedByName} updatedAt={project.updatedAt} confirmedBy={project.confirmedByName} confirmedAt={project.confirmedAt} />
        <SettlementChangeModal items={detail.items as unknown as SettlementChangeItem[]} onChanged={() => void load()} onClose={() => setChangeModalOpen(false)} open={changeModalOpen} projectId={projectId} readOnly={readOnly} summary={changeSummary} />
        <InvoiceRecognizeModal onClose={() => setRecognizeOpen(false)} onSaved={saveRecognizedInvoice} open={recognizeOpen} projectId={projectId} />
        <InvoiceDraftModal
          mode={issueModal?.mode ?? "generated"}
          onClose={() => setIssueModal(null)}
          onSaved={() => { void load(); }}
          open={Boolean(issueModal)}
          sourceId={issueModal?.sourceId ?? ""}
          sourceType="settlement_invoice"
        />
     </div>
  );
}

type FilterRows = TableRow[] & { allRows?: TableRow[] };
type PagedRows = { rows: FilterRows; summaryRows: TableRow[]; page: number; pageSize: number; total: number; totalPages: number };
type DetailSectionsProps = { detail: Detail; itemDrafts: Record<string, Record<string, string>>; editingItemRows: Record<string, boolean>; selected: string[]; busy: boolean; importingItems: boolean; expenseDraft: Record<string, string>; saleDraft: Record<string, string>; editingExpense: Record<string, Record<string, string>>; editingSale: Record<string, Record<string, string>>; unpurchased: PagedRows; purchased: PagedRows; expenses: PagedRows; sales: PagedRows; pageSizes: PageSizeState; states: Record<TableKey, TableState>; onState: (key: TableKey, patch: Partial<TableState>) => void; onPage: (key: TableKey, page: number) => void; onPageSize: (key: TableKey, pageSize: number) => void; onSelect: (ids: string[]) => void; onItemChange: (id: string, key: string, value: string) => void; onEditItem: (id: string) => void; onOrder: () => void; onImportItems: (file: File) => void; onSaveItem: (id: string) => void; onReturn: (id: string) => void; onExpenseChange: (id: string, key: string, value: string) => void; onEditExpense: (entry: Expense) => void; onSaleChange: (id: string, key: string, value: string) => void; onEditSale: (entry: Sale) => void; onSaveExpense: (id: string) => void; onDeleteExpense: (id: string) => void; onSaveSale: (id: string) => void; onDeleteSale: (id: string) => void; onExpenseDraftChange: (key: string, value: string) => void; onSaleDraftChange: (key: string, value: string) => void; onAddExpense: () => void; onAddSale: () => void; onOpenChangeModal: () => void };

function DetailSections(props: DetailSectionsProps) {
  const { detail } = props;
  return <div className="space-y-5"><PurchaseTable onChangeModal={props.onOpenChangeModal} title="未采购商品" tableKey="unpurchased" rows={props.unpurchased} selected={props.selected} itemDrafts={props.itemDrafts} editingRows={props.editingItemRows} busy={props.busy} importingItems={props.importingItems} project={detail.project} selectable onSelect={props.onSelect} onChange={props.onItemChange} onOrder={props.onOrder} onImportItems={props.onImportItems} state={props.states.unpurchased} onState={(patch) => props.onState("unpurchased", patch)} onPage={(page) => props.onPage("unpurchased", page)} onPageSize={(pageSize) => props.onPageSize("unpurchased", pageSize)} /><PurchaseTable onChangeModal={props.onOpenChangeModal} title="已采购商品" tableKey="purchased" rows={props.purchased} selected={props.selected} itemDrafts={props.itemDrafts} editingRows={props.editingItemRows} busy={props.busy} importingItems={false} project={detail.project} onChange={props.onItemChange} onEdit={props.onEditItem} onSave={props.onSaveItem} onReturn={props.onReturn} state={props.states.purchased} onState={(patch) => props.onState("purchased", patch)} onPage={(page) => props.onPage("purchased", page)} onPageSize={(pageSize) => props.onPageSize("purchased", pageSize)} /><EntrySection title="其他成本费用" tableKey="expenses" entries={props.expenses} draft={props.expenseDraft} editing={props.editingExpense} kind="expense" project={detail.project} busy={props.busy} state={props.states.expenses} onState={(patch) => props.onState("expenses", patch)} onPage={(page) => props.onPage("expenses", page)} onPageSize={(pageSize) => props.onPageSize("expenses", pageSize)} onDraftChange={props.onExpenseDraftChange} onEditingChange={props.onExpenseChange} onEdit={(entry) => props.onEditExpense(entry as Expense)} onSave={props.onSaveExpense} onDelete={props.onDeleteExpense} onAdd={props.onAddExpense} /><EntrySection title="销售收入明细" tableKey="sales" entries={props.sales} draft={props.saleDraft} editing={props.editingSale} kind="sale" project={detail.project} busy={props.busy} state={props.states.sales} onState={(patch) => props.onState("sales", patch)} onPage={(page) => props.onPage("sales", page)} onPageSize={(pageSize) => props.onPageSize("sales", pageSize)} onDraftChange={props.onSaleDraftChange} onEditingChange={props.onSaleChange} onEdit={(entry) => props.onEditSale(entry as Sale)} onSave={props.onSaveSale} onDelete={props.onDeleteSale} onAdd={props.onAddSale} /></div>;
}

type PurchaseTableProps = {
  title: string;
  tableKey: "unpurchased" | "purchased";
  rows: PagedRows;
  selected: string[];
  itemDrafts: Record<string, Record<string, string>>;
  editingRows?: Record<string, boolean>;
  project: Project;
  busy: boolean;
  importingItems: boolean;
  selectable?: boolean;
  /** 打开「客户变更登记」弹层（报价单锁定后，客户加减设备在这里登记） */
  onChangeModal?: () => void;
  onSelect?: (ids: string[]) => void;
  onChange: (id: string, key: string, value: string) => void;
  onOrder?: () => void;
  onImportItems?: (file: File) => void;
  onEdit?: (id: string) => void;
  onSave?: (id: string) => void;
  onReturn?: (id: string) => void;
  state: TableState;
  onState: (patch: Partial<TableState>) => void;
  onPage: (page: number) => void;
  onPageSize: (pageSize: number) => void;
};

function PurchaseTable({ title, tableKey, rows, selected, itemDrafts, editingRows, project, busy, importingItems, selectable, onChangeModal, onSelect, onChange, onOrder, onImportItems, onEdit, onSave, onReturn, state, onState, onPage, onPageSize }: PurchaseTableProps) {
  const itemRows = rows.rows as unknown as Item[];
  const importInputRef = useRef<HTMLInputElement>(null);
  const allSelected = selectable && itemRows.length > 0 && itemRows.every((item) => selected.includes(item.id));
  const summary = summarizeSettlementPurchases(
    (rows.summaryRows as Item[]).map((item) => previewPurchaseItem(item, itemDrafts[item.id] || draftItem(item), Boolean(selectable || editingRows?.[item.id]))),
    project,
  );
  const locked = project.status === "closed";
  const changeButton = onChangeModal ? <Button disabled={busy || locked} onClick={onChangeModal} title="客户加减设备在这里登记"><Pencil size={15} />客户变更登记</Button> : null;
  const action = selectable ? <div className="flex flex-wrap justify-end gap-2">{changeButton}<a className="inline-flex h-9 items-center gap-1 rounded border border-line bg-white px-3 text-sm text-ink-2 hover:border-ink-4" href={"/api/po/settlement-projects/" + encodeURIComponent(project.id) + "/items/template"}><Download size={15} />下载模板</a><a className="inline-flex h-9 items-center gap-1 rounded border border-line bg-white px-3 text-sm text-ink-2 hover:border-ink-4" href={"/api/po/settlement-projects/" + encodeURIComponent(project.id) + "/items/export"}><Download size={15} />导出未采购</a><Button disabled={busy || importingItems || locked} onClick={() => importInputRef.current?.click()}><FileUp size={15} />{importingItems ? "导入中..." : "导入未采购"}</Button><input ref={importInputRef} className="hidden" type="file" accept=".xlsx,.xls" onChange={(event) => { const file = event.target.files?.[0]; event.target.value = ""; if (file) onImportItems?.(file); }} /><Button tone="primary" disabled={busy || locked || !selected.length} onClick={onOrder}><Check size={15} />确认采购</Button></div> : (changeButton ? <div className="flex justify-end">{changeButton}</div> : undefined);


  return <Panel><SectionTitle title={title} action={action} /><TableScroll tableKey={"settlement-" + tableKey}><table className="min-w-[1900px] border-collapse text-sm"><thead className="bg-canvas"><tr>{selectable ? <th className="whitespace-nowrap table-select-cell border-b border-r border-line-soft py-3 text-center font-medium [&>input]:h-4 [&>input]:w-4 [&>input]:align-middle"><input aria-label="全选" type="checkbox" checked={Boolean(allSelected)} onChange={(event) => { const ids = itemRows.map((item) => item.id); onSelect?.(event.target.checked ? Array.from(new Set([...selected, ...ids])) : selected.filter((id) => !ids.includes(id))); }} /></th> : null}{columns[tableKey].map((column) => <th className="whitespace-nowrap border-b border-r border-line-soft px-3 py-3 text-left font-medium" key={column.key}><ColumnHeader tableKey={tableKey} column={column} rows={rows.rows} state={state} onState={onState} /></th>)}<th className="whitespace-nowrap border-b border-r border-line-soft px-3 py-3 text-left font-medium">采购总价</th><th className="whitespace-nowrap border-b border-r border-line-soft px-3 py-3 text-left font-medium">不含税采购金额（USD）</th><th className="whitespace-nowrap border-b border-r border-line-soft px-3 py-3 text-left font-medium">含税采购金额（USD）</th>{onSave ? <th className="whitespace-nowrap border-b border-line-soft px-3 py-3 text-left font-medium">操作</th> : null}</tr></thead><tbody>{itemRows.map((item) => { const draft = itemDrafts[item.id] || draftItem(item); const editing = Boolean(editingRows?.[item.id]); const inputMode = Boolean(selectable || editing); const preview = previewPurchaseItem(item, draft, inputMode); const amounts = purchaseBreakdown(preview, project); return <tr className="hover:bg-surface-2" key={item.id}>{selectable ? <td className="table-select-cell border-b border-r border-line-soft py-3 text-center [&>input]:h-4 [&>input]:w-4 [&>input]:align-middle"><input type="checkbox" checked={selected.includes(item.id)} onChange={(event) => onSelect?.(event.target.checked ? [...selected, item.id] : selected.filter((id) => id !== item.id))} /></td> : null}{columns[tableKey].map((column) => <td className="max-w-[230px] truncate whitespace-nowrap border-b border-r border-line-soft px-3 py-3" key={column.key}>{editablePurchaseField(column.key) && inputMode ? <PurchaseInput item={preview} draft={draft} field={column.key} onChange={(value) => onChange(item.id, column.key, value)} /> : formatColumnValue(column.key, item[column.key as keyof Item], column.type)}</td>)}<td className="numeric-cell border-b border-r border-line-soft px-3 py-3">{money(preview.purchaseQty * preview.purchaseUnitPrice)}</td><td className="numeric-cell border-b border-r border-line-soft px-3 py-3">{money(amounts.taxExcludedUsd)}</td><td className="numeric-cell border-b border-r border-line-soft px-3 py-3">{money(amounts.taxIncludedUsd)}</td>{onSave ? <td className="whitespace-nowrap border-b border-line-soft px-3 py-3"><div className="flex items-center gap-1">{editing ? <IconButton disabled={busy || locked} icon={<Save size={14} />} label="保存" onClick={() => onSave(item.id)} tone="primary" /> : <IconButton disabled={busy || locked} icon={<Pencil size={14} />} label="修改" onClick={() => onEdit?.(item.id)} />}<IconButton disabled={busy || locked} icon={<ArrowLeft size={14} />} label="退回" onClick={() => onReturn?.(item.id)} tone="danger" /></div></td> : null}</tr>; })}{!itemRows.length ? <Empty colSpan={(selectable ? 1 : 0) + columns[tableKey].length + 3 + (onSave ? 1 : 0)} text={selectable ? "暂无未采购商品" : "暂无已采购商品"} /> : null}</tbody>{rows.summaryRows.length ? <tfoot><tr><td className="border-t border-line-soft px-3 py-3 font-medium" colSpan={(selectable ? 1 : 0) + 3}>合计</td><td className="numeric-cell border-t border-r border-line-soft px-3 py-3">{formatQuantity(summary.plannedQty)}</td><td className="numeric-cell border-t border-r border-line-soft px-3 py-3">{formatQuantity(summary.purchaseQty)}</td><td className="border-t border-r border-line-soft px-3 py-3" colSpan={7} /><td className="numeric-cell border-t border-r border-line-soft px-3 py-3">{formatCurrencyTotals(summary.purchaseTotalsByCurrency)}</td><td className="numeric-cell border-t border-r border-line-soft px-3 py-3">{money(summary.taxExcludedUsd)}</td><td className="numeric-cell border-t border-r border-line-soft px-3 py-3">{money(summary.taxIncludedUsd)}</td>{onSave ? <td className="border-t border-line-soft px-3 py-3" /> : null}</tr></tfoot> : null}</table></TableScroll><PaginationBar page={rows.page} pageSize={rows.pageSize} total={rows.total} onPageChange={onPage} onPageSizeChange={onPageSize} /></Panel>;
}

function EntrySection({ title, tableKey, entries, draft, editing, kind, project, busy, state, onState, onPage, onPageSize, onDraftChange, onEditingChange, onEdit, onSave, onDelete, onAdd }: { title: string; tableKey: "expenses" | "sales"; entries: PagedRows; draft: Record<string, string>; editing: Record<string, Record<string, string>>; kind: "expense" | "sale"; project: Project; busy: boolean; state: TableState; onState: (patch: Partial<TableState>) => void; onPage: (page: number) => void; onPageSize: (pageSize: number) => void; onDraftChange: (key: string, value: string) => void; onEditingChange: (id: string, key: string, value: string) => void; onEdit: (entry: Expense | Sale) => void; onSave: (id: string) => void; onDelete: (id: string) => void; onAdd: () => void }) {
  const isExpense = kind === "expense";
  const items = entries.rows as unknown as Array<Expense | Sale>;
  const summary = summarizeSettlementEntries(
    entries.summaryRows.map((entry) => {
      const sourceEntry = entry as unknown as Expense | Sale;
      const source = editing[sourceEntry.id] || (isExpense ? draftExpense(sourceEntry as Expense) : draftSale(sourceEntry as Sale));
      return {
        amount: Number(source.amount || 0),
        currency: source.currency,
        priceType: source.priceType,
        taxRate: Number(source.taxRate || 0),
      };
    }),
    project,
  );
  const formGrid = isExpense
    ? "grid gap-3 border-b border-line-soft bg-surface-2 p-4 md:grid-cols-3 xl:grid-cols-[minmax(170px,1.35fr)_minmax(150px,1.2fr)_minmax(140px,1.1fr)_minmax(120px,1fr)_max-content_minmax(100px,.75fr)_minmax(130px,1fr)]"
    : "grid gap-3 border-b border-line-soft bg-surface-2 p-4 md:grid-cols-3 xl:grid-cols-[minmax(180px,1.35fr)_minmax(145px,1.1fr)_minmax(130px,1fr)_max-content_minmax(100px,.75fr)_minmax(130px,1fr)]";
  const locked = project.status === "closed";

  return <Panel><SectionTitle title={title} action={<>{locked ? <span className="mr-3 text-xs text-ink-3">项目已完结，数据只读</span> : null}<Button tone="primary" disabled={locked || busy} onClick={onAdd}><FilePlus2 size={15} />新增</Button></>} /><fieldset className="min-w-0" disabled={locked}><div className={formGrid}>{isExpense ? <Field label="费用类型" required><Select className="w-full" value={draft.type} onChange={(event) => onDraftChange("type", event.target.value)}><option value="first_mile_freight">头程运费</option><option value="customs_fee">清关费</option><option value="labor_fee">人力费</option><option value="equipment_service_fee">设备服务费</option><option value="other">其他</option></Select></Field> : null}<Field label={isExpense ? "说明" : "收入说明"}><Input className="w-full" value={draft.description || ""} onChange={(event) => onDraftChange("description", event.target.value)} /></Field><Field label={isExpense ? "金额" : "收入金额"} required><NumberInput className="w-full" value={draft.amount || ""} onChange={(text) => onDraftChange("amount", text)} /></Field><Field label="币种" required><Select className="w-full" value={draft.currency} onChange={(event) => onDraftChange("currency", event.target.value)}>{currencies.map((currency) => <option key={currency}>{currency}</option>)}</Select></Field><Field label="价格方式" required><PriceType value={draft.priceType} onChange={(value) => onDraftChange("priceType", value)} /></Field><Field label="税率（%）" required><NumberInput className="w-full" value={draft.taxRate} onChange={(text) => onDraftChange("taxRate", text)} /></Field><Field label={isExpense ? "发票号" : "收款日期"} required={!isExpense}><Input className="w-full" placeholder={isExpense ? "可选" : "请选择日期"} type={isExpense ? "text" : "date"} value={isExpense ? draft.invoiceNo : draft.receivedAt} onChange={(event) => onDraftChange(isExpense ? "invoiceNo" : "receivedAt", event.target.value)} /></Field>{!isExpense ? <Field label="银行流水号"><Input className="w-full" maxLength={255} placeholder="选填" value={draft.bankSerialNo || ""} onChange={(event) => onDraftChange("bankSerialNo", event.target.value)} /></Field> : null}</div></fieldset><TableScroll tableKey={`settlement-${tableKey}`}><table className="min-w-[1650px] border-collapse text-sm"><thead className="bg-canvas"><tr>{columns[tableKey].map((column) => <th className="whitespace-nowrap border-b border-r border-line-soft px-3 py-3 text-left font-medium" key={column.key}><ColumnHeader tableKey={tableKey} column={column} rows={entries.rows} state={state} onState={onState} /></th>)}<th className="whitespace-nowrap border-b border-r border-line-soft px-3 py-3 text-left font-medium">{isExpense ? "不含税成本（USD）" : "不含税销售收入（USD）"}</th><th className="whitespace-nowrap border-b border-r border-line-soft px-3 py-3 text-left font-medium">{isExpense ? "含税成本（USD）" : "含税销售收入（USD）"}</th><th className="whitespace-nowrap border-b border-line-soft px-3 py-3 text-left font-medium">操作</th></tr></thead><tbody>{items.map((entry) => { const isEditing = Boolean(editing[entry.id]); const value = editing[entry.id] || (isExpense ? draftExpense(entry as Expense) : draftSale(entry as Sale)); const preview = isEditing ? { ...entry, ...value, amount: Number(value.amount || 0), taxRate: Number(value.taxRate || 0) } as Expense | Sale : entry; const amounts = entryBreakdown(preview, project); return <tr className="hover:bg-surface-2" key={entry.id}>{columns[tableKey].map((column) => <td className="max-w-[220px] truncate whitespace-nowrap border-b border-r border-line-soft px-3 py-3" key={column.key}>{editableEntryField(column.key) && isEditing ? <EntryInput entry={preview} value={value} field={column.key} kind={kind} onChange={(next) => onEditingChange(entry.id, column.key, next)} /> : formatColumnValue(column.key, entry[column.key as keyof typeof entry], column.type)}</td>)}<td className="numeric-cell border-b border-r border-line-soft px-3 py-3">{money(amounts.taxExcludedUsd)}</td><td className="numeric-cell border-b border-r border-line-soft px-3 py-3">{money(amounts.taxIncludedUsd)}</td><td className="whitespace-nowrap border-b border-line-soft px-3 py-3"><div className="flex items-center gap-1">{isEditing ? <IconButton disabled={locked || busy} icon={<Save size={14} />} label="保存" onClick={() => onSave(entry.id)} tone="primary" /> : <IconButton disabled={locked || busy} icon={<Pencil size={14} />} label="修改" onClick={() => onEdit(entry)} />}<IconButton disabled={locked || busy} icon={<Trash2 size={14} />} label="删除" onClick={() => onDelete(entry.id)} tone="danger" /></div></td></tr>; })}{!items.length ? <Empty colSpan={columns[tableKey].length + 3} text={isExpense ? "暂无成本费用" : "暂无销售收入明细"} /> : null}</tbody>{entries.summaryRows.length ? <tfoot><tr><td className="border-t border-line-soft px-3 py-3 font-medium" colSpan={2}>合计</td><td className="numeric-cell border-t border-r border-line-soft px-3 py-3">{formatCurrencyTotals(summary.amountTotalsByCurrency)}</td><td className="border-t border-r border-line-soft px-3 py-3" colSpan={columns[tableKey].length - 3} /><td className="numeric-cell border-t border-r border-line-soft px-3 py-3">{money(summary.taxExcludedUsd)}</td><td className="numeric-cell border-t border-r border-line-soft px-3 py-3">{money(summary.taxIncludedUsd)}</td><td className="border-t border-line-soft px-3 py-3" /></tr></tfoot> : null}</table></TableScroll><PaginationBar page={entries.page} pageSize={entries.pageSize} total={entries.total} onPageChange={onPage} onPageSizeChange={onPageSize} /></Panel>;
}

type InvoicePartnerSet = { suppliers: Row[]; customers: Row[]; undertakingUnits: Row[] };

type InvoiceSectionProps = {
  invoices: PagedRows;
  allInvoices: Invoice[];
  pageSize: number;
  draft: Record<string, string | boolean>;
  editing: Record<string, Record<string, string | boolean>>;
  partners: InvoicePartnerSet;
  busy: boolean;
  readOnly: boolean;
  attachmentDescriptions: Record<string, string>;
  onAttachmentDescriptionChange: (invoiceId: string, value: string) => void;
  onUpload: (invoiceId: string, event: ChangeEvent<HTMLInputElement>) => void;
  onDeleteAttachment: (id: string) => void;
  state: TableState;
  onState: (patch: Partial<TableState>) => void;
  onPage: (page: number) => void;
  onPageSize: (pageSize: number) => void;
  onDraftChange: (key: string, value: string | boolean) => void;
  onEditingChange: (id: string, key: string, value: string | boolean, patch?: Record<string, string | boolean>) => void;
  onEdit: (invoice: Invoice) => void;
  onToggle: (id: string, field: "isPaid" | "isInvoiced", checked: boolean) => void;
  onAdd: () => void;
  onIssue: (mode: InvoiceDraftMode) => void;
  onRecognize: () => void;
  onSave: (id: string) => void;
  onDelete: (id: string) => void;
};

function InvoiceSection({ invoices, allInvoices, draft, editing, partners, busy, readOnly, attachmentDescriptions, onAttachmentDescriptionChange, onUpload, onDeleteAttachment, state, onState, onPage, onPageSize, onDraftChange, onEditingChange, onEdit, onToggle, onAdd, onIssue, onRecognize, onSave, onDelete }: InvoiceSectionProps) {
  const rows = invoices.rows as unknown as Invoice[];
  /** 成本发票发起成本款付款申请（成本部门 CLOUD + 成本项目 其他）。 */
  const [paymentApprovalOwnerIds, setPaymentApprovalOwnerIds] = useState<string[] | null>(null);
  const renderColumnHeader = (column: Column) => <th className="whitespace-nowrap border-b border-r border-line-soft px-3 py-3 text-left font-medium" key={column.key}><ColumnHeader tableKey="invoices" column={column} rows={allInvoices as unknown as TableRow[]} state={state} onState={onState} /></th>;

  return <Panel>
    <SectionTitle title="发票管理" action={<div className="flex flex-wrap items-center gap-2"><Button disabled={readOnly || busy} onClick={onRecognize} title="识别成本或收入发票，确认后新增发票明细"><ScanLine size={15} />上传并识别</Button><Button disabled={readOnly} onClick={onAdd}><FilePlus2 size={15} />新增发票</Button><Button disabled={readOnly || busy} tone="primary" onClick={() => onIssue("generated")} title="按项目预计收入开票（本地开票 / 飞书审批开票）"><ReceiptText size={15} />开具发票</Button><Button disabled={readOnly || busy} onClick={() => onIssue("external")} title="上传并识别外部收入发票，关联项目收入单据"><FileUp size={15} />收入发票上传并识别</Button></div>} />
    <InvoiceFormFields draft={draft} partners={partners} onChange={onDraftChange} />
    <TableScroll tableKey="settlement-invoices">
      <table className="min-w-[2500px] border-collapse text-sm">
        <thead className="bg-canvas"><tr>{invoiceDataColumns.map(renderColumnHeader)}<th className="whitespace-nowrap border-b border-r border-line-soft px-3 py-3 text-left font-medium">发票附件</th>{invoiceAuditColumns.map(renderColumnHeader)}<th className="whitespace-nowrap border-b border-line-soft px-3 py-3 text-left font-medium">操作</th></tr></thead>
        <tbody>
          {rows.map((invoice) => {
            const isEditing = Boolean(editing[invoice.id]);
            const value = editing[invoice.id] || draftInvoice(invoice);
            const preview = invoiceBreakdown(invoice, value);
            const attachments = invoice.attachments ?? [];
            const onInvoiceChange = (field: string, next: string | boolean, patch?: Record<string, string | boolean>) => onEditingChange(invoice.id, field, next, patch);
            return <tr className="hover:bg-surface-2" key={invoice.id}>
              {invoiceDataColumns.map((column) => {
                const fieldValue = invoiceColumnValue(column.key, invoice, preview);
                const toggleField = isInvoiceToggleField(column.key);
                return <td className="max-w-[210px] truncate whitespace-nowrap border-b border-r border-line-soft px-3 py-3" key={column.key}>
                  {isEditing && editableInvoiceField(column.key) && !toggleField ? <InvoiceInput invoice={invoice} value={value} field={column.key} partners={partners} onChange={(next, patch) => onInvoiceChange(column.key, next, patch)} /> : column.key === "paymentApprovalStatus" ? <PaymentApprovalBadge invoice={invoice} /> : toggleField ? <Toggle checked={Boolean(isEditing ? value[column.key] : invoice[column.key as "isPaid" | "isInvoiced"])} disabled={readOnly || busy} onChange={(checked) => isEditing ? onInvoiceChange(column.key, checked) : onToggle(invoice.id, column.key as "isPaid" | "isInvoiced", checked)} label={column.key === "isPaid" ? invoice.type === "income" ? "收入" : "付款" : "开票"} /> : formatColumnValue(column.key, fieldValue, column.type)}
                </td>;
              })}
              <td className="whitespace-nowrap border-b border-r border-line-soft px-3 py-3"><div className="space-y-2">{attachments.map((attachment) => <div className="flex max-w-[280px] items-center gap-2" key={attachment.id}><span className="min-w-0 flex-1 truncate" title={attachment.fileName}>{attachment.fileName}</span><IconLink href={`/api/po/settlement-projects/${attachment.projectId}/invoices/${invoice.id}/attachments/${attachment.id}/download`} label="下载附件"><Download size={15} /></IconLink>{true ? <IconButton icon={<Trash2 size={15} />} label="删除附件" onClick={() => onDeleteAttachment(attachment.id)} tone="danger" /> : null}</div>)}{!attachments.length ? <div className="flex items-center gap-2"><Input className="min-w-[150px]" placeholder="附件说明" value={attachmentDescriptions[invoice.id] ?? ""} onChange={(event) => onAttachmentDescriptionChange(invoice.id, event.target.value)} /><UploadIconButton icon={<Paperclip size={15} />} label="上传发票附件" onFile={(event) => void onUpload(invoice.id, event)} /></div> : null}{null}</div></td>
              {invoiceAuditColumns.map((column) => <td className="whitespace-nowrap border-b border-r border-line-soft px-3 py-3" key={column.key}>{formatColumnValue(column.key, invoice[column.key as keyof Invoice], column.type)}</td>)}
              <td className="whitespace-nowrap border-b border-line-soft px-3 py-3"><div className="flex items-center gap-1">{isEditing ? <IconButton disabled={busy} icon={<Save size={14} />} label="保存" onClick={() => onSave(invoice.id)} tone="primary" /> : <IconButton disabled={readOnly || busy} icon={<Pencil size={14} />} label="修改" onClick={() => onEdit(invoice)} />}{invoice.type === "cost" ? <Button disabled={readOnly || busy} onClick={() => setPaymentApprovalOwnerIds([invoice.id])} size="sm" title="以这张成本发票发起飞书付款申请" tone="secondary"><Banknote size={13} />发起付款</Button> : null}<IconButton disabled={readOnly || busy} icon={<Trash2 size={15} />} label="删除" onClick={() => onDelete(invoice.id)} tone="danger" /></div></td>
            </tr>;
          })}
          {!rows.length ? <Empty colSpan={invoiceDataColumns.length + invoiceAuditColumns.length + 2} text="暂无发票" /> : null}
        </tbody>
      </table>
    </TableScroll>
    <PaginationBar page={invoices.page} pageSize={invoices.pageSize} total={invoices.total} onPageChange={onPage} onPageSizeChange={onPageSize} />
    {paymentApprovalOwnerIds?.length ? (
      <CostPaymentApprovalModal
        branch="other"
        onClose={() => setPaymentApprovalOwnerIds(null)}
        onSubmitted={() => setPaymentApprovalOwnerIds(null)}
        ownerIds={paymentApprovalOwnerIds}
      />
    ) : null}
  </Panel>;
}

function InvoiceFormFields({ draft, partners, onChange }: { draft: Record<string, string | boolean>; partners: InvoicePartnerSet; onChange: (key: string, value: string | boolean) => void }) {
  function changeAmount(key: "amountExcludingTax" | "taxRate" | "taxAmount" | "amountIncludingTax", value: string) {
    const next = updateInvoiceReviewAmounts({ amountExcludingTax: String(draft.amountExcludingTax ?? ""), taxRate: String(draft.taxRate ?? ""), taxAmount: String(draft.taxAmount ?? ""), amountIncludingTax: String(draft.invoiceTotal ?? "") }, key, value);
    for (const field of ["amountExcludingTax", "taxRate", "taxAmount"] as const) onChange(field, next[field]);
    onChange("invoiceTotal", next.amountIncludingTax);
  }
  const invoicePartners = draft.type === "income" ? partners.customers.map(row => ({ ...row, partnerType: "customer" })) : partners.suppliers.map(row => ({ ...row, partnerType: "supplier" }));

  return (
    <div className="grid grid-cols-1 gap-3 border-b border-line-soft bg-surface-2 p-4 sm:grid-cols-2 md:grid-cols-4 lg:grid-cols-8">
      <Field label="类型"><Select className="w-full" value={String(draft.type)} onChange={(event) => { onChange("type", event.target.value); onChange("invoiceEntityId", ""); onChange("invoiceEntity", ""); onChange("invoiceEntityType", event.target.value === "income" ? "customer" : "supplier"); }}><option value="cost">成本</option><option value="income">收入</option></Select></Field>
      <Field label="账期"><Input className="w-full" type="date" value={dateInputValue(draft.accountPeriod)} onChange={(event) => onChange("accountPeriod", event.target.value)} /></Field>
      <Field label="财务记账日期"><Input className="w-full" type="date" value={dateInputValue(draft.accountingDate)} onChange={(event) => onChange("accountingDate", event.target.value)} /></Field>
      <Field label="承接单位"><PartnerLookup options={partners.undertakingUnits} selectedId={draft.companyEntityId} selectedName={draft.companyEntity} onChange={(selected) => { onChange("companyEntityId", selected.id); onChange("companyEntity", selected.name); }} /></Field>
      <Field label="供应商/客户"><PartnerLookup options={invoicePartners} selectedId={draft.invoiceEntityId} selectedName={draft.invoiceEntity} onChange={(selected) => { onChange("invoiceEntityId", selected.id); onChange("invoiceEntity", selected.name); onChange("invoiceEntityType", selected.partnerType || ""); }} /></Field>
      <Field label="发票日期"><Input className="w-full" type="date" value={dateInputValue(draft.invoiceDate)} onChange={(event) => onChange("invoiceDate", event.target.value)} /></Field>
      <Field label={draft.type === "cost" ? "预计付款日期" : "应收日期"}><Input className="w-full" type="date" value={dateInputValue(draft.receivableDate)} onChange={(event) => onChange("receivableDate", event.target.value)} /></Field>
      <Field label={draft.type === "cost" ? "实际付款日期" : "实际收款日期"}><Input className="w-full" type="date" value={dateInputValue(draft.actualReceiptDate)} onChange={(event) => onChange("actualReceiptDate", event.target.value)} /></Field>
      <Field label="银行流水号"><Input className="w-full" maxLength={255} placeholder="选填" value={String(draft.bankSerialNo ?? "")} onChange={(event) => onChange("bankSerialNo", event.target.value)} /></Field>
      <Field label="发票号"><Input className="w-full" value={String(draft.invoiceNo)} onChange={(event) => onChange("invoiceNo", event.target.value)} /></Field>
      <Field label="发票总额"><NumberInput className="w-full" value={String(draft.invoiceTotal)} onChange={(text) => changeAmount("amountIncludingTax", text)} /></Field>
      <Field label="不含税总额"><Input className="w-full" value={String(draft.amountExcludingTax ?? "")} onChange={event => changeAmount("amountExcludingTax", event.target.value)} /></Field>
      <Field label="税率(%)"><NumberInput className="w-full" value={String(draft.taxRate)} onChange={(text) => changeAmount("taxRate", text)} /></Field>
      <Field label="发票税金"><Input className="w-full" value={String(draft.taxAmount ?? "")} onChange={event => changeAmount("taxAmount", event.target.value)} /></Field>
      <Field label="发票币种"><Select className="w-full" value={String(draft.currency)} onChange={(event) => onChange("currency", event.target.value)}>{currencies.map((currency) => <option key={currency}>{currency}</option>)}</Select></Field>
      <Field label="发票汇率"><NumberInput className="w-full" value={String(draft.exchangeRate)} onChange={(text) => onChange("exchangeRate", text)} /></Field>
      <Field label="是否支付"><Toggle checked={Boolean(draft.isPaid)} onChange={(checked) => onChange("isPaid", checked)} label="支付" /></Field>
      <Field label="是否开票"><Toggle checked={Boolean(draft.isInvoiced)} onChange={(checked) => onChange("isInvoiced", checked)} label="开票" /></Field>
    </div>
  );
}


function AttachmentSection({ attachments, description, readOnly, state, onState, onPage, onPageSize, onDescriptionChange, onUpload, onDelete }: { attachments: PagedRows; description: string; readOnly: boolean; state: TableState; onState: (patch: Partial<TableState>) => void; onPage: (page: number) => void; onPageSize: (pageSize: number) => void; onDescriptionChange: (value: string) => void; onUpload: (event: ChangeEvent<HTMLInputElement>) => void; onDelete: (id: string) => void }) {
  const rows = attachments.rows as unknown as Attachment[];
  return <Panel><SectionTitle title="附件管理" action={!readOnly ? <UploadIconButton icon={<Paperclip size={15} />} label="上传附件" onFile={onUpload} size="default" tone="primary" /> : undefined} /><div className="border-b border-line-soft p-4"><Input disabled={readOnly} placeholder="附件说明" value={description} onChange={(event) => onDescriptionChange(event.target.value)} /></div><TableScroll tableKey="settlement-attachments"><table className="min-w-[1200px] border-collapse text-sm"><thead className="bg-canvas"><tr>{columns.attachments.map((column) => <th className="whitespace-nowrap border-b border-r border-line-soft px-3 py-3 text-left font-medium" key={column.key}><ColumnHeader tableKey="attachments" column={column} rows={attachments.rows} state={state} onState={onState} /></th>)}<th className="whitespace-nowrap border-b border-line-soft px-3 py-3 text-left font-medium">操作</th></tr></thead><tbody>{rows.map((attachment) => <tr key={attachment.id}>{columns.attachments.map((column) => <td className="max-w-[240px] truncate whitespace-nowrap border-b border-r border-line-soft px-3 py-3" key={column.key}>{formatColumnValue(column.key, attachment[column.key as keyof Attachment], column.type)}</td>)}<td className="border-b border-line-soft px-3 py-3"><div className="flex items-center gap-1"><IconLink href={`/api/po/settlement-projects/${attachment.projectId}/attachments/${attachment.id}/download`} label="下载"><Download size={14} /></IconLink>{!readOnly ? <IconButton icon={<Trash2 size={14} />} label="删除" onClick={() => onDelete(attachment.id)} tone="danger" /> : null}</div></td></tr>)}{!rows.length ? <Empty colSpan={columns.attachments.length + 1} text="暂无附件" /> : null}</tbody></table></TableScroll><PaginationBar page={attachments.page} pageSize={attachments.pageSize} total={attachments.total} onPageChange={onPage} onPageSizeChange={onPageSize} /></Panel>;
}

function ColumnHeader({ tableKey, column, rows, state, onState }: { tableKey: TableKey; column: Column; rows: TableRow[]; state: TableState; onState: (patch: Partial<TableState>) => void }) {
  return <TableColumnMenu column={column} filterValues={state.filters[column.key] ?? []} sortOrder={state.sortField === column.key ? state.sortOrder : ""} loadOptions={(keyword) => Promise.resolve(filterOptions(rows, column, keyword, state.filters))} onSort={(order) => onState({ sortField: column.key, sortOrder: order })} onFilter={(values) => onState({ filters: { ...state.filters, [column.key]: values } })} />;
}

function transformRows(rows: TableRow[], state: TableState) {
  const filtered = rows.filter((row) => Object.entries(state.filters).every(([field, values]) => !values.length || values.includes(String(row[field] ?? ""))));
  if (!state.sortField || !state.sortOrder) return filtered;
  return [...filtered].sort((left, right) => compare(left[state.sortField], right[state.sortField], state.sortOrder));
}

function filterOptions(rows: TableRow[], column: Column, keyword: string, filters: Record<string, string[]> = {}) {
  const values = new Map<string, number>();
  const sourceRows = (rows as FilterRows).allRows ?? rows;
  for (const row of sourceRows) {
    if (Object.entries(filters).some(([field, selected]) => field !== column.key && selected.length > 0 && !selected.includes(String(row[field] ?? "")))) continue;
    const value = String(row[column.key] ?? "").trim();
    const label = formatColumnValue(column.key, row[column.key], column.type);
    if (!value || (keyword && !value.toLowerCase().includes(keyword.toLowerCase()) && !label.toLowerCase().includes(keyword.toLowerCase()))) continue;
    values.set(value, (values.get(value) ?? 0) + 1);
  }
  return [...values.entries()].map(([value, count]) => ({ value, label: formatColumnValue(column.key, value, column.type), count }));
}

function compare(left: unknown, right: unknown, order: TableSortOrder) {
  const a = typeof left === "number" ? left : String(left ?? ""); const b = typeof right === "number" ? right : String(right ?? ""); const result = a < b ? -1 : a > b ? 1 : 0; return order === "desc" ? -result : result;
}

function pageInfo(rows: TableRow[], requestedPage: number, pageSize: number, allRows = rows): PagedRows { const total = rows.length; const totalPages = Math.max(1, Math.ceil(total / pageSize)); const page = Math.min(Math.max(1, requestedPage), totalPages); const pageRows = rows.slice((page - 1) * pageSize, page * pageSize) as FilterRows; pageRows.allRows = allRows; return { rows: pageRows, summaryRows: rows, page, pageSize, total, totalPages }; }
function editablePurchaseField(key: string) { return ["purchaseQty", "purchaseUnitPrice", "currency", "priceType", "taxRate", "invoiceNo"].includes(key); }
function editableEntryField(key: string) { return ["type", "description", "amount", "currency", "priceType", "taxRate", "invoiceNo", "receivedAt", "bankSerialNo"].includes(key); }
function editableInvoiceField(key: string) { return ["invoiceTaxExcludedTotal", "invoiceTaxAmount","type", "accountPeriod", "accountingDate", "companyEntity", "invoiceEntity", "invoiceDate", "receivableDate", "actualReceiptDate", "bankSerialNo", "invoiceNo", "currency", "isPaid", "isInvoiced", "invoiceTotal", "taxRate", "exchangeRate"].includes(key); }
function isInvoiceToggleField(key: string): key is "isPaid" | "isInvoiced" { return key === "isPaid" || key === "isInvoiced"; }
function PaymentApprovalBadge({ invoice }: { invoice: Invoice }) {
  const label = paymentApprovalStatusLabel(invoice.paymentApprovalStatus);
  if (!label) return <span className="text-ink-3">-</span>;
  const title = [
    `审批状态：${label}`,
    "来源：集采付款",
    invoice.paymentApprovalCostProject ? `付款成本项目：${invoice.paymentApprovalCostProject}` : "",
    invoice.paymentApprovalNo ? `单号：${invoice.paymentApprovalNo}` : "",
    invoice.paymentConfirmedAt ? `确认到账：${formatDisplayValue(invoice.paymentConfirmedAt as never, "datetime")}` : "",
  ].filter(Boolean).join(" · ");
  return <span className="inline-flex flex-col items-start gap-1" title={title}><span className={`inline-flex rounded border px-2 py-0.5 text-xs ${paymentApprovalStatusClass(invoice.paymentApprovalStatus)}`} title={title}>{label}</span>{invoice.paymentApprovalCostProject ? <span className="text-[11px] text-ink-3">成本项目：{String(invoice.paymentApprovalCostProject)}</span> : null}</span>;
}
function legacyFormatColumnValue(key: string, value: unknown, type?: string): string { if (value === null || value === undefined || value === "") return "-"; if (key === "source") return String(value) === "customer_change" ? "客户变更" : "报价"; if (key === "type") return String(value) === "income" ? "收入" : String(value) === "cost" ? "成本" : ["first_mile_freight", "customs_fee", "labor_fee", "equipment_service_fee", "other"].includes(String(value)) ? expenseLabel(String(value)) : String(value); if (key === "priceType") return String(value) === "tax_included" ? "含税价" : "未税价"; if (key === "isPaid") return value ? "已支付" : "未支付"; if (key === "isInvoiced") return value ? "已开票" : "未开票"; if (type === "money" || key === "amount" || key === "taxRate") return money(Number(value)); if (type === "number") return Number(value).toLocaleString("en-US"); if (type === "fileSize") return formatFileSize(Number(value)); if (type === "datetime" || key.endsWith("At")) return formatDisplayValue(value as never, "datetime"); if (type === "date" || key.endsWith("Date")) return formatDisplayValue(value as never, "date"); return String(value); }
const invoiceDateOnlyFields = new Set(["accountPeriod", "accountingDate", "invoiceDate", "receivableDate", "actualReceiptDate"]);
function formatColumnValue(key: string, value: unknown, type?: string): string { if (value === null || value === undefined || value === "") return "-"; if (invoiceDateOnlyFields.has(key)) return dateInputValue(value) || "-"; return legacyFormatColumnValue(key, value, type); }
function previewPurchaseItem(item: Item, draft: Record<string, string>, editable: boolean) { return editable ? { ...item, ...draft, purchaseQty: Number(draft.purchaseQty || 0), purchaseUnitPrice: Number(draft.purchaseUnitPrice || 0), taxRate: Number(draft.taxRate || 0) } as Item : item; }
function purchaseBreakdown(item: Item, project: Project) { const amounts = calculateSettlementPurchaseAmounts(item, project); return { taxIncludedUsd: amounts.taxIncludedUsd, taxExcludedUsd: amounts.taxExcludedUsd }; }
function formatQuantity(value: number) { return Number(value || 0).toLocaleString("en-US", { maximumFractionDigits: 2 }); }
function formatCurrencyTotals(amounts: Record<string, number>) { const keys = Object.keys(amounts).sort((left, right) => currencies.indexOf(left) - currencies.indexOf(right)); return keys.length ? keys.map((currency) => `${currency} ${money(amounts[currency])}`).join(" / ") : money(0); }
function entryBreakdown(entry: Expense | Sale, project: Project) { return calculateSettlementEntryAmounts(entry, project); }
function invoiceBreakdown(invoice: Invoice, value: Record<string, string | boolean>) { const total = Number(value.invoiceTotal ?? invoice.invoiceTotal) || 0; const taxRate = Number(value.taxRate ?? invoice.taxRate) || 0; const excluded = value.amountExcludingTax !== undefined && value.amountExcludingTax !== "" ? Number(value.amountExcludingTax) : invoice.invoiceTaxExcludedTotal; const tax = value.taxAmount !== undefined && value.taxAmount !== "" ? Number(value.taxAmount) : invoice.invoiceTaxAmount; const exchangeRate = Number(value.exchangeRate ?? invoice.exchangeRate) || 1; const usdAmount = (String(value.type ?? invoice.type) === "cost" ? -1 : 1) * excluded / exchangeRate; return { invoiceTaxExcludedTotal: moneyNumber(excluded), invoiceTaxAmount: moneyNumber(tax), usdAmount: moneyNumber(usdAmount) }; }
function invoiceColumnValue(key: string, invoice: Invoice, preview: ReturnType<typeof invoiceBreakdown>) { if (key === "invoiceTaxExcludedTotal") return preview.invoiceTaxExcludedTotal; if (key === "invoiceTaxAmount") return preview.invoiceTaxAmount; if (key === "usdAmount") return preview.usdAmount; return invoice[key as keyof Invoice]; }
function convertUsd(amount: number, currency: string, project?: Project) { if (currency === "USD") return moneyNumber(amount); if (currency === "MXN") return moneyNumber(amount * Number(project?.exchangeRateMxn || 1)); return moneyNumber(amount / Number(project?.exchangeRateUsd || 1)); }
function moneyNumber(value: number) { return Math.round(Number(value || 0) * 10000) / 10000; }
function draftItem(item: Item) { return { purchaseQty: String(item.purchaseQty || item.plannedQty || ""), purchaseUnitPrice: String(item.purchaseUnitPrice || ""), currency: item.currency || "USD", priceType: item.priceType || "tax_excluded", taxRate: String(item.taxRate || 0), invoiceNo: item.invoiceNo || "" }; }
function draftExpense(item: Expense) { return { type: item.type, description: item.description || "", amount: String(item.amount), currency: item.currency, priceType: item.priceType, taxRate: String(item.taxRate), invoiceNo: item.invoiceNo || "" }; }
function draftSale(item: Sale) { return { description: item.description || "", amount: String(item.amount), currency: item.currency, priceType: item.priceType, taxRate: String(item.taxRate), invoiceNo: item.invoiceNo || "", bankSerialNo: item.bankSerialNo || "", receivedAt: item.receivedAt ? String(item.receivedAt).slice(0, 10) : "" }; }
function draftInvoice(item: Invoice) { return { amountExcludingTax: String(item.invoiceTaxExcludedTotal ?? ""), taxAmount: String(item.invoiceTaxAmount ?? ""), type: item.type, accountPeriod: dateInputValue(item.accountPeriod), accountingDate: dateInputValue(item.accountingDate), companyEntity: item.companyEntity || "", invoiceEntity: item.invoiceEntity || "", companyEntityId: item.companyEntityId || "", invoiceEntityId: item.invoiceEntityId || "", invoiceEntityType: item.invoiceEntityType || "", invoiceDate: dateInputValue(item.invoiceDate), receivableDate: dateInputValue(item.receivableDate), actualReceiptDate: dateInputValue(item.actualReceiptDate), bankSerialNo: item.bankSerialNo || "", invoiceNo: item.invoiceNo || "", taxUuid: item.taxUuid || "", invoiceTotal: String(item.invoiceTotal), taxRate: String(item.taxRate), currency: item.currency, exchangeRate: String(item.exchangeRate), isPaid: item.isPaid, isInvoiced: item.isInvoiced }; }
function toExpense(value: Record<string, string>) { return { type: value.type || "other", description: value.description || "", amount: Number(value.amount || 0), currency: value.currency || "CNY", priceType: value.priceType || "tax_included", taxRate: Number(value.taxRate || 0), invoiceNo: value.invoiceNo || "" }; }
function toSale(value: Record<string, string>) { return { description: value.description || "", amount: Number(value.amount || 0), currency: value.currency || "USD", priceType: value.priceType || "tax_included", taxRate: Number(value.taxRate || 0), invoiceNo: value.invoiceNo || "", receivedAt: value.receivedAt || "", bankSerialNo: value.bankSerialNo || "" }; }
function toInvoice(value: Record<string, string | boolean> | undefined) { return { amountExcludingTax: value?.amountExcludingTax, taxAmount: value?.taxAmount, type: value?.type || "cost", accountPeriod: dateInputValue(value?.accountPeriod), accountingDate: dateInputValue(value?.accountingDate), companyEntity: value?.companyEntity || "", invoiceEntity: value?.invoiceEntity || "", companyEntityId: value?.companyEntityId || "", invoiceEntityId: value?.invoiceEntityId || "", invoiceEntityType: value?.invoiceEntityType || "", invoiceDate: dateInputValue(value?.invoiceDate), receivableDate: dateInputValue(value?.receivableDate), actualReceiptDate: dateInputValue(value?.actualReceiptDate), bankSerialNo: value?.bankSerialNo || "", invoiceNo: value?.invoiceNo || "", taxUuid: value?.taxUuid || "", invoiceTotal: Number(value?.invoiceTotal || 0), taxRate: Number(value?.taxRate || 0), currency: value?.currency || "CNY", exchangeRate: Number(value?.exchangeRate || 1), isPaid: Boolean(value?.isPaid), isInvoiced: Boolean(value?.isInvoiced) }; }
function fileToDataUrl(file: File) { return new Promise<string>((resolve, reject) => { const reader = new FileReader(); reader.onload = () => resolve(String(reader.result || "")); reader.onerror = () => reject(new Error("附件读取失败")); reader.readAsDataURL(file); }); }
function money(value: number) { return formatMoneyValue(value); }
function dateInputValue(value: unknown) { return normalizeDateOnlyValue(value) || ""; }
function formatFileSize(value: number) { const size = Number(value || 0); return size >= 1024 * 1024 ? `${money(size / 1024 / 1024)} MB` : size >= 1024 ? `${money(size / 1024)} KB` : `${Math.round(size)} B`; }
function expenseLabel(value: string) { return ({ first_mile_freight: "头程运费", customs_fee: "清关费", labor_fee: "人力费", equipment_service_fee: "设备服务费", other: "其他" } as Record<string, string>)[value] || value; }
/** 项目结算的五个状态节点，顺序与状态流转一致。 */
const SETTLEMENT_TIMELINE_STEPS = [
  { status: "purchasing", label: "采购中", field: "createdAt" },
  { status: "procurement_completed", label: "采购完成", field: "procurementCompletedAt" },
  { status: "accepting", label: "验收开始", field: "acceptanceStartedAt" },
  { status: "acceptance_completed", label: "验收完成", field: "acceptanceCompletedAt" },
  { status: "closed", label: "结算", field: "closedAt" },
] as const;

/**
 * 项目结算状态时间节点。
 *
 * 只在详情页展示（列表页主表不放时间列）。时间全部取主单上已有的字段，
 * 未到达或老数据缺失时显示「—」，不用其它时间推算，避免给出错误信息。
 */
function SettlementStatusTimeline({ project }: { project: Project }) {
  const currentIndex = Math.max(0, SETTLEMENT_TIMELINE_STEPS.findIndex((step) => step.status === project.status));
  return (
    <div className="border-b border-line-soft px-4 py-4">
      <div className="mb-4 flex flex-wrap items-baseline gap-2">
        <strong className="text-[13px] font-medium text-ink">状态时间节点</strong>
      </div>
      <div className="flex items-start">
        {SETTLEMENT_TIMELINE_STEPS.map((step, index) => {
          const isDone = index < currentIndex;
          const isCurrent = index === currentIndex;
          return (
            <div className="relative min-w-0 flex-1 px-1.5 text-center" key={step.status}>
              {index < SETTLEMENT_TIMELINE_STEPS.length - 1 ? (
                <span
                  aria-hidden
                  className={`absolute top-[10px] h-0.5 ${isDone ? "bg-success" : "bg-line-soft"}`}
                  style={{ left: "calc(50% + 13px)", right: "calc(-50% + 13px)" }}
                />
              ) : null}
              <span
                className={`relative z-[1] mx-auto mb-2 flex h-[22px] w-[22px] items-center justify-center rounded-full border-2 text-xs leading-none ${
                  isDone
                    ? "border-success bg-success text-white"
                    : isCurrent
                      ? "border-primary bg-white text-primary shadow-[0_0_0_4px_rgba(24,144,255,0.14)]"
                      : "border-line-soft bg-surface-2 text-ink-4"
                }`}
              >
                {isDone ? "✓" : isCurrent ? <span className="h-2 w-2 rounded-full bg-primary" /> : "–"}
              </span>
              <div className={`truncate text-[13px] ${isDone || isCurrent ? "font-medium text-ink" : "text-ink-3"}`}>{step.label}</div>
              <div className={`mt-0.5 text-xs tabular-nums ${isDone ? "text-ink-2" : isCurrent ? "text-primary" : "text-ink-4"}`}>
                {project[step.field] || "—"}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function statusLabel(status: string) { return ({ purchasing: "采购中", procurement_completed: "采购完成", accepting: "验收中", acceptance_completed: "验收完成", closed: "已完结" } as Record<string, string>)[status] || status || "-"; }
function statusClass(status: string) { return status === "closed" ? "bg-tag-green text-tag-green-fg" : status === "acceptance_completed" ? "bg-tag-sky text-tag-sky-fg" : status === "accepting" ? "bg-tag-indigo text-tag-indigo-fg" : status === "procurement_completed" ? "bg-tag-blue text-tag-blue-fg" : "bg-tag-amber text-tag-amber-fg"; }
function SectionTitle({ title, action }: { title: string; action?: ReactNode }) { return <div className="flex items-center border-b border-line-soft p-4"><h2 className="font-medium text-ink">{title}</h2><div className="ml-auto">{action}</div></div>; }
function TableScroll({ children, tableKey }: { children: ReactNode; tableKey: string }) { return <StickyTable className="table-scroll table-viewport overflow-auto" tableKey={tableKey}>{children}</StickyTable>; }
function Empty({ colSpan, text }: { colSpan: number; text: string }) { return <tr><td className="px-4 py-10 text-center text-ink-3" colSpan={colSpan}>{text}</td></tr>; }
function Info({ label, value, link }: { label: string; value: string; link?: () => void }) { return <div><span className="block text-xs text-ink-3">{label}</span>{link ? <button className="mt-1 font-normal text-primary hover:underline" type="button" onClick={link}>{value}</button> : <strong className="mt-1 block font-normal text-ink">{value}</strong>}</div>; }
function TabButton({ active, onClick, children }: { active: boolean; onClick: () => void; children: ReactNode }) { return <button className={`border-b-2 px-4 py-3 text-sm ${active ? "border-primary text-primary" : "border-transparent text-ink-2"}`} type="button" onClick={onClick}>{children}</button>; }
function Field({ label, required, children }: { label: string; required?: boolean; children: ReactNode }) { return <div className="min-w-0"><span className="mb-1 block text-xs text-ink-2">{label}{required ? <span className="ml-0.5 text-danger">*</span> : null}</span>{children}</div>; }
function PriceType({ value, onChange }: { value: string; onChange: (value: string) => void }) { return <Select value={value} onChange={(event) => onChange(event.target.value)}><option value="tax_excluded">未税价</option><option value="tax_included">含税价</option></Select>; }

function Toggle({ checked, onChange, label, disabled = false }: { checked: boolean; onChange: (checked: boolean) => void; label: string; disabled?: boolean }) {
  return <StatusSwitch checked={checked} onChange={onChange} disabled={disabled} onLabel={`已${label}`} offLabel={`未${label}`} />;
}

function PurchaseInput({ item, draft, field, onChange }: { item: Item; draft: Record<string, string>; field: string; onChange: (value: string) => void }) {
  if (["purchaseQty", "purchaseUnitPrice", "taxRate"].includes(field)) return <NumberInput className="min-w-[92px]" value={draft[field] || ""} onChange={(text) => onChange(text)} />;
  if (field === "currency") return <Select value={draft.currency || item.currency} onChange={(event) => onChange(event.target.value)}>{currencies.map((currency) => <option key={currency}>{currency}</option>)}</Select>;
  if (field === "priceType") return <PriceType value={draft.priceType || item.priceType} onChange={onChange} />;
  if (field === "invoiceNo") return <Input className="min-w-[120px]" value={draft.invoiceNo || ""} onChange={(event) => onChange(event.target.value)} />;
  return <span>{formatColumnValue(field, item[field as keyof Item], undefined)}</span>;
}

function EntryInput({ entry, value, field, kind, onChange }: { entry: Expense | Sale; value: Record<string, string>; field: string; kind: "expense" | "sale"; onChange: (value: string) => void }) {
  if (["amount", "taxRate"].includes(field)) return <NumberInput value={value[field] || ""} onChange={(text) => onChange(text)} />;
  if (field === "currency") return <Select value={value.currency} onChange={(event) => onChange(event.target.value)}>{currencies.map((currency) => <option key={currency}>{currency}</option>)}</Select>;
  if (field === "priceType") return <PriceType value={value.priceType} onChange={onChange} />;
  if (field === "type" && kind === "expense") return <Select value={value.type} onChange={(event) => onChange(event.target.value)}><option value="first_mile_freight">头程运费</option><option value="customs_fee">清关费</option><option value="labor_fee">人力费</option><option value="equipment_service_fee">设备服务费</option><option value="other">其他</option></Select>;
  if (field === "receivedAt") return <Input type="date" value={value.receivedAt || ""} onChange={(event) => onChange(event.target.value)} />;
  return <Input maxLength={field === "bankSerialNo" ? 255 : undefined} value={value[field] || ""} onChange={(event) => onChange(event.target.value)} />;
}

function InvoiceInput({ invoice, value, field, partners, onChange }: { invoice: Invoice; value: Record<string, string | boolean>; field: string; partners: InvoicePartnerSet; onChange: (value: string | boolean, patch?: Record<string, string | boolean>) => void }) {
  const amountFields: Record<string, "amountIncludingTax" | "amountExcludingTax" | "taxRate" | "taxAmount"> = { invoiceTotal: "amountIncludingTax", invoiceTaxExcludedTotal: "amountExcludingTax", taxRate: "taxRate", invoiceTaxAmount: "taxAmount" };
  const amountField = amountFields[field];
  if (amountField) {
    const amounts = { amountIncludingTax: String(value.invoiceTotal ?? ""), amountExcludingTax: String(value.amountExcludingTax ?? ""), taxRate: String(value.taxRate ?? ""), taxAmount: String(value.taxAmount ?? "") };
    return <Input value={amounts[amountField]} onChange={event => {
      const next = updateInvoiceReviewAmounts(amounts, amountField, event.target.value);
      onChange(event.target.value, { amountExcludingTax: next.amountExcludingTax, taxAmount: next.taxAmount, invoiceTotal: next.amountIncludingTax, taxRate: next.taxRate });
    }} />;
  }
  if (field === "type") return <Select value={String(value.type)} onChange={(event) => onChange(event.target.value, { invoiceEntityId: "", invoiceEntity: "", invoiceEntityType: event.target.value === "income" ? "customer" : "supplier" })}><option value="cost">成本</option><option value="income">收入</option></Select>;
  if (field === "currency") return <Select value={String(value.currency || invoice.currency)} onChange={(event) => onChange(event.target.value)}>{currencies.map((currency) => <option key={currency}>{currency}</option>)}</Select>;
  if (field === "companyEntity") return <PartnerLookup options={partners.undertakingUnits} selectedId={value.companyEntityId} selectedName={value.companyEntity} onChange={(selected) => onChange(selected.name, { companyEntityId: selected.id, companyEntity: selected.name })} />;
  if (field === "invoiceEntity") return <PartnerLookup options={value.type === "income" ? partners.customers.map(row => ({ ...row, partnerType: "customer" })) : partners.suppliers.map(row => ({ ...row, partnerType: "supplier" }))} selectedId={value.invoiceEntityId} selectedName={value.invoiceEntity} onChange={(selected) => onChange(selected.name, { invoiceEntityId: selected.id, invoiceEntity: selected.name, invoiceEntityType: selected.partnerType || "" })} />;
  if (field === "isPaid") return <Toggle checked={Boolean(value.isPaid)} onChange={(checked) => onChange(checked)} label="支付" />;
  if (field === "isInvoiced") return <Toggle checked={Boolean(value.isInvoiced)} onChange={(checked) => onChange(checked)} label="开票" />;
  if (["accountPeriod", "accountingDate", "invoiceDate", "receivableDate", "actualReceiptDate"].includes(field)) return <Input type="date" value={dateInputValue(value[field])} onChange={(event) => onChange(event.target.value)} />;
  return <Input maxLength={field === "bankSerialNo" ? 255 : undefined} value={String(value[field] ?? "")} onChange={(event) => onChange(event.target.value)} />;
}

type PartnerOption = Row & { partnerType?: string };
function partnerOptionId(row: PartnerOption) { return String(row.supplierId || row.customerId || row.undertakingUnitId || row.id || ""); }
function partnerOptionName(row: PartnerOption) { return String(row.shortName || row.nameCn || row.entityName || row.name || row.supplierCode || row.customerCode || row.undertakingUnitCode || row.id || ""); }
function partnerOptionCode(row: PartnerOption) { return String(row.supplierCode || row.customerCode || row.undertakingUnitCode || row.entityCode || ""); }
/** 项目结算里的伙伴选择：由调用方按收入或成本传入对应类别的档案。 */
function PartnerLookup({ options, selectedId, selectedName, onChange }: { options: PartnerOption[]; selectedId: unknown; selectedName: unknown; onChange: (selected: { id: string; name: string; partnerType?: string }) => void }) {
  const selected = String(selectedId ?? "");
  const savedName = String(selectedName ?? "").trim();
  const matched = options.find((row) => partnerOptionId(row) === selected)
    ?? options.find((row) => partnerOptionCode(row) === selected)
    ?? options.find((row) => savedName && partnerOptionName(row) === savedName);
  // 已保存的值不在选项里时补一条占位，避免回显成空白
  const withSelected = matched || !selected
    ? options
    : [{ id: selected, shortName: savedName || selected } as PartnerOption, ...options];

  return (
    <SearchSelect
      className="w-full"
      options={withSelected.map((row) => ({
        value: partnerOptionId(row),
        label: partnerOptionName(row),
        code: partnerOptionCode(row),
        hint: partnerOptionCode(row),
        keywords: [partnerOptionCode(row), partnerOptionName(row), row.nameCn, row.nameEn, row.entityName, row.name, row.taxNumber].filter(Boolean).join(" "),
      }))}
      placeholder="搜索供应商、承接单位或客户"
      value={selected}
      onChange={(value) => {
        const picked = withSelected.find((row) => partnerOptionId(row) === value);
        onChange({ id: value, name: picked ? partnerOptionName(picked) : "", partnerType: picked?.partnerType });
      }}
    />
  );
}
