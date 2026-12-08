"use client";

import { useEffect, useRef, useState } from "react";
import { RefreshCw, Search } from "lucide-react";
import { formatDisplayValue } from "@/lib/display-format";
import { DEFAULT_PAGE_SIZE } from "@/lib/pagination";
import { notify } from "./app-dialog";
import { PaginationBar } from "./pagination-bar";
import { StickyTable } from "./sticky-table";
import { TableStateContent } from "./table-state";
import { Button, Input, Panel, Select } from "./ui";

type SummaryRow = Record<string, string | number | boolean | null>;
type SummaryResponse = {
  rows?: SummaryRow[];
  total?: number;
  page?: number;
  pageSize?: number;
  totalPages?: number;
  error?: string;
};

const columns: Array<{ key: string; label: string; type?: "money" | "number" | "source" }> = [
  { key: "summaryType", label: "类型", type: "source" },
  { key: "countryCode", label: "国家" },
  { key: "batchName", label: "批次" },
  { key: "requestNo", label: "需求单号" },
  { key: "poNo", label: "PO单号" },
  { key: "deviceCode", label: "实例编码" },
  { key: "modelCode", label: "机型" },
  { key: "quantity", label: "数量", type: "number" },
  { key: "procurementCurrency", label: "采购币种" },
  { key: "procurementCostOriginal", label: "采购成本（原币）", type: "money" },
  { key: "contractCurrency", label: "合同币种" },
  { key: "contractExcludingTaxOriginal", label: "合同不含税（原币）", type: "money" },
  { key: "managementFeeOriginal", label: "管理费总额（原币）", type: "money" },
  { key: "reportingCurrency", label: "报告币种" },
  { key: "exchangeRate", label: "折算汇率", type: "number" },
  { key: "procurementCostReporting", label: "采购成本（USD）", type: "money" },
  { key: "contractExcludingTaxReporting", label: "合同价（USD）", type: "money" },
  { key: "managementFeeReporting", label: "管理费总额（USD）", type: "money" },
  { key: "first24MonthlyReporting", label: "前24月/月（USD）", type: "money" },
  { key: "next36MonthlyReporting", label: "后36月/月（USD）", type: "money" },
  { key: "monthCount", label: "月计划数", type: "number" },
  { key: "archivedMonths", label: "已对账月数", type: "number" },
  { key: "status", label: "状态" },
];

export function InternalServiceFeeSummaryPanel() {
  const [rows, setRows] = useState<SummaryRow[]>([]);
  const [keyword, setKeyword] = useState("");
  const [countryCode, setCountryCode] = useState("");
  const [summaryType, setSummaryType] = useState("");
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(DEFAULT_PAGE_SIZE);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const pageSizeRef = useRef(pageSize);

  async function load(nextPage = page, nextPageSize = pageSizeRef.current) {
    setLoading(true);
    try {
      const params = new URLSearchParams({ page: String(nextPage), pageSize: String(nextPageSize) });
      if (keyword.trim()) params.set("keyword", keyword.trim());
      if (countryCode) params.set("countryCode", countryCode);
      if (summaryType) params.set("summaryType", summaryType);
      const response = await fetch(`/api/internal-service-fees/summary?${params}`, { cache: "no-store" });
      const data = (await response.json().catch(() => ({}))) as SummaryResponse;
      if (!response.ok) throw new Error(data.error ?? "管理费实例汇总加载失败");
      setRows(data.rows ?? []);
      setTotal(Number(data.total ?? 0));
      setPage(Number(data.page ?? nextPage));
    } catch (error) {
      setRows([]);
      setTotal(0);
      notify(error instanceof Error ? error.message : "管理费实例汇总加载失败", "info");
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void load(1, pageSizeRef.current);
  }, []);

  return (
    <Panel>
      <div className="border-b border-line-soft px-4 py-3">
        <h2 className="font-medium text-ink">实例成本、合同价与管理费汇总</h2>
        <p className="mt-1 text-sm text-ink-3">普通实例、备件和 JC 每条来源记录一行；同一行同时显示原币金额、USD 报告金额和60个月月均金额。</p>
      </div>
      <div className="flex flex-wrap items-center gap-2 border-b border-line-soft bg-surface-2 p-3">
        <Input
          className="min-w-[260px] max-w-lg flex-1"
          placeholder="搜索批次、实例编码、机型、需求单或PO"
          value={keyword}
          onChange={(event) => setKeyword(event.target.value)}
          onKeyDown={(event) => { if (event.key === "Enter") { setPage(1); void load(1, pageSizeRef.current); } }}
        />
        <Select className="w-32" value={countryCode} onChange={(event) => { setCountryCode(event.target.value); setPage(1); }}>
          <option value="">全部国家</option>
          <option value="BR">BR</option>
          <option value="CL">CL</option>
          <option value="MX">MX</option>
        </Select>
        <Select className="w-36" value={summaryType} onChange={(event) => { setSummaryType(event.target.value); setPage(1); }}>
          <option value="">全部类型</option>
          <option value="instance">普通实例</option>
          <option value="spare">备件</option>
          <option value="jc">JC</option>
        </Select>
        <Button tone="secondary" onClick={() => { setPage(1); void load(1, pageSizeRef.current); }}><Search size={15} />查询</Button>
        <Button onClick={() => void load()}><RefreshCw size={15} />刷新</Button>
        <span className="ml-auto text-sm text-ink-2">共 {total} 行</span>
      </div>
      <StickyTable className="table-scroll table-viewport overflow-auto" tableKey="internal-service-fee-summary">
        <table className="w-full min-w-[2850px] border-collapse text-sm">
          <thead className="bg-canvas text-ink">
            <tr>{columns.map((column) => <th className="whitespace-nowrap border-b border-r border-line-soft px-3 py-3 text-left font-medium" key={column.key}>{column.label}</th>)}</tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr className="hover:bg-surface-2" key={`${String(row.summaryType)}-${String(row.ledgerId)}`}>
                {columns.map((column) => <td className="max-w-[260px] truncate whitespace-nowrap border-b border-r border-line-soft px-3 py-3" key={column.key}>{formatSummaryValue(row[column.key], column.type)}</td>)}
              </tr>
            ))}
            {!rows.length && <tr><td className="py-12 text-center" colSpan={columns.length}><TableStateContent empty="暂无实例成本与合同汇总" loading={loading} /></td></tr>}
          </tbody>
        </table>
      </StickyTable>
      <PaginationBar
        page={page}
        pageSize={pageSize}
        total={total}
        onPageChange={(nextPage) => { setPage(nextPage); void load(nextPage, pageSizeRef.current); }}
        onPageSizeChange={(nextPageSize) => { pageSizeRef.current = nextPageSize; setPageSize(nextPageSize); setPage(1); void load(1, nextPageSize); }}
      />
    </Panel>
  );
}

function formatSummaryValue(value: SummaryRow[string], type?: string) {
  if (type === "source") {
    if (value === "instance") return "普通实例";
    if (value === "spare") return "备件";
    if (value === "jc") return "JC";
  }
  if (type === "money" || type === "number") {
    const numeric = Number(value);
    if (Number.isFinite(numeric)) {
      return numeric.toLocaleString("en-US", {
        minimumFractionDigits: type === "money" ? 2 : 0,
        maximumFractionDigits: type === "money" ? 2 : 4,
      });
    }
  }
  return formatDisplayValue(value as never, type);
}
