"use client";

import { useState, type FormEvent } from "react";
import { Save } from "lucide-react";
import { OPPORTUNITY_STATUSES, PROSPECT_CURRENCIES, PROSPECT_STAGES } from "@/lib/prospect";
import { broadcastMasterDataChanged } from "@/lib/workspace-events";
import { Modal } from "./modal";
import { Button, Input, Select, Textarea } from "./ui";
import { prospectJson, prospectRequest, type ProspectRow } from "./prospect-forms";

type ProspectOption = {
  id: string;
  name: string;
  shortName?: string | null;
  ownerName?: string | null;
  status?: string | null;
};

export function CrmOpportunityFormModal({
  opportunity,
  prospects = [],
  initialProspectId = "",
  initialOwnerName = "",
  initialStage = "lead",
  onClose,
  onSaved,
}: {
  opportunity?: ProspectRow | null;
  prospects?: ProspectOption[];
  initialProspectId?: string;
  initialOwnerName?: string;
  initialStage?: "lead" | "opportunity";
  onClose: () => void;
  onSaved: (saved: ProspectRow) => void;
}) {
  const [draft, setDraft] = useState<ProspectRow>(() => opportunity ? { ...opportunity } : {
    prospectId: initialProspectId,
    salesStage: initialStage,
    status: "open",
    currency: "USD",
    ownerName: initialOwnerName,
    nextFollowUpDate: "",
  });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const stage = String(draft.salesStage || initialStage);
  const editable = !opportunity || String(opportunity.status || "open") === "open";

  function update(key: string, value: string) {
    setDraft(previous => ({ ...previous, [key]: value }));
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (saving) return;
    setSaving(true);
    setError("");
    try {
      const result = await prospectRequest(
        opportunity ? `/api/prospects/opportunities/${encodeURIComponent(String(opportunity.id))}` : "/api/prospects/opportunities",
        prospectJson(opportunity ? "PUT" : "POST", {
          ...draft,
          prospectId: opportunity?.prospectId ?? draft.prospectId,
          version: opportunity?.version,
        }),
      );
      broadcastMasterDataChanged("crm-opportunities");
      broadcastMasterDataChanged("prospects");
      onSaved(result.opportunity);
    } catch (reason) {
      setError((reason as Error).message);
    } finally {
      setSaving(false);
    }
  }

  return <Modal
    title={opportunity ? (stage === "opportunity" ? "编辑商机" : "编辑线索") : (initialStage === "opportunity" ? "新增商机" : "新增线索")}
    description="每个客户可以有多条线索和商机，每条记录独立维护需求、金额和跟进。"
    widthClass="max-w-4xl"
    onClose={() => { if (!saving) onClose(); }}
    panelAs="form"
    panelProps={{ onSubmit: submit }}
    footer={<>
      <Button type="button" disabled={saving} onClick={onClose}>取消</Button>
      <Button tone="primary" type="submit" disabled={saving || !editable}><Save size={15}/>{saving ? "保存中…" : "保存销售机会"}</Button>
    </>}
  >
    {error ? <p className="mb-3 rounded border border-danger-border bg-danger-soft p-3 text-sm text-danger" role="alert">{error}</p> : null}
    {!editable ? <p className="mb-3 rounded border border-warning-border bg-warning-soft p-3 text-sm text-warning-strong">已成交或已终止的销售机会仅供查看。</p> : null}
    <fieldset disabled={saving || !editable} className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
      {!opportunity ? <label className="block lg:col-span-2"><span className="mb-1.5 block text-xs text-ink-2">所属客户<span className="ml-1 text-danger">*</span></span>
        <Select className="w-full" required value={String(draft.prospectId || "")} onChange={event => {
          const prospectId = event.target.value;
          const prospect = prospects.find(item => item.id === prospectId);
          setDraft(previous => ({ ...previous, prospectId, ownerName: previous.ownerName || prospect?.ownerName || "" }));
        }}>
          <option value="">请选择客户</option>
          {prospects.map(item => <option key={item.id} value={item.id}>{item.name}{item.shortName ? ` (${item.shortName})` : ""}</option>)}
        </Select>
      </label> : <div className="rounded border border-line-soft bg-surface-2 px-3 py-2 lg:col-span-2"><div className="text-xs text-ink-3">所属客户</div><div className="mt-1 text-sm font-medium">{String(opportunity.customerName || opportunity.prospectName || "")}</div></div>}
      <label className="block"><span className="mb-1.5 block text-xs text-ink-2">销售机会名称<span className="ml-1 text-danger">*</span></span>
        <Input className="w-full" required maxLength={255} value={String(draft.name || "")} onChange={event => update("name", event.target.value)} placeholder="例如：墨西哥区域集采一期" />
      </label>
      <label className="block"><span className="mb-1.5 block text-xs text-ink-2">销售阶段<span className="ml-1 text-danger">*</span></span>
        <Select className="w-full" required value={stage} onChange={event => update("salesStage", event.target.value)}>
          {PROSPECT_STAGES.filter(item => item.value !== "named").map(item => <option key={item.value} value={item.value}>{item.label}</option>)}
        </Select>
      </label>
      <label className="block"><span className="mb-1.5 block text-xs text-ink-2">负责人</span>
        <Input className="w-full" value={String(draft.ownerName || "")} onChange={event => update("ownerName", event.target.value)} />
      </label>
      <label className="block"><span className="mb-1.5 block text-xs text-ink-2">客户来源</span>
        <Input className="w-full" value={String(draft.source || "")} onChange={event => update("source", event.target.value)} />
      </label>
      <label className="block"><span className="mb-1.5 block text-xs text-ink-2">联系人<span className="ml-1 text-danger">*</span></span>
        <Input className="w-full" required value={String(draft.contactName || "")} onChange={event => update("contactName", event.target.value)} />
      </label>
      <label className="block"><span className="mb-1.5 block text-xs text-ink-2">联系电话</span>
        <Input className="w-full" maxLength={100} value={String(draft.contactPhone || "")} onChange={event => update("contactPhone", event.target.value)} />
      </label>
      <label className="block"><span className="mb-1.5 block text-xs text-ink-2">联系邮箱</span>
        <Input className="w-full" type="email" value={String(draft.contactEmail || "")} onChange={event => update("contactEmail", event.target.value)} />
      </label>
      <label className="block"><span className="mb-1.5 block text-xs text-ink-2">下次跟进日期<span className="ml-1 text-danger">*</span></span>
        <Input className="w-full" type="date" required value={String(draft.nextFollowUpDate || "")} onChange={event => update("nextFollowUpDate", event.target.value)} />
      </label>
      <label className="block md:col-span-2 lg:col-span-3"><span className="mb-1.5 block text-xs text-ink-2">需求 / 业务场景<span className="ml-1 text-danger">*</span></span>
        <Textarea className="w-full" rows={3} required maxLength={10000} value={String(draft.needSummary || "")} onChange={event => update("needSummary", event.target.value)} />
      </label>
      {stage === "opportunity" ? <>
        <label className="block"><span className="mb-1.5 block text-xs text-ink-2">预计规模 / 数量<span className="ml-1 text-danger">*</span></span>
          <Input className="w-full" required value={String(draft.expectedScale || "")} onChange={event => update("expectedScale", event.target.value)} />
        </label>
        <label className="block"><span className="mb-1.5 block text-xs text-ink-2">预计金额<span className="ml-1 text-danger">*</span></span>
          <Input className="w-full" required type="number" min={0.01} step={0.01} value={String(draft.expectedAmount || "")} onChange={event => update("expectedAmount", event.target.value)} />
        </label>
        <label className="block"><span className="mb-1.5 block text-xs text-ink-2">币种<span className="ml-1 text-danger">*</span></span>
          <Select className="w-full" required value={String(draft.currency || "USD")} onChange={event => update("currency", event.target.value)}>
            {PROSPECT_CURRENCIES.map(currency => <option key={currency} value={currency}>{currency}</option>)}
          </Select>
        </label>
        <label className="block"><span className="mb-1.5 block text-xs text-ink-2">预计签约日期<span className="ml-1 text-danger">*</span></span>
          <Input className="w-full" required type="date" value={String(draft.expectedCloseDate || "")} onChange={event => update("expectedCloseDate", event.target.value)} />
        </label>
      </> : null}
      {opportunity ? <label className="block"><span className="mb-1.5 block text-xs text-ink-2">机会结果</span>
        <Select className="w-full" value={String(draft.status || "open")} onChange={event => update("status", event.target.value)}>
          {OPPORTUNITY_STATUSES.map(item => <option key={item.value} value={item.value} disabled={(item.value === "won" && !opportunity.customerId) || (item.value === "won" && stage !== "opportunity")}>{item.label}{item.value === "won" && !opportunity.customerId ? "（请先转客户）" : ""}</option>)}
        </Select>
      </label> : null}
      {opportunity && draft.status === "lost" ? <label className="block md:col-span-2 lg:col-span-3"><span className="mb-1.5 block text-xs text-ink-2">终止原因<span className="ml-1 text-danger">*</span></span>
        <Textarea className="w-full" rows={2} required maxLength={500} value={String(draft.lostReason || "")} onChange={event => update("lostReason", event.target.value)} placeholder="例如：客户预算取消、项目延期、竞争对手中标" />
      </label> : null}
    </fieldset>
  </Modal>;
}
