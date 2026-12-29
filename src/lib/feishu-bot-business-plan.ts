import { execute, queryRows, type Row } from "./db";
import { replaceEntityBusinessOwners } from "./business-owner-service";
import type { OperationActor } from "./operation-actor";
import {
  cloudMappingSearchText,
  loadCloudMappingsWithNames,
  resolveBotBusinessOwner,
  type ResolvedBusinessOwner,
} from "./feishu-bot-business-owner";

export const BUSINESS_PLAN_ACTION_TYPE = "business_plan";

export type BusinessPlanModule = "cloud" | "power" | "project";
export type BusinessPlanOperation = "assign_owner" | "set_remark";
export type BusinessPlanEntityType = "cloud_mapping" | "cloud_row" | "power_snapshot" | "settlement_project";

export type BusinessPlanIntent = {
  module: BusinessPlanModule;
  operation: BusinessPlanOperation;
  ownerQuery?: string;
  ownerExceptions?: Array<{ matchText: string; ownerQuery: string }>;
  remark?: string;
  period?: string;
  countryCode?: string;
  customerQuery?: string;
  accountQuery?: string;
  projectQuery?: string;
  excludeQueries?: string[];
  message: string;
};

export type BusinessPlanAssignment = {
  entityType: BusinessPlanEntityType;
  entityId: string;
  label: string;
  detail?: string;
  owner?: ResolvedBusinessOwner;
  matchedBy?: "default" | "exception";
  matchText?: string | null;
};

export type BusinessPlan = {
  version: 1;
  actionType: typeof BUSINESS_PLAN_ACTION_TYPE;
  intent: BusinessPlanIntent;
  module: BusinessPlanModule;
  operation: BusinessPlanOperation;
  entityType: BusinessPlanEntityType;
  assignments: BusinessPlanAssignment[];
  counts: {
    total: number;
    exception: number;
    default: number;
    inheritedCloudRows?: number;
  };
  defaultOwner?: ResolvedBusinessOwner;
  exceptions?: Array<{
    matchText: string;
    owner: ResolvedBusinessOwner;
    entityIds: string[];
  }>;
  remark?: string;
};

export type BusinessPlanExecutionResult = {
  ok: true;
  module: BusinessPlanModule;
  operation: BusinessPlanOperation;
  entityType: BusinessPlanEntityType;
  updated: number;
  remark?: string;
  defaultOwner?: ResolvedBusinessOwner;
  exceptions?: Array<{ matchText: string; owner: ResolvedBusinessOwner }>;
};

const MAX_PLAN_ENTITIES = 300;

const ENTITY_TABLES: Record<BusinessPlanEntityType, { table: string; key: string; module: BusinessPlanModule }> = {
  cloud_mapping: { table: "merge_cloud_mappings", key: "id", module: "cloud" },
  cloud_row: { table: "merge_cloud_rows", key: "id", module: "cloud" },
  power_snapshot: { table: "merge_power_servicefeesnapshots", key: "snapshotNo", module: "power" },
  settlement_project: { table: "merge_po_settlement_projects", key: "id", module: "project" },
};

const MODULE_LABELS: Record<BusinessPlanModule, string> = {
  cloud: "华为云",
  power: "算力服务费",
  project: "集采项目",
};

const ENTITY_LABELS: Record<BusinessPlanEntityType, string> = {
  cloud_mapping: "华为云服务映射",
  cloud_row: "华为云对账记录",
  power_snapshot: "算力服务费对账单",
  settlement_project: "集采项目结算",
};

function text(value: unknown) {
  return String(value ?? "").trim();
}

function lower(value: unknown) {
  return text(value).toLocaleLowerCase("zh-CN");
}

function compactPeriod(value: unknown) {
  const digits = text(value).replace(/\D/g, "");
  return /^\d{6}$/.test(digits) ? digits : "";
}

function displayPeriod(value: unknown) {
  const compact = compactPeriod(value);
  return compact ? `${compact.slice(0, 4)}-${compact.slice(4, 6)}` : text(value).slice(0, 7);
}

