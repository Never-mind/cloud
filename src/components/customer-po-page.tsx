"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  ArrowLeft,
  CheckCircle2,
  Edit3,
  Eye,
  FileDown,
  FileSpreadsheet,
  ListFilter,
  Plus,
  RefreshCw,
  Save,
  Search,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { useSearchParams } from "next/navigation";
import { formatDateInputValue, formatDisplayValue } from "@/lib/display-format";
import { postWorkspaceMessage } from "@/lib/tab-workspace";
import type { EntityConfig } from "@/lib/modules";
import { TableColumnMenu, type TableFilterOption, type TableSortOrder } from "./table-column-menu";
import { PaginationBar } from "./pagination-bar";
import { StickyTable } from "./sticky-table";
import { StatusTag } from "./status-tag";
import { AuditInfoBar, Button, Input, Panel, Select, Textarea } from "./ui";
import { SearchSelect } from "./search-select";
import { confirmDialog } from "./app-dialog";
import { LoadingBlock, TableSkeleton } from "./table-state";
import { FormErrorNotice } from "./form-error-notice";
import { OpportunitySearchSelect, type OpportunityOption } from "./opportunity-search-select";

type Value = string | number | boolean | null | undefined;
type Row = Record<string, Value>;

type PartyOption = {
  value: string;
  code: string;
  shortName: string;
  label: string;
};

export type ProductOption = Row & {
  productCode?: string;
  productName?: string;
};

type ListResponse = {
  rows?: Row[];
  total?: number;
  page?: number;
  pageSize?: number;
  totalPages?: number;
  statusCounts?: Record<string, number>;
};

const listFields = [
  { key: "poNo", label: "客户PO号", sortable: true, filterable: true },
  { key: "projectName", label: "项目名称", sortable: true, filterable: true },
  { key: "undertakingUnitName", label: "承接单位", sortable: true, filterable: true },
  { key: "customerName", label: "客户", sortable: true, filterable: true },
  { key: "poDate", label: "PO日期", sortable: true, filterable: true, type: "date" },
  { key: "deliveryDate", label: "交付日期", sortable: true, filterable: true, type: "date" },
  { key: "currency", label: "币种", sortable: true, filterable: true },
  { key: "status", label: "状态", sortable: true, filterable: true },
  { key: "opportunityName", label: "关联商机" },
  { key: "quotationNo", label: "关联报价单" },
] as const;

const itemFields = [
  "lineNo",
  "customerSku",
  "customerProductName",
  "customerBrand",
  "customerSpec",
  "quantity",
  "unit",
  "targetUnitPrice",
  "currency",
  "matchedProductCode",
  "productMasterId",
  "productModelId",
  "productSpecId",
  "matchStatus",
  "remark",
] as const;

const itemColumnClasses: Record<string, string> = {
  lineNo: "w-[52px]",
  customerSku: "w-[90px]",
  customerProductName: "w-[140px]",
  customerBrand: "w-[100px]",
  customerSpec: "w-[140px]",
  quantity: "w-[70px]",
  unit: "w-[70px]",
  targetUnitPrice: "w-[100px]",
  currency: "w-[75px]",
  matchedProductCode: "w-[170px]",
  matchStatus: "w-[84px]",
  remark: "w-[120px]",
};

const emptyMaster = (overrides: Row = {}): Row => ({
  poNo: "",
  projectName: "",
  undertakingUnitId: "",
  customerId: "",
  poDate: formatDateInputValue(new Date()),
  deliveryDate: "",
  currency: "USD",
  status: "draft",
  remark: "",
  opportunityId: "",
  opportunityName: "",
  prospectId: "",
  prospectName: "",
  ...overrides,
});

function emptyItem(lineNo: number, currency: string): Row {
  return {
    id: `new-${Date.now()}-${lineNo}`,
    lineNo,
    customerSku: "",
    customerProductName: "",
    customerBrand: "",
    customerSpec: "",
    unit: "",
    quantity: 1,
    targetUnitPrice: "",
    currency: currency || "USD",
    matchedProductCode: "",
    productMasterId: null,
    productModelId: null,
    productSpecId: null,
    matchStatus: "unmatched",
    remark: "",
  };
}

function nextLineNo(rows: Row[]) {
  return rows.reduce((max, row) => {
    const lineNo = Number(row.lineNo ?? 0);
    return Number.isFinite(lineNo) ? Math.max(max, lineNo) : max;
  }, 0) + 1;
}

