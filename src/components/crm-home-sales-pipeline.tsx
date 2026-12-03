"use client";

import { useEffect, useState } from "react";
import { RefreshCw } from "lucide-react";
import { Button, Input, Panel } from "./ui";
import { Modal } from "./modal";
import { recentCrmMonthRange } from "@/lib/crm-date-range";
import { cumulativeCrmFunnelRates } from "@/lib/crm-funnel";
import { postWorkspaceMessage } from "@/lib/tab-workspace";
import { shouldRefreshCrmPipeline, useWorkspaceDataRefresh } from "@/lib/workspace-events";

type PipelinePreviewItem = { id: string; title: string; subtitle: string; meta: string; href: string; customerName?: string; statusLabel?: string };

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
    leads: number;
    followed: number;
    opportunities: number;
    quoted: number;
    projects: number;
  };
  activeFunnel: {
    leads: number;
    followed: number;
    opportunities: number;
    quoted: number;
    projects: number;
  };
  projectSummary: {
    active: number;
    total: number;
  };
  conversionRates: {
    leadToFollowed: number;
    followedToOpportunity: number;
    opportunityToQuoted: number;
    quotedToProject: number;
    overall: number;
  };
  amounts: {
    opportunity: number;
    contract: number;
    currency: string;
  };
  previews: Record<"named" | "lead" | "opportunity" | "contract" | "received" | "repeat" | "upgrade", PipelinePreviewItem[]>;
  funnelPreviews: Record<"leads" | "followed" | "opportunities" | "quoted" | "projects", PipelinePreviewItem[]>;
  activeFunnelPreviews: Record<"leads" | "followed" | "opportunities" | "quoted" | "projects", PipelinePreviewItem[]>;
  customerListSummary: {
    potential: number;
    formal: number;
    repeat: number;
    upgradeable: number;
  };
  customerListPreviews: {
    potential: PipelinePreviewItem[];
    formal: PipelinePreviewItem[];
    repeat: PipelinePreviewItem[];
    upgradeable: PipelinePreviewItem[];
  };
  filters: {
    businessLine: string;
    businessLineLabel: string;
    from: string;
    to: string;
    owner: string;
  };
};

type FunnelStageKey = keyof PipelineOverview["funnel"];
const customerLists = [
  ["potential", "潜在客户"],
  ["formal", "正式客户"],
  ["repeat", "复购客户"],
  ["upgradeable", "可升级客户"],
] as const;
const funnelStages = [
  ["leads", "线索总量"],
  ["followed", "有效线索"],
  ["opportunities", "已转商机"],
  ["quoted", "项目报价"],
  ["projects", "正式立项"],
] as const;

const stageColors = ["#ff5b5b", "#f6a623", "#f2c84b", "#18c8a0", "#2f7df6", "#5b62de", "#8b57d5"];

function percent(value: number) {
  return `${(value * 100).toFixed(1)}%`;
}