function displayMonth(value: unknown) {
  return text(value).slice(0, 7);
}

function containsAny(haystack: string, values: string[]) {
  return values.some((value) => value && haystack.includes(lower(value)));
}

function matchesBaseFilters(haystack: string, intent: BusinessPlanIntent) {
  const normalized = lower(haystack);
  if (intent.customerQuery && !normalized.includes(lower(intent.customerQuery))) return false;
  if (intent.accountQuery && !normalized.includes(lower(intent.accountQuery))) return false;
  if (intent.projectQuery && !normalized.includes(lower(intent.projectQuery))) return false;
  if (containsAny(normalized, intent.excludeQueries ?? [])) return false;
  return true;
}

function validateIntent(intent: BusinessPlanIntent) {
  if (!["cloud", "power", "project"].includes(intent.module)) throw new Error("业务模块不正确");
  if (!["assign_owner", "set_remark"].includes(intent.operation)) throw new Error("操作类型不正确");
  if (intent.operation === "assign_owner" && !text(intent.ownerQuery)) {
    throw new Error("缺少要设置的负责人");
  }
  if (intent.operation === "set_remark" && !text(intent.remark)) {
    throw new Error("缺少要写入的备注内容");
  }
  if (intent.operation === "set_remark" && intent.module === "power") {
    throw new Error("算力服务费对账单没有统一的备注字段，目前支持华为云对账记录和集采项目备注。");
  }
  if (intent.module === "cloud" && text(intent.countryCode)) {
    throw new Error("华为云记录没有国家筛选字段，请改用客户、账号或账期条件。");
  }
  if (intent.module === "project" && compactPeriod(intent.period)) {
    throw new Error("集采项目没有账期筛选，请改用项目、客户或状态条件。");
  }
}

async function loadCloudRowsForPlan() {
  return queryRows<Row>(
    `SELECT id,period,customer,account,batchCode,supplierName,remark
       FROM merge_cloud_rows
      ORDER BY period DESC,id`,
  );
}

async function loadPowerSnapshotsForPlan() {
  return queryRows<Row>(
    `SELECT s.snapshotNo,
            s.countryCode,
            DATE_FORMAT(COALESCE(s.writeOffMonth,s.startMonth,s.endMonth),'%Y-%m-%d') AS month,
            COALESCE(
              (SELECT GROUP_CONCAT(DISTINCT COALESCE(NULLIF(c.shortName,''),NULLIF(c.nameCn,''),NULLIF(c.name,''),NULLIF(c.customerCode,''),NULLIF(i.customerId,'')) SEPARATOR ', ')
                 FROM merge_power_servicefeesnapshotitems i
                 LEFT JOIN merge_common_customers c ON c.customerId=i.customerId OR c.customerCode=i.customerId
                WHERE i.snapshotNo=s.snapshotNo),
              ''
            ) AS customerName
       FROM merge_power_servicefeesnapshots s
      ORDER BY month DESC,s.snapshotNo`,
  );
}

async function loadSettlementProjectsForPlan() {
  return queryRows<Row>(
    `SELECT p.id,p.projectNo,p.projectName,p.status,
            COALESCE(
              (SELECT COALESCE(NULLIF(c.shortName,''),NULLIF(c.nameCn,''),NULLIF(c.name,''),NULLIF(c.customerCode,''))
                 FROM merge_common_customers c
                WHERE c.customerId=p.customerId OR c.customerCode=p.customerId
                LIMIT 1),
              NULLIF(p.customerName,''),
              ''
            ) AS customerName
       FROM merge_po_settlement_projects p
      ORDER BY p.createdAt DESC,p.id`,
  );
}

