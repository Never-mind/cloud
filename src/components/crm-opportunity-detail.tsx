"use client";

import { useEffect, useState, type FormEvent } from "react";
import { CalendarClock, Save, ShoppingCart } from "lucide-react";
import { OPPORTUNITY_STATUSES, PROSPECT_STAGES } from "@/lib/prospect";
import { broadcastMasterDataChanged } from "@/lib/workspace-events";
import { postWorkspaceMessage } from "@/lib/tab-workspace";
import { Modal } from "./modal";
import { Button, Input, Textarea } from "./ui";
import { prospectJson, prospectRequest, type ProspectRow } from "./prospect-forms";
import { FormErrorNotice } from "./form-error-notice";

type Detail = { opportunity: ProspectRow; followups: ProspectRow[]; stageEvents: ProspectRow[] };

function todayShanghai() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

export function statusLabel(value: unknown) {
  return OPPORTUNITY_STATUSES.find(item => item.value === value)?.label || String(value || "—");
}

export function stageLabel(value: unknown) {
  return PROSPECT_STAGES.find(item => item.value === value)?.label || String(value || "—");
}

export function FollowupDueBadge({ value }: { value: unknown }) {
  const date = String(value || "");
  if (!date) return <span className="rounded bg-surface-2 px-2 py-1 text-xs text-ink-3">未安排</span>;
  const today = todayShanghai();
  const tone = date < today ? "bg-danger-soft text-danger" : date === today ? "bg-warning-soft text-warning-strong" : "bg-info-soft text-primary";
  const label = date < today ? `已逾期 · ${date}` : date === today ? "今日跟进" : date;
  return <span className={`whitespace-nowrap rounded px-2 py-1 text-xs ${tone}`}>{label}</span>;
}

