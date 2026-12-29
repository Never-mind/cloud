export type BusinessOwnerModule = "cloud" | "power" | "project";
export type BusinessOwnerEntityType =
  | "cloud_row"
  | "cloud_mapping"
  | "power_snapshot"
  | "power_contract"
  | "settlement_project";
export type BusinessOwnerScopeType = "account" | "customer" | "country" | "module";
export type BusinessOwnerAssignmentSource = "manual" | "lead_inheritance" | `${BusinessOwnerScopeType}_default`;

export type BusinessOwnerRule = {
  moduleKey: BusinessOwnerModule;
  scopeType: BusinessOwnerScopeType;
  scopeId: string;
  ownerOpenId: string;
  ownerName: string;
};

export type BusinessOwnerContext = {
  accountId?: string;
  customerId?: string;
  countryCode?: string;
  leadOwnerName?: string;
};

const SCOPE_PRIORITY: Record<BusinessOwnerScopeType, number> = {
  account: 0,
  customer: 1,
  country: 2,
  module: 3,
};

export function normalizeBusinessOwnerScope(value: unknown) {
  return String(value ?? "").trim();
}

export function businessOwnerEntityTypeAllowed(moduleKey: BusinessOwnerModule, entityType: BusinessOwnerEntityType) {
  return moduleKey === "cloud"
    ? entityType === "cloud_row" || entityType === "cloud_mapping"
    : moduleKey === "power"
      ? entityType === "power_snapshot" || entityType === "power_contract"
      : entityType === "settlement_project";
}

function contextValue(scopeType: BusinessOwnerScopeType, context: BusinessOwnerContext) {
  if (scopeType === "account") return normalizeBusinessOwnerScope(context.accountId);
  if (scopeType === "customer") return normalizeBusinessOwnerScope(context.customerId);
  if (scopeType === "country") return normalizeBusinessOwnerScope(context.countryCode).toUpperCase();
  return "*";
}

export function selectBusinessOwnerRule(rules: BusinessOwnerRule[], moduleKey: BusinessOwnerModule, context: BusinessOwnerContext) {
  const candidates = rules
    .filter((rule) => rule.moduleKey === moduleKey && contextValue(rule.scopeType, context) === normalizeBusinessOwnerScope(rule.scopeId || (rule.scopeType === "module" ? "*" : "")))
    .sort((left, right) => SCOPE_PRIORITY[left.scopeType] - SCOPE_PRIORITY[right.scopeType]);
  const rule = candidates[0];
  return rule ? { ownerOpenId: rule.ownerOpenId, ownerName: rule.ownerName, scopeType: rule.scopeType } : null;
}

export function uniqueBusinessOwners<T extends { ownerOpenId: string }>(owners: T[]) {
  const seen = new Set<string>();
  return owners.filter((owner) => {
    const key = owner.ownerOpenId.trim();
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function businessOwnerDisplayNames(owners: Array<{ ownerName?: string | null }>) {
  return [...new Set(owners.map((owner) => String(owner.ownerName ?? "").trim()).filter(Boolean))];
}

function splitEnvList(value: string | undefined, fallback: string[]) {
  const items = String(value ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  const seen = new Set<string>();
  return (items.length ? items : fallback).filter((item) => {
    const key = item.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

export function preferredBusinessOwnerDepartments() {
  return {
    names: splitEnvList(process.env.BUSINESS_OWNER_PREFERRED_DEPARTMENTS, ["Cloud"]),
    ids: splitEnvList(process.env.BUSINESS_OWNER_PREFERRED_DEPARTMENT_IDS, []),
  };
}