function ownerAssignment(
  entityType: BusinessPlanEntityType,
  entityId: string,
  label: string,
  detail: string,
  defaultOwner: ResolvedBusinessOwner,
  resolvedExceptions: Array<{
    matchText: string;
    owner: ResolvedBusinessOwner;
    entityIds: string[];
  }>,
  haystack: string,
): BusinessPlanAssignment {
  const normalized = lower(haystack);
  const matched = resolvedExceptions.filter((exception) =>
    exception.matchText && normalized.includes(lower(exception.matchText)),
  );
  if (matched.length > 1) {
    throw new Error(`例外范围“${matched.map((item) => item.matchText).join("”“")}”存在重叠，请分别设置。`);
  }
  const exception = matched[0] ?? null;
  if (exception) exception.entityIds.push(entityId);
  return {
    entityType,
    entityId,
    label,
    detail,
    owner: exception?.owner ?? defaultOwner,
    matchedBy: exception ? "exception" : "default",
    matchText: exception?.matchText ?? null,
  };
}

async function resolveOwnerAssignments(intent: BusinessPlanIntent) {
  const defaultOwner = await resolveBotBusinessOwner(intent.ownerQuery ?? "");
  const exceptions: NonNullable<BusinessPlan["exceptions"]> = [];
  for (const exception of intent.ownerExceptions ?? []) {
    if (!text(exception.matchText) || !text(exception.ownerQuery)) continue;
    exceptions.push({
      matchText: text(exception.matchText),
      owner: await resolveBotBusinessOwner(exception.ownerQuery),
      entityIds: [],
    });
  }
  const period = compactPeriod(intent.period);
  const assignments: BusinessPlanAssignment[] = [];
  let entityType: BusinessPlanEntityType;
  let inheritedCloudRows: number | undefined;

  if (intent.module === "cloud") {
    if (period) {
      entityType = "cloud_row";
      const rows = await loadCloudRowsForPlan();
      for (const row of rows) {
        if (compactPeriod(row.period) !== period) continue;
        const haystack = [
          row.period,
          displayPeriod(row.period),
          row.customer,
          row.account,
          row.batchCode,
          row.supplierName,
        ].map(text).join(" ");
        if (!matchesBaseFilters(haystack, intent)) continue;
        assignments.push(ownerAssignment(
          "cloud_row",
          text(row.id),
          `${displayPeriod(row.period)} ${text(row.customer) || text(row.account)}`,
          [text(row.account), text(row.batchCode)].filter(Boolean).join(" · "),
          defaultOwner,
          exceptions,
          haystack,
        ));
      }
    } else {
      entityType = "cloud_mapping";
      const mappings = await loadCloudMappingsWithNames();
      for (const mapping of mappings) {
        const haystack = cloudMappingSearchText(mapping);
        if (!matchesBaseFilters(haystack, intent)) continue;
        assignments.push(ownerAssignment(
          "cloud_mapping",
          text(mapping.id),
          text(mapping.customerName) || text(mapping.id),
          text(mapping.accounts),
          defaultOwner,
          exceptions,
          haystack,
        ));
      }
      const [rowCount] = await queryRows<{ total: number }>("SELECT COUNT(*) AS total FROM merge_cloud_rows");
      inheritedCloudRows = Number(rowCount?.total ?? 0);
    }
  } else if (intent.module === "power") {
    entityType = "power_snapshot";
    const countryCode = text(intent.countryCode).toUpperCase();
    const rows = await loadPowerSnapshotsForPlan();
    for (const row of rows) {
      if (period && compactPeriod(displayMonth(row.month)) !== period) continue;
      if (countryCode && text(row.countryCode).toUpperCase() !== countryCode) continue;
      const haystack = [
        row.snapshotNo,
        row.countryCode,
        displayMonth(row.month),
        row.customerName,
      ].map(text).join(" ");
      if (!matchesBaseFilters(haystack, intent)) continue;
      assignments.push(ownerAssignment(
        "power_snapshot",
        text(row.snapshotNo),
        `${text(row.snapshotNo)} ${displayMonth(row.month)} ${text(row.countryCode)}`,
        text(row.customerName),
        defaultOwner,
        exceptions,
        haystack,
      ));
    }
  } else {
    entityType = "settlement_project";
    const rows = await loadSettlementProjectsForPlan();
    for (const row of rows) {
      const haystack = [
        row.id,
        row.projectNo,
        row.projectName,
        row.customerName,
        row.status,
      ].map(text).join(" ");
      if (!matchesBaseFilters(haystack, intent)) continue;
      assignments.push(ownerAssignment(
        "settlement_project",
        text(row.id),
        `${text(row.projectNo)} ${text(row.projectName)}`.trim(),
        text(row.customerName),
        defaultOwner,
        exceptions,
        haystack,
      ));
    }
  }

  if (!assignments.length) {
    throw new Error(`没有匹配到符合条件的${ENTITY_LABELS[entityType]}，未做修改。`);
  }
  if (assignments.length > MAX_PLAN_ENTITIES) {
    throw new Error(`匹配到 ${assignments.length} 条${ENTITY_LABELS[entityType]}，请补充账期、客户、国家或项目等筛选条件后重试。`);
  }
  for (const exception of exceptions) {
    if (!exception.entityIds.length) {
      throw new Error(`没有找到匹配“${exception.matchText}”的${ENTITY_LABELS[entityType]}，未做修改。`);
    }
  }
  const exceptionCount = assignments.filter((assignment) => assignment.matchedBy === "exception").length;
  return {
    entityType,
    assignments,
    exceptions,
    defaultOwner,
    counts: {
      total: assignments.length,
      exception: exceptionCount,
      default: assignments.length - exceptionCount,
      ...(inheritedCloudRows !== undefined ? { inheritedCloudRows } : {}),
    },
  };
}

