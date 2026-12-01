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
  const [creating, setCreating] = useState(false);
  const [revision, setRevision] = useState(0);

  const load = useCallback(async (signal?: AbortSignal) => {
    const [opportunityResponse, sourceResponse, projectResponse] = await Promise.all([
      fetch(`/api/prospects/opportunities?customerId=${encodeURIComponent(customerId)}&pageSize=100`, { cache: "no-store", signal }),
      fetch(`/api/prospects?customerId=${encodeURIComponent(customerId)}&pageSize=1`, { cache: "no-store", signal }),
      fetch(`/api/entities/customers/${encodeURIComponent(customerId)}/cooperation`, { cache: "no-store", signal }),
    ]);
    if (opportunityResponse.ok) setItems((await opportunityResponse.json()).items || []);
    if (sourceResponse.ok) {
      const data = await sourceResponse.json();
      setSource(data.items?.[0] || null);
      setCapabilities(data.capabilities || null);
    }
    if (projectResponse.ok) setProjects((await projectResponse.json()).items || []);
  }, [customerId]);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal).catch(() => {});
    return () => controller.abort();
  }, [load, revision]);

  if (!source && !items.length && !projects.length) return null;
  const returnRoute = `/customers/${customerId}${params.get("embed") === "1" ? "?embed=1" : ""}`;
  return <section className="border-t border-line-soft p-5">
    <div className="mb-3 flex flex-wrap items-center gap-3">
      <div><h2 className="font-medium">集采销售机会</h2><p className="mt-1 text-xs text-ink-3">同一正式客户可继续维护多条线索、商机和后续合作机会。</p></div>
      {source && capabilities?.create ? <Button className="ml-auto" onClick={() => setCreating(true)}><Plus size={15}/>新增销售机会</Button> : null}
    </div>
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
        {!items.length ? <tr><td colSpan={6} className="p-6 text-center text-sm text-ink-3">暂无销售机会，可继续录入新的集采线索或商机。</td></tr> : null}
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
    {creating && source ? <CrmOpportunityFormModal
      prospects={[{ id: String(source.id), name: String(source.name), ownerName: String(source.ownerName || "") }]}
      initialProspectId={String(source.id)}
      initialOwnerName={String(source.ownerName || "")}
      onClose={() => setCreating(false)}
      onSaved={() => { setCreating(false); setRevision(value => value + 1); }}
    /> : null}
  </section>;
}
