"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { Archive, FileDown, RefreshCw, Search, SlidersHorizontal } from "lucide-react";
import { formatDisplayValue } from "@/lib/display-format";
import { DEFAULT_PAGE_SIZE } from "@/lib/pagination";
import { PaginationBar } from "./pagination-bar";
import { StickyTable } from "./sticky-table";
import { TableColumnMenu, type TableFilterOption, type TableSortOrder } from "./table-column-menu";
import { useRequestGuard } from "@/lib/table-query-client";
import { Button, Input, Panel, Textarea } from "./ui";
import { NumberInput } from "./number-input";
import { Modal } from "./modal";
import { confirmDialog, notify } from "./app-dialog";
import { TableStateContent } from "./table-state";
import { InternalServiceFeeSummaryPanel } from "./internal-service-fee-summary-panel";

type Row = Record<string, string | number | boolean | null>;
type ListResponse = { rows: Row[]; total: number; totalAmount: number; page: number; pageSize: number; totalPages: number; initialization?:{initializedLedgers:number;pendingLedgers:number;monthlyRows:number} };
type ArchiveRateRequirement = {
  key: string;
  countryCode: string;
  sourceCurrency: string;
  targetCurrency: string;
  procurementCurrency: string;
  startMonth: string;
  ledgerCount: number;
  rowCount: number;
};
type ArchivePreview = {
  archiveMonth: string;
  countryCode: string;
  itemCount: number;
  requirements: ArchiveRateRequirement[];
};

const columns: Array<{ key: string; label: string; type?: string }> = [
  { key: "writeOffMonth", label: "核算月份", type: "date" },
  { key: "countryCode", label: "国家" },
  { key: "undertakingUnitName", label: "承接单位" },
  { key: "supplierName", label: "供应商" },
  { key: "customerName", label: "客户" },
  { key: "batchName", label: "批次" },
  { key: "requestNo", label: "需求单号" },
  { key: "poNo", label: "PO单号" },
  { key: "deviceCode", label: "实例编码" },
  { key: "modelCode", label: "机型" },
  { key: "nameEn", label: "英文名称" },
  { key: "quantity", label: "数量", type: "number" },
  { key: "currency", label: "币种" },
  { key: "internalServiceFeeAmount", label: "管理费（未税）", type: "money" },
  { key: "reportingCurrency", label: "报告币种" },
  { key: "exchangeRate", label: "折算汇率", type: "number" },
  { key: "internalServiceFeeReportingAmount", label: "管理费（报告币种）", type: "money" },
  { key: "sourceType", label: "计算来源", type: "sourceType" },
  { key: "adjustmentNo", label: "调整单号" },
  { key: "archived", label: "对账状态", type: "archived" },
  { key: "createdAt", label: "创建时间", type: "datetime" },
  { key: "updatedAt", label: "更新时间", type: "datetime" },
];
const tableColumns = columns.map((column) => ({ ...column, sortable: true, filterable: true }));

