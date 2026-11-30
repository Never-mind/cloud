import { randomUUID } from "node:crypto";
import type { PoolConnection } from "mysql2/promise";
import { executeInTransaction, queryRowsInTransaction, queryRowsRaw, withTransaction, type Row } from "./db";
import type { OperationActor } from "./operation-actor";
import {
  CRM_BUSINESS_LINE,
  assertProspectStageTransition,
  normalizeCrmOpportunity,
  validProspectDate,
} from "./prospect";
import { ProspectError } from "./prospect-service";

const opportunitySelect = `SELECT o.*,
  (SELECT COUNT(*) FROM merge_common_prospect_followups f WHERE f.opportunityId=o.id) AS followupCount,
  DATE_FORMAT(o.expectedCloseDate,'%Y-%m-%d') AS expectedCloseDate,
  DATE_FORMAT(o.lastFollowUpDate,'%Y-%m-%d') AS lastFollowUpDate,
  DATE_FORMAT(o.nextFollowUpDate,'%Y-%m-%d') AS nextFollowUpDate,
  DATE_FORMAT(o.stageChangedAt,'%Y-%m-%d %H:%i') AS stageChangedAt,
  DATE_FORMAT(o.wonAt,'%Y-%m-%d %H:%i') AS wonAt,
  p.name AS prospectName, p.shortName AS prospectShortName,
  COALESCE(c.name,p.name) AS customerName, c.customerCode
 FROM merge_common_crm_opportunities o
 JOIN merge_common_prospects p ON p.id=o.prospectId
 LEFT JOIN merge_common_customers c ON c.customerId=o.customerId`;

function assertVersion(row: Row, version: unknown) {
  if (!Number.isInteger(Number(version)) || Number(version) < 1 || Number(version) !== Number(row.version)) {
    throw new ProspectError("销售机会已被更新或缺少版本信息，请刷新后重试", 409);
  }
}

async function lockOpportunity(connection: PoolConnection, id: string) {
  const [row] = await queryRowsInTransaction(connection, "SELECT * FROM merge_common_crm_opportunities WHERE id=:id FOR UPDATE", { id });
  if (!row) throw new ProspectError("销售机会不存在", 404);
  return row;
}

async function lockProspect(connection: PoolConnection, id: string) {
  const [row] = await queryRowsInTransaction(connection, "SELECT * FROM merge_common_prospects WHERE id=:id FOR UPDATE", { id });
  if (!row || row.businessLine !== CRM_BUSINESS_LINE) throw new ProspectError("所属客户不存在或不属于集采业务", 404);
  return row;
}

