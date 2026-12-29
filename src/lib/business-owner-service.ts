import { randomUUID } from "node:crypto";
import type { PoolConnection } from "mysql2/promise";
import {
  executeInTransaction,
  queryRowsRaw,
  queryRowsInTransaction,
  withTransaction,
  type Row,
} from "./db";
import {
  businessOwnerEntityTypeAllowed,
  normalizeBusinessOwnerScope,
  preferredBusinessOwnerDepartments,
  selectBusinessOwnerRule,
  uniqueBusinessOwners,
  type BusinessOwnerAssignmentSource,
  type BusinessOwnerContext,
  type BusinessOwnerEntityType,
  type BusinessOwnerModule,
  type BusinessOwnerRule,
  type BusinessOwnerScopeType,
} from "./business-owner-config";
import {
  buildFeishuEmployeeDirectory,
  type DirectoryContact,
  type DirectoryDepartment,
  type DirectoryExistingEmployee,
  type DirectoryLocalUser,
} from "./business-owner-directory";
import { FEISHU_API_BASE, getFeishuCredentials } from "./feishu-auth-config";
import { getFeishuTenantAccessToken } from "./feishu-message-service";
import type { OperationActor } from "./operation-actor";

const EMPLOYEES = "merge_common_feishu_employees";
const DEFAULTS = "merge_common_business_owner_defaults";
const ASSIGNMENTS = "merge_common_business_owner_assignments";
const HISTORY = "merge_common_business_owner_history";
const ENTITY_TABLES: Record<BusinessOwnerEntityType, { table: string; key: string; moduleKey: BusinessOwnerModule }> = {
  cloud_row: { table: "merge_cloud_rows", key: "id", moduleKey: "cloud" },
  cloud_mapping: { table: "merge_cloud_mappings", key: "id", moduleKey: "cloud" },
  power_snapshot: { table: "merge_power_servicefeesnapshots", key: "snapshotNo", moduleKey: "power" },
  power_contract: { table: "merge_power_instancecontracts", key: "id", moduleKey: "power" },
  settlement_project: { table: "merge_po_settlement_projects", key: "id", moduleKey: "project" },
};

function text(value: unknown) {
  return String(value ?? "").trim();
}

function normalizedName(value: unknown) {
  return text(value).toLocaleLowerCase("zh-CN").replace(/\s+/g, "");
}

function isMissingTable(error: unknown) {
  return error instanceof Error && "code" in error && (error as { code?: string }).code === "ER_NO_SUCH_TABLE";
}

export type BusinessOwnerOption = {
  openId: string;
  name: string;
  department: string;
  email: string;
  source: string;
};

export type EffectiveBusinessOwner = {
  ownerOpenId: string;
  ownerName: string;
  source: BusinessOwnerAssignmentSource;
  isPrimary: boolean;
};

export type WithBusinessOwners = {
  businessOwners: EffectiveBusinessOwner[];
  businessOwnerOpenId: string;
  businessOwnerName: string;
  businessOwnerSource: string;
};

export type BusinessOwnerRuleInput = {
  moduleKey: BusinessOwnerModule;
  scopeType: BusinessOwnerScopeType;
  scopeId?: string;
  ownerOpenId: string;
};

export type ReplaceBusinessOwnersInput = {
  moduleKey: BusinessOwnerModule;
  entityType: BusinessOwnerEntityType;
  entityId: string;
  owners: Array<{ openId: string }>;
  reason?: string;
};

async function searchBoundUsers(keyword: string, limit: number): Promise<BusinessOwnerOption[]> {
  const like = `%${keyword}%`;
  const rows = await queryRowsRaw<Row>(
    `SELECT feishuOpenId AS openId,COALESCE(NULLIF(feishuName,''),NULLIF(displayName,''),email,feishuOpenId) AS name,email
       FROM merge_common_users
      WHERE status='active' AND COALESCE(feishuOpenId,'')<>''
        AND (:keyword='' OR feishuOpenId LIKE :like OR feishuName LIKE :like OR displayName LIKE :like OR email LIKE :like)
      ORDER BY name LIMIT :limit`,
    { keyword, like, limit },
  );
  return rows.map((row) => ({
    openId: text(row.openId),
    name: text(row.name),
    department: "",
    email: text(row.email),
    source: "system",
  }));
}

