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
  ["projects", "正式项目客户", "contractToProject"],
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
    <div className="grid gap-5 p-4 xl:grid-cols-[minmax(0,1.05fr)_minmax(460px,0.95fr)]">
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
        <CrmHourglass data={data} loading={loading}/>
        <div className="mt-4 flex flex-wrap gap-2 text-xs">
          <Link className="text-primary" href="/prospects">查看潜在客户 →</Link>
          <Link className="text-primary" href="/po/settlement-projects">查看正式项目 →</Link>
        </div>
      </div>
    </div>
  </Panel>;
}

const calloutPositions = [
  { side: "left", top: "16%", line: [205, 112, 152, 112] },
  { side: "right", top: "34%", line: [472, 207, 525, 207] },
  { side: "left", top: "52%", line: [292, 294, 238, 294] },
  { side: "right", top: "69%", line: [408, 363, 462, 363] },
  { side: "left", top: "87%", line: [326, 448, 272, 448] },
] as const;

function CrmHourglass({ data, loading }: { data: PipelineOverview | null; loading: boolean }) {
  const stages = funnelStages.map(([key, label, rateKey], index) => ({
    key,
    label,
    value: data?.funnel[key] ?? 0,
    rate: index === 0 ? null : data?.conversionRates[rateKey] ?? 0,
  }));
  const colors = ["#0b0b62", "#0d218e", "#0757ad", "#009dd2", "#8bc541"];
  return <div className="mt-2">
    <div className="relative mx-auto aspect-[7/5] w-full max-w-[680px]" aria-label="集采CRM转化沙漏">
      <svg className="absolute inset-0 h-full w-full overflow-visible" viewBox="0 0 700 500" role="img" aria-labelledby="crm-funnel-title crm-funnel-desc">
        <title id="crm-funnel-title">集采 CRM 客户转化沙漏</title>
        <desc id="crm-funnel-desc">从潜在客户到线索、商机、成交和正式项目的客户数量与转化率</desc>
        <defs>
          <linearGradient id="crm-funnel-cap" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor="#11177a"/><stop offset="1" stopColor="#060657"/></linearGradient>
          <linearGradient id="crm-funnel-one" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor="#111b83"/><stop offset="1" stopColor="#080862"/></linearGradient>
          <linearGradient id="crm-funnel-two" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor="#1731ac"/><stop offset="1" stopColor="#102181"/></linearGradient>
          <linearGradient id="crm-funnel-three" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor="#086bc0"/><stop offset="1" stopColor="#0753a5"/></linearGradient>
          <linearGradient id="crm-funnel-four" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor="#00b8df"/><stop offset="1" stopColor="#0798cc"/></linearGradient>
          <linearGradient id="crm-funnel-result" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor="#9bd34e"/><stop offset="1" stopColor="#7fbb35"/></linearGradient>
          <filter id="crm-funnel-shadow" x="-20%" y="-20%" width="140%" height="150%"><feDropShadow dx="0" dy="5" stdDeviation="5" floodColor="#1d2b52" floodOpacity="0.12"/></filter>
        </defs>
        <g filter="url(#crm-funnel-shadow)">
          <ellipse cx="350" cy="57" rx="238" ry="23" fill="url(#crm-funnel-cap)"/>
          <path d="M117 72 C188 112 512 112 583 72 L482 175 C443 194 257 194 218 175 Z" fill="url(#crm-funnel-one)"/>
          <path d="M228 185 C270 199 430 199 472 185 L441 259 C416 272 284 272 259 259 Z" fill="url(#crm-funnel-two)"/>
          <path d="M268 270 C296 281 404 281 432 270 L411 330 C394 340 306 340 289 330 Z" fill="url(#crm-funnel-three)"/>
          <path d="M297 341 C314 349 386 349 403 341 L386 391 C373 399 327 399 314 391 Z" fill="url(#crm-funnel-four)"/>
          <path d="M300 403 L400 403 L350 495 Z" fill="url(#crm-funnel-result)"/>
        </g>
        {calloutPositions.map((position,index) => <g key={position.side+index}>
          <line x1={position.line[0]} y1={position.line[1]} x2={position.line[2]} y2={position.line[3]} stroke={colors[index]} strokeWidth="1.5"/>
          <circle cx={position.line[0]} cy={position.line[1]} r="5" fill={colors[index]}/>
        </g>)}
      </svg>
      {calloutPositions.map((position,index) => {
        const stage = stages[index];
        return <div className={`absolute w-[20%] text-[10px] leading-[1.35] sm:text-xs ${position.side === "left" ? "left-0 text-right" : "right-0 text-left"}`} style={{top:position.top}} key={stage.key}>
          <div className="font-semibold text-ink">{stage.label}</div>
          <div className="mt-0.5 text-ink-2">{loading ? "—" : `${stage.value} 个客户`}</div>
          {stage.rate !== null ? <div className="text-ink-3">转化 {percent(stage.rate)}</div> : <div className="text-ink-3">统计基数</div>}
        </div>;
      })}
    </div>
  </div>;
}