export function CrmHomeSalesPipeline() {
  const initialRange = recentCrmMonthRange();
  const [from, setFrom] = useState(initialRange.from);
  const [to, setTo] = useState(initialRange.to);
  const [data, setData] = useState<PipelineOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const [expandedFunnelStage, setExpandedFunnelStage] = useState<FunnelStageKey | null>(null);
  const [expandedActiveFunnelStage, setExpandedActiveFunnelStage] = useState<FunnelStageKey | null>(null);
  const [expandedCustomerList, setExpandedCustomerList] = useState<keyof PipelineOverview["customerListSummary"] | null>(null);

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

  useWorkspaceDataRefresh((message) => {
    if (shouldRefreshCrmPipeline(message)) {
      setRevision((value) => value + 1);
    }
  });

  function renderFunnelStage([key, label]: (typeof funnelStages)[number], stageIndex: number) {
    const items = data?.activeFunnelPreviews?.[key] ?? [];
    const slots = [items[0] ?? null, items[1] ?? null] as const;
    const total = data?.activeFunnel[key] ?? 0;
    const countLabel = key === "projects"
      ? `${loading ? "—" : total} 个进行中 / 共 ${loading ? "—" : data?.projectSummary?.total ?? total} 个`
      : loading ? "—" : String(total);
    return <div className="min-h-[180px] min-w-0 p-3" key={key}>
      <div className="flex items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2"><span className="h-2.5 w-2.5 shrink-0 rounded-full" style={{background: stageColors[stageIndex]}}/><span className="truncate text-sm font-medium text-ink">{label}</span></div>
        <span className="whitespace-nowrap text-right text-[11px] tabular-nums text-ink-3">{countLabel}</span>
      </div>
      <div className="mt-3 grid grid-rows-2 gap-2">
        {slots.map((item, index) => item
          ? <PipelineItemCard compact item={item} key={item.id}/>
          : <div className="flex h-[64px] items-center justify-center rounded border border-dashed border-line-soft bg-surface-2/40 px-3 text-center text-xs text-ink-3" key={`empty-${index}`}>{!loading && index === 0 ? "暂无记录" : null}</div>)}
      </div>
      {items.length > slots.filter(Boolean).length || total > items.length ? <button className="mt-3 text-xs text-primary hover:underline" type="button" onClick={() => setExpandedActiveFunnelStage(key)}>查看全部 {Math.max(total, items.length)} 条 →</button> : null}
    </div>;
  }

  return <Panel className="mb-5 overflow-hidden">
    <div className="flex flex-wrap items-center gap-3 border-b border-line-soft px-4 py-3">
      <div>
        <h2 className="text-base font-medium text-ink">集采 CRM 销售转化</h2>
      </div>
      <div className="ml-auto flex flex-wrap items-end gap-2">
        <label className="text-xs text-ink-3">开始日期<Input aria-label="CRM开始日期" className="mt-1 block w-[145px]" type="date" value={from} onChange={(event)=>setFrom(event.target.value)} /></label>
        <label className="text-xs text-ink-3">结束日期<Input aria-label="CRM结束日期" className="mt-1 block w-[145px]" type="date" value={to} onChange={(event)=>setTo(event.target.value)} /></label>
        <Button disabled={loading} onClick={()=>setRevision((value)=>value+1)}><RefreshCw size={15}/>刷新</Button>
      </div>
    </div>
    {error ? <div className="border-b border-danger-border bg-danger-soft px-4 py-3 text-sm text-danger" role="alert">{error}</div> : null}
    <div className="space-y-4 p-4">
      <div className="rounded border border-line-soft bg-white">
        <div className="border-b border-line-soft bg-surface-2 px-3 py-2">
          <span className="text-xs font-medium text-ink-2">销售管道 · 当前机会</span>
        </div>
        <div className="min-w-0 overflow-x-auto">
          <div className="grid min-w-[920px] grid-cols-5 divide-x divide-line-soft">
            {funnelStages.map((stage, index) => renderFunnelStage(stage, index))}
          </div>
        </div>
      </div>
      <div className="rounded border border-line-soft bg-white">
        <div className="border-b border-line-soft bg-surface-2 px-3 py-2 text-xs font-medium text-ink-2">客户名单概览</div>
        <div className="overflow-x-auto">
          <div className="grid min-w-[1180px] grid-cols-[minmax(0,1fr)_280px]">
            <div className="grid grid-cols-2 divide-x divide-y divide-line-soft md:grid-cols-4 md:divide-y-0">
              {customerLists.map(([key, label], index) => {
                const total = data?.customerListSummary[key] ?? 0;
                const items = data?.customerListPreviews[key] ?? [];
                const slots = [items[0] ?? null, items[1] ?? null, items[2] ?? null] as const;
                return <div className="flex min-h-[230px] flex-col gap-3 p-3" key={key}>
                  <div className="flex items-center justify-between gap-3">
                    <div className="flex items-center gap-2 text-sm font-medium text-ink"><span className="h-2.5 w-2.5 rounded-full" style={{background: stageColors[index + 4]}}/>{label}</div>
                    <span className="text-lg font-semibold tabular-nums text-ink">{loading ? "—" : total}</span>
                  </div>
                  <div className="grid grid-rows-3 gap-1.5">
                    {slots.map((item, slotIndex) => item
                      ? <CustomerListItemCard item={item} key={item.id}/>
                      : <div className="flex h-[52px] items-center justify-center rounded border border-dashed border-line-soft bg-surface-2/40 px-2 text-center text-[11px] text-ink-3" key={`empty-${slotIndex}`}>{!loading && slotIndex === 0 ? "暂无客户" : null}</div>)}
                  </div>
                  {items.length > slots.filter(Boolean).length || total > items.length ? <button className="mt-auto self-start text-xs text-primary hover:underline" type="button" onClick={() => setExpandedCustomerList(key)}>查看全部 {Math.max(total, items.length)} 个客户 →</button> : null}
                </div>;
              })}
            </div>
            <div className="border-l border-line-soft p-3">
              <div className="mb-2 text-xs font-medium text-ink-2">线索转化沙漏</div>
              <CrmHourglass data={data} loading={loading} onOpen={setExpandedFunnelStage}/>
            </div>
          </div>
        </div>
      </div>
    </div>
    {expandedActiveFunnelStage ? <ActiveFunnelStageModal stage={expandedActiveFunnelStage} items={data?.activeFunnelPreviews?.[expandedActiveFunnelStage] ?? []} total={data?.activeFunnel[expandedActiveFunnelStage] ?? 0} onClose={() => setExpandedActiveFunnelStage(null)}/> : null}
    {expandedFunnelStage ? <FunnelStageModal stage={expandedFunnelStage} items={data?.funnelPreviews?.[expandedFunnelStage] ?? []} total={data?.funnel[expandedFunnelStage] ?? 0} onClose={() => setExpandedFunnelStage(null)}/> : null}
    {expandedCustomerList ? <CustomerListModal stage={expandedCustomerList} items={data?.customerListPreviews[expandedCustomerList] ?? []} total={data?.customerListSummary[expandedCustomerList] ?? 0} onClose={() => setExpandedCustomerList(null)}/> : null}
  </Panel>;
}

