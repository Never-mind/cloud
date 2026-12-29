import { queryRows, type Row } from "./db";
import { replaceEntityBusinessOwners } from "./business-owner-service";
import type { OperationActor } from "./operation-actor";

export const CLOUD_OWNER_BULK_ACTION_TYPE = "cloud_owner_bulk_assignments";

export type CloudOwnerBulkException = {
  matchText: string;
  ownerQuery: string;
};

export type CloudOwnerBulkIntent = {
  defaultOwnerQuery: string;
  exceptions: CloudOwnerBulkException[];
  message: string;
};

export type ResolvedBusinessOwner = {
  openId: string;
  name: string;
};

export type CloudOwnerBulkAssignment = {
  mappingId: string;
  customerName: string;
  accounts: string;
  owner: ResolvedBusinessOwner;
  matchedBy: "default" | "exception";
  matchText: string | null;
};

export type CloudOwnerBulkPlan = {
  version: 1;
  actionType: typeof CLOUD_OWNER_BULK_ACTION_TYPE;
  intent: CloudOwnerBulkIntent;
  defaultOwner: ResolvedBusinessOwner;
  exceptions: Array<{
    matchText: string;
    owner: ResolvedBusinessOwner;
    mappingIds: string[];
  }>;
  assignments: CloudOwnerBulkAssignment[];
  counts: {
    mappings: number;
    exceptionMappings: number;
    defaultMappings: number;
    totalCloudRows: number;
  };
};

export type CloudOwnerBulkExecutionResult = {
  ok: true;
  updatedMappings: number;
  totalCloudRows: number;
  defaultOwner: ResolvedBusinessOwner;
  exceptions: Array<{ matchText: string; owner: ResolvedBusinessOwner; mappingIds: string[] }>;
};

function text(value: unknown) {
  return String(value ?? "").trim();
}

function normalized(value: unknown) {
  return text(value).toLocaleLowerCase("zh-CN").replace(/\s+/g, "");
}

