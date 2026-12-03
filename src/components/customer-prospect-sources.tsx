"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { Plus } from "lucide-react";
import { buildDetailRoute } from "@/lib/client-list-navigation";
import { OPPORTUNITY_STATUSES, PROSPECT_STAGES } from "@/lib/prospect";
import { Button } from "./ui";
import { CrmOpportunityFormModal } from "./crm-opportunity-form";
import type { ProspectCapabilities, ProspectRow } from "./prospect-forms";

export function CustomerProspectSources({ customerId }: { customerId: string }) {
  const params = useSearchParams();
  const [items, setItems] = useState<ProspectRow[]>([]);
  const [projects, setProjects] = useState<ProspectRow[]>([]);
  const [source, setSource] = useState<ProspectRow | null>(null);
  const [capabilities, setCapabilities] = useState<ProspectCapabilities | null>(null);
  const [creatingStage, setCreatingStage] = useState<"lead" | "opportunity" | null>(null);
  const [preparing, setPreparing] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);

  const load = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    setError("");
    try {
      const [opportunityResponse, sourceResponse, projectResponse] = await Promise.all([
        fetch(`/api/prospects/opportunities?customerId=${encodeURIComponent(customerId)}&pageSize=100`, { cache: "no-store", signal }),
        fetch(`/api/prospects?customerId=${encodeURIComponent(customerId)}&pageSize=1`, { cache: "no-store", signal }),
        fetch(`/api/entities/customers/${encodeURIComponent(customerId)}/cooperation`, { cache: "no-store", signal }),
      ]);
      const opportunityData = await opportunityResponse.json().catch(() => ({}));
      const sourceData = await sourceResponse.json().catch(() => ({}));
      const projectData = await projectResponse.json().catch(() => ({}));
      if (!opportunityResponse.ok) throw new Error(opportunityData.error || "销售机会加载失败");
      if (!sourceResponse.ok) throw new Error(sourceData.error || "CRM来源档案加载失败");
      setItems(opportunityData.items || []);
      setSource(sourceData.items?.[0] || null);
      setCapabilities(sourceData.capabilities || null);
      // 合作历程异常不应阻断新增商机入口。
      setProjects(projectResponse.ok ? projectData.items || [] : []);
    } catch (reason) {
      if (!signal?.aborted) setError(reason instanceof Error ? reason.message : "销售机会加载失败");
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, [customerId]);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal).catch(() => {});
    return () => controller.abort();
  }, [load, revision]);

  async function openNew(stage: "lead" | "opportunity") {
    if (preparing) return;
    setPreparing(true);
    setError("");
    try {
      let currentSource = source;
      if (!currentSource) {
        const response = await fetch(`/api/prospects/customer-sources/${encodeURIComponent(customerId)}`, { method: "POST" });
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.error || "CRM来源档案建立失败");
        currentSource = data.prospect || null;
        setSource(currentSource);
      }
      if (!currentSource) throw new Error("CRM来源档案建立失败");
      setCreatingStage(stage);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "CRM来源档案建立失败");
    } finally {
      setPreparing(false);
    }
  }

  const returnRoute = `/customers/${customerId}${params.get("embed") === "1" ? "?embed=1" : ""}`;
  return <section id="crm-opportunities" className="scroll-mt-20 border-t border-line-soft p-5">
    <div className="mb-3 flex flex-wrap items-center gap-3">
      <div><h2 className="font-medium">集采销售机会</h2><p className="mt-1 text-xs text-ink-3">同一正式客户可继续维护多条线索、商机和后续合作机会。</p></div>
      {capabilities?.create ? <div className="ml-auto flex gap-2"><Button disabled={preparing || loading} onClick={() => void openNew("lead")}><Plus size={15}/>新增线索</Button><Button disabled={preparing || loading} tone="primary" onClick={() => void openNew("opportunity")}><Plus size={15}/>新增商机</Button></div> : null}
    </div>
    {error ? <p role="alert" className="mb-3 rounded border border-danger-border bg-danger-soft px-3 py-2 text-sm text-danger">{error}</p> : null}
    <div className="overflow-x-auto border border-line-soft"><table className="w-full text-left text-sm">
      <thead className="bg-surface-2 text-ink-2"><tr>{["销售机会", "阶段", "状态", "预计金额", "预计签约", "下次跟进"].map(label => <th className="whitespace-nowrap px-3 py-2 font-medium" key={label}>{label}</th>)}</tr></thead>
      <tbody>
        {items.map(row => <tr className="border-t border-line-soft" key={String(row.id)}>
          <td className="px-3 py-2">
            <Link className="font-medium text-primary" href={buildDetailRoute(`/prospects/${row.prospectId}`, returnRoute)}>{String(row.name)}</Link>
            <div className="mt-1 text-xs text-ink-3">{String(row.opportunityNo || "")}</div>
          </td>
          <td className="px-3 py-2">{PROSPECT_STAGES.find(item => item.value === row.salesStage)?.label || "线索"}</td>
          <td className="px-3 py-2">{OPPORTUNITY_STATUSES.find(item => item.value === row.status)?.label || "—"}</td>
          <td className="px-3 py-2">{row.expectedAmount == null ? "—" : `${row.currency || "USD"} ${Number(row.expectedAmount).toLocaleString()}`}</td>
          <td className="px-3 py-2">{String(row.expectedCloseDate || "—")}</td>
          <td className="px-3 py-2">{String(row.nextFollowUpDate || "—")}</td>
        </tr>)}
        {!items.length ? <tr><td colSpan={6} className="p-6 text-center text-sm text-ink-3">{loading ? "正在加载销售机会…" : source ? "暂无销售机会，可继续录入新的集采线索或商机。" : "这是正式客户，还没有CRM关联档案；点击“新增线索”或“新增商机”时系统会自动建立关联。"}</td></tr> : null}
      </tbody>
    </table></div>
    <div className="mb-3 mt-5 flex items-center justify-between gap-2"><h3 className="font-medium">合作历程（{projects.length}）</h3><span className="text-xs text-ink-3">按项目结算形成合作记录</span></div>
    <div className="overflow-x-auto border border-line-soft"><table className="w-full text-left text-sm">
      <thead className="bg-surface-2 text-ink-2"><tr>{["项目单号","项目名称","报价单","关联商机","项目状态","销售收入","已回款","创建日期"].map(label => <th className="whitespace-nowrap px-3 py-2 font-medium" key={label}>{label}</th>)}</tr></thead>
      <tbody>
        {projects.map(project => <tr className="border-t border-line-soft" key={String(project.id)}>
          <td className="px-3 py-2"><Link className="font-medium text-primary" href={buildDetailRoute(`/po/settlement-projects/${project.id}`, returnRoute)}>{String(project.projectNo || "—")}</Link></td>
          <td className="px-3 py-2">{String(project.projectName || "—")}</td>
          <td className="px-3 py-2">{String(project.quotationNo || "—")}</td>
          <td className="px-3 py-2">{String(project.opportunityName || "—")}</td>
          <td className="px-3 py-2">{String(project.status || "—")}</td>
          <td className="px-3 py-2">{Number(project.quotedSalesRevenueUsd ?? 0).toLocaleString()} USD</td>
          <td className="px-3 py-2">{Number(project.receivedRevenueUsd ?? 0).toLocaleString()} USD</td>
          <td className="px-3 py-2">{String(project.createdAt || "—")}</td>
        </tr>)}
        {!projects.length ? <tr><td colSpan={8} className="p-6 text-center text-sm text-ink-3">暂无已立项的合作项目。</td></tr> : null}
      </tbody>
    </table></div>
    {creatingStage && source ? <CrmOpportunityFormModal
      prospects={[{ id: String(source.id), name: String(source.name), ownerName: String(source.ownerName || "") }]}
      initialProspectId={String(source.id)}
      initialOwnerName={String(source.ownerName || "")}
      initialStage={creatingStage}
      onClose={() => setCreatingStage(null)}
      onSaved={() => { setCreatingStage(null); setRevision(value => value + 1); }}
    /> : null}
  </section>;
}
