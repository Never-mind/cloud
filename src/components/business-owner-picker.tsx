"use client";

import { useEffect, useRef, useState } from "react";
import {
  AlertCircle,
  Check,
  ChevronDown,
  History,
  Loader2,
  Search,
  SearchX,
  UserPlus,
  X,
} from "lucide-react";
import type { BusinessOwnerEntityType, BusinessOwnerModule } from "@/lib/business-owner-config";
import { Button, Input } from "./ui";
import { Modal } from "./modal";
import { notify } from "./app-dialog";

export type BusinessOwnerValue = {
  openId: string;
  name: string;
};

type OwnerOption = BusinessOwnerValue & { department?: string; email?: string; source?: string };
type OwnerHistory = { id: string; reason?: string | null; changedByName?: string | null; changedAt: string; afterJson?: string | null };

const SOURCE_LABELS: Record<string, string> = {
  manual: "手工指定",
  lead_inheritance: "线索对接人",
  account_default: "账号默认",
  customer_default: "客户默认",
  country_default: "国家默认",
  module_default: "业务默认",
  multiple: "多位负责人",
};

const AVATAR_TONES = [
  "bg-tag-blue text-tag-blue-fg",
  "bg-tag-green text-tag-green-fg",
  "bg-tag-amber text-tag-amber-fg",
  "bg-tag-indigo text-tag-indigo-fg",
  "bg-tag-sky text-tag-sky-fg",
];

function businessOwnerLabel(source: unknown) {
  return SOURCE_LABELS[String(source ?? "")] ?? "";
}

function ownerInitial(name: string) {
  const first = Array.from(name.trim())[0] ?? "?";
  return /[a-z]/i.test(first) ? first.toUpperCase() : first;
}

function ownerTone(name: string) {
  let hash = 0;
  for (const char of name) hash = (hash * 31 + (char.codePointAt(0) ?? 0)) >>> 0;
  return AVATAR_TONES[hash % AVATAR_TONES.length];
}

function OwnerAvatar({
  name,
  size = "sm",
  className = "",
}: {
  name: string;
  size?: "xs" | "sm" | "md" | "lg";
  className?: string;
}) {
  const sizes = {
    xs: "h-5 w-5 text-[10px]",
    sm: "h-5 w-5 text-[10px]",
    md: "h-8 w-8 text-xs",
    lg: "h-9 w-9 text-sm",
  };
  return (
    <span
      aria-hidden="true"
      className={`inline-flex shrink-0 items-center justify-center rounded-full font-semibold ${sizes[size]} ${ownerTone(name)} ${className}`}
    >
      {ownerInitial(name)}
    </span>
  );
}

export function BusinessOwnerTrigger({
  owners,
  source,
  compact = false,
  disabled = false,
  onClick,
}: {
  owners: BusinessOwnerValue[];
  source?: string;
  compact?: boolean;
  disabled?: boolean;
  onClick: () => void;
}) {
  const primary = owners[0];
  if (!primary) {
    return (
      <button
        aria-label="设置负责人"
        className={`group inline-flex items-center rounded text-ink-3 transition-colors hover:bg-info-soft hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/30 disabled:cursor-not-allowed disabled:opacity-50 ${compact ? "h-7 gap-1 px-1.5 text-xs" : "h-8 gap-1.5 px-2 text-sm"}`}
        disabled={disabled}
        onClick={onClick}
        title="设置负责人"
        type="button"
      >
        <UserPlus size={compact ? 13 : 14} strokeWidth={1.8} />
        <span>待分配</span>
      </button>
    );
  }

  const names = owners.map((owner) => owner.name).join("、");
  const sourceLabel = businessOwnerLabel(source);
  const title = `负责人：${names}${sourceLabel ? `（${sourceLabel}）` : ""}`;
  return (
    <button
      aria-label={`负责人：${names}，点击修改`}
      className={`group inline-flex min-w-0 max-w-[230px] items-center rounded text-ink transition-colors hover:bg-surface-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/30 disabled:cursor-not-allowed disabled:opacity-50 ${compact ? "h-7 gap-1.5 pl-1 pr-1.5" : "h-8 gap-2 pl-1 pr-2"}`}
      disabled={disabled}
      onClick={onClick}
      title={title}
      type="button"
    >
      <span className="flex shrink-0 -space-x-1.5">
        {owners.slice(0, 2).map((owner) => (
          <OwnerAvatar className="ring-1 ring-white" key={owner.openId} name={owner.name} size="sm" />
        ))}
      </span>
      <span className={`truncate font-medium text-ink ${compact ? "text-[13px]" : "text-sm"}`}>
        {owners.length > 1 ? `${primary.name} +${owners.length - 1}` : primary.name}
      </span>
      <ChevronDown
        className="shrink-0 text-ink-4 opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100"
        size={compact ? 13 : 14}
      />
    </button>
  );
}