function PipelineItemCard({ item, compact = false }: { item: PipelinePreviewItem; compact?: boolean }) {
  return <button className={`flex w-full flex-col overflow-hidden rounded border border-line-soft bg-white text-left transition-colors hover:border-primary hover:bg-info-soft/30 ${compact ? "h-[64px] justify-center px-2.5 py-2" : "h-[88px] p-2.5"}`} type="button" onClick={() => postWorkspaceMessage({ type: "cloud-power:open-tab", route: item.href, title: item.title })}>
    <div className={`${compact ? "line-clamp-1 text-xs" : "line-clamp-2 text-xs leading-5"} font-medium text-ink`}>{item.title}</div>
    {compact ? (
      <div className="mt-1 flex min-w-0 items-center gap-1 text-[10px] leading-4">
        <span className="min-w-0 truncate text-ink-3">{item.customerName || "—"}</span>
        {item.statusLabel ? <><span className="shrink-0 text-ink-4">·</span><span className="shrink-0 text-primary">{item.statusLabel}</span></> : null}
      </div>
    ) : <>
      <div className="mt-1 line-clamp-2 text-[11px] leading-4 text-ink-3">{item.subtitle}</div>
      <div className="mt-auto line-clamp-1 text-[11px] text-primary">{item.meta}</div>
    </>}
  </button>;
}

function FunnelStageModal({ stage, items, total, onClose }: { stage: FunnelStageKey; items: PipelinePreviewItem[]; total: number; onClose: () => void }) {
  const label = funnelStages.find(([key]) => key === stage)?.[1] ?? stage;
  return <Modal title={`${label}清单`} description={`同一批线索累计到达该层共 ${total} 条`} widthClass="max-w-2xl" onClose={onClose} footer={<Button onClick={onClose}>关闭</Button>}>
    <div className="space-y-2">
      {items.map(item => <PipelineItemCard item={item} key={item.id}/>)}
      {!items.length ? <p className="rounded border border-line-soft p-8 text-center text-sm text-ink-3">暂无记录</p> : null}
      {total > items.length ? <p className="pt-2 text-center text-xs text-ink-3">当前显示前 {items.length} 条，请通过对应客户档案继续查看。</p> : null}
    </div>
  </Modal>;
}

