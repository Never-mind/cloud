import { CRM_BUSINESS_LINE, isProspectStage } from "./prospect";
import { buildCrmPipelineSnapshot, type CrmAccountSource, type CrmOpportunitySource, type CrmProjectSource, type CrmStageEventSource } from "./crm-pipeline";
import { queryRowsRaw, type Row } from "./db";

function isoDate(value: Date) {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Mexico_City",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(value);
}

function defaultRange() {
  const today = isoDate(new Date());
  return { from: `${today.slice(0, 7)}-01`, to: today };
}

export async function loadProcurementCrmOverview(params: URLSearchParams) {
  const fallback = defaultRange();
  const from = params.get("from")?.trim() || fallback.from;
  const to = params.get("to")?.trim() || fallback.to;
  const ownerName = params.get("owner")?.trim() || "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to) || from > to) {
    throw new Error("CRM 统计日期范围无效");
  }

  const accountValues: Row = {
    businessLine: CRM_BUSINESS_LINE,
  };
  const ownerFilter = ownerName ? " AND ownerName=:ownerName" : "";
  if (ownerName) accountValues.ownerName = ownerName;
  const accountRows = await queryRowsRaw<Row>(
    `SELECT id, customerId, status,
            DATE_FORMAT(createdAt,'%Y-%m-%dT%H:%i:%s') AS createdAt
       FROM merge_common_prospects
      WHERE businessLine=:businessLine
        ${ownerFilter}
      ORDER BY createdAt ASC`,
    accountValues,
  );
  const accounts: CrmAccountSource[] = accountRows.map((row) => ({
    id: String(row.id),
    customerId: row.customerId ? String(row.customerId) : null,
    status: String(row.status ?? "new"),
    createdAt: String(row.createdAt),
  }));

  const accountIds = accounts.map(row => row.id);
  const opportunityRows = accountIds.length
    ? await queryRowsRaw<Row>(
        `SELECT id,prospectId,customerId,salesStage,status,expectedAmount,
                DATE_FORMAT(createdAt,'%Y-%m-%dT%H:%i:%s') AS createdAt
           FROM merge_common_crm_opportunities
          WHERE businessLine=:businessLine AND prospectId IN (:accountIds)
          ORDER BY createdAt ASC`,
        { businessLine: CRM_BUSINESS_LINE, accountIds },
      )
    : [];
  const opportunities: CrmOpportunitySource[] = opportunityRows.map(row => ({
    id: String(row.id),
    prospectId: String(row.prospectId),
    customerId: row.customerId ? String(row.customerId) : null,
    salesStage: isProspectStage(row.salesStage) ? row.salesStage : "lead",
    status: String(row.status ?? "open"),
    expectedAmount: row.expectedAmount === null || row.expectedAmount === undefined ? null : Number(row.expectedAmount),
    createdAt: String(row.createdAt),
  }));
  const opportunityIds = opportunities.map(row => row.id);
  const events: CrmStageEventSource[] = opportunityIds.length
    ? (await queryRowsRaw<Row>(
        `SELECT opportunityId, toStage
           FROM merge_common_crm_stage_events
          WHERE businessLine=:businessLine AND opportunityId IN (:opportunityIds)`,
        { businessLine: CRM_BUSINESS_LINE, opportunityIds },
      )).map((row) => ({ opportunityId: String(row.opportunityId), toStage: String(row.toStage) }))
    : [];

  const customerIds = [...new Set(accounts.map((row) => row.customerId).filter((value): value is string => Boolean(value)))];
  const projects: CrmProjectSource[] = customerIds.length
    ? (await queryRowsRaw<Row>(
        `SELECT id, customerId, COALESCE(receivedRevenueUsd,0) AS receivedRevenueUsd,
                DATE_FORMAT(createdAt,'%Y-%m-%dT%H:%i:%s') AS createdAt
           FROM merge_po_settlement_projects
          WHERE customerId IN (:customerIds)`,
        { customerIds },
      )).map((row) => ({
        id: String(row.id),
        customerId: row.customerId ? String(row.customerId) : null,
        receivedRevenueUsd: Number(row.receivedRevenueUsd ?? 0),
        createdAt: String(row.createdAt),
      }))
    : [];

  return {
    ...buildCrmPipelineSnapshot({ accounts, opportunities, events, projects, from, to }),
    filters: {
      businessLine: CRM_BUSINESS_LINE,
      businessLineLabel: "集采",
      from,
      to,
      owner: ownerName,
    },
    generatedAt: new Date().toISOString(),
  };
}