export function BusinessOwnerPicker({
  moduleKey,
  entityType,
  entityId,
  ruleScopeType,
  ruleScopeId,
  owners,
  source,
  multiple = false,
  compact = false,
  disabled = false,
  onChanged,
}: {
  moduleKey: BusinessOwnerModule;
  entityType?: BusinessOwnerEntityType;
  entityId?: string;
  ruleScopeType?: "country" | "customer" | "account" | "module";
  ruleScopeId?: string;
  owners: BusinessOwnerValue[];
  source?: string;
  multiple?: boolean;
  compact?: boolean;
  disabled?: boolean;
  onChanged?: (owners: BusinessOwnerValue[]) => void;
}) {
  const [open, setOpen] = useState(false);
  const [keyword, setKeyword] = useState("");
  const [options, setOptions] = useState<OwnerOption[]>([]);
  const [selected, setSelected] = useState<BusinessOwnerValue[]>(owners);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [history, setHistory] = useState<OwnerHistory[]>([]);
  const requestId = useRef(0);

  useEffect(() => {
    if (!open) setSelected(owners);
  }, [owners, open]);

  useEffect(() => {
    if (!open || ruleScopeType || !entityType || !entityId) {
      setHistory([]);
      return;
    }
    const controller = new AbortController();
    void fetch(
      `/api/business-owners/assignments?entityType=${encodeURIComponent(entityType)}&entityId=${encodeURIComponent(entityId)}`,
      { signal: controller.signal, cache: "no-store" },
    )
      .then((response) => response.json())
      .then((data) => {
        if (!controller.signal.aborted) {
          setHistory((Array.isArray(data.history) ? data.history : []).slice(0, 5));
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) setHistory([]);
      });
    return () => controller.abort();
  }, [open, ruleScopeType, entityType, entityId]);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    const current = ++requestId.current;
    const timer = window.setTimeout(() => {
      setLoading(true);
      setError("");
      void fetch(
        `/api/business-owners/employees?keyword=${encodeURIComponent(keyword.trim())}&limit=50`,
        { signal: controller.signal, cache: "no-store" },
      )
        .then(async (response) => {
          const data = await response.json().catch(() => ({}));
          if (!response.ok) throw new Error(data.error ?? "人员加载失败");
          if (current !== requestId.current) return;
          setOptions((Array.isArray(data.options) ? data.options : []) as OwnerOption[]);
        })
        .catch((cause) => {
          if (controller.signal.aborted || current !== requestId.current) return;
          setOptions([]);
          setError(cause instanceof Error ? cause.message : "人员加载失败");
        })
        .finally(() => {
          if (current === requestId.current) setLoading(false);
        });
    }, keyword ? 180 : 0);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [open, keyword]);

  function choose(option: OwnerOption) {
    if (!multiple) {
      setSelected([{ openId: option.openId, name: option.name }]);
      return;
    }
    setSelected((current) => current.some((item) => item.openId === option.openId)
      ? current.filter((item) => item.openId !== option.openId)
      : [...current, { openId: option.openId, name: option.name }]);
  }

  function removeSelected(openId: string) {
    setSelected((current) => current.filter((item) => item.openId !== openId));
  }

  async function save() {
    if (!selected.length) {
      setError("请选择负责人");
      return;
    }
    setSaving(true);
    setError("");
    try {
      const savingRule = Boolean(ruleScopeType);
      const response = await fetch(savingRule ? "/api/business-owners/rules" : "/api/business-owners/assignments", {
        method: savingRule ? "POST" : "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(savingRule
          ? { moduleKey, scopeType: ruleScopeType, scopeId: ruleScopeId ?? "*", ownerOpenId: selected[0].openId }
          : { moduleKey, entityType, entityId, owners: selected.map((owner) => ({ openId: owner.openId })) }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error ?? "负责人保存失败");
      const next = savingRule
        ? [{ openId: selected[0].openId, name: selected[0].name }]
        : (Array.isArray(data.owners) ? data.owners : []).map((owner: Record<string, unknown>) => ({
          openId: String(owner.ownerOpenId ?? ""),
          name: String(owner.ownerName ?? ""),
        }));
      setOpen(false);
      notify("负责人已更新", "success");
      onChanged?.(next);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "负责人保存失败");
    } finally {
      setSaving(false);
    }
  }

  const modalTitle = ruleScopeType ? "设置默认负责人" : "选择负责人";
  const modalDescription = ruleScopeType
    ? "该范围下未单独指定负责人的单据将自动使用。"
    : multiple
      ? "支持同时选择多位负责人。"
      : "人员来自飞书通讯录。";

  return <>
    <BusinessOwnerTrigger
      compact={compact}
      disabled={disabled}
      onClick={() => {
        setSelected(owners);
        setOptions([]);
        setKeyword("");
        setError("");
        setLoading(true);
        setOpen(true);
      }}
      owners={owners}
      source={source}
    />
    {open && <Modal
      description={modalDescription}
      footer={<div className="flex w-full items-center gap-3">
        <span className="min-w-0 flex-1 truncate text-xs text-ink-3">
          {selected.length ? `已选择 ${selected.length} 位` : "未选择"}
        </span>
        <Button disabled={saving} onClick={() => setOpen(false)}>取消</Button>
        <Button disabled={saving || loading || !selected.length} onClick={() => void save()} tone="primary">
          {saving ? <Loader2 className="animate-spin" size={14} /> : <Check size={14} />}
          {saving ? "保存中…" : ruleScopeType ? "保存" : "确认"}
        </Button>
      </div>}
      onClose={() => { if (!saving) setOpen(false); }}
      title={modalTitle}
      widthClass="max-w-[620px]"
    >
      <div className="space-y-3.5">
        <div className="relative">
          <Search className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-ink-3" size={15} />
          <Input
            autoFocus
            className="w-full bg-surface-2 pl-9 pr-9 focus:bg-white"
            onChange={(event) => setKeyword(event.target.value)}
            placeholder="搜索姓名、邮箱或部门"
            value={keyword}
          />
          {keyword ? (
            <button
              aria-label="清空搜索"
              className="absolute right-2.5 top-1/2 inline-flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded text-ink-3 transition-colors hover:bg-canvas hover:text-ink-2"
              onClick={() => setKeyword("")}
              type="button"
            >
              <X size={14} />
            </button>
          ) : null}
        </div>

        {error ? (
          <div className="flex items-start gap-2 rounded-md border border-danger-border bg-danger-soft px-3 py-2 text-sm text-danger" role="alert">
            <AlertCircle className="mt-0.5 shrink-0" size={15} />
            <span>{error}</span>
          </div>
        ) : null}

        {selected.length > 0 ? (
          <div className="flex max-h-20 flex-wrap gap-1.5 overflow-auto">
            {selected.map((owner) => (
              <button
                className="group inline-flex h-7 items-center gap-1.5 rounded-full bg-info-soft pl-1 pr-2 text-xs text-primary transition-colors hover:bg-info-border/60"
                key={owner.openId}
                onClick={() => removeSelected(owner.openId)}
                title="移除"
                type="button"
              >
                <OwnerAvatar name={owner.name} size="xs" />
                <span className="max-w-[120px] truncate">{owner.name}</span>
                <X className="text-primary/60 group-hover:text-primary" size={11} />
              </button>
            ))}
          </div>
        ) : null}

        <div className="overflow-hidden rounded-lg border border-line-soft bg-white">
          <div className="flex h-9 items-center justify-between border-b border-line-soft bg-surface-2 px-3 text-[11px] text-ink-3">
            <span>{keyword.trim() ? `搜索“${keyword.trim()}”` : "飞书人员"}</span>
            {!loading ? <span>{options.length} 人</span> : <span>加载中…</span>}
          </div>
          <div className="max-h-[340px] space-y-0.5 overflow-auto p-1.5" role="listbox" aria-multiselectable={multiple}>
            {loading ? Array.from({ length: 4 }).map((_, index) => (
              <div className="flex animate-pulse items-center gap-3 px-2.5 py-2" key={`owner-skeleton-${index}`}>
                <span className="h-8 w-8 shrink-0 rounded-full bg-skeleton" />
                <span className="min-w-0 flex-1">
                  <span className="block h-3.5 w-28 rounded bg-skeleton" />
                  <span className="mt-1.5 block h-2.5 w-44 max-w-full rounded bg-skeleton" />
                </span>
              </div>
            )) : null}
            {!loading && options.map((option) => {
              const checked = selected.some((item) => item.openId === option.openId);
              const subtitle = [
                option.department,
                option.email && option.email !== option.name ? option.email : "",
              ].filter(Boolean).join(" · ") || (option.source === "system" ? "系统成员" : "飞书成员");
              return (
                <button
                  aria-selected={checked}
                  className={`group flex w-full items-center gap-3 rounded-md px-2.5 py-2 text-left transition-colors ${checked ? "bg-info-soft" : "hover:bg-surface-2"}`}
                  key={option.openId}
                  onClick={() => choose(option)}
                  role="option"
                  type="button"
                >
                  <OwnerAvatar name={option.name} size="md" />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium text-ink">{option.name}</span>
                    <span className="mt-0.5 block truncate text-xs text-ink-3">{subtitle}</span>
                  </span>
                  <span
                    className={`inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full transition-colors ${
                      checked ? "bg-primary text-white" : "border border-line text-transparent group-hover:border-ink-4"
                    }`}
                  >
                    <Check size={12} strokeWidth={2.5} />
                  </span>
                </button>
              );
            })}
            {!loading && !options.length ? (
              <div className="flex min-h-[220px] flex-col items-center justify-center px-4 py-10 text-center">
                <SearchX className="text-ink-4" size={22} />
                <p className="mt-2 text-sm text-ink-3">{keyword.trim() ? "未找到匹配成员" : "暂无可用成员"}</p>
                {keyword.trim() ? (
                  <button className="mt-1.5 text-xs text-primary hover:underline" onClick={() => setKeyword("")} type="button">
                    清空搜索
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>
        </div>

        {!ruleScopeType && history.length > 0 ? (
          <details className="group">
            <summary className="flex cursor-pointer list-none items-center gap-1.5 text-xs text-ink-3 transition-colors hover:text-ink-2 [&::-webkit-details-marker]:hidden">
              <History size={13} />
              最近改派记录
              <span className="text-ink-4">({history.length})</span>
            </summary>
            <div className="mt-2 space-y-1.5 border-l border-line-soft pl-3">
              {history.map((entry) => (
                <div className="text-xs leading-5" key={entry.id}>
                  <span className="text-ink-2">{entry.reason || "负责人调整"}</span>
                  <span className="ml-1.5 text-ink-4">{entry.changedByName || "系统"} · {entry.changedAt}</span>
                </div>
              ))}
            </div>
          </details>
        ) : null}
      </div>
    </Modal>}
  </>;
}
