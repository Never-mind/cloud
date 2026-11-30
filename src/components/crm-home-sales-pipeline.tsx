"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { RefreshCw } from "lucide-react";
import { Button, Input, Panel } from "./ui";
import { Modal } from "./modal";

type PipelinePreviewItem = { id: string; title: string; subtitle: string; meta: string; href: string };

type PipelineOverview = {
  current: {
    named: number;
    lead: number;
    opportunity: number;
    contract: number;
    received: number;
    repeat: number;
    upgrade: number;
  };
  funnel: {
    prospects: number;
    leads: number;
    opportunities: number;
    contracts: number;
    projects: number;
  };
  conversionRates: {
    prospectToLead: number;
    leadToOpportunity: number;
    opportunityToContract: number;
    contractToProject: number;
    overall: number;
  };
  amounts: {
    opportunity: number;
    contract: number;
    currency: string;
  };
  previews: Record<"named" | "lead" | "opportunity" | "contract" | "received" | "repeat" | "upgrade", PipelinePreviewItem[]>;
  filters: {
    businessLine: string;
    businessLineLabel: string;
    from: string;
    to: string;
    owner: string;
  };
};

const currentStages = [
  ["named", "名单"],
  ["lead", "线索"],
  ["opportunity", "商机"],
  ["contract", "合同"],
  ["received", "回款"],
  ["repeat", "复购"],
  ["upgrade", "升级"],
] as const;

const funnelStages = [
  ["prospects", "潜在客户", "prospectToLead"],
  ["leads", "线索客户", "leadToOpportunity"],
  ["opportunities", "商机客户", "opportunityToContract"],
  ["contracts", "成交客户", "contractToProject"],
  ["projects", "正式项目客户", "contractToProject"],
] as const;

const stageColors = ["#ff5b5b", "#f6a623", "#f2c84b", "#18c8a0", "#2f7df6", "#5b62de", "#8b57d5"];

function percent(value: number) {
  return `${(value * 100).toFixed(1)}%`;
}

function amount(value: number, currency: string) {
  return `${currency || "USD"} ${Number(value || 0).toLocaleString(undefined, { maximumFractionDigits: 2 })}`;
}

export function CrmHomeSalesPipeline() {
  const today = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Mexico_City",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
  const [from, setFrom] = useState(`${today.slice(0, 7)}-01`);
  const [to, setTo] = useState(today);
  const [data, setData] = useState<PipelineOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const [expandedStage, setExpandedStage] = useState<keyof PipelineOverview["current"] | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    const params = new URLSearchParams({ from, to });
    setLoading(true);
    setError("");
    void fetch(`/api/prospects/overview?${params}`, { cache: "no-store", signal: controller.signal })
      .then(async (response) => {
        const body = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(body.error || "CRM 销售管道加载失败");
        setData(body as PipelineOverview);
      })
      .catch((reason) => {
        if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : "CRM 销售管道加载失败");
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [from, to, revision]);

  return <Panel className="mb-5 overflow-hidden">
    <div className="flex flex-wrap items-center gap-3 border-b border-line-soft px-4 py-3">
      <div>
        <h2 className="text-base font-medium text-ink">集采 CRM 销售管道</h2>
        <p className="mt-1 text-xs text-ink-3">当前阶段存量与潜客到正式项目的转化率；仅统计集采业务。</p>
      </div>
      <div className="ml-auto flex flex-wrap items-end gap-2">
        <label className="text-xs text-ink-3">开始日期<Input aria-label="CRM开始日期" className="mt-1 block w-[145px]" type="date" value={from} onChange={(event)=>setFrom(event.target.value)} /></label>
        <label className="text-xs text-ink-3">结束日期<Input aria-label="CRM结束日期" className="mt-1 block w-[145px]" type="date" value={to} onChange={(event)=>setTo(event.target.value)} /></label>
        <Button disabled={loading} onClick={()=>setRevision((value)=>value+1)}><RefreshCw size={15}/>刷新</Button>
      </div>
    </div>
    {error ? <div className="border-b border-danger-border bg-danger-soft px-4 py-3 text-sm text-danger" role="alert">{error}</div> : null}
    <div className="space-y-4 p-4">
      <div className="overflow-x-auto rounded border border-line-soft bg-white">
        <div className="grid min-w-[1050px] grid-cols-7 divide-x divide-line-soft">
          {currentStages.map(([key,label], stageIndex) => {
            const items = data?.previews?.[key] ?? [];
            const visibleItems = items.slice(0, 2);
            const total = data?.current[key] ?? 0;
            return <div className="min-h-[180px] min-w-0 p-3" key={key}>
              <div className="flex items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2"><span className="h-2.5 w-2.5 shrink-0 rounded-full" style={{background: stageColors[stageIndex]}}/><span className="truncate text-sm font-medium text-ink">{label}</span></div>
                <span className="text-xs tabular-nums text-ink-3">{loading ? "—" : total}</span>
              </div>
              <div className="mt-3 space-y-2">
                {visibleItems.map(item => <PipelineItemCard item={item} key={item.id}/>)}
                {!visibleItems.length && !loading ? <div className="rounded border border-dashed border-line-soft p-3 text-center text-xs text-ink-3">暂无记录</div> : null}
              </div>
              {items.length > visibleItems.length || total > items.length ? <button className="mt-3 text-xs text-primary hover:underline" type="button" onClick={() => setExpandedStage(key)}>查看全部 {Math.max(total, items.length)} 条 →</button> : null}
            </div>;
          })}
        </div>
      </div>
      <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_minmax(360px,0.58fr)]">
        <div className="rounded border border-line-soft p-4">
          <div className="text-sm font-medium text-ink">阶段概览</div>
          <div className="mt-3 grid gap-3 sm:grid-cols-3">
            <div><div className="text-xs text-ink-3">商机预计金额</div><div className="mt-1 font-medium text-ink">{amount(data?.amounts.opportunity ?? 0, data?.amounts.currency ?? "USD")}</div></div>
            <div><div className="text-xs text-ink-3">已回款金额</div><div className="mt-1 font-medium text-ink">{amount(data?.amounts.contract ?? 0, data?.amounts.currency ?? "USD")}</div></div>
            <div><div className="text-xs text-ink-3">整体转化率</div><div className="mt-1 font-medium text-ink">{percent(data?.conversionRates.overall ?? 0)}</div></div>
          </div>
        </div>
        <div className="rounded border border-line-soft p-4">
        <div className="flex items-center justify-between gap-2"><div className="text-sm font-medium text-ink">转化沙漏</div><div className="text-xs text-ink-3">{from} ~ {to}</div></div>
        <CrmHourglass data={data} loading={loading}/>
        <div className="mt-4 flex flex-wrap gap-2 text-xs">
          <Link className="text-primary" href="/prospects">查看潜在客户 →</Link>
          <Link className="text-primary" href="/po/settlement-projects">查看正式项目 →</Link>
        </div>
        </div>
      </div>
    </div>
    {expandedStage ? <PipelineStageModal stage={expandedStage} items={data?.previews?.[expandedStage] ?? []} total={data?.current[expandedStage] ?? 0} onClose={() => setExpandedStage(null)}/> : null}
  </Panel>;
}