async function resolveRemarkAssignments(intent: BusinessPlanIntent) {
  const remark = text(intent.remark);
  const period = compactPeriod(intent.period);
  const assignments: BusinessPlanAssignment[] = [];
  let entityType: BusinessPlanEntityType;

  if (intent.module === "cloud") {
    entityType = "cloud_row";
    const rows = await loadCloudRowsForPlan();
    for (const row of rows) {
      if (period && compactPeriod(row.period) !== period) continue;
      const haystack = [
        row.period,
        displayPeriod(row.period),
        row.customer,
        row.account,
        row.batchCode,
        row.supplierName,
        row.remark,
      ].map(text).join(" ");
      if (!matchesBaseFilters(haystack, intent)) continue;
      assignments.push({
        entityType: "cloud_row",
        entityId: text(row.id),
        label: `${displayPeriod(row.period)} ${text(row.customer) || text(row.account)}`,
        detail: [text(row.account), text(row.batchCode)].filter(Boolean).join(" · "),
      });
    }
  } else if (intent.module === "project") {
    entityType = "settlement_project";
    const rows = await loadSettlementProjectsForPlan();
    for (const row of rows) {
      const haystack = [
        row.id,
        row.projectNo,
        row.projectName,
        row.customerName,
        row.status,
      ].map(text).join(" ");
      if (!matchesBaseFilters(haystack, intent)) continue;
      assignments.push({
        entityType: "settlement_project",
        entityId: text(row.id),
        label: `${text(row.projectNo)} ${text(row.projectName)}`.trim(),
        detail: text(row.customerName),
      });
    }
  } else {
    throw new Error("算力服务费对账单没有统一的备注字段，目前支持华为云对账记录和集采项目备注。");
  }

  if (!assignments.length) {
    throw new Error(`没有匹配到符合条件的${ENTITY_LABELS[entityType]}，未做修改。`);
  }
  if (assignments.length > MAX_PLAN_ENTITIES) {
    throw new Error(`匹配到 ${assignments.length} 条${ENTITY_LABELS[entityType]}，请补充筛选条件后重试。`);
  }
  return {
    entityType,
    assignments,
    remark,
    counts: { total: assignments.length, exception: 0, default: assignments.length },
  };
}

