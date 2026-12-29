"use client";

import { useEffect, useRef, useState } from "react";
import { SearchSelect } from "./search-select";

export type OpportunityOption = {
  id?: string;
  name?: string;
  opportunityNo?: string;
  customerId?: string;
  customerName?: string;
  prospectId?: string;
  prospectName?: string;
  salesStage?: string;
  status?: string;
  [key: string]: unknown;
};

export function OpportunitySearchSelect({
  value,
  selectedLabel,
  disabled,
  customerId = "",
  clearable = false,
  onChange,
}: {
  value: string;
  selectedLabel: string;
  disabled: boolean;
  customerId?: string;
  clearable?: boolean;
  onChange: (row: OpportunityOption | null) => void;
}) {
  const [options, setOptions] = useState<OpportunityOption[]>([]);
  const [loading, setLoading] = useState(false);
  const searchTimer = useRef<number | null>(null);
  const requestSequence = useRef(0);

  function loadOptions(keyword: string) {
    const sequence = ++requestSequence.current;
    const params = new URLSearchParams({ pageSize: "100" });
    if (keyword.trim()) params.set("keyword", keyword.trim());
    if (customerId.trim()) params.set("customerId", customerId.trim());
    setLoading(true);
    void fetch(`/api/prospects/opportunities?${params}`, { cache: "no-store" })
      .then((response) => response.json().catch(() => ({})))
      .then((data) => {
        if (sequence !== requestSequence.current) return;
        setOptions((Array.isArray(data.items) ? data.items : []) as OpportunityOption[]);
      })
      .catch(() => {
        if (sequence === requestSequence.current) setOptions([]);
      })
      .finally(() => {
        if (sequence === requestSequence.current) setLoading(false);
      });
  }

  function handleSearch(keyword: string) {
    if (searchTimer.current) window.clearTimeout(searchTimer.current);
    searchTimer.current = window.setTimeout(() => loadOptions(keyword), 180);
  }

  useEffect(() => {
    if (searchTimer.current) window.clearTimeout(searchTimer.current);
    requestSequence.current += 1;
    if (!disabled) loadOptions("");
    return () => {
      if (searchTimer.current) window.clearTimeout(searchTimer.current);
      requestSequence.current += 1;
    };
  }, [disabled, customerId]);

  const selected: OpportunityOption | null = value && !options.some((option) => String(option.id ?? "") === value)
    ? { id: value, name: selectedLabel }
    : null;
  const visible = selected ? [selected, ...options] : options;
  return <SearchSelect
    appearance="partner"
    clearable={clearable}
    disabled={disabled}
    emptyText="暂无匹配商机"
    loading={loading}
    options={visible.map((option) => ({
      value: String(option.id ?? ""),
      code: String(option.opportunityNo ?? ""),
      label: String(option.name ?? "未命名商机"),
      hint: [option.customerName || option.prospectName, option.salesStage, option.status].filter(Boolean).join(" · "),
    }))}
    placeholder="搜索商机名称、编号或客户"
    value={value}
    onChange={(next) => onChange(visible.find((option) => String(option.id ?? "") === next) ?? null)}
    onSearch={handleSearch}
  />;
}