function PipelineItemCard({ item }: { item: PipelinePreviewItem }) {
  return <Link className="block rounded border border-line-soft bg-white p-2.5 transition-colors hover:border-primary hover:bg-info-soft/30" href={item.href}>
    <div className="line-clamp-2 text-xs font-medium leading-5 text-ink">{item.title}</div>
    <div className="mt-1 line-clamp-2 text-[11px] leading-4 text-ink-3">{item.subtitle}</div>
    <div className="mt-1 line-clamp-1 text-[11px] text-primary">{item.meta}</div>
  </Link>;
}

function PipelineStageModal({ stage, items, total, onClose }: { stage: keyof PipelineOverview["current"]; items: PipelinePreviewItem[]; total: number; onClose: () => void }) {
  const label = currentStages.find(([key]) => key === stage)?.[1] ?? stage;
  return <Modal title={`${label}清单`} description={`当前筛选条件下共 ${total} 条`} widthClass="max-w-2xl" onClose={onClose} footer={<Button onClick={onClose}>关闭</Button>}>
    <div className="space-y-2">
      {items.map(item => <PipelineItemCard item={item} key={item.id}/>)}
      {!items.length ? <p className="rounded border border-line-soft p-8 text-center text-sm text-ink-3">暂无记录</p> : null}
      {total > items.length ? <p className="pt-2 text-center text-xs text-ink-3">当前显示前 {items.length} 条，请通过对应客户档案继续查看。</p> : null}
    </div>
  </Modal>;
}

function CrmHourglass({ data, loading }: { data: PipelineOverview | null; loading: boolean }) {
  const stages = funnelStages.map(([key, label, rateKey], index) => ({
    key,
    label,
    value: data?.funnel[key] ?? 0,
    rate: index === 0 ? null : data?.conversionRates[rateKey] ?? 0,
  }));
  const colors = ["#f45f63", "#f4a51c", "#efc643", "#16c89b", "#5365e8"];
  const widths = ["100%", "88%", "76%", "64%", "52%"];
  return <div className="mx-auto mt-3 w-full max-w-[440px] space-y-2.5" aria-label="集采CRM转化沙漏">
    {stages.map((stage,index) => <div className="mx-auto transition-all" style={{width:widths[index]}} key={stage.key}>
      <div className="flex h-11 items-center gap-2 rounded-full px-2.5 text-white shadow-sm" style={{background:`linear-gradient(100deg,${colors[index]},${colors[index]}dd)`}}>
        <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-white/80 bg-white/10 text-xs font-semibold">{String(index+1).padStart(2,"0")}</span>
        <span className="min-w-0 flex-1 truncate text-xs font-medium">{stage.label}<span className="ml-2 opacity-80">{loading ? "—" : stage.value} 个</span></span>
        <span className="shrink-0 text-sm font-semibold tabular-nums">{stage.rate === null ? "100%" : percent(stage.rate)}</span>
      </div>
    </div>)}
  </div>;
}