export function InternalServiceFeesPage() {
  const [rows, setRows] = useState<Row[]>([]);
  const [loading, setLoading] = useState(false);
  const [keyword, setKeyword] = useState("");
  const [countryCode, setCountryCode] = useState("");
  const [batchName, setBatchName] = useState("");
  const [startMonth, setStartMonth] = useState("");
  const [endMonth, setEndMonth] = useState("");
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(DEFAULT_PAGE_SIZE);
  const [total, setTotal] = useState(0);
  const [totalAmount, setTotalAmount] = useState(0);
  const [initialization,setInitialization]=useState<ListResponse['initialization']>();
  const [sortField, setSortField] = useState("");
  const [sortOrder, setSortOrder] = useState<TableSortOrder>("");
  const [columnFilters, setColumnFilters] = useState<Record<string, string[]>>({});
  const pageSizeRef = useRef(pageSize);
  const skipNextPageChangeRef = useRef(false);
  const beginRequest = useRequestGuard();
  const queryMountedRef = useRef(false);
  const [adjustingRow, setAdjustingRow] = useState<Row | null>(null);
  const [adjustmentStart, setAdjustmentStart] = useState("");
  const [adjustmentEnd, setAdjustmentEnd] = useState("");
  const [adjustmentAmount, setAdjustmentAmount] = useState("");
  const [adjustmentReason, setAdjustmentReason] = useState("");
  const [archiveMonth, setArchiveMonth] = useState("");
  const [archiveOpen, setArchiveOpen] = useState(false);
  const [archivePreview, setArchivePreview] = useState<ArchivePreview | null>(null);
  const [archiveRates, setArchiveRates] = useState<Record<string, string>>({});
  const [archiveLoading, setArchiveLoading] = useState(false);
  const [archiveSaving, setArchiveSaving] = useState(false);

  function buildParams(nextPage: number, nextPageSize: number, exportAll = false) {
    const params = new URLSearchParams();
    if (keyword.trim()) params.set("keyword", keyword.trim());
    if (countryCode.trim()) params.set("countryCode", countryCode.trim());
    if (batchName.trim()) params.set("batchName", batchName.trim());
    if (startMonth) params.set("startMonth", startMonth);
    if (endMonth) params.set("endMonth", endMonth);
    params.set("page", String(nextPage));
    params.set("pageSize", String(nextPageSize));
    if (sortField && sortOrder) { params.set("sortField", sortField); params.set("sortOrder", sortOrder); }
    for (const [key, values] of Object.entries(columnFilters)) values.forEach((value) => params.append(`filter.${key}`, value));
    if (exportAll) params.set("export", "1");
    return params;
  }

  async function fetchData(nextPage: number, nextPageSize: number, exportAll = false): Promise<ListResponse> {
    const response = await fetch(`/api/internal-service-fees?${buildParams(nextPage, nextPageSize, exportAll)}`);
    const data = await response.json();
    if (!response.ok) throw new Error(data.error ?? "管理费加载失败");
    return data as ListResponse;
  }

  async function loadData(nextPage = page, nextPageSize = pageSizeRef.current) {
    const isCurrentRequest = beginRequest();
    setLoading(true);
    try {
      const data = await fetchData(nextPage, nextPageSize);
      if (!isCurrentRequest()) return;
      setRows(data.rows ?? []);
      setTotal(Number(data.total ?? 0));
      setTotalAmount(Number(data.totalAmount ?? 0));
      setInitialization(data.initialization);
      if (data.page !== nextPage) setPage(data.page);
    } catch (error) {
      if (!isCurrentRequest()) return;
      setRows([]);
      setTotal(0);
      setTotalAmount(0);
      notify(error instanceof Error ? error.message : "管理费加载失败", "info");
    } finally {
      if (isCurrentRequest()) setLoading(false);
    }
  }

  useEffect(() => { void loadData(); }, []);

  useEffect(() => {
    if (!queryMountedRef.current) {
      queryMountedRef.current = true;
      return;
    }
    setPage(1);
    void loadData(1);
  }, [columnFilters, sortField, sortOrder]);

  async function loadColumnOptions(field: string, optionKeyword: string): Promise<TableFilterOption[]> {
    const params = new URLSearchParams({ field });
    if (optionKeyword.trim()) params.set("keyword", optionKeyword.trim());
    for (const [key, values] of Object.entries(columnFilters)) {
      if (key === field) continue;
      for (const value of values) params.append(`filter.${key}`, value);
    }
    const response = await fetch(`/api/internal-service-fees?${params}`);
    const data = await response.json();
    if (!response.ok) throw new Error(data.error ?? "筛选候选值加载失败");
    return (data.options ?? []) as TableFilterOption[];
  }

  function renderHeader(column: (typeof tableColumns)[number]) {
    return <TableColumnMenu column={column} filterValues={columnFilters[column.key] ?? []} loadOptions={(keyword) => loadColumnOptions(column.key, keyword)} onFilter={(values) => { setColumnFilters((current) => ({ ...current, [column.key]: values })); setPage(1); }} onSort={(order) => { setSortField(order ? column.key : ""); setSortOrder(order); setPage(1); }} sortOrder={sortField === column.key ? sortOrder : ""} />;
  }

  async function syncLedgers() {
    if (!await confirmDialog("将根据月账单合同、采购成本和已确认调整单生成或重算未对账管理费，是否继续？")) return;
    const response = await fetch("/api/internal-service-fees", { method: "POST" });
    const data = await response.json();
    if (!response.ok) return notify(data.error ?? "生成失败", "info");
    await loadData();
    notify(`已同步 ${data.count ?? 0} 条管理费台账`, "info");
  }

  async function saveAdjustment() {
    if (!adjustingRow) return;
    const response = await fetch("/api/internal-service-fees/adjustments", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ledgerId: adjustingRow.ledgerId,
        startMonth: adjustmentStart,
        endMonth: adjustmentEnd,
        monthlyAmount: Number(adjustmentAmount),
        reason: adjustmentReason,
      }),
    });
    const data = await response.json();
    if (!response.ok) return notify(data.error ?? "保存调整失败", "info");
    setAdjustingRow(null);
    await loadData();
  }

  async function cancelAdjustment(adjustmentNo: string) {
    if (!await confirmDialog(`确认撤销管理费调整单 ${adjustmentNo} 吗？系统将重新分摊所有未对账月份。`)) return;
    const response = await fetch(`/api/internal-service-fees/adjustments/${encodeURIComponent(adjustmentNo)}`, { method: "DELETE" });
    const data = await response.json();
    if (!response.ok) return notify(data.error ?? "撤销调整失败", "info");
    await loadData();
  }

  async function openArchive() {
    if (!archiveMonth) return notify("请选择对账月份", "error");
    setArchiveOpen(true);
    setArchiveLoading(true);
    setArchivePreview(null);
    try {
      const params = new URLSearchParams({ archiveMonth });
      if (countryCode.trim()) params.set("countryCode", countryCode.trim());
      const response = await fetch(`/api/internal-service-fees/archive?${params}`);
      const data = await response.json();
      if (!response.ok) throw new Error(data.error ?? "管理费对账预检失败");
      setArchivePreview(data as ArchivePreview);
      setArchiveRates(Object.fromEntries((data.requirements ?? []).map((item: ArchiveRateRequirement) => [item.key, ""])));
    } catch (error) {
      notify(error instanceof Error ? error.message : "管理费对账预检失败", "info");
      setArchiveOpen(false);
    } finally {
      setArchiveLoading(false);
    }
  }

  async function archiveSelectedMonth() {
    if (!archiveMonth) return notify("请选择对账月份", "error");
    if (!archivePreview) return;
    const missingRate = archivePreview.requirements.find((item) => {
      const rate = Number(archiveRates[item.key]);
      return !Number.isFinite(rate) || rate <= 0;
    });
    if (missingRate) return notify(`请填写 ${missingRate.countryCode} ${missingRate.startMonth.slice(0, 7)} 的折算汇率`, "error");
    if (!await confirmDialog(`确认生成 ${archiveMonth.slice(0, 7)} 的管理费对账单吗？生成后该月金额不可再自动修改。`)) return;
    setArchiveSaving(true);
    try {
      const response = await fetch("/api/internal-service-fees/archive", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          countryCode,
          archiveMonth,
          exchangeRates: archivePreview.requirements.map((item) => ({
            countryCode: item.countryCode,
            sourceCurrency: item.sourceCurrency,
            targetCurrency: item.targetCurrency,
            procurementCurrency: item.procurementCurrency,
            startMonth: item.startMonth,
            rate: Number(archiveRates[item.key]),
          })),
        }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error ?? "生成对账单失败");
      setArchiveOpen(false);
      await loadData();
      notify(`已生成管理费对账单：${data.snapshotNo}`, "success");
    } catch (error) {
      notify(error instanceof Error ? error.message : "生成对账单失败", "info");
    } finally {
      setArchiveSaving(false);
    }
  }

  async function exportCsv() {
    let exportRows: Row[];
    try {
      const data = await fetchData(1, pageSizeRef.current, true);
      exportRows = data.rows;
    } catch (error) {
      notify(error instanceof Error ? error.message : "管理费导出失败", "info");
      return;
    }
    const content = [columns.map((column) => column.label).join(","), ...exportRows.map((row) => columns.map((column) => `"${String(formatValue(row[column.key], column.type)).replaceAll('"', '""')}"`).join(","))].join("\n");
    const url = URL.createObjectURL(new Blob([`\uFEFF${content}`], { type: "text/csv;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = "internal-service-fees.csv";
    link.click();
    URL.revokeObjectURL(url);
  }

  return (
    <div className="space-y-5">
      <div>
        <h1 className="text-xl font-medium text-ink">管理费分摊</h1>
        <p className="mt-1 text-sm text-ink-3">显示已初始化实例的月度管理费计划；自动分摊金额不代表已登记历史或已对账。同一批次中的其他实例可能仍待初始化。</p>
        {initialization&&<p className="mt-2 text-sm text-ink-2">已初始化 {initialization.initializedLedgers} 条 · 待初始化 {initialization.pendingLedgers} 条 · 月度计划 {initialization.monthlyRows} 条</p>}
      </div>
      <InternalServiceFeeSummaryPanel />
      <Panel>
        <div className="flex flex-wrap items-center gap-2 border-b border-line-soft p-4">
          <Input placeholder="搜索需求单、PO、实例编码或英文名称" value={keyword} onChange={(event) => setKeyword(event.target.value)} />
          <Input placeholder="国家" value={countryCode} onChange={(event) => setCountryCode(event.target.value)} />
          <Input placeholder="批次" value={batchName} onChange={(event) => setBatchName(event.target.value)} />
          <Input type="date" value={startMonth} onChange={(event) => setStartMonth(event.target.value)} />
          <Input type="date" value={endMonth} onChange={(event) => setEndMonth(event.target.value)} />
          <Button tone="secondary" onClick={() => { setPage(1); void loadData(1, pageSizeRef.current); }}><Search size={15} />查询</Button>
          <Button onClick={() => void loadData()}><RefreshCw size={15} />刷新</Button>
          <Button tone="success" onClick={() => void syncLedgers()}><RefreshCw size={15} />生成/重算未对账</Button>
          <Link className="rounded border border-line px-3 py-2 text-sm text-primary" href="/finance/internal-service-fee-spares">备件管理费</Link>
          <Link className="rounded border border-line px-3 py-2 text-sm text-primary" href="/finance/internal-service-fee-adjustments">JC历史差额调整</Link>
          <Button className="ml-auto" tone="warning" onClick={() => void exportCsv()}><FileDown size={15} />导出</Button>
        </div>
        <div className="flex flex-wrap items-center gap-2 border-b border-line-soft bg-surface-2 px-4 py-3 text-sm text-ink-2">
          <span>当前筛选 {total} 条，报告币种管理费合计 {formatValue(totalAmount, "money")}</span>
          <Input className="ml-auto min-w-[150px]" type="month" value={archiveMonth} onChange={(event) => setArchiveMonth(event.target.value)} />
          <Button onClick={() => void openArchive()}><Archive size={15} />生成对账单</Button>
        </div>
        <StickyTable className="table-scroll table-viewport overflow-auto" tableKey="internal-service-fees">
          <table className="w-full min-w-[2160px] border-collapse text-sm">
            <thead className="bg-canvas text-ink"><tr>{tableColumns.map((column) => <th className="whitespace-nowrap border-b border-r border-line-soft px-3 py-3 text-left font-medium" key={column.key}>{renderHeader(column)}</th>)}<th className="whitespace-nowrap sticky right-0 z-10 w-[236px] min-w-[236px] border-b border-line-soft bg-canvas px-3 py-3 text-left font-medium">操作</th></tr></thead>
            <tbody>
              {rows.map((row) => <tr className="hover:bg-surface-2" key={String(row.id)}>{tableColumns.map((column) => <td className="whitespace-nowrap border-b border-r border-line-soft px-3 py-3" key={column.key}>{formatValue(row[column.key], column.type)}</td>)}<td className="sticky right-0 z-10 w-[236px] min-w-[236px] whitespace-nowrap border-b border-line-soft bg-white px-3 py-3"><div className="flex flex-nowrap items-center gap-2"><Button className="shrink-0 whitespace-nowrap" disabled={Boolean(row.archived) || String(row.sourceType).startsWith("jc") || row.sourceType === "spare"} onClick={() => { setAdjustingRow(row); setAdjustmentStart(String(row.writeOffMonth ?? "").slice(0,7)); setAdjustmentEnd(String(row.writeOffMonth ?? "").slice(0,7)); setAdjustmentAmount(String(row.internalServiceFeeAmount ?? "")); setAdjustmentReason(""); }}><SlidersHorizontal size={15} />区间调整</Button>{String(row.adjustmentNo ?? "") && !Boolean(row.archived) && !String(row.sourceType).startsWith("jc") && row.sourceType !== "spare" ? <Button className="shrink-0 whitespace-nowrap" tone="danger" onClick={() => void cancelAdjustment(String(row.adjustmentNo))}>撤销调整</Button> : null}</div></td></tr>)}
              {!rows.length && <tr><td className="py-12 text-center text-ink-3" colSpan={columns.length + 1}><TableStateContent empty="暂无管理费明细，请先生成月账单合同后点击生成" loading={loading} /></td></tr>}
            </tbody>
          </table>
        </StickyTable>
        <PaginationBar page={page} pageSize={pageSize} total={total} onPageChange={(nextPage) => { if (skipNextPageChangeRef.current) { skipNextPageChangeRef.current = false; return; } setPage(nextPage); void loadData(nextPage, pageSizeRef.current); }} onPageSizeChange={(nextPageSize) => { pageSizeRef.current = nextPageSize; skipNextPageChangeRef.current = true; setPageSize(nextPageSize); setPage(1); void loadData(1, nextPageSize); }} />
      </Panel>
      {adjustingRow && <Panel className="fixed inset-x-0 bottom-5 z-50 mx-auto w-[min(720px,calc(100vw-32px))] shadow-xl">
        <div className="border-b border-line-soft px-4 py-3 font-medium text-ink">管理费区间调整：{String(adjustingRow.deviceCode ?? "")}</div>
        <div className="grid gap-3 p-4 sm:grid-cols-2"><Input type="month" value={adjustmentStart} onChange={(event) => setAdjustmentStart(event.target.value)} /><Input type="month" value={adjustmentEnd} onChange={(event) => setAdjustmentEnd(event.target.value)} /><NumberInput step="0.01" placeholder="每月管理费（未税）" value={adjustmentAmount} onChange={(text) => setAdjustmentAmount(text)} /><Textarea className="min-h-9" placeholder="调整原因" value={adjustmentReason} onChange={(event) => setAdjustmentReason(event.target.value)} /></div>
        <div className="flex justify-end gap-2 border-t border-line-soft p-3"><Button onClick={() => setAdjustingRow(null)}>取消</Button><Button tone="primary" onClick={() => void saveAdjustment()}>确认调整并重算剩余月份</Button></div>
      </Panel>}
      {archiveOpen && <Modal
        title={`生成管理费对账单 · ${archiveMonth.slice(0, 7)}`}
        description="若存在跨币种合同，请先补齐折算汇率；汇率口径为 1 报告币种对应的合同币种金额。"
        widthClass="max-w-4xl"
        onClose={() => { if (!archiveSaving) setArchiveOpen(false); }}
        footer={<>
          <Button disabled={archiveSaving} onClick={() => setArchiveOpen(false)}>取消</Button>
          <Button
            tone="primary"
            disabled={archiveSaving || archiveLoading || !archivePreview || archivePreview.itemCount === 0 || archivePreview.requirements.some((item) => {
              const rate = Number(archiveRates[item.key]);
              return !Number.isFinite(rate) || rate <= 0;
            })}
            onClick={() => void archiveSelectedMonth()}
          >
            {archiveSaving ? "正在生成…" : "保存汇率并生成对账单"}
          </Button>
        </>}
      >
        {archiveLoading ? <div className="py-12 text-center text-sm text-ink-3">正在检查汇率和可对账明细…</div> : archivePreview ? (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center gap-4 border border-line-soft bg-surface-2 px-4 py-3 text-sm text-ink-2">
              <span>可生成明细：<b className="text-ink">{archivePreview.itemCount}</b> 条</span>
              <span>缺少汇率：<b className={archivePreview.requirements.length ? "text-warning-ink" : "text-success-strong"}>{archivePreview.requirements.length}</b> 组</span>
              <span>国家：{archivePreview.countryCode || "全部"}</span>
            </div>
            {archivePreview.itemCount === 0 ? <div className="border border-warning-border bg-warning-soft px-4 py-3 text-sm text-warning-ink">该月份没有未对账的管理费明细。</div> : null}
            {archivePreview.requirements.length ? (
              <div className="overflow-auto border border-line-soft">
                <table className="w-full min-w-[760px] border-collapse text-sm">
                  <thead className="bg-canvas">
                    <tr>{["国家", "合同起始月", "币种口径", "涉及合同", "折算汇率"].map((label) => <th className="whitespace-nowrap border-b border-r border-line-soft px-3 py-3 text-left font-medium" key={label}>{label}</th>)}</tr>
                  </thead>
                  <tbody>
                    {archivePreview.requirements.map((requirement) => (
                      <tr key={requirement.key}>
                        <td className="border-b border-r border-line-soft px-3 py-2">{requirement.countryCode}</td>
                        <td className="border-b border-r border-line-soft px-3 py-2">{requirement.startMonth.slice(0, 7)}</td>
                        <td className="border-b border-r border-line-soft px-3 py-2">
                          {requirement.sourceCurrency} → {requirement.targetCurrency}
                        </td>
                        <td className="border-b border-r border-line-soft px-3 py-2">{requirement.ledgerCount} 条</td>
                        <td className="border-b border-line-soft px-3 py-2">
                          <div className="flex min-w-[240px] items-center gap-2">
                            <span className="whitespace-nowrap text-xs text-ink-3">1 {requirement.targetCurrency} =</span>
                            <NumberInput
                              aria-label={`${requirement.countryCode} ${requirement.startMonth.slice(0, 7)} ${requirement.targetCurrency} 折算 ${requirement.sourceCurrency} 汇率`}
                              min="0"
                              step="0.000001"
                              value={archiveRates[requirement.key] ?? ""}
                              onChange={(value) => setArchiveRates((current) => ({ ...current, [requirement.key]: value }))}
                            />
                            <span className="whitespace-nowrap text-xs text-ink-3">{requirement.sourceCurrency}</span>
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <div className="border border-success-border bg-success-soft px-4 py-3 text-sm text-success-strong">当前月份所需汇率已齐全，可以直接生成对账单。</div>
            )}
            <p className="text-xs text-ink-3">例如 BR 的 CNY 合同、USD 报告口径应填写“1 USD = 7.2 CNY”。保存后会重算未对账月份，并继续生成该月对账单。</p>
          </div>
        ) : null}
      </Modal>}
    </div>
  );
}

function formatValue(value: unknown, type?: string) {
  if (type === "sourceType") return value === "jc_history" ? "JC历史登记" : value === "jc" ? "JC分摊" : value === "manual" ? "人工区间调整" : value === "spare" ? "备件" : "自动分摊";
  if (type === "archived") return value ? "已对账" : "未对账";
  return formatDisplayValue(value as string | number | boolean | null | undefined, type);
}