export async function searchBusinessOwnerOptions(keywordValue: string, limitValue = 20) {
  const keyword = text(keywordValue).slice(0, 80);
  const limit = Math.min(50, Math.max(1, Math.floor(Number(limitValue) || 20)));
  try {
    const like = `%${keyword}%`;
    const preferred = preferredBusinessOwnerDepartments();
    const orderParams: Row = { keyword, like, exact: keyword, limit };
    const preferredConditions = [
      ...preferred.names.map((department, index) => {
        const key = `preferredDepartment${index}`;
        orderParams[key] = `%${department}%`;
        return `departmentNames LIKE :${key}`;
      }),
      ...preferred.ids.map((departmentId, index) => {
        const key = `preferredDepartmentId${index}`;
        orderParams[key] = `%${departmentId}%`;
        return `departmentIds LIKE :${key}`;
      }),
    ];
    const preferredOrder = preferredConditions.length
      ? `CASE WHEN ${preferredConditions.join(" OR ")} THEN 0 ELSE 1 END,`
      : "";
    const rows = await queryRowsRaw<Row>(
      `SELECT openId,name,departmentNames AS department,email,source
         FROM ${EMPLOYEES}
        WHERE active=1 AND isResigned=0
          AND (:keyword='' OR name LIKE :like OR enName LIKE :like OR email LIKE :like OR departmentNames LIKE :like OR openId=:exact)
        ORDER BY (name=:exact OR enName=:exact) DESC,${preferredOrder}(source='feishu_email') ASC,name LIMIT :limit`,
      orderParams,
    );
    if (rows.length) {
      return rows.map((row) => ({
        openId: text(row.openId),
        name: text(row.name),
        department: text(row.department),
        email: text(row.email),
        source: text(row.source) || "feishu",
      }));
    }
  } catch (error) {
    if (!isMissingTable(error)) throw error;
  }
  const fallback = await searchBoundUsers(keyword, limit);
  return [...new Map(fallback.map((item) => [item.openId, item])).values()];
}

export async function getBusinessOwnerByOpenId(openIdValue: string) {
  const openId = text(openIdValue);
  if (!openId) return null;
  try {
    const [row] = await queryRowsRaw<Row>(
      `SELECT openId,name AS employeeName,departmentNames AS department,email,active,isResigned,source
         FROM ${EMPLOYEES} WHERE openId=:openId LIMIT 1`,
      { openId },
    );
    if (row) return row;
  } catch (error) {
    if (!isMissingTable(error)) throw error;
  }
  const [user] = await queryRowsRaw<Row>(
    `SELECT feishuOpenId AS openId,COALESCE(NULLIF(feishuName,''),NULLIF(displayName,''),email) AS employeeName,email,status,loginType
       FROM merge_common_users WHERE feishuOpenId=:openId AND status='active' LIMIT 1`,
    { openId },
  );
  return user ? { ...user, department: "", active: 1, isResigned: 0, source: "system" } : null;
}

/**
 * 当前登录账号对应的飞书负责人身份。优先使用账号已绑定的 open_id；
 * 未绑定时按企业邮箱或唯一的姓名到已同步人员目录里匹配。
 */
