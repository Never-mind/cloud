export const PROSPECT_STATUSES = [
  { value: "new", label: "待联系" }, { value: "following", label: "跟进中" },
  { value: "paused", label: "暂缓" }, { value: "converted", label: "已转化" }, { value: "closed", label: "已终止" },
] as const;
export type ProspectStatus = typeof PROSPECT_STATUSES[number]["value"];
export const PROSPECT_STAGES = [
  { value: "named", label: "名单" },
  { value: "lead", label: "线索" },
  { value: "opportunity", label: "商机" },
] as const;
export type ProspectStage = typeof PROSPECT_STAGES[number]["value"];
export const OPPORTUNITY_STATUSES = [
  { value: "open", label: "跟进中" },
  { value: "won", label: "已成交" },
  { value: "lost", label: "已终止" },
] as const;
export type OpportunityStatus = typeof OPPORTUNITY_STATUSES[number]["value"];
export const CRM_BUSINESS_LINE = "procurement";
export const CRM_BUSINESS_LINES = [{ value: CRM_BUSINESS_LINE, label: "集采" }] as const;
export const PROSPECT_CURRENCIES = ["USD", "MXN", "CNY"] as const;
export type ProspectValues = Record<string, string | number | null>;
export const PROSPECT_FIELDS = [
  "name", "nameEn", "shortName", "country", "city", "address", "taxNumber",
  "contactName", "contactPhone", "contactEmail", "source", "ownerName",
  "businessLine", "status", "remark",
] as const;
export const OPPORTUNITY_FIELDS = [
  "name", "source", "ownerName", "salesStage", "status", "contactName",
  "contactPhone", "contactEmail", "needSummary", "expectedScale",
  "expectedAmount", "currency", "expectedCloseDate", "nextFollowUpDate", "lostReason",
] as const;
export function identityKey(value: unknown) { return String(value ?? "").normalize("NFKC").toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, ""); }
export function validProspectDate(value: unknown) {
  const raw = value instanceof Date && Number.isFinite(value.getTime())
    ? value.toISOString().slice(0, 10)
    : String(value ?? "").trim();
  if (!raw) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw) || !Number.isFinite(Date.parse(raw)) || new Date(raw).toISOString().slice(0, 10) !== raw) throw new Error("日期格式无效");
  return raw;
}
export function isProspectStage(value: unknown): value is ProspectStage {
  return PROSPECT_STAGES.some((stage) => stage.value === value);
}
export function prospectStageRank(value: unknown) {
  return PROSPECT_STAGES.findIndex((stage) => stage.value === value);
}
export function nextProspectStage(value: unknown): ProspectStage | null {
  const index = prospectStageRank(value);
  return index >= 0 && index < PROSPECT_STAGES.length - 1 ? PROSPECT_STAGES[index + 1].value : null;
}
export function assertProspectStageTransition(current: unknown, target: unknown) {
  if (!isProspectStage(current)) throw new Error("当前销售阶段无效");
  if (!isProspectStage(target)) throw new Error("目标销售阶段无效");
  const currentRank = prospectStageRank(current);
  const targetRank = prospectStageRank(target);
  if (targetRank < currentRank) throw new Error("销售阶段不能回退，请使用回退流程");
  if (targetRank > currentRank + 1) throw new Error("销售阶段不能跳级，请按名单、线索、商机的顺序推进");
}
export function normalizeProspect(input: Record<string, unknown>): ProspectValues {
  const values: ProspectValues = {};
  for (const key of PROSPECT_FIELDS) {
    const value = String(input[key] ?? "").trim();
    const limit = ["address", "remark", "needSummary"].includes(key) ? 10000 : ["country", "city", "taxNumber", "contactPhone"].includes(key) ? 100 : 255;
    if (value.length > limit) throw new Error(`${key}内容过长`);
    values[key] = value || null;
  }
  if (!values.name) throw new Error("请填写公司名称");
  values.businessLine = CRM_BUSINESS_LINE;
  values.status ||= "new";
  if (!PROSPECT_STATUSES.some(s => s.value === values.status) || values.status === "converted") throw new Error("请通过“转为客户”完成转化");
  return values;
}
export function normalizeCrmOpportunity(input: Record<string, unknown>): ProspectValues {
  const values: ProspectValues = {};
  for (const key of OPPORTUNITY_FIELDS) {
    const value = String(input[key] ?? "").trim();
    const limit = key === "needSummary" ? 10000 : key === "lostReason" ? 500 : ["contactPhone"].includes(key) ? 100 : 255;
    if (value.length > limit) throw new Error(`${key}内容过长`);
    values[key] = value || null;
  }
  if (!values.name) throw new Error("请填写销售机会名称");
  values.businessLine = CRM_BUSINESS_LINE;
  values.salesStage ||= "lead";
  if (!isProspectStage(values.salesStage)) throw new Error("销售阶段只能选择名单、线索或商机");
  values.status ||= "open";
  if (!OPPORTUNITY_STATUSES.some(status => status.value === values.status)) throw new Error("销售机会状态无效");
  if (values.status === "lost" && !values.lostReason) throw new Error("请填写销售机会终止原因");
  const expectedAmount = String(input.expectedAmount ?? "").trim();
  if (expectedAmount) {
    const amount = Number(expectedAmount);
    if (!Number.isFinite(amount) || amount < 0) throw new Error("预计金额必须是非负数字");
    values.expectedAmount = Number(amount.toFixed(2));
  } else {
    values.expectedAmount = null;
  }
  values.currency = String(input.currency ?? "USD").trim().toUpperCase() || "USD";
  if (!PROSPECT_CURRENCIES.includes(values.currency as (typeof PROSPECT_CURRENCIES)[number])) throw new Error("币种只能选择 USD、MXN 或 CNY");
  values.expectedCloseDate = validProspectDate(input.expectedCloseDate);
  values.nextFollowUpDate = validProspectDate(values.nextFollowUpDate);
  if (values.salesStage !== "named") {
    if (!values.contactName) throw new Error("线索阶段请填写联系人");
    if (!values.contactPhone && !values.contactEmail) throw new Error("线索阶段请填写联系电话或联系邮箱");
    if (!values.needSummary) throw new Error("线索阶段请填写初步业务需求");
    if (!values.nextFollowUpDate) throw new Error("线索阶段请填写下次跟进日期");
  }
  if (values.salesStage === "opportunity") {
    if (!values.expectedScale) throw new Error("商机阶段请填写预计规模/数量");
    if (values.expectedAmount === null || Number(values.expectedAmount) <= 0) throw new Error("商机阶段请填写大于0的预计金额");
    if (!values.expectedCloseDate) throw new Error("商机阶段请填写预计签约日期");
  }
  return values;
}
export function customerMatchReasons(input: Record<string, unknown>, customer: Record<string, unknown>) {
  const reasons: string[] = [];
  const tax = identityKey(input.taxNumber);
  if (tax && tax === identityKey(customer.taxNumber)) reasons.push("税号相同");
  const names = [input.name, input.nameEn].map(identityKey).filter(Boolean);
  if ([customer.name, customer.nameCn, customer.nameEn].some(n => names.includes(identityKey(n)))) reasons.push("公司名称相同");
  return reasons;
}
export function nextCustomerCode(codes: unknown[]) {
  const max = codes.reduce<number>((n, code) => Math.max(n, Number(/^custom(\d+)$/i.exec(String(code))?.[1] || 0)), 0);
  return `custom${max + 1}`;
}
export function normalizeProspectCustomer(input: Record<string, unknown>, prospect: Record<string, unknown>): ProspectValues {
  const result: ProspectValues = {};
  for (const key of ["name", "nameEn", "shortName", "country", "city", "address", "taxNumber", "contactName", "contactPhone", "contactEmail", "taxRegime", "postCode", "businessTypes", "website", "remark"]) {
    const value = String(input[key] ?? prospect[key] ?? "").trim();
    const limit = ["address", "remark", "businessTypes"].includes(key) ? 10000 : key === "postCode" ? 32 : ["taxNumber", "country", "city", "contactPhone"].includes(key) ? 100 : key === "website" ? 500 : 255;
    if (value.length > limit) throw new Error(`${key}内容过长`);
    result[key] = value || null;
  }
  if (!result.name) throw new Error("请填写客户全称");
  const days = input.paymentTermDays === "" || input.paymentTermDays == null ? 30 : Number(input.paymentTermDays);
  if (!Number.isInteger(days) || days < 0 || days > 3650) throw new Error("账期须为0至3650天的整数");
  return { ...result, nameCn: result.name, status: "active", cooperationStatus: "normal", paymentTermDays: days };
}