export function CustomerPoListPage({ config }: { config: EntityConfig }) {
  const searchParams = useSearchParams();
  const [keyword, setKeyword] = useState("");
  const [appliedKeyword, setAppliedKeyword] = useState("");
  /** 支持从首页带过来的筛选：?status=draft|confirmed */
  const [status, setStatus] = useState(() => searchParams.get("status") ?? "");
  const [rows, setRows] = useState<Row[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const [totalPages, setTotalPages] = useState(1);
  const [statusCounts, setStatusCounts] = useState({ draft: 0, confirmed: 0 });
  const [sortField, setSortField] = useState("");
  const [sortOrder, setSortOrder] = useState<TableSortOrder>("");
  const [columnFilters, setColumnFilters] = useState<Record<string, string[]>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  async function load() {
    setLoading(true);
    setError("");
    try {
      const params = new URLSearchParams({ page: String(page), pageSize: String(pageSize), keyword: appliedKeyword });
      if (status) params.set("status", status);
      if (sortField && sortOrder) {
        params.set("sortField", sortField);
        params.set("sortOrder", sortOrder);
      }
      for (const [field, values] of Object.entries(columnFilters)) {
        for (const value of values) params.append(`filter.${field}`, value);
      }
      const response = await fetch(`/api/po/customer-pos?${params.toString()}`, { cache: "no-store" });
      const data = (await response.json().catch(() => ({}))) as ListResponse & { error?: string };
      if (!response.ok) throw new Error(data.error ?? "客户PO加载失败");
      setRows(data.rows ?? []);
      setTotal(Number(data.total ?? 0));
      setPage(Number(data.page ?? page));
      setPageSize(Number(data.pageSize ?? pageSize));
      setTotalPages(Number(data.totalPages ?? 1));
      setStatusCounts({
        draft: Number(data.statusCounts?.draft ?? 0),
        confirmed: Number(data.statusCounts?.confirmed ?? 0),
      });
    } catch (loadError) {
      setRows([]);
      setTotal(0);
      setError(loadError instanceof Error ? loadError.message : "客户PO加载失败");
    } finally {
      setLoading(false);
    }
  }

  async function deletePo(id: string, poNo: string) {
    if (!await confirmDialog(`确认删除客户PO ${poNo || ""}？删除后会同步删除产品明细。`)) return;
    setError("");
    try {
      const response = await fetch(`/api/entities/customer-pos/${encodeURIComponent(id)}`, { method: "DELETE" });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error ?? "客户PO删除失败");
      await load();
    } catch (deleteError) {
      setError(deleteError instanceof Error ? deleteError.message : "客户PO删除失败");
    }
  }

  useEffect(() => { void load(); }, [appliedKeyword, columnFilters, page, pageSize, sortField, sortOrder, status]);

  function openRoute(route: string, title: string) {
    postWorkspaceMessage({ type: "cloud-power:open-tab", route, title });
  }

  async function loadOptions(field: string, optionKeyword: string): Promise<TableFilterOption[]> {
    const counts = new Map<string, number>();
    rows.forEach((row) => {
      const value = String(row[field] ?? "").trim();
      if (!value || (optionKeyword && !value.toLowerCase().includes(optionKeyword.toLowerCase()))) return;
      counts.set(value, (counts.get(value) ?? 0) + 1);
    });
    return Array.from(counts.entries()).map(([value, count]) => ({
      value,
      label: field === "status" ? formatPoStatus(value) : value,
      count,
    }));
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-end gap-3">
        <div className="mr-auto">
          <h1 className="text-xl font-medium text-ink">客户PO</h1>
          <p className="mt-1 text-sm text-ink-3">客户采购订单主单与产品明细。</p>
        </div>
      </div>
      <Panel>
        <div className="flex flex-wrap items-center gap-2 border-b border-line-soft bg-surface-2 p-3">
          {[
            ["draft", "草稿", statusCounts.draft],
            ["confirmed", "已确认", statusCounts.confirmed],
          ].map(([value, label, count]) => (
            <Button
              key={value}
              tone={status === value ? "primary" : "default"}
              size="sm"
              onClick={() => { setPage(1); setStatus((current) => current === value ? "" : String(value)); }}
            >
              {label}
              <span className={`ml-1 rounded px-1.5 text-xs ${status === value ? "bg-white/30" : "bg-fill-soft text-ink-3"}`}>{count}</span>
            </Button>
          ))}
        </div>
        <div className="flex flex-wrap items-center gap-2 border-b border-line-soft p-3">
          <div className="flex min-w-[260px] max-w-xl flex-1 gap-2">
            <span className="sr-only">搜索客户PO</span>
            <Input className="h-8 w-full" value={keyword} placeholder="搜索PO号、客户或承接单位编码/简称" onChange={(event) => setKeyword(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter") { setPage(1); setAppliedKeyword(keyword.trim()); } }} />
          </div>
          <Button tone="secondary" size="sm" aria-label="查询" title="查询" onClick={() => { setPage(1); setAppliedKeyword(keyword.trim()); }}><Search size={14} />查询</Button>
          <Button size="sm" onClick={() => void load()} disabled={loading}><RefreshCw size={14} />刷新</Button>
          <Button tone="primary" size="sm" onClick={() => openRoute("/customer-pos/new", "新建客户PO")}><Plus size={14} />新建</Button>
          <a className="inline-flex h-8 shrink-0 items-center gap-1 whitespace-nowrap rounded border border-warning-deep bg-white px-3 text-sm text-warning-ink transition-colors hover:border-warning-border hover:bg-warning-soft" href={`/api/entities/customer-pos/export?status=${encodeURIComponent(status)}`}><FileDown size={14} />导出 Excel</a>
        </div>
        {error ? <div className="border-b border-danger-border bg-danger-soft px-4 py-3 text-sm text-danger">{error}</div> : null}
        <StickyTable className="table-scroll table-viewport overflow-auto" tableKey="customer-pos-list">
          <table className="min-w-[1660px] border-collapse text-sm">
            <thead className="bg-canvas text-ink"><tr>{listFields.map((field) => <th className="whitespace-nowrap border-b border-r border-line-soft px-3 py-3 text-left font-medium" key={field.key}><TableColumnMenu column={field} filterValues={columnFilters[field.key] ?? []} loadOptions={(optionKeyword) => loadOptions(field.key, optionKeyword)} onFilter={(values) => { setPage(1); setColumnFilters((current) => ({ ...current, [field.key]: values })); }} onSort={(order) => { setPage(1); setSortField(field.key); setSortOrder(order); }} sortOrder={sortField === field.key ? sortOrder : ""} /></th>)}<th className="whitespace-nowrap sticky right-0 border-b border-line-soft bg-canvas px-3 py-3 text-left font-medium">操作</th></tr></thead>
            <tbody>
              {loading ? <tr><td className="px-4 py-12 text-center text-ink-3" colSpan={listFields.length + 1}><TableSkeleton /></td></tr> : rows.map((row) => {
                const id = String(row.id ?? "");
                return <tr className="hover:bg-surface-2" key={id}>{listFields.map((field) => <td className="max-w-[240px] truncate whitespace-nowrap border-b border-r border-line-soft px-3 py-3" key={field.key}>{field.key === "poNo" ? <button className="text-primary hover:underline" type="button" onClick={() => openRoute(`/customer-pos/${encodeURIComponent(id)}?returnTo=%2Fcustomer-pos`, "客户PO明细")}>{String(row[field.key] ?? "-")}</button> : field.key === "status" ? <StatusTag status={String(row[field.key] ?? "draft")} label={formatPoStatus(row[field.key])} /> : formatPoListValue(row[field.key], "type" in field ? field.type : undefined)}</td>)}<td className="sticky right-0 whitespace-nowrap border-b border-line-soft bg-white px-3 py-3"><button className="inline-flex h-8 w-8 items-center justify-center text-ink-2 hover:text-primary" type="button" aria-label="查看" title="查看" onClick={() => openRoute(`/customer-pos/${encodeURIComponent(id)}?returnTo=%2Fcustomer-pos`, "客户PO明细")}><Eye size={16} /></button>{String(row.status ?? "draft") !== "confirmed" ? <button className="ml-2 inline-flex h-8 w-8 items-center justify-center text-danger hover:text-danger-strong" type="button" aria-label="删除" title="删除草稿" onClick={() => void deletePo(id, String(row.poNo ?? ""))}><Trash2 size={16} /></button> : null}</td></tr>;
              })}
              {!loading && !rows.length ? <tr><td className="px-4 py-12 text-center text-ink-3" colSpan={listFields.length + 1}>暂无客户PO</td></tr> : null}
            </tbody>
          </table>
        </StickyTable>
        <PaginationBar onPageChange={setPage} onPageSizeChange={setPageSize} page={page} pageSize={pageSize} total={total} />
      </Panel>
    </div>
  );
}

export function CustomerPoDetailPage({ config, id }: { config: EntityConfig; id: string }) {
  const isNew = id === "new";
  const searchParams = useSearchParams();
  const returnTo = searchParams.get("returnTo")?.startsWith("/") ? searchParams.get("returnTo")! : "/customer-pos";
  const [master, setMaster] = useState<Row | null>(isNew ? emptyMaster() : null);
  const [masterDraft, setMasterDraft] = useState<Row>(isNew ? emptyMaster() : {});
  const [items, setItems] = useState<Row[]>([]);
  const [editing, setEditing] = useState(isNew);
  const [loading, setLoading] = useState(!isNew);
  const [saving, setSaving] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [matching, setMatching] = useState(false);
  const [quoting, setQuoting] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [customerOpportunityCount, setCustomerOpportunityCount] = useState<number | null>(null);
  const [removedItemIds, setRemovedItemIds] = useState<string[]>([]);
  const itemFileRef = useRef<HTMLInputElement>(null);
  const [importingItems, setImportingItems] = useState(false);

  async function load() {
    if (isNew) {
      const draft = emptyMaster({
        projectName: searchParams.get("projectName") ?? "",
        customerId: searchParams.get("customerId") ?? "",
        customerName: searchParams.get("customerName") ?? "",
        prospectId: searchParams.get("prospectId") ?? "",
        prospectName: searchParams.get("prospectName") ?? searchParams.get("customerName") ?? "",
        opportunityId: searchParams.get("opportunityId") ?? "",
        opportunityName: searchParams.get("opportunityName") ?? "",
      });
      setMaster(draft);
      setMasterDraft(draft);
      setItems([]);
      setEditing(true);
      setLoading(false);
      return;
    }
    setLoading(true);
    setError("");
    try {
      const response = await fetch(`/api/po/customer-pos/${encodeURIComponent(id)}`, { cache: "no-store" });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error ?? "客户PO详情加载失败");
      setMaster(data.master ?? null);
      setMasterDraft(data.master ?? {});
      setItems(data.items ?? []);
      setRemovedItemIds([]);
      setEditing(false);
    } catch (loadError) {
      setMaster(null);
      setItems([]);
      setError(loadError instanceof Error ? loadError.message : "客户PO详情加载失败");
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => { void load(); }, [id, isNew]);

  const confirmed = String(masterDraft.status ?? "") === "confirmed";
  const totalQuantity = useMemo(() => items.reduce((total, row) => total + Number(row.quantity ?? 0), 0), [items]);

  function goBack() {
    postWorkspaceMessage({ type: "cloud-power:open-tab", route: returnTo, title: "客户PO" });
  }

  function startEditing() {
    setMasterDraft(master ?? {});
    setEditing(true);
    setNotice("");
    setError("");
  }

  function cancelEditing() {
    if (isNew) {
      goBack();
      return;
    }
    setMasterDraft(master ?? {});
    setItems((current) => current.filter((row) => !String(row.id ?? "").startsWith("new-")));
    setRemovedItemIds([]);
    setEditing(false);
    setError("");
  }

  function updateMaster(key: string, value: Value, displayKey?: string, displayValue?: string) {
    setMasterDraft((current) => ({ ...current, [key]: value, ...(displayKey ? { [displayKey]: displayValue ?? "" } : {}) }));
  }

  useEffect(() => {
    if (!editing) return;
    const customerId = String(masterDraft.customerId ?? "").trim();
    if (!customerId) {
      setCustomerOpportunityCount(null);
      return;
    }
    const controller = new AbortController();
    void fetch(`/api/prospects/opportunities?customerId=${encodeURIComponent(customerId)}&pageSize=100`, {
      signal: controller.signal,
      cache: "no-store",
    })
      .then((response) => response.json().catch(() => ({})))
      .then((data) => {
        if (controller.signal.aborted) return;
        const opportunities = (Array.isArray(data.items) ? data.items : []) as OpportunityOption[];
        setCustomerOpportunityCount(opportunities.length);
        setMasterDraft((current) => {
          if (String(current.customerId ?? "").trim() !== customerId) return current;
          const currentOpportunityId = String(current.opportunityId ?? "").trim();
          if (opportunities.length === 1) {
            const opportunity = opportunities[0];
            return {
              ...current,
              opportunityId: String(opportunity.id ?? ""),
              opportunityName: String(opportunity.name ?? ""),
              prospectId: current.prospectId || String(opportunity.prospectId ?? ""),
            };
          }
          if (
            opportunities.length === 0
            || (currentOpportunityId && !opportunities.some((opportunity) => String(opportunity.id ?? "") === currentOpportunityId))
          ) {
            return { ...current, opportunityId: "", opportunityName: "" };
          }
          return current;
        });
      })
      .catch(() => {
        if (!controller.signal.aborted) setCustomerOpportunityCount(null);
      });
    return () => controller.abort();
  }, [editing, masterDraft.customerId]);

  function updateItem(idValue: string, key: string, value: Value) {
    setItems((current) => current.map((row) => String(row.id) === idValue ? { ...row, [key]: value } : row));
  }

  function addItem() {
    if (!editing) return;
    setItems((current) => [...current, emptyItem(nextLineNo(current), String(masterDraft.currency ?? "USD"))]);
  }

  async function importItemsFile(file: File) {
    setImportingItems(true);
    try {
      const formData = new FormData();
      formData.append("file", file);
      const response = await fetch("/api/po/customer-pos/items/import", { method: "POST", body: formData });
      const result = (await response.json().catch(() => ({}))) as {
        rows?: Row[];
        total?: number;
        success?: number;
        failed?: Array<{ rowNumber: number; error: string }>;
        error?: string;
      };
      if (!response.ok) {
        setError(result.error ?? "产品明细导入失败");
        return;
      }
      const importedStartLineNo = nextLineNo(items);
      const importedRows = (result.rows ?? []).map((row, index) => ({
        ...emptyItem(importedStartLineNo + index, String(masterDraft.currency ?? row.currency ?? "USD")),
        ...row,
        id: `new-${Date.now()}-${index}`,
        lineNo: importedStartLineNo + index,
        currency: row.currency || String(masterDraft.currency ?? "USD"),
      }));
      setItems((current) => [...current, ...importedRows]);
      setNotice(`产品明细导入完成：成功 ${result.success ?? importedRows.length}/${result.total ?? importedRows.length} 条${result.failed?.length ? `，失败 ${result.failed.length} 条` : ""}`);
      if (result.failed?.length) setError(result.failed.map((row) => `第${row.rowNumber}行：${row.error}`).join("；"));
      else setError("");
    } catch (importError) {
      setError(importError instanceof Error ? importError.message : "网络或文件处理失败");
    } finally {
      setImportingItems(false);
    }
  }

  function removeItem(row: Row) {
    if (!editing) return;
    const rowId = String(row.id ?? "");
    setItems((current) => current.filter((item) => String(item.id) !== rowId));
    if (rowId && !rowId.startsWith("new-")) setRemovedItemIds((current) => [...current, rowId]);
  }

  async function saveChanges() {
    const missingMaster = [
      ["poNo", "客户PO号"],
      ["undertakingUnitId", "承接单位"],
      ["poDate", "PO日期"],
    ].find(([key]) => !String(masterDraft[key] ?? "").trim());
    if (missingMaster) {
      setError(`请先填写客户PO基础信息：${missingMaster[1]}`);
      return;
    }
    if (!String(masterDraft.customerId ?? "").trim() && !String(masterDraft.prospectId ?? "").trim()) {
      setError("请选择正式客户，或从潜在客户商机进入创建客户PO");
      return;
    }
    if (customerOpportunityCount !== null && customerOpportunityCount > 1 && !String(masterDraft.opportunityId ?? "").trim()) {
      setError(`该客户有 ${customerOpportunityCount} 个CRM商机，请选择关联商机后再保存`);
      return;
    }
    const invalidItem = items.find((row) => {
      const quantity = Number(row.quantity ?? 0);
      return !String(row.customerProductName ?? "").trim()
        || !String(row.customerBrand ?? "").trim()
        || !String(row.customerSpec ?? "").trim()
        || !Number.isFinite(quantity)
        || quantity <= 0;
    });
    if (invalidItem) {
      setError("请填写每条明细的产品名称、品牌、规格，并确保数量大于0");
      return;
    }

    setSaving(true);
    setError("");
    setNotice("");
    try {
      const masterPayload = Object.fromEntries(config.formFields.map((field) => [
        field.key,
        field.key === "poDate" || field.key === "deliveryDate"
          ? formatDateInputValue(masterDraft[field.key]) || null
          : masterDraft[field.key] ?? null,
      ]));
      const masterResponse = await fetch(isNew ? "/api/entities/customer-pos" : `/api/entities/customer-pos/${encodeURIComponent(id)}`, {
        method: isNew ? "POST" : "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(masterPayload),
      });
      const masterData = await masterResponse.json().catch(() => ({}));
      if (!masterResponse.ok) throw new Error(masterData.error ?? "客户PO主单保存失败");
      const savedId = String(masterData.id ?? id);

      for (const itemId of removedItemIds) {
        const response = await fetch(`/api/entities/customer-po-items/${encodeURIComponent(itemId)}`, { method: "DELETE" });
        if (!response.ok) {
          const data = await response.json().catch(() => ({}));
          throw new Error(data.error ?? "客户PO明细删除失败");
        }
      }
      for (const row of items) {
        const payload = Object.fromEntries(itemFields.map((field) => {
          if (field === "lineNo" || field === "quantity" || field === "targetUnitPrice") {
            const isEmpty = row[field] === "" || row[field] === null || row[field] === undefined;
            return [field, isEmpty ? (field === "targetUnitPrice" ? 0 : null) : Number(row[field])];
          }
          if (field === "currency") return [field, String(row[field] ?? "").trim() || "USD"];
          if (field === "matchStatus") return [field, String(row[field] ?? "").trim() || "unmatched"];
          return [field, row[field] ?? null];
        }));
        payload.poId = savedId;
        const rowId = String(row.id ?? "");
        const response = await fetch(`/api/entities/customer-po-items${rowId.startsWith("new-") ? "" : `/${encodeURIComponent(rowId)}`}`, {
          method: rowId.startsWith("new-") ? "POST" : "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        if (!response.ok) {
          const data = await response.json().catch(() => ({}));
          throw new Error(data.error ?? "客户PO明细保存失败");
        }
      }
      if (isNew) {
        window.location.replace(`/customer-pos/${encodeURIComponent(savedId)}?embed=1&returnTo=${encodeURIComponent(returnTo)}`);
        return;
      }
      setNotice("客户PO已保存");
      await load();
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : "客户PO保存失败");
    } finally {
      setSaving(false);
    }
  }

  async function confirmPo() {
    if (isNew || confirmed || confirming) return;
    if (!await confirmDialog("确认该客户PO吗？确认后主单和明细不可再修改。")) return;
    setConfirming(true);
    setError("");
    try {
      const response = await fetch(`/api/po/customer-pos/${encodeURIComponent(id)}/confirm`, { method: "POST" });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error ?? "客户PO确认失败");
      setNotice(`客户PO已确认，确认人：${data.confirmedByName ?? ""}`);
      await load();
    } catch (confirmError) {
      setError(confirmError instanceof Error ? confirmError.message : "客户PO确认失败");
    } finally {
      setConfirming(false);
    }
  }

  async function matchProducts() {
    if (isNew || matching) return;
    setMatching(true);
    setError("");
    try {
      const response = await fetch(`/api/po/customer-pos/${encodeURIComponent(id)}/match`, { method: "POST" });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error ?? "产品自动匹配失败");
      setNotice(`产品自动匹配完成：成功 ${data.matched ?? 0} 条，未匹配 ${data.unmatched ?? 0} 条`);
      await load();
    } catch (matchError) {
      setError(matchError instanceof Error ? matchError.message : "产品自动匹配失败");
    } finally {
      setMatching(false);
    }
  }

  async function generateQuotation() {
    if (isNew || quoting) return;
    setQuoting(true);
    setError("");
    try {
      const response = await fetch("/api/po/quotations/from-customer-po", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ poId: id }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error ?? "生成报价单失败");
      setNotice(data.existing ? `已存在报价单：${data.quotationNo ?? ""}` : `报价单已生成：${data.quotationNo ?? ""}`);
      await load();
    } catch (quotationError) {
      setError(quotationError instanceof Error ? quotationError.message : "生成报价单失败");
    } finally {
      setQuoting(false);
    }
  }

  if (loading) return <Panel className="p-10 text-center text-sm text-ink-3">正在加载客户PO...</Panel>;
  if (!master) return <Panel className="p-10 text-center text-sm text-danger">{error || "未找到客户PO"}</Panel>;

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <Button onClick={goBack}><ArrowLeft size={15} />返回列表</Button>
        <div><h1 className="text-xl font-medium text-ink">客户PO明细：{String(masterDraft.poNo ?? id)}</h1><p className="mt-1 text-sm text-ink-3">维护客户PO主单和产品明细，明细允许先自由录入，后续再匹配产品主档。</p></div>
        <div className="ml-auto flex flex-wrap gap-2">
          {!isNew ? <><Button onClick={() => void matchProducts()} disabled={matching}><RefreshCw size={15} />{matching ? "匹配中..." : "自动匹配"}</Button><Button onClick={() => void generateQuotation()} disabled={quoting}><FileDown size={15} />{quoting ? "生成中..." : "生成报价单"}</Button></> : null}
          {editing ? <><Button onClick={cancelEditing} disabled={saving}><X size={15} />取消</Button><Button tone="primary" onClick={() => void saveChanges()} disabled={saving}><Save size={15} />{saving ? "保存中..." : "保存"}</Button></> : <><Button onClick={startEditing} disabled={confirmed}><Edit3 size={15} />修改</Button><Button tone="success" onClick={() => void confirmPo()} disabled={confirmed || confirming}><CheckCircle2 size={15} />{confirmed ? "已确认" : confirming ? "确认中..." : "确认"}</Button></>}
          <Button onClick={() => void load()} aria-label="刷新" title="刷新"><RefreshCw size={15} /></Button>
        </div>
      </div>
      <FormErrorNotice message={error} />
      {notice ? <div className="border border-success-border bg-success-soft px-4 py-3 text-sm text-success-strong">{notice}</div> : null}

      <Panel>
        <div className="border-b border-line-soft px-4 py-3 font-medium text-ink">主单基础信息</div>
        <div className="grid gap-x-5 gap-y-4 p-4 md:grid-cols-2 lg:grid-cols-4">
          <label><span className="mb-1 block text-xs text-ink-2">客户PO号 <b className="text-danger">*</b></span><Input className="w-full" disabled={!editing} value={String(masterDraft.poNo ?? "")} onChange={(event) => updateMaster("poNo", event.target.value)} /></label>
          <label><span className="mb-1 block text-xs text-ink-2">项目名称</span><Input className="w-full" disabled={!editing} value={String(masterDraft.projectName ?? "")} onChange={(event) => updateMaster("projectName", event.target.value)} /></label>
          <PartySearchSelect kind="undertaking-units" label="承接单位" required value={String(masterDraft.undertakingUnitId ?? "")} selectedLabel={String(masterDraft.undertakingUnitName ?? "")} disabled={!editing} onChange={(option) => updateMaster("undertakingUnitId", option.value, "undertakingUnitName", option.shortName)} />
          {String(masterDraft.customerId ?? "") || !String(masterDraft.prospectId ?? "") ? <PartySearchSelect kind="customers" label="正式客户" required={!String(masterDraft.prospectId ?? "")} value={String(masterDraft.customerId ?? "")} selectedLabel={String(masterDraft.customerName ?? "")} disabled={!editing} onChange={(option) => updateMaster("customerId", option.value, "customerName", option.shortName)} /> : <label><span className="mb-1 block text-xs text-ink-2">潜在客户</span><div className="flex h-9 items-center rounded border border-info-border bg-info-soft px-3 text-sm text-primary">{String(masterDraft.prospectName ?? masterDraft.customerName ?? masterDraft.prospectId)}</div></label>}
          <label><span className="mb-1 block text-xs text-ink-2">PO日期 <b className="text-danger">*</b></span><Input className="w-full" disabled={!editing} type="date" value={formatDateInputValue(masterDraft.poDate)} onChange={(event) => updateMaster("poDate", event.target.value)} /></label>
          <label><span className="mb-1 block text-xs text-ink-2">交付日期</span><Input className="w-full" disabled={!editing} type="date" value={formatDateInputValue(masterDraft.deliveryDate)} onChange={(event) => updateMaster("deliveryDate", event.target.value)} /></label>
          <label><span className="mb-1 block text-xs text-ink-2">币种</span><Input className="w-full" disabled={!editing} value={String(masterDraft.currency ?? "USD")} onChange={(event) => updateMaster("currency", event.target.value)} /></label>
          <label><span className="mb-1 block text-xs text-ink-2">状态</span><div className="flex h-9 items-center text-sm text-ink-2">{formatPoStatus(masterDraft.status)}</div></label>
          <div className="md:col-span-2">
            <span className="mb-1 flex items-center justify-between gap-2 text-xs text-ink-2">
              <span>关联CRM商机{customerOpportunityCount !== null && customerOpportunityCount > 1 ? <b className="text-danger"> *</b> : null}</span>
              {customerOpportunityCount === 1 ? <span className="font-normal text-ink-3">已自动带出唯一商机</span> : null}
              {customerOpportunityCount !== null && customerOpportunityCount > 1 ? <span className="font-normal text-warning-ink">该客户有 {customerOpportunityCount} 个商机，请选择</span> : null}
            </span>
            <OpportunitySearchSelect
              customerId={String(masterDraft.customerId ?? "")}
              disabled={!editing}
              selectedLabel={String(masterDraft.opportunityName ?? "")}
              value={String(masterDraft.opportunityId ?? "")}
              onChange={(row) => {
                if (!row) {
                  updateMaster("opportunityId", "", "opportunityName", "");
                  return;
                }
                updateMaster("opportunityId", String(row.id ?? ""), "opportunityName", String(row.name ?? ""));
                if (row.customerId && !String(masterDraft.customerId ?? "")) updateMaster("customerId", String(row.customerId), "customerName", String(row.customerName ?? ""));
                if (!row.customerId && !String(masterDraft.prospectId ?? "")) {
                  updateMaster("prospectId", String(row.prospectId ?? ""));
                  updateMaster("prospectName", String(row.prospectName ?? row.customerName ?? ""));
                }
              }}
            />
          </div>
          <label className="md:col-span-2 lg:col-span-4"><span className="mb-1 block text-xs text-ink-2">备注</span><Textarea className="w-full" disabled={!editing} value={String(masterDraft.remark ?? "")} onChange={(event) => updateMaster("remark", event.target.value)} /></label>
        </div>
      </Panel>

      <Panel>
        <div className="flex flex-wrap items-center gap-2 border-b border-line-soft px-4 py-3"><h2 className="font-medium text-ink">产品明细</h2><span className="text-xs text-ink-3">共 {items.length} 行</span>{editing ? <div className="ml-auto flex gap-2"><Button onClick={() => itemFileRef.current?.click()} disabled={importingItems}><Upload size={15} />{importingItems ? "导入中..." : "导入明细"}</Button><a href="/api/po/customer-pos/items/template"><Button><FileSpreadsheet size={15} />明细模板</Button></a><Button onClick={addItem}><Plus size={15} />新增明细</Button><input ref={itemFileRef} className="hidden" type="file" accept=".xlsx,.xls" onChange={(event) => { const file = event.target.files?.[0]; if (file) void importItemsFile(file); event.currentTarget.value = ""; }} /></div> : null}</div>
        <StickyTable className="table-scroll table-viewport overflow-auto" tableKey="customer-po-items-detail">
          <table className="w-full min-w-[1160px] table-fixed border-collapse text-sm">
            <thead className="bg-canvas text-ink"><tr>{[
              ["lineNo", "行号"], ["customerSku", "客户SKU"], ["customerProductName", "产品名称"], ["customerBrand", "品牌"], ["customerSpec", "规格"], ["quantity", "数量"], ["unit", "单位"], ["targetUnitPrice", "目标单价"], ["currency", "币种"], ["matchedProductCode", "产品主档匹配"], ["matchStatus", "匹配状态"], ["remark", "备注"],
            ].map(([key, label]) => <th className={`whitespace-nowrap border-b border-r border-line-soft px-2 py-3 text-left font-medium ${itemColumnClasses[key] ?? ""}`} key={key}>{label}</th>)}{editing ? <th className="whitespace-nowrap sticky right-0 w-[56px] border-b border-line-soft bg-canvas px-2 py-3 text-left font-medium">操作</th> : null}</tr></thead>
            <tbody>{items.map((row) => <CustomerPoItemRow editing={editing} key={String(row.id)} row={row} onChange={updateItem} onRemove={removeItem} />)}{!items.length ? <tr><td className="px-4 py-12 text-center text-ink-3" colSpan={editing ? 13 : 12}>暂无产品明细，请点击“新增明细”</td></tr> : null}</tbody>
          </table>
        </StickyTable>
      </Panel>
      <AuditInfoBar createdBy={master.createdByName} createdAt={master.createdAt} updatedBy={master.updatedByName} updatedAt={master.updatedAt} confirmedBy={master.confirmedByName} confirmedAt={master.confirmedAt} />
    </div>
  );
}

