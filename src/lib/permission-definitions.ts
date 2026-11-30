const PERMISSION_ACTIONS = ["view", "create", "update", "delete", "export", "import", "confirm"] as const;
export type PermissionAction = (typeof PERMISSION_ACTIONS)[number];

type PermissionFlags = {
  canView: boolean;
  canCreate: boolean;
  canUpdate: boolean;
  canDelete: boolean;
  canExport: boolean;
  canImport: boolean;
  canConfirm: boolean;
};

export type PermissionState = {
  role: string;
  grants: Record<string, number>;
};

export type PermissionDefinition = {
  moduleKey: string;
  title: string;
  level: 1 | 2 | 3;
  parentKey?: string;
  kind: "domain" | "group" | "module";
  domainKey?: "power" | "po" | "cloud" | "common";
};

const ACTION_BITS: Record<PermissionAction, number> = {
  view: 1,
  create: 2,
  update: 4,
  delete: 8,
  export: 16,
  import: 32,
  confirm: 64,
};

const MODULE_DOMAIN: Record<string, PermissionDefinition["domainKey"]> = {
  documents: "common",
  "data-imports": "common",
  "system-users": "common",
  "system-module-features": "common",
  "notification-rules": "common",
  suppliers: "common",
  customers: "common",
  prospects: "common",
  "crm-opportunities": "common",
  "undertaking-units": "common",
  "customer-pos": "po",
  "customer-po-items": "po",
  quotations: "po",
  "quotation-items": "po",
  "settlement-projects": "po",
  "po-invoice-summary": "po",
  "history-quotations": "po",
  "product-masters": "po",
  "product-categories": "po",
  "customer-product-aliases": "po",
  "customer-contacts": "common",
  "customer-bank-accounts": "common",
  "supplier-contacts": "common",
  "supplier-bank-accounts": "common",
  "undertaking-unit-contacts": "common",
  "undertaking-unit-bank-accounts": "common",
  invoices: "common",
  "huawei-cloud": "cloud",
  "huawei-cloud-mappings": "cloud",
  "huawei-cloud-supplier-payments": "cloud",
  "demand-sync-mappings": "power",
};

const MODULE_GROUP: Record<string, string> = {
  invoices: "发票管理",
  countries: "基础信息",
  "delivery-locations": "基础信息",
  "delivery-contacts": "基础信息",
  datacenters: "基础信息",
  suppliers: "供应商管理",
  "instance-models": "基础信息",
  "undertaking-units": "承接单位",
  customers: "客户管理",
  "instance-contracts": "合同管理",
  requests: "客户需求",
  "request-items": "客户需求",
  "purchase-orders": "采购管理",
  "purchase-order-items": "采购管理",
  "purchase-order-sn-items": "采购管理",
  "purchase-order-plan-items": "采购管理",
  shipments: "物流管理",
  "billing-available": "财务管理",
  "billing-ledgers": "财务管理",
  "monthly-billing-writeoffs": "财务管理",
  "billing-adjustments": "合同管理",
  "billing-statements": "财务管理",
  "service-fees": "财务管理",
  "exchange-rates": "财务管理",
  "service-fee-snapshots": "财务管理",
  "service-fee-snapshot-items": "财务管理",
  "prepayment-available": "财务管理",
  "prepayment-contracts": "财务管理",
  "monthly-prepayment-writeoffs": "财务管理",
  "prepayment-writeoff-adjustments": "财务管理",
  "prepayment-contract-items": "财务管理",
  "write-off-items": "财务管理",
  "b6-type-configs": "财务管理",
  "capex-pricing": "财务管理",
  "balance-settlements": "财务管理",
  "balance-final-settlements": "财务管理",
  "non-instance-settlements": "财务管理",
  "internal-service-fee-available": "财务管理",
  "internal-service-fee-spares": "财务管理",
  "internal-service-fees": "财务管理",
  "internal-service-fee-adjustments": "财务管理",
  "internal-service-fee-snapshots": "财务管理",
  documents: "文档管理",
  "data-imports": "数据工具",
  "system-users": "账户管理",
  "system-module-features": "功能启用",
  "notification-rules": "消息通知",
  "customer-pos": "客户PO",
  "customer-po-items": "客户PO",
  quotations: "客户PO",
  "quotation-items": "客户PO",
  "settlement-projects": "客户PO",
  "po-invoice-summary": "发票汇总",
  "history-quotations": "客户PO",
  "product-masters": "产品管理",
  "product-categories": "产品管理",
  "customer-product-aliases": "客户PO",
  "customer-contacts": "客户管理",
  "customer-bank-accounts": "客户管理",
  "supplier-contacts": "供应商管理",
  "supplier-bank-accounts": "供应商管理",
  "undertaking-unit-contacts": "承接单位",
  "undertaking-unit-bank-accounts": "承接单位",
  "huawei-cloud": "华为云对账",
  "huawei-cloud-mappings": "华为云对账",
  "huawei-cloud-supplier-payments": "华为云对账",
  "demand-sync-mappings": "客户需求",
  // Append new modules to preserve the compact tokens in existing permission cookies.
  prospects: "潜在客户",
  "crm-opportunities": "潜在客户",
};