export async function resolveBusinessOwnerOpenIdForActor(actor: OperationActor | null) {
  const userId = text(actor?.userId);
  const email = text(actor?.email).toLowerCase();
  const displayName = text(actor?.displayName);
  if (!userId && !email && !displayName) return "";
  let user: Row | undefined;
  try {
    [user] = await queryRowsRaw<Row>(
      `SELECT userId,email,displayName,feishuOpenId,feishuName
         FROM merge_common_users
        WHERE (:userId <> '' AND userId=:userId) OR (:email <> '' AND LOWER(email)=:email)
        LIMIT 1`,
      { userId, email },
    );
  } catch (error) {
    if (!isMissingTable(error)) throw error;
  }
  const boundOpenId = text(user?.feishuOpenId);
  if (boundOpenId) return boundOpenId;
  try {
    if (email) {
      const [employee] = await queryRowsRaw<Row>(
        `SELECT openId
           FROM ${EMPLOYEES}
          WHERE active=1 AND isResigned=0
            AND openId LIKE 'ou_%'
            AND LOWER(COALESCE(email,''))=:email
          ORDER BY (source='feishu') DESC,openId
          LIMIT 1`,
        { email },
      );
      if (employee) return text(employee.openId);
    }
    const names = [...new Set([text(user?.feishuName), text(user?.displayName), displayName].filter(Boolean))];
    for (const name of names) {
      const matches = await queryRowsRaw<Row>(
        `SELECT openId
           FROM ${EMPLOYEES}
          WHERE active=1 AND isResigned=0 AND (name=:name OR enName=:name)
          ORDER BY (source='feishu') DESC,openId
          LIMIT 2`,
        { name },
      );
      if (matches.length === 1) return text(matches[0].openId);
    }
  } catch (error) {
    if (!isMissingTable(error)) throw error;
  }
  return "";
}