function CustomerPoItemRow({ editing, row, onChange, onRemove }: { editing: boolean; row: Row; onChange: (id: string, key: string, value: Value) => void; onRemove: (row: Row) => void }) {
  const id = String(row.id ?? "");
  const input = (key: string, type: "text" | "number" = "text", className = "w-full !min-w-0") => editing
    ? <Input className={className} type={type} value={String(row[key] ?? "")} onChange={(event) => onChange(id, key, type === "number" ? event.target.value : event.target.value)} />
    : formatDisplayValue(row[key], type === "number" ? "number" : undefined);
  return <tr className="hover:bg-surface-2">
    <td className="border-b border-r border-line-soft px-2 py-2 text-ink-2">{formatDisplayValue(row.lineNo, "number")}</td>
    <td className="border-b border-r border-line-soft px-2 py-2">{input("customerSku")}</td>
    <td className="border-b border-r border-line-soft px-2 py-2">{input("customerProductName")}</td>
    <td className="border-b border-r border-line-soft px-2 py-2">{input("customerBrand")}</td>
    <td className="border-b border-r border-line-soft px-2 py-2">{input("customerSpec")}</td>
    <td className="border-b border-r border-line-soft px-2 py-2">{input("quantity", "number", "w-full !min-w-0")}</td>
    <td className="border-b border-r border-line-soft px-2 py-2">{input("unit", "text", "w-full !min-w-0")}</td>
    <td className="border-b border-r border-line-soft px-2 py-2">{input("targetUnitPrice", "number", "w-full !min-w-0")}</td>
    <td className="border-b border-r border-line-soft px-2 py-2">{input("currency", "text", "w-full !min-w-0")}</td>
    <td className="border-b border-r border-line-soft px-2 py-2"><ProductMasterPicker disabled={!editing} value={String(row.matchedProductCode ?? "")} label={String(row.matchedProductName ?? "")} onChange={(product) => { onChange(id, "matchedProductCode", product?.productCode ?? ""); onChange(id, "productMasterId", product?.productMasterId ?? null); onChange(id, "productModelId", product?.productModelId ?? null); onChange(id, "productSpecId", product?.productSpecId ?? null); onChange(id, "matchStatus", product ? "matched" : "unmatched"); }} /></td>
    <td className="border-b border-r border-line-soft px-2 py-2">{String(row.matchStatus ?? "unmatched") === "matched" ? <span className="text-success-dark">已匹配</span> : <span className="text-ink-3">未匹配</span>}</td>
    <td className="border-b border-r border-line-soft px-2 py-2">{input("remark")}</td>
    {editing ? <td className="sticky right-0 border-b border-line-soft bg-white px-2 py-2"><button className="inline-flex h-8 w-8 items-center justify-center text-danger hover:text-danger-strong" type="button" aria-label="删除明细" title="删除明细" onClick={() => onRemove(row)}><Trash2 size={15} /></button></td> : null}
  </tr>;
}