export function CrmOpportunityDetailModal({
  opportunityId,
  onClose,
  onEdit,
  onChanged,
}: {
  opportunityId: string;
  onClose: () => void;
  onEdit: (opportunity: ProspectRow) => void;
  onChanged: () => void;
}) {
  const [detail, setDetail] = useState<Detail | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [draft, setDraft] = useState({ followedOn: todayShanghai(), nextFollowUpDate: "", content: "" });

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError("");
    void prospectRequest(`/api/prospects/opportunities/${encodeURIComponent(opportunityId)}`, { signal: controller.signal })
      .then((data: Detail) => {
        setDetail(data);
        setDraft(previous => ({ ...previous, nextFollowUpDate: String(data.opportunity.nextFollowUpDate || "") }));
      })
      .catch(reason => {
        if (!controller.signal.aborted) setError((reason as Error).message);
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [opportunityId]);

  async function addFollowup(event: FormEvent) {
    event.preventDefault();
    if (!detail || saving) return;
    setSaving(true);
    setError("");
    try {
      const result = await prospectRequest(`/api/prospects/opportunities/${encodeURIComponent(opportunityId)}/followups`, prospectJson("POST", {
        ...draft,
        version: detail.opportunity.version,
      }));
      setDetail(result);
      setDraft({ followedOn: todayShanghai(), nextFollowUpDate: String(result.opportunity.nextFollowUpDate || ""), content: "" });
      broadcastMasterDataChanged("crm-opportunities");
      broadcastMasterDataChanged("prospects");
      onChanged();
    } catch (reason) {
      setError((reason as Error).message);
    } finally {
      setSaving(false);
    }
  }

  const opportunity = detail?.opportunity;
  function createCustomerPo() {
    if (!opportunity) return;
    const params = new URLSearchParams({
      customerName: String(opportunity.customerName || opportunity.prospectName || ""),
      opportunityId: String(opportunity.id),
      opportunityName: String(opportunity.name || ""),
      projectName: String(opportunity.name || ""),
    });
    if (opportunity.customerId) params.set("customerId", String(opportunity.customerId));
    else {
      params.set("prospectId", String(opportunity.prospectId));
      params.set("prospectName", String(opportunity.prospectName || opportunity.customerName || ""));
    }
    postWorkspaceMessage({ type: "cloud-power:open-tab", route: `/customer-pos/new?${params}`, title: "新建客户PO" });
    onClose();
  }
  return <Modal
    title={String(opportunity?.name || "销售机会详情")}
    description={opportunity ? `${String(opportunity.customerName || opportunity.prospectName || "")} · ${String(opportunity.opportunityNo || "")}` : "正在读取销售机会"}
    widthClass="max-w-5xl"
    onClose={() => { if (!saving) onClose(); }}
    footer={<>
      <Button disabled={saving} onClick={onClose}>关闭</Button>
      {opportunity ? <Button disabled={saving || opportunity.status === "lost"} onClick={createCustomerPo}><ShoppingCart size={15}/>创建客户PO</Button> : null}
      {opportunity?.status === "open" ? <Button tone="primary" onClick={() => onEdit(opportunity)}>编辑 / 推进机会</Button> : null}
    </>}
  >
    <FormErrorNotice className="mb-3" message={error} />
    {loading || !opportunity ? <p className="p-8 text-center text-sm text-ink-3">{loading ? "加载中…" : "暂无数据"}</p> : <>
      <div className="grid gap-3 rounded border border-line-soft bg-surface-2 p-4 sm:grid-cols-2 lg:grid-cols-4">
        <Info label="当前阶段" value={stageLabel(opportunity.salesStage)} />
        <Info label="机会状态" value={statusLabel(opportunity.status)} />
        <Info label="负责人" value={String(opportunity.ownerName || "—")} />
        <Info label="客户来源" value={String(opportunity.source || "—")} />
        <Info label="联系人" value={String(opportunity.contactName || "—")} />
        <Info label="联系电话" value={String(opportunity.contactPhone || "—")} />
        <Info label="联系邮箱" value={String(opportunity.contactEmail || "—")} />
        <Info label="预计签约" value={String(opportunity.expectedCloseDate || "—")} />
        <Info label="预计规模" value={String(opportunity.expectedScale || "—")} />
        <Info label="预计金额" value={opportunity.expectedAmount == null ? "—" : `${String(opportunity.currency || "USD")} ${Number(opportunity.expectedAmount).toLocaleString()}`} />
        <Info label="最近跟进" value={String(opportunity.lastFollowUpDate || "—")} />
        <div><div className="text-xs text-ink-3">下次跟进</div><div className="mt-1"><FollowupDueBadge value={opportunity.nextFollowUpDate} /></div></div>
      </div>
      <div className="mt-4 rounded border border-line-soft p-4">
        <div className="text-xs text-ink-3">需求 / 业务场景</div>
        <p className="mt-2 whitespace-pre-wrap text-sm leading-6 text-ink-2">{String(opportunity.needSummary || "—")}</p>
      </div>
      {opportunity.status === "lost" ? <div className="mt-4 rounded border border-danger-border bg-danger-soft p-4 text-sm"><div className="text-xs text-danger">终止原因</div><p className="mt-2 whitespace-pre-wrap">{String(opportunity.lostReason || "—")}</p></div> : null}
      <div className="mt-5">
        <div className="mb-2 flex items-center gap-2"><div className="text-sm font-medium">阶段轨迹</div><span className="text-xs text-ink-3">{stageLabel(opportunity.salesStage)}</span></div>
        <div className="grid overflow-hidden rounded border border-line-soft sm:grid-cols-3">
          {PROSPECT_STAGES.filter(stage => stage.value !== "named").map(stage => {
            const reached = PROSPECT_STAGES.findIndex(item => item.value === opportunity.salesStage) >= PROSPECT_STAGES.findIndex(item => item.value === stage.value);
            return <div className={`border-b border-line-soft p-3 text-sm last:border-b-0 sm:border-b-0 sm:border-r ${reached ? "bg-info-soft text-primary" : "bg-white text-ink-3"}`} key={stage.value}>{stage.label}<span className="ml-2 text-xs">{reached ? "已进入" : "待进入"}</span></div>;
          })}
        </div>
        {detail?.stageEvents.length ? <div className="mt-3 space-y-2">{detail.stageEvents.map((event, index) => <div className="flex flex-wrap items-center justify-between gap-2 rounded border border-line-soft px-3 py-2 text-xs" key={`${String(event.occurredAt)}-${index}`}>
          <span><span className="font-medium text-ink">{event.fromStage ? stageLabel(event.fromStage) : "新建"} → {stageLabel(event.toStage)}</span>{event.reason ? <span className="ml-2 text-ink-3">{String(event.reason)}</span> : null}</span>
          <span className="text-ink-3">{String(event.occurredAt || "")} · {String(event.changedByName || "系统")}</span>
        </div>)}</div> : null}
      </div>
      {opportunity.status === "open" ? <form className="mt-5 rounded border border-info-border bg-info-soft p-4" onSubmit={addFollowup}>
        <div className="mb-3 flex items-center gap-2"><CalendarClock size={16} className="text-primary"/><div className="font-medium">新增机会跟进</div></div>
        <fieldset disabled={saving} className="grid gap-3 md:grid-cols-2">
          <label className="text-sm">跟进日期<Input className="mt-1 w-full" required type="date" value={draft.followedOn} onChange={event => setDraft(previous => ({ ...previous, followedOn: event.target.value }))} /></label>
          <label className="text-sm">下次跟进日期<Input className="mt-1 w-full" type="date" value={draft.nextFollowUpDate} onChange={event => setDraft(previous => ({ ...previous, nextFollowUpDate: event.target.value }))} /></label>
          <label className="text-sm md:col-span-2">跟进内容<Textarea className="mt-1 w-full" required rows={3} maxLength={10000} value={draft.content} onChange={event => setDraft(previous => ({ ...previous, content: event.target.value }))} /></label>
        </fieldset>
        <div className="mt-3 flex justify-end"><Button tone="primary" type="submit" disabled={saving}><Save size={15}/>{saving ? "保存中…" : "保存跟进"}</Button></div>
      </form> : null}
      <div className="mt-5">
        <div className="mb-2 text-sm font-medium">跟进时间线（{detail?.followups.length ?? 0}）</div>
        <div className="space-y-2">
          {detail?.followups.map(item => <div className="rounded border border-line-soft p-3" key={String(item.id)}>
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-ink-3"><span>{String(item.followedOn)} · {String(item.createdByName || "—")}</span><span>下次：{String(item.nextFollowUpDate || "未安排")}</span></div>
            <p className="mt-2 whitespace-pre-wrap text-sm leading-6">{String(item.content)}</p>
          </div>)}
          {!detail?.followups.length ? <p className="rounded border border-line-soft p-6 text-center text-sm text-ink-3">暂无跟进记录</p> : null}
        </div>
      </div>
    </>}
  </Modal>;
}

function Info({ label, value }: { label: string; value: string }) {
  return <div><div className="text-xs text-ink-3">{label}</div><div className="mt-1 break-words text-sm text-ink">{value}</div></div>;
}
