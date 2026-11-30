"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useEffect, useState } from "react";
import { ArrowLeft, Download, Plus, RefreshCw } from "lucide-react";
import { OPPORTUNITY_STATUSES, PROSPECT_STAGES } from "@/lib/prospect";
import { getPositiveNumber } from "@/lib/client-list-navigation";
import { useWorkspaceDataRefresh } from "@/lib/workspace-events";
import { Button, Input, Panel, Select } from "./ui";
import { PaginationBar } from "./pagination-bar";
import { prospectRequest, type ProspectRow } from "./prospect-forms";
import { CrmOpportunityFormModal } from "./crm-opportunity-form";

type OpportunityList = {
  items: ProspectRow[];
  total: number;
  stageCounts: Record<string, number>;
};

type ProspectOption = { id: string; name: string; shortName?: string | null; ownerName?: string | null };

const stages = [
  { value: "", label: "全部机会" },
  { value: "lead", label: "线索" },
  { value: "opportunity", label: "商机" },
] as const;

export function CrmOpportunitiesPage() {
  const router = useRouter();
  const params = useSearchParams();
  const [stage, setStage] = useState(() => params.get("stage") || "");
  const [status, setStatus] = useState(() => params.get("status") || "");
  const [keyword, setKeyword] = useState(() => params.get("keyword") || "");
  const [activeQuery, setActiveQuery] = useState({ stage, status, keyword });
  const [page, setPage] = useState(() => getPositiveNumber(params.get("page"), 1));
  const [pageSize, setPageSize] = useState(() => getPositiveNumber(params.get("pageSize"), 20));
  const [data, setData] = useState<OpportunityList>({ items: [], total: 0, stageCounts: { named: 0, lead: 0, opportunity: 0 } });
  const [prospects, setProspects] = useState<ProspectOption[]>([]);
  const [editing, setEditing] = useState<ProspectRow | null | undefined>(undefined);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);

  useWorkspaceDataRefresh(() => setRevision(value => value + 1));
  useEffect(() => {
    const query = new URLSearchParams({ page: String(page), pageSize: String(pageSize) });
    if (activeQuery.stage) query.set("stage", activeQuery.stage);
    if (activeQuery.status) query.set("status", activeQuery.status);
    if (activeQuery.keyword) query.set("keyword", activeQuery.keyword);
    if (params.get("prospectId")) query.set("prospectId", params.get("prospectId")!);
    if (params.get("customerId")) query.set("customerId", params.get("customerId")!);
    if (query.toString() !== params.toString()) router.replace(`/prospects/opportunities?${query}`, { scroll: false });
    const controller = new AbortController();
    setLoading(true);
    setError("");
    void Promise.all([
      prospectRequest(`/api/prospects/opportunities?${query}`, { signal: controller.signal }),
      prospectRequest("/api/prospects/opportunities?options=1", { signal: controller.signal }),
    ]).then(([list, options]) => {
      setData(list);
      setProspects(options.prospects || []);
    }).catch(reason => {
      if (!controller.signal.aborted) setError((reason as Error).message);
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
    });
    return () => controller.abort();
  }, [activeQuery, page, pageSize, params, revision, router]);

  function applyStage(nextStage: string) {
    setStage(nextStage);
    setPage(1);
    setActiveQuery({ stage: nextStage, status, keyword });
  }

  function submitFilter(event: React.FormEvent) {
    event.preventDefault();
    setPage(1);
    setActiveQuery({ stage, status, keyword });
  }

  function exportCurrentPage() {
    const columns: Array<[string, string]> = [
      ["customerName", "客户名称"], ["opportunityNo", "机会编号"], ["name", "销售机会"],
      ["salesStage", "阶段"], ["status", "状态"], ["ownerName", "负责人"],
      ["expectedAmount", "预计金额"], ["currency", "币种"], ["expectedCloseDate", "预计签约"],
      ["lastFollowUpDate", "最近跟进"], ["nextFollowUpDate", "下次跟进"], ["needSummary", "需求"],
    ];
    const escape = (value: unknown) => `"${String(value ?? "").replaceAll('"', '""')}"`;
    const content = [columns.map(([, label]) => escape(label)).join(","), ...data.items.map(item => columns.map(([key]) => escape(item[key])).join(","))].join("\r\n");
    const url = URL.createObjectURL(new Blob([`\uFEFF${content}`], { type: "text/csv;charset=utf-8" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = "crm-opportunities.csv";
    link.click();
    URL.revokeObjectURL(url);
  }

  return <div className="space-y-4">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <div>
        <h1 className="text-xl font-medium">销售机会</h1>
        <p className="mt-1 text-sm text-ink-3">按客户查看全部线索和商机；每个客户可以同时拥有多条机会。</p>
      </div>
      <div className="flex flex-wrap gap-2">
        <Link className="inline-flex h-9 items-center gap-1 rounded border border-line bg-white px-3 text-sm text-ink-2 hover:border-primary hover:text-primary" href="/prospects"><ArrowLeft size={15}/>客户档案</Link>
        <Button disabled={loading} onClick={() => setRevision(value => value + 1)}><RefreshCw size={15}/>刷新</Button>
        <Button disabled={loading || !data.items.length} onClick={exportCurrentPage}><Download size={15}/>导出</Button>
        <Button tone="primary" onClick={() => setEditing(null)}><Plus size={15}/>新增销售机会</Button>
      </div>
    </div>
    {error ? <p className="rounded border border-danger-border bg-danger-soft p-3 text-sm text-danger" role="alert">{error}</p> : null}
    <Panel>
      <div className="flex flex-wrap items-center gap-2 border-b border-line-soft p-3">
        {stages.map(item => <Button key={item.value || "all"} tone={activeQuery.stage === item.value ? "primary" : "default"} onClick={() => applyStage(item.value)}>
          {item.label}<span className={`ml-1 rounded px-1.5 text-xs ${activeQuery.stage === item.value ? "bg-white/25" : "bg-fill-soft text-ink-3"}`}>{item.value ? data.stageCounts[item.value] ?? 0 : data.total}</span>
        </Button>)}
      </div>
      <form className="flex flex-wrap gap-3 border-b border-line-soft p-4" onSubmit={submitFilter}>
        <Input className="w-80" aria-label="搜索销售机会" placeholder="客户、机会名称、机会编号、联系人或负责人" value={keyword} onChange={event => setKeyword(event.target.value)} />
        <Select aria-label="机会阶段筛选" value={stage} onChange={event => setStage(event.target.value)}>
          {stages.map(item => <option key={item.value || "all"} value={item.value}>{item.label}</option>)}
        </Select>
        <Select aria-label="机会状态筛选" value={status} onChange={event => setStatus(event.target.value)}>
          <option value="">全部状态</option>
          {OPPORTUNITY_STATUSES.map(item => <option key={item.value} value={item.value}>{item.label}</option>)}
        </Select>
        <Button type="submit" tone="secondary">查询</Button>
        <Button type="button" onClick={() => {
          setKeyword(""); setStage(""); setStatus(""); setPage(1);
          setActiveQuery({ stage: "", status: "", keyword: "" });
        }}>重置</Button>
      </form>
      <div className="overflow-x-auto">
        <table className="w-full text-left text-sm" aria-label="销售机会列表">
          <thead className="bg-surface-2 text-ink-2"><tr>
            {["客户名称", "销售机会", "阶段", "状态", "负责人", "预计金额", "预计签约", "最近跟进", "下次跟进", "操作"].map(label => <th className="whitespace-nowrap px-4 py-3 font-medium" key={label}>{label}</th>)}
          </tr></thead>
          <tbody>
            {data.items.map(item => <tr className="border-t border-line-soft hover:bg-surface-2" key={String(item.id)}>
              <td className="min-w-48 px-4 py-3">
                <Link className="font-medium text-primary" href={`/prospects/${encodeURIComponent(String(item.prospectId))}`}>{String(item.customerName || item.prospectName || "—")}</Link>
                <div className="mt-1 text-xs text-ink-3">{String(item.opportunityNo || "")}</div>
              </td>
              <td className="min-w-52 px-4 py-3"><div className="font-medium">{String(item.name || "—")}</div><div className="mt-1 max-w-xl truncate text-xs text-ink-3">{String(item.needSummary || "—")}</div></td>
              <td className="whitespace-nowrap px-4 py-3"><StageBadge stage={item.salesStage} /></td>
              <td className="whitespace-nowrap px-4 py-3"><StatusBadge status={item.status} /></td>
              <td className="whitespace-nowrap px-4 py-3">{String(item.ownerName || "—")}</td>
              <td className="whitespace-nowrap px-4 py-3">{item.expectedAmount == null ? "—" : `${item.currency || "USD"} ${Number(item.expectedAmount).toLocaleString()}`}</td>
              <td className="whitespace-nowrap px-4 py-3">{String(item.expectedCloseDate || "—")}</td>
              <td className="whitespace-nowrap px-4 py-3">{String(item.lastFollowUpDate || "—")}</td>
              <td className="whitespace-nowrap px-4 py-3">{String(item.nextFollowUpDate || "—")}</td>
              <td className="whitespace-nowrap px-4 py-3"><div className="flex gap-2">
                <Button size="sm" onClick={() => setEditing(item)}>{item.status === "open" ? "编辑 / 推进" : "查看"}</Button>
                <Link className="inline-flex h-8 items-center text-xs text-primary" href={`/prospects/${encodeURIComponent(String(item.prospectId))}#opportunities`}>客户档案</Link>
              </div></td>
            </tr>)}
          </tbody>
        </table>
        {loading ? <p className="p-8 text-center text-sm text-ink-3">加载中…</p> : !data.items.length ? <p className="p-10 text-center text-sm text-ink-3">{activeQuery.keyword || activeQuery.stage || activeQuery.status ? "没有符合条件的销售机会" : "暂无销售机会，点击“新增销售机会”开始录入。"}</p> : null}
      </div>
      <PaginationBar page={page} pageSize={pageSize} total={data.total} onPageChange={setPage} onPageSizeChange={size => { setPageSize(size); setPage(1); }} />
    </Panel>
    {editing !== undefined ? <CrmOpportunityFormModal
      opportunity={editing}
      prospects={prospects}
      initialProspectId={params.get("prospectId") || ""}
      onClose={() => setEditing(undefined)}
      onSaved={() => { setEditing(undefined); setRevision(value => value + 1); }}
    /> : null}
  </div>;
}

function StageBadge({ stage }: { stage: unknown }) {
  const label = PROSPECT_STAGES.find(item => item.value === stage)?.label || "线索";
  return <span className="inline-flex rounded bg-info-soft px-2 py-1 text-xs text-primary">{label}</span>;
}

function StatusBadge({ status }: { status: unknown }) {
  const label = OPPORTUNITY_STATUSES.find(item => item.value === status)?.label || String(status || "—");
  const tone = status === "won" ? "bg-success-soft text-success" : status === "lost" ? "bg-surface-2 text-ink-3" : "bg-info-soft text-primary";
  return <span className={`inline-flex rounded px-2 py-1 text-xs ${tone}`}>{label}</span>;
}