function PartySearchSelect({ kind, label, required, value, selectedLabel, disabled, onChange }: { kind: "customers" | "undertaking-units"; label: string; required?: boolean; value: string; selectedLabel: string; disabled: boolean; onChange: (option: PartyOption) => void }) {
  const [options, setOptions] = useState<PartyOption[]>([]);
  const [loading, setLoading] = useState(false);
  const searchTimer = useRef<number | null>(null);

  useEffect(() => () => { if (searchTimer.current) window.clearTimeout(searchTimer.current); }, []);

  // 已保存的值先占一条，避免打开时回显成空白
  const withSelected: PartyOption[] = value && !options.some((option) => option.value === value)
    ? [{ value, code: "", shortName: selectedLabel, label: selectedLabel } as PartyOption, ...options]
    : options;

  function handleSearch(keyword: string) {
    if (searchTimer.current) window.clearTimeout(searchTimer.current);
    searchTimer.current = window.setTimeout(() => {
      setLoading(true);
      void fetch(`/api/po/customer-pos/references?kind=${kind}&keyword=${encodeURIComponent(keyword.trim())}`, { cache: "no-store" })
        .then((response) => response.json().catch(() => ({})))
        .then((data) => setOptions((data.options ?? []) as PartyOption[]))
        .catch(() => undefined)
        .finally(() => setLoading(false));
    }, 180);
  }

  return (
    <div className="relative">
      <span className="mb-1 block text-xs text-ink-2">{label}{required ? <b className="text-danger"> *</b> : null}</span>
      <SearchSelect
        className="w-full"
        disabled={disabled}
        emptyText="暂无匹配伙伴"
        loading={loading}
        options={withSelected.map((option) => ({
          value: option.value,
          label: option.shortName || option.label,
          code: option.code,
          hint: option.code,
          keywords: option.label,
        }))}
        placeholder={`请选择${label}`}
        value={value}
        onChange={(next) => {
          const picked = withSelected.find((option) => option.value === next);
          if (picked) onChange(picked);
        }}
        onSearch={handleSearch}
      />
    </div>
  );
}