export async function resolveBusinessPlan(intent: BusinessPlanIntent): Promise<BusinessPlan> {
  validateIntent(intent);
  const base: {
    version: 1;
    actionType: typeof BUSINESS_PLAN_ACTION_TYPE;
    intent: BusinessPlanIntent;
    module: BusinessPlanModule;
    operation: BusinessPlanOperation;
  } = {
    version: 1,
    actionType: BUSINESS_PLAN_ACTION_TYPE,
    intent,
    module: intent.module,
    operation: intent.operation,
  };
  if (intent.operation === "assign_owner") {
    const resolved = await resolveOwnerAssignments(intent);
    return {
      ...base,
      entityType: resolved.entityType,
      assignments: resolved.assignments,
      counts: resolved.counts,
      defaultOwner: resolved.defaultOwner,
      exceptions: resolved.exceptions,
    };
  }
  const resolved = await resolveRemarkAssignments(intent);
  return {
    ...base,
    entityType: resolved.entityType,
    assignments: resolved.assignments,
    counts: resolved.counts,
    remark: resolved.remark,
  };
}

function planFilterLines(plan: BusinessPlan) {
  const lines: string[] = [];
  if (plan.intent.period) lines.push(`账期：${displayPeriod(plan.intent.period)}`);
  if (plan.intent.countryCode) lines.push(`国家：${text(plan.intent.countryCode).toUpperCase()}`);
  if (plan.intent.customerQuery) lines.push(`客户：${plan.intent.customerQuery}`);
  if (plan.intent.accountQuery) lines.push(`账号：${plan.intent.accountQuery}`);
  if (plan.intent.projectQuery) lines.push(`项目：${plan.intent.projectQuery}`);
  if (plan.intent.excludeQueries?.length) lines.push(`排除：${plan.intent.excludeQueries.join("、")}`);
  return lines;
}

export function buildBusinessPlanConfirmationCard(plan: BusinessPlan, token: string) {
  const actionLabel = plan.operation === "assign_owner" ? "批量设置负责人" : "批量设置备注";
  const filterLines = planFilterLines(plan);
  const ownerLines = plan.operation === "assign_owner" && plan.defaultOwner
    ? [
      `**默认负责人**：${plan.defaultOwner.name}`,
      `**例外规则**：${plan.exceptions?.length
        ? plan.exceptions.map((exception) => `${exception.matchText} → ${exception.owner.name}（${exception.entityIds.length}条）`).join("；")
        : "无"}`,
    ]
    : [];
  const remarkLines = plan.operation === "set_remark"
    ? [`**备注内容**：${plan.remark}`]
    : [];
  const sampleLines = plan.assignments.slice(0, 12).map((assignment) => {
    const detail = assignment.detail ? `（${assignment.detail}）` : "";
    const suffix = plan.operation === "assign_owner" && assignment.owner
      ? ` → ${assignment.owner.name}${assignment.matchedBy === "exception" && assignment.matchText ? `（例外：${assignment.matchText}）` : ""}`
      : "";
    return `- ${assignment.label}${detail}${suffix}`;
  });
  if (plan.assignments.length > 12) sampleLines.push(`- …… 另有 ${plan.assignments.length - 12} 条`);
  const scopeSummary = plan.entityType === "cloud_mapping" && plan.counts.inheritedCloudRows !== undefined
    ? `将更新 ${plan.counts.total} 个华为云服务映射；当前 ${plan.counts.inheritedCloudRows} 条对账记录默认继承映射负责人。`
    : `将更新 ${plan.counts.total} 条${ENTITY_LABELS[plan.entityType]}。`;

  return {
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      template: "blue",
      title: { tag: "plain_text", content: plan.operation === "assign_owner" ? "负责人修改待确认" : "备注修改待确认" },
    },
    elements: [
      {
        tag: "div",
        text: {
          tag: "lark_md",
          content:
            `**操作**：${MODULE_LABELS[plan.module]} · ${actionLabel}\n` +
            `**范围**：${scopeSummary}\n` +
            (filterLines.length ? `**筛选条件**：${filterLines.join("；")}\n` : "") +
            [...ownerLines, ...remarkLines].join("\n") +
            `\n\n**明细预览**：\n${sampleLines.join("\n")}`,
        },
      },
      {
        tag: "action",
        actions: [
          {
            tag: "button",
            text: { tag: "plain_text", content: `确认修改（${plan.counts.total}条）` },
            type: "primary",
            value: { action: "confirm_business_plan", token },
          },
          {
            tag: "button",
            text: { tag: "plain_text", content: "取消" },
            type: "default",
            value: { action: "cancel_bot_action", token },
          },
        ],
      },
    ],
  };
}

