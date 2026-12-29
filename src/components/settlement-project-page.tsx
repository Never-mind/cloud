"use client";

import { useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";
import { Eye, FileDown, RefreshCw, Search, Trash2, UserRound } from "lucide-react";
import { Button, Input, Panel, Select } from "./ui";
import { confirmDialog } from "./app-dialog";
import { TableSkeleton } from "./table-state";
import { PaginationBar } from "./pagination-bar";
import { StickyTable } from "./sticky-table";
import { TableColumnMenu, type TableFilterOption, type TableSortOrder } from "./table-column-menu";
import { StatusTag } from "./status-tag";
import { postWorkspaceMessage } from "@/lib/tab-workspace";
import { formatMoneyValue } from "@/lib/display-format";
import { BusinessOwnerPicker, type BusinessOwnerValue } from "./business-owner-picker";

type Project = {
  id: string; projectNo: string; quotationId: string; quotationNo: string; projectName: string | null; customerName: string | null; opportunityName: string | null; contractingUnitName: string | null;
  remark: string | null; quotedPurchaseCostUsd: number; purchasedCostUsd: number; quotedSalesRevenueUsd: number;
  receivedRevenueTaxIncludedUsd: number; receivedRevenueUsd: number; grossProfitUsd: number; status: string;
  businessOwnerName?: string; businessOwnerSource?: string;
  businessOwners?: Array<{ ownerOpenId: string; ownerName: string; source: string; isPrimary: boolean }>;
  createdByName: string | null; updatedByName: string | null; confirmedByName: string | null; createdAt: string; updatedAt: string;
};

type ListResult = { items: Project[]; total: number; page: number; pageSize: number; totalPages: number };

const columns = [
  ["projectNo", "项目单号"], ["quotationNo", "报价单号"], ["projectName", "项目名称"], ["customerName", "客户"], ["opportunityName", "关联商机"], ["contractingUnitName", "承接单位"], ["status", "状态"], ["businessOwnerName", "负责人"],
  ["quotedPurchaseCostUsd", "采购成本（未税 USD）"], ["purchasedCostUsd", "已采购成本（未税 USD）"], ["quotedSalesRevenueUsd", "销售收入（未税 USD）"],
  ["receivedRevenueTaxIncludedUsd", "已销售收入（含税 USD）"], ["receivedRevenueUsd", "已销售收入（未税 USD）"], ["grossProfitUsd", "项目毛利（未税 USD）"],
] as const;

function projectBusinessOwners(project: Project): BusinessOwnerValue[] {
  if (Array.isArray(project.businessOwners)) {
    return project.businessOwners.map((owner) => ({ openId: owner.ownerOpenId, name: owner.ownerName })).filter((owner) => owner.openId);
  }
  const ids = String((project as unknown as Record<string, unknown>).businessOwnerOpenId ?? "").split(",").filter(Boolean);
  const names = String(project.businessOwnerName ?? "").split("、");
  return ids.map((openId, index) => ({ openId, name: names[index] || openId }));
}

export function SettlementProjectPage() {
  const searchParams = useSearchParams();
  const [keyword, setKeyword] = useState("");
  const [appliedKeyword, setAppliedKeyword] = useState("");
  /** 支持从首页带过来的筛选：?status=purchasing|procurement_completed|accepting|acceptance_completed|closed */
  const [status, setStatus] = useState(() => searchParams.get("status") ?? "");
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(20);
  const [result, setResult] = useState<ListResult>({ items: [], total: 0, page: 1, pageSize: 20, totalPages: 1 });
  const [sortField, setSortField] = useState("");
  const [sortOrder, setSortOrder] = useState<TableSortOrder>("");
  const [columnFilters, setColumnFilters] = useState<Record<string, string[]>>({});
  const [mineOnly, setMineOnly] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");

  function buildRequestParams(includePaging = true) {
    const params = new URLSearchParams();
    if (includePaging) {
      params.set("page", String(page));
      params.set("pageSize", String(pageSize));
    }
    params.set("keyword", appliedKeyword);
    if (status) params.set("status", status);
    if (mineOnly) params.set("mine", "1");
    if (sortField && sortOrder) {
      params.set("sortField", sortField);
      params.set("sortOrder", sortOrder);
    }
    for (const [field, values] of Object.entries(columnFilters)) {
      for (const value of values) params.append(`filter.${field}`, value);
    }
    return params;
  }

  async function load() {
    setLoading(true);
    try {
      const response = await fetch(`/api/po/settlement-projects?${buildRequestParams()}`, { cache: "no-store" });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error ?? "项目结算加载失败");
      setResult(data);
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : "项目结算加载失败");
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => { void load(); }, [page, pageSize, appliedKeyword, status, sortField, sortOrder, columnFilters, mineOnly]);

  const rows = result.items;

  async function deleteProject(id: string) {
    if (!await confirmDialog("确认删除该项目结算？删除后会同步删除其采购、费用、销售、发票和附件明细。")) return;
    const response = await fetch(`/api/po/settlement-projects/${encodeURIComponent(id)}`, { method: "DELETE" });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) { setError(data.error ?? "项目结算删除失败"); return; }
    void load();
  }

  async function loadOptions(field: string, optionKeyword: string): Promise<TableFilterOption[]> {
    const params = new URLSearchParams({ field, keyword: optionKeyword, queryKeyword: appliedKeyword, status });
    if (mineOnly) params.set("mine", "1");
    for (const [filterField, values] of Object.entries(columnFilters)) {
      if (filterField === field) continue;
      for (const value of values) params.append(`filter.${filterField}`, value);
    }
    const response = await fetch(`/api/po/settlement-projects?${params.toString()}`);
    const data = await response.json();
    if (!response.ok) throw new Error(data.error ?? "筛选候选值加载失败");
    return (data.options ?? []) as TableFilterOption[];
  }

  function openRoute(route: string, title: string) {
    postWorkspaceMessage({ type: "cloud-power:open-tab", route, title });
  }

  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-xl font-medium text-ink">项目结算</h1>
        <p className="mt-1 text-sm text-ink-3">已确认报价单自动生成项目结算主单，采购、收入和发票明细独立维护。</p>
      </div>
      <Panel>
        <div className="flex flex-wrap items-center gap-2 border-b border-line-soft p-3">
          <div className="flex min-w-[260px] max-w-xl flex-1 gap-2">
            <span className="sr-only">搜索项目结算</span>
            <Input className="h-8 w-full" value={keyword} placeholder="项目单号、报价单号、客户" onChange={(event) => setKeyword(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter") { setPage(1); setAppliedKeyword(keyword.trim()); } }} />
          </div>
          <Select className="min-w-[132px]" value={status} onChange={(event) => { setPage(1); setStatus(event.target.value); }}>
            <option value="">全部状态</option><option value="purchasing">采购中</option><option value="procurement_completed">采购完成</option><option value="accepting">验收中</option><option value="acceptance_completed">验收完成</option><option value="closed">已完结</option>
          </Select>
          <button
            className={`inline-flex h-8 shrink-0 items-center gap-1 rounded border px-2.5 text-xs transition-colors ${mineOnly ? "border-info-border bg-info-soft text-primary" : "border-line bg-white text-ink-2 hover:border-primary hover:text-primary"}`}
            onClick={() => setMineOnly((current) => !current)}
            type="button"
          >
            <UserRound size={14} />只看我的
          </button>
          <Button tone="secondary" size="sm" onClick={() => { setPage(1); setAppliedKeyword(keyword.trim()); }}><Search size={14} />查询</Button>
          <Button size="sm" onClick={() => void load()} disabled={loading}><RefreshCw size={14} />刷新</Button>
          <a className="inline-flex h-8 shrink-0 items-center gap-1 whitespace-nowrap rounded border border-warning-deep bg-white px-3 text-sm text-warning-ink transition-colors hover:border-warning-border hover:bg-warning-soft" href={`/api/po/settlement-projects/export?${buildRequestParams(false)}`}><FileDown size={14} />导出 Excel</a>
        </div>
        {error ? <div className="m-4 border border-tag-red-border bg-tag-red px-3 py-2 text-sm text-tag-red-fg">{error}<button className="ml-3 underline" onClick={() => setError("")}>关闭</button></div> : null}
        <StickyTable className="table-scroll table-viewport overflow-auto" tableKey="settlement-projects">
         <table className="min-w-[2600px] border-collapse text-sm">
            <thead className="bg-canvas"><tr>{columns.map(([field, label]) => <th className="whitespace-nowrap border-b border-r border-line-soft px-3 py-3 text-left font-medium" key={field}><TableColumnMenu column={{ key: field, label, sortable: true, filterable: true }} sortOrder={sortField === field ? sortOrder : ""} filterValues={columnFilters[field] ?? []} loadOptions={(optionKeyword) => loadOptions(field, optionKeyword)} onSort={(order) => { setPage(1); setSortField(order ? field : ""); setSortOrder(order); }} onFilter={(values) => { setPage(1); setColumnFilters((current) => ({ ...current, [field]: values })); }} /></th>)}<th className="whitespace-nowrap border-b border-line-soft px-3 py-3 text-left font-medium">操作</th></tr></thead>
             <tbody>{loading ? <tr><td className="px-4 py-12 text-center text-ink-3" colSpan={columns.length + 1}><TableSkeleton /></td></tr> : rows.map((row) => <tr key={row.id}>
               <td className="whitespace-nowrap px-3 py-3"><button className="text-primary hover:underline" type="button" onClick={() => openRoute(`/po/settlement-projects/${encodeURIComponent(row.id)}?returnTo=%2Fpo%2Fsettlement-projects`, "项目结算详情")}>{row.projectNo}</button></td><td className="whitespace-nowrap px-3 py-3"><button className="text-primary hover:underline" type="button" onClick={() => openRoute(`/quotation/list?keyword=${encodeURIComponent(row.quotationNo)}`, "报价列表")}>{row.quotationNo}</button></td><td className="px-3 py-3">{row.projectName || "-"}</td><td className="px-3 py-3">{row.customerName || "-"}</td><td className="px-3 py-3">{row.opportunityName || "-"}</td><td className="px-3 py-3">{row.contractingUnitName || "-"}</td>
               <td className="px-3 py-3"><StatusTag status={row.status} label={statusLabel(row.status)} /></td>
               <td className="whitespace-nowrap px-3 py-3"><BusinessOwnerPicker compact entityId={row.id} entityType="settlement_project" moduleKey="project" onChanged={() => void load()} owners={projectBusinessOwners(row)} source={row.businessOwnerSource} /></td>
               <td className="numeric-cell px-3 py-3">{money(row.quotedPurchaseCostUsd)}</td><td className="numeric-cell px-3 py-3">{money(row.purchasedCostUsd)}</td><td className="numeric-cell px-3 py-3">{money(row.quotedSalesRevenueUsd)}</td><td className="numeric-cell px-3 py-3">{money(row.receivedRevenueTaxIncludedUsd)}</td><td className="numeric-cell px-3 py-3">{money(row.receivedRevenueUsd)}</td><td className="numeric-cell px-3 py-3">{money(row.grossProfitUsd)}</td>
              <td className="whitespace-nowrap px-3 py-3"><button className="mr-2 inline-flex h-8 w-8 items-center justify-center text-ink-2 hover:text-primary" type="button" aria-label="查看" title="查看" onClick={() => openRoute(`/po/settlement-projects/${encodeURIComponent(row.id)}?returnTo=%2Fpo%2Fsettlement-projects`, "项目结算详情")}><Eye size={16} /></button>{row.status !== "closed" ? <button className="inline-flex h-8 w-8 items-center justify-center text-danger hover:text-danger" type="button" aria-label="删除" title="删除" onClick={() => void deleteProject(row.id)}><Trash2 size={16} /></button> : null}</td>
              </tr>)}{!loading && !rows.length ? <tr><td className="px-4 py-12 text-center text-ink-3" colSpan={columns.length + 1}>暂无项目结算。报价单确认后会自动生成。</td></tr> : null}</tbody>
          </table>
        </StickyTable>
        <PaginationBar page={result.page} pageSize={result.pageSize} total={result.total} onPageChange={setPage} onPageSizeChange={(value) => { setPage(1); setPageSize(value); }} />
      </Panel>
    </div>
  );
}

function money(value: number) { return formatMoneyValue(value); }
function statusLabel(status: string) { return ({ purchasing: "采购中", procurement_completed: "采购完成", accepting: "验收中", acceptance_completed: "验收完成", closed: "已完结" } as Record<string, string>)[status] || status || "-"; }
function statusClass(status: string) { return status === "closed" ? "bg-tag-green text-tag-green-fg" : status === "accepting" ? "bg-tag-indigo text-tag-indigo-fg" : status === "procurement_completed" ? "bg-tag-blue text-tag-blue-fg" : "bg-tag-amber text-tag-amber-fg"; }