function ActiveFunnelStageModal({ stage, items, total, onClose }: { stage: FunnelStageKey; items: PipelinePreviewItem[]; total: number; onClose: () => void }) {
  const label = funnelStages.find(([key]) => key === stage)?.[1] ?? stage;
  return <Modal title={`当前${label}清单`} description={`当前未结束记录共 ${total} 条`} widthClass="max-w-2xl" onClose={onClose} footer={<Button onClick={onClose}>关闭</Button>}>
    <div className="space-y-2">
      {items.map(item => <PipelineItemCard item={item} key={item.id}/>)}
      {!items.length ? <p className="rounded border border-line-soft p-8 text-center text-sm text-ink-3">暂无进行中的记录</p> : null}
      {total > items.length ? <p className="pt-2 text-center text-xs text-ink-3">当前显示前 {items.length} 条，请通过对应档案继续查看。</p> : null}
    </div>
  </Modal>;
}

function CustomerListModal({ stage, items, total, onClose }: { stage: keyof PipelineOverview["customerListSummary"]; items: PipelinePreviewItem[]; total: number; onClose: () => void }) {
  const label = customerLists.find(([key]) => key === stage)?.[1] ?? stage;
  return <Modal title={`${label}名单`} description={`当前共 ${total} 个客户`} widthClass="max-w-2xl" onClose={onClose} footer={<Button onClick={onClose}>关闭</Button>}>
    <div className="space-y-2">
      {items.map(item => <CustomerListItemCard item={item} key={item.id}/>)}
      {!items.length ? <p className="rounded border border-line-soft p-8 text-center text-sm text-ink-3">暂无客户</p> : null}
      {total > items.length ? <p className="pt-2 text-center text-xs text-ink-3">当前显示前 {items.length} 个客户，请进入客户档案继续查看。</p> : null}
    </div>
  </Modal>;
}

function CustomerListItemCard({ item }: { item: PipelinePreviewItem }) {
  return <button className="flex h-[52px] w-full flex-col justify-center overflow-hidden rounded border border-line-soft bg-white px-2.5 py-1.5 text-left transition-colors hover:border-primary hover:bg-info-soft/30" type="button" onClick={() => postWorkspaceMessage({ type: "cloud-power:open-tab", route: item.href, title: item.title })}>
    <div className="line-clamp-1 text-xs font-medium leading-5 text-ink">{item.title}</div>
    <div className="line-clamp-1 text-[11px] text-primary">{item.meta}</div>
  </button>;
}

function CrmHourglass({ data, loading, onOpen }: { data: PipelineOverview | null; loading: boolean; onOpen: (stage: FunnelStageKey) => void }) {
  const cumulativeRates = cumulativeCrmFunnelRates(data?.funnel ?? {
    leads: 0,
    followed: 0,
    opportunities: 0,
    quoted: 0,
    projects: 0,
  });
  const stages = funnelStages.map(([key, label], index) => ({
    key,
    label,
    value: data?.funnel[key] ?? 0,
    rate: index === 0 ? null : cumulativeRates[index],
  }));
  const colors = ["#f45f63", "#f4a51c", "#efc643", "#16c89b", "#5365e8"];
  const widths = ["100%", "93%", "86%", "79%", "72%"];
  return <div className="mx-auto w-full max-w-[270px] space-y-1.5" aria-label="集采CRM线索转化沙漏">
    {stages.map((stage,index) => <div className="mx-auto transition-all" style={{width:widths[index]}} key={stage.key}>
      <button className="flex h-8 w-full items-center gap-1.5 rounded-full px-1.5 text-left text-white shadow-sm transition-opacity hover:opacity-90" style={{background:`linear-gradient(100deg,${colors[index]},${colors[index]}dd)`}} type="button" onClick={() => onOpen(stage.key)}>
        <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full border border-white/80 bg-white/10 text-[10px] font-semibold">{String(index+1).padStart(2,"0")}</span>
        <span className="min-w-0 flex-1 truncate text-[11px] font-medium">{stage.label}</span>
        <span className="shrink-0 text-[10px] tabular-nums opacity-85">{loading ? "—" : stage.value}</span>
        <span className="shrink-0 text-xs font-semibold tabular-nums">{stage.rate === null ? "100%" : percent(stage.rate)}</span>
      </button>
    </div>)}
  </div>;
}
