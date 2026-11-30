"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { RefreshCw } from "lucide-react";
import { Button, Input, Panel } from "./ui";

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
  ["projects", "正式项目客户", "overall"],
] as const;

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

  const maxFunnel = Math.max(1, data?.funnel.prospects ?? 0);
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
    <div className="grid gap-5 p-4 xl:grid-cols-[minmax(0,1.35fr)_minmax(280px,0.65fr)]">
      <div>
        <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
          <div className="text-sm font-medium text-ink">当前管道</div>
          <div className="text-xs text-ink-3">当前停留数量 · 集采</div>
        </div>
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 xl:grid-cols-7">
          {currentStages.map(([key,label])=><div className="rounded border border-line-soft bg-surface-2 p-3" key={key}>
            <div className="text-xs text-ink-3">{label}</div>
            <div className="mt-1 text-2xl font-medium tabular-nums text-ink">{loading ? "—" : data?.current[key] ?? 0}</div>
          </div>)}
        </div>
        <div className="mt-4 grid gap-3 border-t border-line-soft pt-4 sm:grid-cols-3">
          <div><div className="text-xs text-ink-3">商机预计金额</div><div className="mt-1 font-medium text-ink">{amount(data?.amounts.opportunity ?? 0, data?.amounts.currency ?? "USD")}</div></div>
          <div><div className="text-xs text-ink-3">已回款金额</div><div className="mt-1 font-medium text-ink">{amount(data?.amounts.contract ?? 0, data?.amounts.currency ?? "USD")}</div></div>
          <div><div className="text-xs text-ink-3">整体转化率</div><div className="mt-1 font-medium text-ink">{percent(data?.conversionRates.overall ?? 0)}</div></div>
        </div>
      </div>
      <div className="rounded border border-line-soft p-4">
        <div className="flex items-center justify-between gap-2"><div className="text-sm font-medium text-ink">转化沙漏</div><div className="text-xs text-ink-3">{from} ~ {to}</div></div>
        <div className="mt-4 space-y-2" aria-label="集采CRM转化沙漏">
          {funnelStages.map(([key,label,rateKey],index)=>{
            const value=data?.funnel[key]??0;
            const width=Math.max(18,Math.round((value/maxFunnel)*100));
            const rateKeyTyped=rateKey as keyof PipelineOverview["conversionRates"];
            return <div key={key}>
              {index>0?<div className="mb-1 text-center text-[11px] text-ink-3">↓ {percent(data?.conversionRates[rateKeyTyped]??0)}</div>:null}
              <div className="mx-auto flex min-h-11 items-center justify-center rounded px-4 text-sm" style={{width:`${width}%`,background:index===3?"#fff4de":index===4?"#f0f9eb":"#ecf5ff",color:index===3?"#8a5200":index===4?"#356d1c":"#0958a7"}}>
                <span>{label}</span><b className="ml-2 tabular-nums">{loading?"—":value}</b>
              </div>
            </div>;
          })}
        </div>
        <div className="mt-4 flex flex-wrap gap-2 text-xs">
          <Link className="text-primary" href="/prospects">查看潜在客户 →</Link>
          <Link className="text-primary" href="/prospects/opportunities">查看销售机会 →</Link>
          <Link className="text-primary" href="/po/settlement-projects">查看正式项目 →</Link>
        </div>
      </div>
    </div>
  </Panel>;
}