export function ProductMasterPicker({ disabled, value, label, onChange }: { disabled: boolean; value: string; label: string; onChange: (product: ProductOption | null) => void }) {
  const [options, setOptions] = useState<ProductOption[]>([]);
  const [loading, setLoading] = useState(false);
  const searchTimer = useRef<number | null>(null);

  useEffect(() => () => { if (searchTimer.current) window.clearTimeout(searchTimer.current); }, []);

  function handleSearch(keyword: string) {
    if (searchTimer.current) window.clearTimeout(searchTimer.current);
    searchTimer.current = window.setTimeout(() => {
      setLoading(true);
      const trimmed = keyword.trim();
      void fetch(`/api/po/product-lookup?keyword=${encodeURIComponent(trimmed)}`, { cache: "no-store" })
        .then((response) => response.json().catch(() => ({})))
        .then((data) => setOptions((data.rows ?? data.items ?? []) as ProductOption[]))
        .catch(() => undefined)
        .finally(() => setLoading(false));
    }, 180);
  }

  return (
    <div className="relative w-full !min-w-0">
      <SearchSelect
        className="w-full !min-w-0"
        clearable
        disabled={disabled}
        emptyText="暂无匹配产品"
        loading={loading}
        options={options.map((option) => ({
          value: String(option.productCode ?? ""),
          label: String(option.productCode ?? ""),
          hint: String(option.productName ?? ""),
        }))}
        placeholder="搜索产品编码、名称、品牌或规格"
        value={value}
        onChange={(next) => onChange(next ? options.find((option) => String(option.productCode ?? "") === next) ?? null : null)}
        onSearch={handleSearch}
      />
    </div>
  );
}
function formatPoStatus(value: Value) {
  const text = String(value ?? "");
  if (text === "draft") return "草稿";
  if (text === "confirmed") return "已完成";
  return text || "-";
}

function formatPoListValue(value: Value, type?: string) {
  if (type === "date" || type === "datetime") return formatDisplayValue(value, type);
  return type === "status" ? formatPoStatus(value) : formatPoStatusIfStatus(value);
}

function formatPoStatusIfStatus(value: Value) {
  const text = String(value ?? "");
  return text === "draft" || text === "confirmed" ? formatPoStatus(text) : formatDisplayValue(value);
}