const DOMAIN_TITLES: Record<string, string> = {
  power: "算力系统",
  po: "集采系统",
  cloud: "华为云业务",
};

const MODULE_ROOT: Record<string, string> = {
  suppliers: "domain:business-partners",
  customers: "domain:business-partners",
  prospects: "domain:business-partners",
  "crm-opportunities": "domain:business-partners",
  "undertaking-units": "domain:business-partners",
  "customer-contacts": "domain:business-partners",
  "customer-bank-accounts": "domain:business-partners",
  "supplier-contacts": "domain:business-partners",
  "supplier-bank-accounts": "domain:business-partners",
  "undertaking-unit-contacts": "domain:business-partners",
  "undertaking-unit-bank-accounts": "domain:business-partners",
  "system-users": "domain:user-management",
  "system-module-features": "domain:user-management",
  "notification-rules": "domain:user-management",
  documents: "domain:public",
  "data-imports": "domain:public",
};

const ROOT_DEFINITIONS: PermissionDefinition[] = [
  { moduleKey: "domain:power", title: "算力系统", level: 1, kind: "domain", domainKey: "power" },
  { moduleKey: "domain:po", title: "集采系统", level: 1, kind: "domain", domainKey: "po" },
  { moduleKey: "domain:cloud", title: "华为云业务", level: 1, kind: "domain", domainKey: "cloud" },
  { moduleKey: "domain:business-partners", title: "业务伙伴", level: 1, kind: "domain", domainKey: "common" },
  { moduleKey: "domain:user-management", title: "用户管理", level: 1, kind: "domain", domainKey: "common" },
  { moduleKey: "domain:public", title: "公共功能", level: 1, kind: "domain", domainKey: "common" },
];

// Permission cookies use short stable tokens instead of repeating long domain and group keys.
// The full keys remain the canonical values used by route checks and the database.
const permissionKeySet = new Set<string>(ROOT_DEFINITIONS.map((definition) => definition.moduleKey));
for (const [moduleKey, groupTitle] of Object.entries(MODULE_GROUP)) {
  const domainKey = MODULE_DOMAIN[moduleKey] ?? "power";
  const rootKey = MODULE_ROOT[moduleKey] ?? `domain:${domainKey}`;
  permissionKeySet.add(`group:${rootKey}:${groupTitle}`);
  permissionKeySet.add(moduleKey);
}

const permissionKeyList = [...permissionKeySet];
const permissionKeyToToken = new Map(permissionKeyList.map((key, index) => [key, index.toString(36)]));
const permissionTokenToKey = new Map(permissionKeyList.map((key, index) => [index.toString(36), key]));