async function insert(connection: PoolConnection, table: string, values: Row) {
  const keys = Object.keys(values);
  await executeInTransaction(
    connection,
    `INSERT INTO ${table} (${keys.map(key => `\`${key}\``).join(",")}) VALUES (${keys.map(key => `:${key}`).join(",")})`,
    values,
  );
}

async function audit(connection: PoolConnection, actor: OperationActor, id: string, action: string, detail: unknown) {
  await insert(connection, "merge_common_operation_logs", {
    logId: randomUUID(),
    userId: actor.userId,
    userName: actor.displayName,
    domainKey: "common",
    moduleKey: "crm-opportunities",
    action,
    entityType: "crm-opportunities",
    entityId: id,
    requestId: randomUUID(),
    detailJson: JSON.stringify(detail),
  });
}

async function recordStageEvent(
  connection: PoolConnection,
  actor: OperationActor,
  opportunity: Row,
  toStage: string,
  eventSource = "manual",
  reason = "销售机会阶段变更",
) {
  await insert(connection, "merge_common_crm_stage_events", {
    id: randomUUID(),
    prospectId: opportunity.prospectId,
    opportunityId: opportunity.id,
    customerId: opportunity.customerId ?? null,
    businessLine: CRM_BUSINESS_LINE,
    fromStage: opportunity.salesStage ?? null,
    toStage,
    eventSource,
    changedByUserId: actor.userId,
    changedByName: actor.displayName,
    reason,
  });
}

function opportunityNo() {
  const today = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date()).replaceAll("-", "");
  return `OPP-${today}-${randomUUID().replaceAll("-", "").slice(0, 8).toUpperCase()}`;
}

export async function listCrmOpportunities(params: URLSearchParams) {
  if (params.get("options") === "1") {
    const prospects = await queryRowsRaw(
      `SELECT id,name,shortName,ownerName,customerId,status
         FROM merge_common_prospects
        WHERE businessLine=:businessLine AND status!='closed'
        ORDER BY updatedAt DESC`,
      { businessLine: CRM_BUSINESS_LINE },
    );
    return { prospects };
  }
  const page = Math.max(1, Math.floor(Number(params.get("page")) || 1));
  const pageSize = Math.min(100, Math.max(1, Math.floor(Number(params.get("pageSize")) || 20)));
  const filters = ["o.businessLine=:businessLine"], values: Row = { businessLine: CRM_BUSINESS_LINE };
  const keyword = params.get("keyword")?.trim();
  if (keyword) {
    values.keyword = `%${keyword.slice(0, 255)}%`;
    filters.push("(o.name LIKE :keyword OR o.opportunityNo LIKE :keyword OR p.name LIKE :keyword OR p.shortName LIKE :keyword OR o.contactName LIKE :keyword OR o.ownerName LIKE :keyword)");
  }
  for (const [parameter, column] of [["stage", "o.salesStage"], ["status", "o.status"], ["prospectId", "o.prospectId"], ["customerId", "o.customerId"]] as const) {
    const value = params.get(parameter);
    if (value) {
      values[parameter] = value;
      filters.push(`${column}=:${parameter}`);
    }
  }
  const where = filters.join(" AND ");
  const [items, counts, stageCounts, summaryRows, amountRows] = await Promise.all([
    queryRowsRaw(
      `${opportunitySelect} WHERE ${where} ORDER BY o.updatedAt DESC,o.internalId DESC LIMIT :limit OFFSET :offset`,
      { ...values, limit: pageSize, offset: (page - 1) * pageSize },
    ),
    queryRowsRaw<{ total: number }>(
      `SELECT COUNT(*) AS total
         FROM merge_common_crm_opportunities o
         JOIN merge_common_prospects p ON p.id=o.prospectId
        WHERE ${where}`,
      values,
    ),
    queryRowsRaw<{ salesStage: string; total: number }>(
      `SELECT salesStage,COUNT(*) AS total
         FROM merge_common_crm_opportunities
        WHERE businessLine=:businessLine AND status='open'
        GROUP BY salesStage`,
      { businessLine: CRM_BUSINESS_LINE },
    ),
    queryRowsRaw<Row>(
      `SELECT
          SUM(o.status='open' AND o.salesStage='lead') AS openLeads,
          SUM(o.status='open' AND o.salesStage='opportunity') AS openOpportunities,
          SUM(o.status='open' AND o.nextFollowUpDate<CURDATE()) AS overdue,
          SUM(o.status='open' AND o.nextFollowUpDate=CURDATE()) AS dueToday
         FROM merge_common_crm_opportunities o
         JOIN merge_common_prospects p ON p.id=o.prospectId
        WHERE ${where}`,
      values,
    ),
    queryRowsRaw<Row>(
      `SELECT o.currency,SUM(o.expectedAmount) AS total
         FROM merge_common_crm_opportunities o
         JOIN merge_common_prospects p ON p.id=o.prospectId
        WHERE ${where} AND o.status='open' AND o.salesStage='opportunity'
        GROUP BY o.currency`,
      values,
    ),
  ]);
  const stageTotals: Record<string, number> = { named: 0, lead: 0, opportunity: 0 };
  for (const row of stageCounts) stageTotals[String(row.salesStage)] = Number(row.total ?? 0);
  return {
    items,
    total: Number(counts[0]?.total ?? 0),
    page,
    pageSize,
    stageCounts: stageTotals,
    summary: {
      openLeads: Number(summaryRows[0]?.openLeads ?? 0),
      openOpportunities: Number(summaryRows[0]?.openOpportunities ?? 0),
      overdue: Number(summaryRows[0]?.overdue ?? 0),
      dueToday: Number(summaryRows[0]?.dueToday ?? 0),
      amounts: amountRows.map(row => ({ currency: String(row.currency ?? "USD"), total: Number(row.total ?? 0) })),
    },
  };
}

export async function getCrmOpportunity(id: string) {
  const [rows, followups, stageEvents] = await Promise.all([
    queryRowsRaw(`${opportunitySelect} WHERE o.id=:id`, { id }),
    queryRowsRaw(
      `SELECT *,DATE_FORMAT(followedOn,'%Y-%m-%d') followedOn,
              DATE_FORMAT(nextFollowUpDate,'%Y-%m-%d') nextFollowUpDate
         FROM merge_common_prospect_followups
        WHERE opportunityId=:id
        ORDER BY followedOn DESC,internalId DESC`,
      { id },
    ),
    queryRowsRaw(
      `SELECT fromStage,toStage,eventSource,reason,
              DATE_FORMAT(occurredAt,'%Y-%m-%d %H:%i') AS occurredAt,
              changedByName
         FROM merge_common_crm_stage_events
        WHERE opportunityId=:id
        ORDER BY occurredAt ASC,internalId ASC`,
      { id },
    ),
  ]);
  if (!rows[0]) throw new ProspectError("销售机会不存在", 404);
  return { opportunity: rows[0], followups, stageEvents };
}

export async function saveCrmOpportunity(id: string | null, input: Row, actor: OperationActor) {
  const values = normalizeCrmOpportunity(input);
  const recordId = id || randomUUID();
  await withTransaction(async connection => {
    if (id) {
      const existing = await lockOpportunity(connection, id);
      assertVersion(existing, input.version);
      const prospect = await lockProspect(connection, String(existing.prospectId));
      const stageChanged = String(existing.salesStage) !== String(values.salesStage);
      if (stageChanged) assertProspectStageTransition(existing.salesStage, values.salesStage);
      if (existing.status !== "open" && String(values.status) !== String(existing.status)) {
        throw new ProspectError("已成交或已终止的销售机会不能再修改状态");
      }
      if (existing.status === "open" && values.status === "won") {
        if (!prospect.customerId) throw new ProspectError("请先在客户详情中执行“签约并转客户”，再将机会标记成交");
        if (values.salesStage !== "opportunity") throw new ProspectError("只有商机阶段的机会可以标记成交");
      }
      if (existing.status === "open" && values.status === "lost" && values.salesStage === "named") {
        throw new ProspectError("名单客户没有需要终止的销售机会");
      }
      if (existing.status === "open" && values.status === "lost" && !values.lostReason) {
        throw new ProspectError("请填写销售机会终止原因");
      }
      await executeInTransaction(
        connection,
        `UPDATE merge_common_crm_opportunities
            SET ${Object.keys(values).map(key => `\`${key}\`=:${key}`).join(",")},
                stageChangedAt=IF(:stageChanged=1,CURRENT_TIMESTAMP,stageChangedAt),
                wonAt=IF(:status='won',CURRENT_TIMESTAMP,wonAt),
                lostAt=IF(:status='lost',CURRENT_TIMESTAMP,lostAt),
                version=version+1,updatedByUserId=:userId,updatedByName=:userName
          WHERE id=:id`,
        {
          ...values,
          id,
          stageChanged: stageChanged ? 1 : 0,
          userId: actor.userId,
          userName: actor.displayName,
        },
      );
      if (stageChanged) await recordStageEvent(connection, actor, existing, String(values.salesStage));
      await audit(connection, actor, id, "update", {
        prospectId: prospect.id,
        salesStage: values.salesStage,
        status: values.status,
        lostReason: values.lostReason,
      });
    } else {
      const prospectId = String(input.prospectId ?? "").trim();
      if (!prospectId) throw new ProspectError("请选择所属客户");
      const prospect = await lockProspect(connection, prospectId);
      const created = {
        ...values,
        id: recordId,
        opportunityNo: opportunityNo(),
        prospectId,
        customerId: prospect.customerId ?? null,
        ownerName: values.ownerName || prospect.ownerName || actor.displayName,
        stageChangedAt: new Date(),
        createdByUserId: actor.userId,
        createdByName: actor.displayName,
        updatedByUserId: actor.userId,
        updatedByName: actor.displayName,
      };
      await insert(connection, "merge_common_crm_opportunities", created);
      await recordStageEvent(connection, actor, created, String(values.salesStage), "manual", "新建销售机会");
      await audit(connection, actor, recordId, "create", { prospectId, salesStage: values.salesStage });
    }
  });
  return getCrmOpportunity(recordId);
}

export async function deleteCrmOpportunity(id: string, actor: OperationActor) {
  await withTransaction(async connection => {
    const opportunity = await lockOpportunity(connection, id);
    if (opportunity.status === "won") throw new ProspectError("已成交的销售机会不能删除", 409);
    await executeInTransaction(connection, "DELETE FROM merge_common_prospect_followups WHERE opportunityId=:id", { id });
    await executeInTransaction(connection, "DELETE FROM merge_common_crm_stage_events WHERE opportunityId=:id", { id });
    await executeInTransaction(connection, "DELETE FROM merge_common_crm_opportunities WHERE id=:id", { id });
    await audit(connection, actor, id, "delete", { prospectId: opportunity.prospectId, name: opportunity.name });
  });
  return { ok: true };
}

export async function addCrmOpportunityFollowup(opportunityId: string, input: Row, actor: OperationActor) {
  const content = String(input.content ?? "").trim();
  if (!content || content.length > 10000) throw new ProspectError("请填写跟进内容（最多10000字）");
  const followedOn = validProspectDate(input.followedOn);
  if (!followedOn) throw new ProspectError("请填写跟进日期");
  const nextDate = validProspectDate(input.nextFollowUpDate);
  await withTransaction(async connection => {
    const opportunity = await lockOpportunity(connection, opportunityId);
    assertVersion(opportunity, input.version);
    if (opportunity.status !== "open") throw new ProspectError("已成交或已终止的销售机会不能新增跟进");
    await insert(connection, "merge_common_prospect_followups", {
      id: randomUUID(),
      prospectId: opportunity.prospectId,
      opportunityId,
      followedOn,
      content,
      nextFollowUpDate: nextDate,
      status: "following",
      createdByName: actor.displayName,
    });
    await executeInTransaction(
      connection,
      `UPDATE merge_common_crm_opportunities
          SET lastFollowUpDate=GREATEST(COALESCE(lastFollowUpDate,:followedOn),:followedOn),
              nextFollowUpDate=:nextDate,version=version+1,
              updatedByUserId=:userId,updatedByName=:userName
        WHERE id=:id`,
      { id: opportunityId, followedOn, nextDate, userId: actor.userId, userName: actor.displayName },
    );
    await executeInTransaction(
      connection,
      `UPDATE merge_common_prospects
          SET lastFollowUpDate=GREATEST(COALESCE(lastFollowUpDate,:followedOn),:followedOn),
              nextFollowUpDate=:nextDate,version=version+1
        WHERE id=:prospectId`,
      { prospectId: opportunity.prospectId, followedOn, nextDate },
    );
    await audit(connection, actor, opportunityId, "followup", { prospectId: opportunity.prospectId, followedOn });
  });
  return getCrmOpportunity(opportunityId);
}