function cleanToken(value: unknown) {
  return text(value).replace(/^["'“”‘’「」]+|["'“”‘’「」]+$/gu, "").trim();
}

function cleanMatchText(value: unknown) {
  return cleanToken(value).replace(/^(?:客户|账号|供应商|承接单位)[：:\s]*/u, "").trim();
}

export function parseCloudOwnerBulkCommand(content: string): CloudOwnerBulkIntent | null {
  const original = text(content);
  const message = original.normalize("NFKC").replace(/[。.!！?？]+$/u, "").trim();
  if (!message || !/华为\s*云/u.test(message) || !/负责人/u.test(message)) return null;

  const exceptions: CloudOwnerBulkException[] = [];
  let tail = message;
  const excluded = message.match(/除(?:了)?\s*(.+?)\s*(?:之外|外)/u);
  if (excluded) {
    const segments = excluded[1]
      .split(/[，,、；;]/u)
      .map((segment) => segment.trim())
      .filter(Boolean);
    for (const segment of segments) {
      const matched = segment.match(/^(.+?)\s*(?:选用?|换成|设为|改成|改为|填为?|填入|用)\s*([^\s，,。；;]+)$/u);
      if (!matched) return null;
      const matchText = cleanMatchText(matched[1]);
      const ownerQuery = cleanToken(matched[2]);
      if (!matchText || !ownerQuery) return null;
      exceptions.push({ matchText, ownerQuery });
    }
    if (!exceptions.length) return null;
    const index = message.indexOf(excluded[0]);
    tail = message.slice(index + excluded[0].length);
  }

  const defaultPatterns = [
    /(?:其他|其余|剩下|剩余|所有其他).*?(?:都|全部|统一|一律)?\s*(?:填入|设为|改成|改为|填到|填为|换成|统一成|用)\s*([^\s，,。；;]+)\s*$/u,
    /负责人.*?(?:都|全部|统一|一律)?\s*(?:填入|设为|改成|改为|填到|填为|换成|统一成|用)\s*([^\s，,。；;]+)\s*$/u,
  ];
  let defaultOwnerQuery = "";
  for (const pattern of defaultPatterns) {
    const matched = (tail || message).match(pattern);
    if (!matched) continue;
    defaultOwnerQuery = cleanToken(matched[1]);
    if (defaultOwnerQuery) break;
  }
  if (!defaultOwnerQuery) return null;
  return {
    defaultOwnerQuery,
    exceptions,
    message: original,
  };
}

export async function resolveBotBusinessOwner(queryValue: string): Promise<ResolvedBusinessOwner> {
  const query = text(queryValue);
  if (!query) throw new Error("负责人姓名不能为空");
  const rows = await queryRows<Row>(
    `SELECT openId,name,enName,email
       FROM merge_common_feishu_employees
      WHERE active=1 AND isResigned=0
        AND (openId=:exact OR name LIKE :like OR COALESCE(enName,'') LIKE :like OR COALESCE(email,'') LIKE :like)
      ORDER BY (LOWER(name)=LOWER(:exact) OR LOWER(COALESCE(enName,''))=LOWER(:exact)
                OR LOWER(COALESCE(email,''))=LOWER(:exact) OR openId=:exact) DESC,name
      LIMIT 20`,
    { exact: query, like: `%${query}%` },
  );
  const exact = rows.filter((row) =>
    [row.openId, row.name, row.enName, row.email].some((value) => normalized(value) === normalized(query)),
  );
  const candidates = exact.length ? exact : rows;
  if (!candidates.length) {
    throw new Error(`未找到负责人“${query}”。请确认飞书姓名，或先同步飞书人员目录后再试。`);
  }
  if (candidates.length > 1) {
    const names = [...new Set(candidates.map((row) => text(row.name) || text(row.openId)))].slice(0, 8);
    throw new Error(`负责人“${query}”匹配到多人：${names.join("、")}，请写完整姓名。`);
  }
  return {
    openId: text(candidates[0].openId),
    name: text(candidates[0].name) || text(candidates[0].openId),
  };
}

export async function loadCloudMappingsWithNames() {
  return queryRows<Row>(
    `SELECT m.id,
            COALESCE(
              (SELECT COALESCE(NULLIF(c.shortName,''),NULLIF(c.nameCn,''),NULLIF(c.name,''),NULLIF(c.customerCode,''))
                 FROM merge_common_customers c
                WHERE c.customerId=m.customerId OR c.customerCode=m.customerId
                LIMIT 1),
              NULLIF(m.customerName,''),
              NULLIF(m.customerId,''),
              ''
            ) AS customerName,
            COALESCE(
              (SELECT COALESCE(NULLIF(u.shortName,''),NULLIF(u.entityName,''),NULLIF(u.name,''),NULLIF(u.undertakingUnitCode,''))
                 FROM merge_common_undertaking_units u
                WHERE u.undertakingUnitId=m.undertakingUnitId OR u.undertakingUnitCode=m.undertakingUnitId OR u.entityCode=m.undertakingUnitId
                LIMIT 1),
              NULLIF(m.undertakingUnitName,''),
              ''
            ) AS undertakingUnitName,
            COALESCE(
              (SELECT COALESCE(NULLIF(s.shortName,''),NULLIF(s.nameCn,''),NULLIF(s.nameEn,''),NULLIF(s.supplierCode,''))
                 FROM merge_common_suppliers s
                WHERE s.supplierId=m.supplierId OR s.supplierCode=m.supplierId
                LIMIT 1),
              NULLIF(m.supplierName,''),
              ''
            ) AS supplierName,
            COALESCE(
              (SELECT GROUP_CONCAT(a.account ORDER BY a.account SEPARATOR ', ')
                 FROM merge_cloud_mapping_accounts a
                WHERE a.mappingId=m.id),
              ''
            ) AS accounts
       FROM merge_cloud_mappings m
      ORDER BY m.id`,
  );
}

export function cloudMappingSearchText(mapping: Row) {
  return [
    mapping.customerName,
    mapping.id,
    mapping.accounts,
    mapping.undertakingUnitName,
    mapping.supplierName,
  ].map((value) => text(value).toLocaleLowerCase("zh-CN")).join(" ");
}

export async function resolveCloudOwnerBulkPlan(intent: CloudOwnerBulkIntent): Promise<CloudOwnerBulkPlan> {
  const defaultOwner = await resolveBotBusinessOwner(intent.defaultOwnerQuery);
  const mappings = await loadCloudMappingsWithNames();
  if (!mappings.length) throw new Error("当前没有华为云服务映射，未做修改");

  const exceptions: CloudOwnerBulkPlan["exceptions"] = [];
  for (const exception of intent.exceptions) {
    const owner = await resolveBotBusinessOwner(exception.ownerQuery);
    exceptions.push({
      matchText: exception.matchText,
      owner,
      mappingIds: [],
    });
  }

  const assignments: CloudOwnerBulkAssignment[] = [];
  let exceptionMappings = 0;
  for (const mapping of mappings) {
    const haystack = cloudMappingSearchText(mapping);
    const matched = exceptions.filter((exception) =>
      exception.matchText && haystack.includes(exception.matchText.toLocaleLowerCase("zh-CN")),
    );
    if (matched.length > 1) {
      throw new Error(`例外范围“${matched.map((item) => item.matchText).join("”“")}”存在重叠，请分别设置。`);
    }
    const exception = matched[0] ?? null;
    if (exception) {
      exception.mappingIds.push(text(mapping.id));
      exceptionMappings += 1;
    }
    assignments.push({
      mappingId: text(mapping.id),
      customerName: text(mapping.customerName),
      accounts: text(mapping.accounts),
      owner: exception?.owner ?? defaultOwner,
      matchedBy: exception ? "exception" : "default",
      matchText: exception?.matchText ?? null,
    });
  }
  for (const exception of exceptions) {
    if (!exception.mappingIds.length) {
      throw new Error(`没有找到匹配“${exception.matchText}”的华为云服务映射，未做修改。`);
    }
  }
  const [rowCount] = await queryRows<{ total: number }>("SELECT COUNT(*) AS total FROM merge_cloud_rows");
  return {
    version: 1,
    actionType: CLOUD_OWNER_BULK_ACTION_TYPE,
    intent,
    defaultOwner,
    exceptions,
    assignments,
    counts: {
      mappings: mappings.length,
      exceptionMappings,
      defaultMappings: mappings.length - exceptionMappings,
      totalCloudRows: Number(rowCount?.total ?? 0),
    },
  };
}

export function buildCloudOwnerBulkConfirmationCard(plan: CloudOwnerBulkPlan, token: string) {
  const exceptionLines = plan.exceptions.length
    ? plan.exceptions.map((exception) =>
      `- **${exception.matchText}** → ${exception.owner.name}（匹配 ${exception.mappingIds.length} 个映射）`,
    )
    : ["- 无例外，全部使用默认负责人"];
  const mappingLines = plan.assignments.map((assignment) => {
    const accountText = assignment.accounts ? ` · ${assignment.accounts}` : "";
    const reason = assignment.matchedBy === "exception" && assignment.matchText
      ? `（例外：${assignment.matchText}）`
      : "";
    return `- ${assignment.customerName || assignment.mappingId}${accountText} → ${assignment.owner.name}${reason}`;
  });
  return {
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      template: "blue",
      title: { tag: "plain_text", content: "华为云负责人待确认" },
    },
    elements: [
      {
        tag: "div",
        text: {
          tag: "lark_md",
          content:
            `**操作**：批量设置华为云负责人\n` +
            `**默认负责人**：${plan.defaultOwner.name}\n` +
            `**例外规则**：\n${exceptionLines.join("\n")}\n\n` +
            `**影响范围**：${plan.counts.mappings} 个华为云服务映射（例外 ${plan.counts.exceptionMappings} 个，默认 ${plan.counts.defaultMappings} 个）；当前 ${plan.counts.totalCloudRows} 条华为云对账记录默认继承映射负责人。\n\n` +
            `**将执行**：\n${mappingLines.join("\n")}`,
        },
      },
      {
        tag: "action",
        actions: [
          {
            tag: "button",
            text: { tag: "plain_text", content: `确认修改（${plan.counts.mappings}个映射）` },
            type: "primary",
            value: { action: "confirm_cloud_owner_bulk", token },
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

export async function executeCloudOwnerBulkPlan(
  plan: CloudOwnerBulkPlan,
  actor: OperationActor,
): Promise<CloudOwnerBulkExecutionResult> {
  const ids = plan.assignments.map((assignment) => assignment.mappingId).filter(Boolean);
  if (!ids.length || ids.length !== plan.counts.mappings) {
    throw new Error("待确认的华为云负责人计划无效");
  }
  const existing = await queryRows<{ id: string }>(
    "SELECT id FROM merge_cloud_mappings WHERE id IN (:ids)",
    { ids },
  );
  if (existing.length !== ids.length) {
    throw new Error("华为云服务映射已发生变化，请重新发送指令生成最新预览");
  }
  let updatedMappings = 0;
  for (const assignment of plan.assignments) {
    await replaceEntityBusinessOwners({
      moduleKey: "cloud",
      entityType: "cloud_mapping",
      entityId: assignment.mappingId,
      owners: [{ openId: assignment.owner.openId }],
      reason: assignment.matchedBy === "exception" && assignment.matchText
        ? `飞书机器人批量设置负责人（例外：${assignment.matchText}）`
        : "飞书机器人批量设置负责人（默认）",
    }, actor);
    updatedMappings += 1;
  }
  return {
    ok: true,
    updatedMappings,
    totalCloudRows: plan.counts.totalCloudRows,
    defaultOwner: plan.defaultOwner,
    exceptions: plan.exceptions,
  };
}

export function formatCloudOwnerBulkExecutionResult(
  result: CloudOwnerBulkExecutionResult,
  baseUrl: string,
) {
  const exceptionLines = result.exceptions.length
    ? result.exceptions.map((exception) => `${exception.matchText} → ${exception.owner.name}`).join("；")
    : "无例外";
  return (
    `华为云负责人已更新：\n` +
    `- 已更新 ${result.updatedMappings} 个华为云服务映射；\n` +
    `- 默认负责人：${result.defaultOwner.name}；\n` +
    `- 例外：${exceptionLines}；\n` +
    `- 当前对应 ${result.totalCloudRows} 条华为云对账记录将按服务映射继承负责人。\n` +
    `查看：${baseUrl}/cloud/reconciliation`
  );
}