async function feishuGet(path: string) {
  const token = await getFeishuTenantAccessToken();
  const response = await fetch(`${FEISHU_API_BASE}${path}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
    signal: AbortSignal.timeout(30_000),
  });
  const payload = (await response.json().catch(() => ({}))) as { code?: number; msg?: string; data?: Record<string, unknown> };
  if (!response.ok || payload.code !== 0) {
    throw new Error(`飞书通讯录读取失败：${payload.msg ?? payload.code ?? response.status}`);
  }
  return payload.data ?? {};
}

async function mapWithConcurrency<T, R>(items: T[], limit: number, worker: (item: T) => Promise<R>) {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(Math.max(1, limit), items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await worker(items[index]);
    }
  });
  await Promise.all(workers);
  return results;
}

async function fetchDepartmentChildren(departmentId: string) {
  const children: DirectoryDepartment[] = [];
  let pageToken = "";
  do {
    const params = new URLSearchParams({
      fetch_child: "true",
      page_size: "50",
      department_id_type: "open_department_id",
      user_id_type: "open_id",
    });
    if (pageToken) params.set("page_token", pageToken);
    const data = await feishuGet(`/open-apis/contact/v3/departments/${encodeURIComponent(departmentId)}/children?${params}`);
    for (const raw of (Array.isArray(data.items) ? data.items : []) as Record<string, unknown>[]) {
      const id = text(raw.open_department_id) || text(raw.department_id);
      if (!id) continue;
      children.push({ id, name: text(raw.name) });
    }
    pageToken = data.has_more ? text(data.page_token) : "";
  } while (pageToken);
  return children;
}

async function fetchDepartmentUsers(departmentId: string) {
  const users: Record<string, unknown>[] = [];
  let pageToken = "";
  do {
    const params = new URLSearchParams({
      department_id: departmentId,
      department_id_type: "open_department_id",
      user_id_type: "open_id",
      page_size: "50",
    });
    if (pageToken) params.set("page_token", pageToken);
    const data = await feishuGet(`/open-apis/contact/v3/users/find_by_department?${params}`);
    for (const raw of (Array.isArray(data.items) ? data.items : []) as Record<string, unknown>[]) {
      users.push(raw);
    }
    pageToken = data.has_more ? text(data.page_token) : "";
  } while (pageToken);
  return users;
}

async function fetchFeishuDirectory() {
  const departments = new Map<string, DirectoryDepartment>([["0", { id: "0", name: "" }]]);
  const seenDepartmentIds = new Set<string>();
  let frontier = ["0"];
  while (frontier.length && departments.size < 500) {
    const current = frontier.filter((id) => !seenDepartmentIds.has(id));
    for (const id of current) seenDepartmentIds.add(id);
    if (!current.length) break;
    const batches = await mapWithConcurrency(current, 4, fetchDepartmentChildren);
    const next: string[] = [];
    for (const batch of batches) {
      for (const department of batch) {
        if (departments.has(department.id)) continue;
        departments.set(department.id, department);
        next.push(department.id);
      }
    }
    frontier = next;
  }

  const departmentList = [...departments.values()];
  const buckets = await mapWithConcurrency(departmentList, 4, async (department) => ({
    departmentId: department.id,
    users: await fetchDepartmentUsers(department.id),
  }));
  const contactsByOpenId = new Map<string, {
    openId: string;
    feishuUserId: string | null;
    unionId: string | null;
    name: string;
    enName: string | null;
    email: string | null;
    avatarUrl: string | null;
    departmentIds: Set<string>;
    isResigned: boolean;
  }>();
  for (const bucket of buckets) {
    for (const raw of bucket.users) {
      const openId = text(raw.open_id);
      if (!openId) continue;
      const entry = contactsByOpenId.get(openId) ?? {
        openId,
        feishuUserId: null,
        unionId: null,
        name: "",
        enName: null,
        email: null,
        avatarUrl: null,
        departmentIds: new Set<string>(),
        isResigned: false,
      };
      const status = (raw.status ?? {}) as Record<string, unknown>;
      entry.feishuUserId ||= text(raw.user_id) || null;
      entry.unionId ||= text(raw.union_id) || null;
      entry.name ||= text(raw.name);
      entry.enName ||= text(raw.en_name) || null;
      entry.email ||= text(raw.enterprise_email) || text(raw.email) || null;
      entry.avatarUrl ||= text(raw.avatar_url) || text(raw.avatar_middle) || null;
      entry.departmentIds.add(bucket.departmentId);
      entry.isResigned ||= Boolean(status.is_resigned);
      contactsByOpenId.set(openId, entry);
    }
  }
  const contacts: DirectoryContact[] = [...contactsByOpenId.values()].map((contact) => ({
    ...contact,
    departmentIds: [...contact.departmentIds],
  }));
  return { departments: departmentList, contacts };
}

/**
 * 同步飞书通讯录，并优先用系统账号邮箱补齐飞书未开放的姓名。
 * 飞书应用没有通讯录姓名字段时，至少保留可搜索的邮箱成员，且不误标离职。
 */
export async function syncFeishuEmployeeDirectory(actor: OperationActor | null) {
  getFeishuCredentials();
  const [{ departments, contacts }, localUsers, existingEmployees] = await Promise.all([
    fetchFeishuDirectory(),
    queryRowsRaw<DirectoryLocalUser & Row>(
      `SELECT userId,feishuOpenId,feishuUnionId,feishuName,displayName,email,status
         FROM merge_common_users
        WHERE status='active' AND userId<>'admin'`,
    ),
    queryRowsRaw<DirectoryExistingEmployee & Row>(
      `SELECT openId,feishuUserId,unionId,name,enName,email,avatarUrl,departmentIds,departmentNames,source
         FROM ${EMPLOYEES}`,
    ).catch((error) => {
      if (isMissingTable(error)) return [];
      throw error;
    }),
  ]);
  const directory = buildFeishuEmployeeDirectory({ contacts, departments, localUsers, existingEmployees });
  await withTransaction(async (connection) => {
    for (const record of directory.records) {
      await executeInTransaction(connection,
        `INSERT INTO ${EMPLOYEES}
          (openId,feishuUserId,unionId,name,enName,email,avatarUrl,departmentIds,departmentNames,source,active,isResigned,lastSyncedAt)
         VALUES
          (:openId,:feishuUserId,:unionId,:name,:enName,:email,:avatarUrl,:departmentIds,:departmentNames,:source,:active,:isResigned,NOW())
         ON DUPLICATE KEY UPDATE
          feishuUserId=COALESCE(VALUES(feishuUserId),feishuUserId),unionId=COALESCE(VALUES(unionId),unionId),
          name=VALUES(name),enName=COALESCE(VALUES(enName),enName),email=COALESCE(VALUES(email),email),
          avatarUrl=COALESCE(VALUES(avatarUrl),avatarUrl),
          departmentIds=COALESCE(VALUES(departmentIds),departmentIds),departmentNames=COALESCE(VALUES(departmentNames),departmentNames),
          source=VALUES(source),active=VALUES(active),isResigned=VALUES(isResigned),lastSyncedAt=NOW()`,
        record);
    }
    if (directory.completeDirectory && directory.records.length) {
      const openIds = directory.records.map((record) => record.openId);
      await executeInTransaction(connection,
        `UPDATE ${EMPLOYEES} SET active=0,lastSyncedAt=NOW()
          WHERE source IN ('feishu','feishu_email') AND openId NOT IN (:openIds)`,
        { openIds });
    }
  });
  void actor;
  return {
    departmentCount: departments.length,
    fetchedContacts: contacts.length,
    synced: directory.records.length,
    skippedNoName: directory.skippedNoName,
    emailFallbackCount: directory.emailFallbackCount,
    matchedLocalUsers: directory.matchedLocalUsers,
    completeDirectory: directory.completeDirectory,
  };
}

type RuleRow = Row & {
  id: string;
  moduleKey: BusinessOwnerModule;
  scopeType: BusinessOwnerScopeType;
  scopeId: string;
  ownerOpenId: string;
  ownerName: string;
};

export async function listBusinessOwnerRules(moduleKey?: BusinessOwnerModule) {
  return queryRowsRaw<RuleRow>(
    `SELECT d.id,d.moduleKey,d.scopeType,d.scopeId,d.ownerOpenId,
            COALESCE(NULLIF(e.name,''),d.ownerNameSnapshot) AS ownerName,d.enabled,d.updatedAt
       FROM ${DEFAULTS} d LEFT JOIN ${EMPLOYEES} e ON e.openId=d.ownerOpenId
      WHERE d.enabled=1 ${moduleKey ? "AND d.moduleKey=:moduleKey" : ""}
      ORDER BY FIELD(d.scopeType,'account','customer','country','module'),d.moduleKey,d.scopeId`,
    moduleKey ? { moduleKey } : {},
  );
}

function normalizedScope(scopeType: BusinessOwnerScopeType, scopeIdValue: string) {
  if (scopeType === "module") return "*";
  const value = normalizeBusinessOwnerScope(scopeIdValue);
  if (!value) throw new Error("请选择默认负责人的适用范围");
  return scopeType === "country" ? value.toUpperCase() : value;
}

export async function saveBusinessOwnerRule(input: BusinessOwnerRuleInput, actor: OperationActor | null) {
  if (!["cloud", "power", "project"].includes(input.moduleKey)) throw new Error("业务模块不正确");
  if (!["account", "customer", "country", "module"].includes(input.scopeType)) throw new Error("默认负责人范围不正确");
  const scopeId = normalizedScope(input.scopeType, text(input.scopeId));
  const employee = await getBusinessOwnerByOpenId(input.ownerOpenId);
  if (!employee || Number(employee.active) !== 1 || Number(employee.isResigned) === 1) {
    throw new Error("所选人员不是有效的在职飞书成员");
  }
  const id = randomUUID();
  await queryRowsRaw("SELECT 1");
  await withTransaction(async (connection) => {
    await executeInTransaction(connection,
      `INSERT INTO ${DEFAULTS}
        (id,moduleKey,scopeType,scopeId,ownerOpenId,ownerNameSnapshot,enabled,createdByUserId,createdByName,updatedByUserId,updatedByName)
       VALUES (:id,:moduleKey,:scopeType,:scopeId,:ownerOpenId,:ownerName,1,:userId,:userName,:userId2,:userName2)
       ON DUPLICATE KEY UPDATE ownerOpenId=VALUES(ownerOpenId),ownerNameSnapshot=VALUES(ownerNameSnapshot),enabled=1,
        updatedByUserId=VALUES(updatedByUserId),updatedByName=VALUES(updatedByName),updatedAt=NOW()`,
      {
        id,
        moduleKey: input.moduleKey,
        scopeType: input.scopeType,
        scopeId,
        ownerOpenId: text(input.ownerOpenId),
        ownerName: text(employee.employeeName),
        userId: actor?.userId ?? null,
        userName: actor?.displayName ?? null,
        userId2: actor?.userId ?? null,
        userName2: actor?.displayName ?? null,
      });
  });
  return (await listBusinessOwnerRules(input.moduleKey)).find((rule) => rule.scopeType === input.scopeType && rule.scopeId === scopeId);
}

export async function deleteBusinessOwnerRule(id: string) {
  await queryRowsRaw("SELECT 1");
  await withTransaction((connection) => executeInTransaction(connection, `DELETE FROM ${DEFAULTS} WHERE id=:id`, { id }));
}

export async function listBusinessOwnerAssignments(entityType: BusinessOwnerEntityType, entityIds: string[]) {
  const ids = [...new Set(entityIds.map(text).filter(Boolean))];
  const result = new Map<string, EffectiveBusinessOwner[]>();
  if (!ids.length) return result;
  const rows = await queryRowsRaw<Row>(
    `SELECT a.entityId,a.ownerOpenId,COALESCE(NULLIF(e.name,''),a.ownerNameSnapshot,a.ownerOpenId) AS ownerName,a.source,a.isPrimary
       FROM ${ASSIGNMENTS} a LEFT JOIN ${EMPLOYEES} e ON e.openId=a.ownerOpenId
      WHERE a.entityType=:entityType AND a.entityId IN (:ids)
      ORDER BY a.entityId,a.isPrimary DESC,a.createdAt,a.ownerOpenId`,
    { entityType, ids },
  );
  for (const row of rows) {
    const entityId = text(row.entityId);
    const list = result.get(entityId) ?? [];
    list.push({
      ownerOpenId: text(row.ownerOpenId),
      ownerName: text(row.ownerName),
      source: text(row.source) as BusinessOwnerAssignmentSource || "manual",
      isPrimary: Boolean(row.isPrimary),
    });
    result.set(entityId, list);
  }
  return result;
}

async function activeEmployeeNames() {
  try {
    const rows = await queryRowsRaw<Row>(`SELECT openId,name FROM ${EMPLOYEES} WHERE active=1 AND isResigned=0`);
    if (rows.length) return rows.map((row) => ({ openId: text(row.openId), name: text(row.name) }));
  } catch (error) {
    if (!isMissingTable(error)) throw error;
  }
  return (await searchBoundUsers("", 500)).map((row) => ({ openId: row.openId, name: row.name }));
}

export async function attachEffectiveBusinessOwners<T extends Row>(
  moduleKey: BusinessOwnerModule,
  entityType: BusinessOwnerEntityType,
  rows: T[],
  contextOf: (row: T) => BusinessOwnerContext,
): Promise<Array<T & WithBusinessOwners>> {
  if (!rows.length) return rows as Array<T & WithBusinessOwners>;
  const ids = rows.map((row) => text(row.id ?? row.snapshotNo ?? row.entityId)).filter(Boolean);
  let rules: RuleRow[] = [];
  let assignments = new Map<string, EffectiveBusinessOwner[]>();
  let accountAssignments = new Map<string, EffectiveBusinessOwner[]>();
  try {
    rules = await listBusinessOwnerRules(moduleKey);
    assignments = await listBusinessOwnerAssignments(entityType, ids);
    if (moduleKey === "cloud" && entityType === "cloud_row") {
      const mappingIds = [...new Set(rows.map((row) => text(contextOf(row).accountId)).filter(Boolean))];
      accountAssignments = await listBusinessOwnerAssignments("cloud_mapping", mappingIds);
    }
  } catch (error) {
    if (!isMissingTable(error)) throw error;
  }
  const employees = moduleKey === "project" ? await activeEmployeeNames() : [];
  const employeeByName = new Map<string, Array<{ openId: string; name: string }>>();
  for (const employee of employees) {
    const key = normalizedName(employee.name);
    employeeByName.set(key, [...(employeeByName.get(key) ?? []), employee]);
  }
  return rows.map((row): T & WithBusinessOwners => {
    const id = text(row.id ?? row.snapshotNo ?? row.entityId);
    let owners: EffectiveBusinessOwner[] = assignments.get(id) ?? [];
    if (!owners.length) {
      const context = contextOf(row);
      const mappingOwner = context.accountId ? accountAssignments.get(context.accountId)?.[0] : null;
      const rule = selectBusinessOwnerRule(rules, moduleKey, context);
      if (mappingOwner) {
        owners = [{ ...mappingOwner, source: "account_default" as BusinessOwnerAssignmentSource, isPrimary: true }];
      } else if (rule) {
        owners = [{
          ownerOpenId: rule.ownerOpenId,
          ownerName: rule.ownerName,
          source: `${rule.scopeType}_default` as BusinessOwnerAssignmentSource,
          isPrimary: true,
        }];
      } else if (moduleKey === "project" && context.leadOwnerName) {
        const candidates = employeeByName.get(normalizedName(context.leadOwnerName)) ?? [];
        if (candidates.length === 1) {
          owners = [{
            ownerOpenId: candidates[0].openId,
            ownerName: candidates[0].name,
            source: "lead_inheritance",
            isPrimary: true,
          }];
        }
      }
    }
    owners = uniqueBusinessOwners(owners);
    return {
      ...row,
      businessOwners: owners,
      businessOwnerOpenId: owners.map((owner) => owner.ownerOpenId).join(","),
      businessOwnerName: owners.map((owner) => owner.ownerName).join("、") || "待分配",
      businessOwnerSource: owners.length === 1 ? owners[0].source : owners.length > 1 ? "multiple" : "",
    };
  });
}

export async function replaceEntityBusinessOwners(input: ReplaceBusinessOwnersInput, actor: OperationActor | null) {
  const config = ENTITY_TABLES[input.entityType];
  if (!config || !businessOwnerEntityTypeAllowed(input.moduleKey, input.entityType) || config.moduleKey !== input.moduleKey) {
    throw new Error("负责人所属业务或单据类型不正确");
  }
  const entityId = text(input.entityId);
  if (!entityId) throw new Error("缺少业务单据");
  const owners = uniqueBusinessOwners(input.owners.map((owner) => ({ ownerOpenId: text(owner.openId), ownerName: "" })));
  if (!owners.length) throw new Error("请选择负责人");
  if (input.entityType !== "power_snapshot" && owners.length > 1) throw new Error("该单据只能指定一位负责人");
  if (owners.length > 30) throw new Error("一张汇总账单最多关联 30 位负责人");
  const resolved: Array<{ ownerOpenId: string; ownerName: string }> = [];
  for (const owner of owners) {
    const employee = await getBusinessOwnerByOpenId(owner.ownerOpenId);
    if (!employee || Number(employee.active) !== 1 || Number(employee.isResigned) === 1) {
      throw new Error("所选人员不是有效的在职飞书成员，请重新搜索");
    }
    resolved.push({ ownerOpenId: owner.ownerOpenId, ownerName: text(employee.employeeName) });
  }
  await queryRowsRaw("SELECT 1");
  return withTransaction(async (connection) => {
    const [entity] = await queryRowsInTransaction<Row>(connection, `SELECT ${config.key} FROM ${config.table} WHERE ${config.key}=:entityId LIMIT 1 FOR UPDATE`, { entityId });
    if (!entity) throw new Error("业务单据不存在，请刷新后重试");
    const before = await listAssignmentsOnConnection(connection, input.entityType, entityId);
    await executeInTransaction(connection, `DELETE FROM ${ASSIGNMENTS} WHERE entityType=:entityType AND entityId=:entityId`, { entityType: input.entityType, entityId });
    for (const [index, owner] of resolved.entries()) {
      await executeInTransaction(connection,
        `INSERT INTO ${ASSIGNMENTS}
          (id,moduleKey,entityType,entityId,ownerOpenId,ownerNameSnapshot,source,isPrimary,createdByUserId,createdByName,updatedByUserId,updatedByName)
         VALUES (:id,:moduleKey,:entityType,:entityId,:ownerOpenId,:ownerName,'manual',:isPrimary,:userId,:userName,:userId2,:userName2)`,
        {
          id: randomUUID(),
          moduleKey: input.moduleKey,
          entityType: input.entityType,
          entityId,
          ownerOpenId: owner.ownerOpenId,
          ownerName: owner.ownerName,
          isPrimary: index === 0 ? 1 : 0,
          userId: actor?.userId ?? null,
          userName: actor?.displayName ?? null,
          userId2: actor?.userId ?? null,
          userName2: actor?.displayName ?? null,
        });
    }
    const after = resolved.map((owner, index) => ({
      ownerOpenId: owner.ownerOpenId,
      ownerName: owner.ownerName,
      source: "manual" as const,
      isPrimary: index === 0,
    }));
    await executeInTransaction(connection,
      `INSERT INTO ${HISTORY} (id,moduleKey,entityType,entityId,beforeJson,afterJson,reason,changedByUserId,changedByName)
       VALUES (:id,:moduleKey,:entityType,:entityId,:beforeJson,:afterJson,:reason,:userId,:userName)`,
      {
        id: randomUUID(),
        moduleKey: input.moduleKey,
        entityType: input.entityType,
        entityId,
        beforeJson: JSON.stringify(before),
        afterJson: JSON.stringify(after),
        reason: text(input.reason) || null,
        userId: actor?.userId ?? null,
        userName: actor?.displayName ?? null,
      });
    return after;
  });
}

async function listAssignmentsOnConnection(connection: PoolConnection, entityType: BusinessOwnerEntityType, entityId: string) {
  const rows = await queryRowsInTransaction<Row>(connection,
    `SELECT ownerOpenId,ownerNameSnapshot AS ownerName,source,isPrimary FROM ${ASSIGNMENTS}
      WHERE entityType=:entityType AND entityId=:entityId ORDER BY isPrimary DESC,createdAt`,
    { entityType, entityId });
  return rows.map((row) => ({
    ownerOpenId: text(row.ownerOpenId),
    ownerName: text(row.ownerName),
    source: text(row.source) as BusinessOwnerAssignmentSource,
    isPrimary: Boolean(row.isPrimary),
  }));
}

export async function listBusinessOwnerHistory(entityType: BusinessOwnerEntityType, entityId: string, limit = 30) {
  return queryRowsRaw<Row>(
    `SELECT id,entityType,entityId,beforeJson,afterJson,reason,changedByUserId,changedByName,
            DATE_FORMAT(changedAt,'%Y-%m-%d %H:%i:%s') AS changedAt
       FROM ${HISTORY} WHERE entityType=:entityType AND entityId=:entityId
      ORDER BY changedAt DESC,id DESC LIMIT :limit`,
    { entityType, entityId, limit: Math.min(100, Math.max(1, limit)) },
  );
}

export async function inheritProjectOwnerFromLead(projectId: string, actor: OperationActor | null) {
  const [project] = await queryRowsRaw<Row>(
    "SELECT id,opportunityId FROM merge_po_settlement_projects WHERE id=:projectId LIMIT 1",
    { projectId },
  );
  if (!project || !text(project.opportunityId)) return null;
  const [opportunity] = await queryRowsRaw<Row>(
    "SELECT ownerName FROM merge_common_crm_opportunities WHERE id=:id LIMIT 1",
    { id: text(project.opportunityId) },
  );
  const leadName = text(opportunity?.ownerName);
  if (!leadName) return null;
  const matches = (await activeEmployeeNames()).filter((employee) => normalizedName(employee.name) === normalizedName(leadName));
  if (matches.length !== 1) return null;
  return replaceEntityBusinessOwners({
    moduleKey: "project",
    entityType: "settlement_project",
    entityId: projectId,
    owners: [{ openId: matches[0].openId }],
    reason: `继承线索/商机对接人：${leadName}`,
  }, actor);
}