export async function executeBusinessPlan(
  plan: BusinessPlan,
  actor: OperationActor,
): Promise<BusinessPlanExecutionResult> {
  const config = ENTITY_TABLES[plan.entityType];
  if (!config) throw new Error("待确认的业务修改计划无效");
  const ids = [...new Set(plan.assignments.map((assignment) => assignment.entityId).filter(Boolean))];
  if (!ids.length || ids.length !== plan.assignments.length) {
    throw new Error("待确认的业务修改计划数据不完整");
  }
  const existing = await queryRows<Row>(
    `SELECT ${config.key} AS id FROM ${config.table} WHERE ${config.key} IN (:ids)`,
    { ids },
  );
  if (existing.length !== ids.length) {
    throw new Error(`${ENTITY_LABELS[plan.entityType]}已发生变化，请重新发送指令生成最新预览`);
  }

  if (plan.operation === "assign_owner") {
    for (const assignment of plan.assignments) {
      if (!assignment.owner?.openId) throw new Error(`第 ${assignment.entityId} 条缺少负责人`);
      await replaceEntityBusinessOwners({
        moduleKey: plan.module,
        entityType: plan.entityType,
        entityId: assignment.entityId,
        owners: [{ openId: assignment.owner.openId }],
        reason: assignment.matchedBy === "exception" && assignment.matchText
          ? `飞书机器人批量设置负责人（例外：${assignment.matchText}）`
          : "飞书机器人批量设置负责人（默认）",
      }, actor);
    }
  } else {
    if (plan.entityType !== "cloud_row" && plan.entityType !== "settlement_project") {
      throw new Error("该模块不支持统一备注修改");
    }
    await execute(
      `UPDATE ${config.table}
          SET remark=:remark, updatedAt=CURRENT_TIMESTAMP
        WHERE ${config.key} IN (:ids)`,
      { remark: plan.remark ?? "", ids },
    );
  }
  return {
    ok: true,
    module: plan.module,
    operation: plan.operation,
    entityType: plan.entityType,
    updated: ids.length,
    ...(plan.remark !== undefined ? { remark: plan.remark } : {}),
    ...(plan.defaultOwner ? { defaultOwner: plan.defaultOwner } : {}),
    ...(plan.exceptions ? {
      exceptions: plan.exceptions.map((exception) => ({
        matchText: exception.matchText,
        owner: exception.owner,
      })),
    } : {}),
  };
}

export function formatBusinessPlanExecutionResult(
  result: BusinessPlanExecutionResult,
  baseUrl: string,
) {
  const target = ENTITY_LABELS[result.entityType];
  const path = result.module === "cloud"
    ? "/cloud/reconciliation"
    : result.module === "power"
      ? "/finance/service-fee-snapshots"
      : "/po/settlement-projects";
  const detail = result.operation === "assign_owner"
    ? `默认负责人：${result.defaultOwner?.name ?? "-"}${result.exceptions?.length
      ? `；例外：${result.exceptions.map((exception) => `${exception.matchText} → ${exception.owner.name}`).join("、")}`
      : ""}`
    : `备注：${result.remark ?? ""}`;
  return (
    `已完成：已更新 ${result.updated} 条${target}${result.operation === "assign_owner" ? "负责人" : "备注"}。\n` +
    `${detail}\n` +
    `查看：${baseUrl}${path}`
  );
}