function encodeBase64Url(value: string) {
  const bytes = new TextEncoder().encode(value);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function decodeBase64Url(value: string) {
  const base64 = value.replaceAll("-", "+").replaceAll("_", "/").padEnd(Math.ceil(value.length / 4) * 4, "=");
  const binary = atob(base64);
  return new TextDecoder().decode(Uint8Array.from(binary, (character) => character.charCodeAt(0)));
}

export function permissionKeyToken(key: string) {
  return permissionKeyToToken.get(key) ?? `x${encodeBase64Url(key)}`;
}

export function permissionKeyFromToken(token: string) {
  const knownKey = permissionTokenToKey.get(token);
  if (knownKey) return knownKey;
  if (!token.startsWith("x")) return null;
  try {
    return decodeBase64Url(token.slice(1)) || null;
  } catch {
    return null;
  }
}

const PERMISSION_PAYLOAD_VERSION = "3";

// The signed permission payload doubles as a response header, so it is grouped per mask
// (`mask:token,token;mask:token`) to keep cookie headers well below proxy buffer limits.
export function encodePermissionPayload(state: PermissionState) {
  const groupsByMask = new Map<number, string[]>();
  for (const [key, mask] of Object.entries(state.grants)) {
    if (!Number.isInteger(mask) || mask < 0) continue;
    const token = permissionKeyToken(key);
    const bucket = groupsByMask.get(mask);
    if (bucket) bucket.push(token);
    else groupsByMask.set(mask, [token]);
  }
  const serialized = [...groupsByMask.entries()]
    .sort((left, right) => left[0] - right[0])
    .map(([mask, tokens]) => `${mask.toString(36)}:${tokens.sort().join(",")}`)
    .join(";");
  return `${PERMISSION_PAYLOAD_VERSION}|${state.role}|${serialized}`;
}

export function decodePermissionPayload(payload: string): PermissionState | null {
  if (payload.startsWith("{")) {
    try {
      const parsed = JSON.parse(payload) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
      const value = parsed as Record<string, unknown>;
      if (value.v === 2 && typeof value.r === "string" && Array.isArray(value.g)) {
        const grants: Record<string, number> = {};
        for (const item of value.g) {
          if (!Array.isArray(item) || typeof item[0] !== "string" || typeof item[1] !== "number") continue;
          const key = permissionKeyFromToken(item[0]);
          if (key) grants[key] = item[1];
        }
        return { role: value.r, grants };
      }
      if (typeof value.role !== "string" || !value.grants || typeof value.grants !== "object" || Array.isArray(value.grants)) return null;
      return { role: value.role, grants: Object.fromEntries(Object.entries(value.grants).filter(([, mask]) => typeof mask === "number")) };
    } catch {
      return null;
    }
  }

  const parts = payload.split("|");
  if (parts.length !== 3) return null;
  const [version, role, serialized] = parts;
  if (version !== PERMISSION_PAYLOAD_VERSION || !role) return null;
  const grants: Record<string, number> = {};
  for (const group of serialized.split(";")) {
    if (!group) continue;
    const [maskText, tokensText] = group.split(":");
    const mask = Number.parseInt(maskText ?? "", 36);
    if (!Number.isInteger(mask) || mask < 0 || !tokensText) continue;
    for (const token of tokensText.split(",")) {
      const key = permissionKeyFromToken(token);
      if (key) grants[key] = mask;
    }
  }
  return { role, grants };
}

const PERMISSION_GROUP_ORDER: Record<string, string[]> = {
  "domain:power": ["客户需求", "采购管理", "合同管理", "物流管理", "财务管理", "基础信息", "数据工具", "隐藏"],
  "domain:po": ["客户PO", "项目结算", "财务管理", "产品管理", "采购管理", "隐藏"],
  "domain:cloud": ["华为云对账", "隐藏"],
  "domain:business-partners": ["供应商管理", "客户管理", "潜在客户", "承接单位", "隐藏"],
  "domain:user-management": ["消息通知", "功能启用", "账户管理", "隐藏"],
  "domain:public": ["发票管理", "文档管理", "数据工具", "隐藏"],
};

const PERMISSION_MODULE_ORDER: Record<string, string[]> = {
  "domain:power:客户需求": ["requests", "request-items", "demand-sync-mappings"],
  "domain:power:采购管理": ["purchase-orders", "purchase-order-items", "purchase-order-sn-items", "purchase-order-plan-items"],
  "domain:power:合同管理": ["instance-contracts", "billing-adjustments"],
  "domain:power:物流管理": ["shipments"],
  "domain:power:财务管理": [
    "b6-type-configs", "capex-pricing", "balance-settlements", "non-instance-settlements", "balance-final-settlements",
    "billing-available", "billing-ledgers", "monthly-billing-writeoffs", "billing-statements",
    "prepayment-available", "prepayment-contracts", "monthly-prepayment-writeoffs", "prepayment-writeoff-adjustments",
    "prepayment-contract-items", "write-off-items", "exchange-rates", "service-fees", "service-fee-snapshots", "service-fee-snapshot-items",
    "internal-service-fee-available", "internal-service-fee-spares", "internal-service-fees", "internal-service-fee-adjustments", "internal-service-fee-snapshots",
  ],
  "domain:power:基础信息": ["countries", "delivery-locations", "delivery-contacts", "datacenters", "instance-models"],
  "domain:power:数据工具": ["data-imports"],
  "domain:po:客户PO": ["customer-pos", "quotations", "history-quotations"],
  "domain:po:项目结算": ["settlement-projects"],
  "domain:po:财务管理": ["po-invoice-summary"],
  "domain:po:产品管理": ["product-categories", "product-masters"],
  "domain:po:采购管理": ["customer-product-aliases"],
  "domain:cloud:华为云对账": ["huawei-cloud", "huawei-cloud-mappings", "huawei-cloud-supplier-payments"],
  "domain:business-partners:供应商管理": ["suppliers", "supplier-contacts", "supplier-bank-accounts"],
  "domain:business-partners:客户管理": ["customers", "customer-contacts", "customer-bank-accounts"],
  "domain:business-partners:潜在客户": ["prospects", "crm-opportunities"],
  "domain:business-partners:承接单位": ["undertaking-units", "undertaking-unit-contacts", "undertaking-unit-bank-accounts"],
  "domain:user-management:功能启用": ["system-module-features"],
  "domain:user-management:账户管理": ["system-users"],
  "domain:user-management:消息通知": ["notification-rules"],
  "domain:public:发票管理": ["invoices"],
  "domain:public:文档管理": ["documents"],
  "domain:public:数据工具": ["data-imports"],
};

const ADMIN_ONLY_MODULES = new Set(["system-users", "system-module-features"]);

/**
 * 路由 → 模块/动作的映射规则。
 * action 可选：填了就覆盖按路径/方法推导出来的动作（用于"按钮属于 A 模块、接口挂在 B 前缀"的场景）。
 */
type RoutePermissionRule = { prefix: string; moduleKey: string; action?: PermissionAction };

const API_ROUTE_RULES: RoutePermissionRule[] = [
  { prefix: "/api/prospects/opportunities", moduleKey: "crm-opportunities" },
  { prefix: "/api/prospects", moduleKey: "prospects" },
  { prefix: "/api/system/users", moduleKey: "system-users" },
  { prefix: "/api/system/module-features", moduleKey: "system-module-features" },
  { prefix: "/api/notifications", moduleKey: "notification-rules" },
  { prefix: "/api/documents", moduleKey: "documents" },
  { prefix: "/api/invoices", moduleKey: "invoices" },
  { prefix: "/api/import-center", moduleKey: "data-imports" },
  { prefix: "/api/cloud/mappings", moduleKey: "huawei-cloud-mappings" },
  { prefix: "/api/cloud/supplier-payments", moduleKey: "huawei-cloud-supplier-payments" },
  { prefix: "/api/po/customer-pos", moduleKey: "customer-pos" },
  { prefix: "/api/po/history-quotations", moduleKey: "history-quotations" },
  { prefix: "/api/po/product-lookup", moduleKey: "product-masters" },
  { prefix: "/api/po/quotations", moduleKey: "quotations" },
  { prefix: "/api/po/settlement-projects", moduleKey: "settlement-projects" },
  { prefix: "/api/po/invoices", moduleKey: "po-invoice-summary" },
  // 成本款付款申请：按入口对应来源模块鉴权（华为云供应商付款 / 集采发票汇总 / 算力采购订单）
  { prefix: "/api/payments/cost-approval/huawei", moduleKey: "huawei-cloud-supplier-payments" },
  { prefix: "/api/payments/cost-approval/other", moduleKey: "po-invoice-summary" },
  { prefix: "/api/payments/cost-approval/compute", moduleKey: "purchase-orders" },
  { prefix: "/api/cloud", moduleKey: "huawei-cloud" },
  { prefix: "/api/requests/product-lines", moduleKey: "request-items" },
  { prefix: "/api/purchase/product-lines", moduleKey: "purchase-order-items" },
  // 「确认需求单」：按钮在需求单列表上，接口挂在 /api/procurement 前缀下，
  // 这里明确按"需求单-确认"鉴权，否则用户把需求单权限开满也点不动（历史上就是这个 bug）。
  { prefix: "/api/procurement/from-request", moduleKey: "requests", action: "confirm" },
  // 物流列表上的刷新/同步物流动作，应按物流模块鉴权，而不是采购订单。
  { prefix: "/api/procurement/shipments", moduleKey: "shipments" },
  { prefix: "/api/procurement", moduleKey: "purchase-orders" },
  { prefix: "/api/integrations/material-sync", moduleKey: "instance-models" },
  { prefix: "/api/integrations/frappe-demand-sync", moduleKey: "demand-sync-mappings" },
  { prefix: "/api/requests", moduleKey: "requests" },
  { prefix: "/api/purchase", moduleKey: "purchase-orders" },
  { prefix: "/api/orders", moduleKey: "requests" },
  { prefix: "/api/order-details", moduleKey: "requests" },
  { prefix: "/api/billing-statements", moduleKey: "billing-statements" },
  { prefix: "/api/billing/adjustments", moduleKey: "billing-adjustments" },
  { prefix: "/api/billing/monthly-writeoffs", moduleKey: "monthly-billing-writeoffs" },
  { prefix: "/api/billing/confirm", moduleKey: "billing-available" },
  { prefix: "/api/billing/available", moduleKey: "billing-available" },
  { prefix: "/api/billing", moduleKey: "billing-ledgers" },
  { prefix: "/api/capex-pricing/b6-types", moduleKey: "b6-type-configs" },
  { prefix: "/api/capex-pricing", moduleKey: "capex-pricing" },
  { prefix: "/api/balance-settlements/finals", moduleKey: "balance-final-settlements" },
  { prefix: "/api/balance-settlements", moduleKey: "balance-settlements" },
  { prefix: "/api/internal-service-fees/adjustments/jc/rollback", moduleKey: "internal-service-fee-adjustments", action: "confirm" },
  { prefix: "/api/internal-service-fees/adjustments/jc/preview", moduleKey: "internal-service-fee-adjustments", action: "view" },
  { prefix: "/api/internal-service-fees/adjustments", moduleKey: "internal-service-fee-adjustments" },
  { prefix: "/api/internal-service-fees/spares", moduleKey: "internal-service-fee-spares" },
  { prefix: "/api/internal-service-fees/available", moduleKey: "internal-service-fee-available" },
  { prefix: "/api/internal-service-fees/snapshots", moduleKey: "internal-service-fee-snapshots" },
  { prefix: "/api/internal-service-fees", moduleKey: "internal-service-fees" },
  { prefix: "/api/prepayment-adjustments", moduleKey: "prepayment-writeoff-adjustments" },
  { prefix: "/api/prepayments/monthly-writeoffs", moduleKey: "monthly-prepayment-writeoffs" },
  { prefix: "/api/prepayments/available", moduleKey: "prepayment-available" },
  { prefix: "/api/prepayments", moduleKey: "prepayment-contracts" },
  { prefix: "/api/service-fees/snapshots", moduleKey: "service-fee-snapshots" },
  { prefix: "/api/service-fees", moduleKey: "service-fees" },
];

const PAGE_ROUTE_RULES: RoutePermissionRule[] = [
  { prefix: "/prospects/opportunities", moduleKey: "crm-opportunities" },
  { prefix: "/prospects", moduleKey: "prospects" },
  { prefix: "/system/users", moduleKey: "system-users" },
  { prefix: "/system/notifications", moduleKey: "notification-rules" },
  { prefix: "/system/module-features", moduleKey: "system-module-features" },
  { prefix: "/documents", moduleKey: "documents" },
  { prefix: "/invoices", moduleKey: "invoices" },
  { prefix: "/data-imports", moduleKey: "data-imports" },
  { prefix: "/customer-pos/items", moduleKey: "customer-po-items" },
  { prefix: "/customer-pos", moduleKey: "customer-pos" },
  { prefix: "/customer-product-aliases", moduleKey: "customer-product-aliases" },
  { prefix: "/quotation/items", moduleKey: "quotation-items" },
  { prefix: "/quotation/list", moduleKey: "quotations" },
  { prefix: "/history-quotations", moduleKey: "history-quotations" },
  { prefix: "/po/settlement-projects", moduleKey: "settlement-projects" },
  { prefix: "/po/invoices", moduleKey: "po-invoice-summary" },
  { prefix: "/product-catalog", moduleKey: "product-masters" },
  { prefix: "/product-categories", moduleKey: "product-categories" },
  { prefix: "/cloud", moduleKey: "huawei-cloud" },
  { prefix: "/requests/items", moduleKey: "request-items" },
  { prefix: "/requests/sync-mappings", moduleKey: "demand-sync-mappings" },
  { prefix: "/requests/orders", moduleKey: "requests" },
  { prefix: "/requests", moduleKey: "requests" },
  { prefix: "/purchase/items", moduleKey: "purchase-order-items" },
  { prefix: "/purchase/order-sn-items", moduleKey: "purchase-order-sn-items" },
  { prefix: "/purchase/order-plan-items", moduleKey: "purchase-order-plan-items" },
  { prefix: "/purchase/orders", moduleKey: "purchase-orders" },
  { prefix: "/purchase", moduleKey: "purchase-orders" },
  { prefix: "/shipments", moduleKey: "shipments" },
  { prefix: "/contracts/instance-contracts", moduleKey: "instance-contracts" },
  { prefix: "/suppliers", moduleKey: "suppliers" },
  { prefix: "/customers", moduleKey: "customers" },
  { prefix: "/undertaking-units", moduleKey: "undertaking-units" },
  { prefix: "/master-data/countries", moduleKey: "countries" },
  { prefix: "/master-data/delivery-locations", moduleKey: "delivery-locations" },
  { prefix: "/master-data/delivery-contacts", moduleKey: "delivery-contacts" },
  { prefix: "/master-data/datacenters", moduleKey: "datacenters" },
  { prefix: "/master-data/instance-models", moduleKey: "instance-models" },
  { prefix: "/finance/b6-type-configs", moduleKey: "b6-type-configs" },
  { prefix: "/finance/capex-pricing", moduleKey: "capex-pricing" },
  { prefix: "/finance/balance-final-settlements", moduleKey: "balance-final-settlements" },
  { prefix: "/finance/balance-settlements", moduleKey: "balance-settlements" },
  { prefix: "/finance/non-instance-settlements", moduleKey: "non-instance-settlements" },
  { prefix: "/finance/internal-service-fee-spares", moduleKey: "internal-service-fee-spares" },
  { prefix: "/finance/internal-service-fee-available", moduleKey: "internal-service-fee-available" },
  { prefix: "/finance/internal-service-fees", moduleKey: "internal-service-fees" },
  { prefix: "/finance/internal-service-fee-adjustments", moduleKey: "internal-service-fee-adjustments" },
  { prefix: "/finance/internal-service-fee-snapshots", moduleKey: "internal-service-fee-snapshots" },
  { prefix: "/finance/prepayment-contract-items", moduleKey: "prepayment-contract-items" },
  { prefix: "/finance/write-off-items", moduleKey: "write-off-items" },
  { prefix: "/finance/billing-adjustments", moduleKey: "billing-adjustments" },
  { prefix: "/finance/billing-available", moduleKey: "billing-available" },
  { prefix: "/finance/monthly-billing-writeoffs", moduleKey: "monthly-billing-writeoffs" },
  { prefix: "/finance/billing-ledgers", moduleKey: "billing-ledgers" },
  { prefix: "/finance/billing-statements", moduleKey: "billing-statements" },
  { prefix: "/finance/prepayment-writeoff-adjustments", moduleKey: "prepayment-writeoff-adjustments" },
  { prefix: "/finance/prepayment-available", moduleKey: "prepayment-available" },
  { prefix: "/finance/monthly-prepayment-writeoffs", moduleKey: "monthly-prepayment-writeoffs" },
  { prefix: "/finance/prepayment-contracts", moduleKey: "prepayment-contracts" },
  { prefix: "/finance/service-fee-snapshots", moduleKey: "service-fee-snapshots" },
  { prefix: "/finance/service-fees", moduleKey: "service-fees" },
  { prefix: "/finance/exchange-rates", moduleKey: "exchange-rates" },
];

function routeMatches(pathname: string, prefix: string) {
  return pathname === prefix || pathname.startsWith(`${prefix}/`);
}

function getMethodAction(pathname: string, method: string): PermissionAction {
  if (pathname.includes("/confirm")) return "confirm";
  if (pathname.includes("/export")) return "export";
  if (pathname.includes("/import")) return "import";
  if (pathname.startsWith("/api/import-center/") && pathname.includes("/preview")) return "import";
  if (method === "GET" || method === "HEAD") return "view";
  if (method === "POST") return "create";
  if (method === "PUT" || method === "PATCH") return "update";
  if (method === "DELETE") return "delete";
  return "view";
}

export function getRoutePermission(pathname: string, method = "GET") {
  const normalizedPath = pathname.length > 1 ? pathname.replace(/\/$/, "") : pathname;
  if (method === "POST" && /^\/api\/internal-service-fees\/adjustments\/[^/]+\/rollback$/.test(normalizedPath)) {
    return {moduleKey:"internal-service-fee-adjustments",action:"confirm" as PermissionAction};
  }
  if (["/prospects/new", "/api/prospects/new"].includes(normalizedPath) && ["GET", "HEAD"].includes(method)) {
    return { moduleKey: "prospects", action: "create" as PermissionAction };
  }
  if (normalizedPath.startsWith("/api/prospects/") && method === "POST") {
    return { moduleKey: "prospects", action: (normalizedPath.endsWith("/convert") ? "confirm" : "update") as PermissionAction };
  }
  if (normalizedPath.startsWith("/api/entities/")) {
    const entityKey = normalizedPath.slice("/api/entities/".length).split("/", 1)[0];
    return { moduleKey: entityKey, action: getMethodAction(normalizedPath, method) };
  }
  const rules = normalizedPath.startsWith("/api/") ? API_ROUTE_RULES : PAGE_ROUTE_RULES;
  const matched = rules.find((rule) => routeMatches(normalizedPath, rule.prefix));
  return matched ? { moduleKey: matched.moduleKey, action: matched.action ?? getMethodAction(normalizedPath, method) } : null;
}

export function permissionMask(flags: Partial<PermissionFlags>) {
  return PERMISSION_ACTIONS.reduce((mask, action) => {
    const key = `can${action[0].toUpperCase()}${action.slice(1)}` as keyof PermissionFlags;
    return flags[key] === true ? mask | ACTION_BITS[action] : mask;
  }, 0);
}

export function getPermissionParentKeys(moduleKey: string) {
  const domainKey = MODULE_DOMAIN[moduleKey] ?? "power";
  const groupTitle = MODULE_GROUP[moduleKey];
  const rootKey = MODULE_ROOT[moduleKey] ?? `domain:${domainKey}`;
  return [
    ...(groupTitle ? [`group:${rootKey}:${groupTitle}`] : []),
    rootKey,
  ];
}

export function getPermissionDomainKey(moduleKey: string): PermissionDefinition["domainKey"] {
  return MODULE_DOMAIN[moduleKey] ?? "power";
}

export function hasPermission(state: PermissionState | null | undefined, moduleKey: string, action: PermissionAction) {
  if (!state || state.role === "admin") return true;
  if (ADMIN_ONLY_MODULES.has(moduleKey)) return false;
  const requiredBit = ACTION_BITS[action];
  return [moduleKey, ...getPermissionParentKeys(moduleKey)].some((key) => (state.grants[key] ?? 0) & requiredBit);
}

export function getPermissionDefinitions(entityDefinitions: Array<{ key: string; title: string; navGroup: string; adminOnly?: boolean }>) {
  const definitions: PermissionDefinition[] = [...ROOT_DEFINITIONS];
  const grouped = new Map<string, Array<{ entity: (typeof entityDefinitions)[number]; groupTitle: string; rootKey: string; domainKey: PermissionDefinition["domainKey"]; index: number }>>();
  for (const [index, entity] of entityDefinitions.entries()) {
    const domainKey = MODULE_DOMAIN[entity.key] ?? "power";
    const groupTitle = MODULE_GROUP[entity.key] ?? entity.navGroup;
    const rootKey = MODULE_ROOT[entity.key] ?? `domain:${domainKey}`;
    const groupKey = `group:${rootKey}:${groupTitle}`;
    const items = grouped.get(groupKey) ?? [];
    items.push({ entity, groupTitle, rootKey, domainKey, index });
    grouped.set(groupKey, items);
  }

  const rootOrder = new Map(ROOT_DEFINITIONS.map((definition, index) => [definition.moduleKey, index]));
  const sortedGroups = [...grouped.entries()].sort(([leftKey, leftItems], [rightKey, rightItems]) => {
    const leftRest = leftKey.slice("group:".length);
    const rightRest = rightKey.slice("group:".length);
    const leftRootEnd = leftRest.indexOf(":", "domain:".length);
    const rightRootEnd = rightRest.indexOf(":", "domain:".length);
    const leftRootKey = leftRootEnd >= 0 ? leftRest.slice(0, leftRootEnd) : leftRest;
    const rightRootKey = rightRootEnd >= 0 ? rightRest.slice(0, rightRootEnd) : rightRest;
    const leftTitle = leftRootEnd >= 0 ? leftRest.slice(leftRootEnd + 1) : "";
    const rightTitle = rightRootEnd >= 0 ? rightRest.slice(rightRootEnd + 1) : "";
    const leftRootIndex = rootOrder.get(leftRootKey) ?? ROOT_DEFINITIONS.length;
    const rightRootIndex = rootOrder.get(rightRootKey) ?? ROOT_DEFINITIONS.length;
    if (leftRootIndex !== rightRootIndex) return leftRootIndex - rightRootIndex;
    const leftGroupOrder = PERMISSION_GROUP_ORDER[leftRootKey] ?? [];
    const rightGroupOrder = PERMISSION_GROUP_ORDER[rightRootKey] ?? [];
    const leftIndex = leftGroupOrder.indexOf(leftTitle);
    const rightIndex = rightGroupOrder.indexOf(rightTitle);
    if (leftIndex !== rightIndex) return (leftIndex < 0 ? leftGroupOrder.length : leftIndex) - (rightIndex < 0 ? rightGroupOrder.length : rightIndex);
    return leftItems[0].index - rightItems[0].index;
  });

  for (const [groupKey, items] of sortedGroups) {
    const first = items[0];
    definitions.push({
      moduleKey: groupKey,
      title: first.groupTitle,
      level: 2,
      kind: "group",
      parentKey: first.rootKey,
      domainKey: first.domainKey,
    });
    const preferredOrder = PERMISSION_MODULE_ORDER[`${first.rootKey}:${first.groupTitle}`] ?? [];
    items.sort((left, right) => {
      const leftIndex = preferredOrder.indexOf(left.entity.key);
      const rightIndex = preferredOrder.indexOf(right.entity.key);
      if (leftIndex !== rightIndex) return (leftIndex < 0 ? preferredOrder.length : leftIndex) - (rightIndex < 0 ? preferredOrder.length : rightIndex);
      return left.index - right.index;
    });
    definitions.push(...items.map(({ entity, domainKey }) => ({
      moduleKey: entity.key,
      title: entity.title,
      level: 3 as const,
      kind: "module" as const,
      parentKey: groupKey,
      domainKey,
    })));
  }
  return definitions;
}
