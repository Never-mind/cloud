import { CRM_BUSINESS_LINE, isProspectStage } from "./prospect";
import { buildCrmPipelineSnapshot, type CrmAccountSource, type CrmOpportunitySource, type CrmProjectSource, type CrmStageEventSource } from "./crm-pipeline";
import { queryRowsRaw, type Row } from "./db";

export type PipelinePreviewItem = {
  id: string;
  title: string;
  subtitle: string;
  meta: string;
  href: string;
};

export type PipelinePreviews = Record<"named" | "lead" | "opportunity" | "contract" | "received" | "repeat" | "upgrade", PipelinePreviewItem[]>;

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
    `SELECT id, customerId, name, shortName, ownerName, status,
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
        `SELECT id,prospectId,customerId,name,ownerName,salesStage,status,expectedAmount,currency,
                DATE_FORMAT(nextFollowUpDate,'%Y-%m-%d') AS nextFollowUpDate,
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
  const projectRows = customerIds.length
    ? await queryRowsRaw<Row>(
      `SELECT p.id,p.customerId,COALESCE(p.receivedRevenueUsd,0) AS receivedRevenueUsd,
              DATE_FORMAT(p.createdAt,'%Y-%m-%dT%H:%i:%s') AS createdAt,c.name AS customerName
         FROM merge_po_settlement_projects p
         LEFT JOIN merge_common_customers c ON c.customerId=p.customerId
        WHERE p.customerId IN (:customerIds)`,
      { customerIds },
    )
    : [];
  const projects: CrmProjectSource[] = projectRows.map((row) => ({
    id: String(row.id),
    customerId: row.customerId ? String(row.customerId) : null,
    receivedRevenueUsd: Number(row.receivedRevenueUsd ?? 0),
    createdAt: String(row.createdAt),
  }));

  const snapshot = buildCrmPipelineSnapshot({ accounts, opportunities, events, projects, from, to });

  return {
    ...snapshot,
    previews: buildPipelinePreviews({ accountRows, opportunityRows, projectRows, from, to }),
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

function money(value: unknown, currency: unknown) {
  return `${String(currency || "USD")} ${Number(value ?? 0).toLocaleString(undefined, { maximumFractionDigits: 2 })}`;
}

export function buildPipelinePreviews(input: {
  accountRows: Row[];
  opportunityRows: Row[];
  projectRows: Row[];
  from: string;
  to: string;
}): PipelinePreviews {
  type Item = PipelinePreviewItem;
  const empty = () => ({ named: [] as Item[], lead: [] as Item[], opportunity: [] as Item[], contract: [] as Item[], received: [] as Item[], repeat: [] as Item[], upgrade: [] as Item[] });
  const output = empty();
  const fromTime = new Date(`${input.from}T00:00:00`).getTime();
  const toTime = new Date(`${input.to}T23:59:59.999`).getTime();
  const inRange = (value: unknown) => {
    const time = new Date(String(value ?? "")).getTime();
    return Number.isFinite(time) && time >= fromTime && time <= toTime;
  };
  const accounts = input.accountRows.filter(row => inRange(row.createdAt));
  const accountIds = new Set(accounts.map(row => String(row.id)));
  const accountById = new Map(accounts.map(row => [String(row.id), row]));
  const accountByCustomer = new Map(accounts.filter(row => row.customerId).map(row => [String(row.customerId), row]));
  const opportunities = input.opportunityRows.filter(row => accountIds.has(String(row.prospectId)) && inRange(row.createdAt));
  const open = opportunities.filter(row => row.status === "open");
  const accountsWithOpen = new Set(open.map(row => String(row.prospectId)));
  const projectRows = input.projectRows.filter(row => row.customerId && accountByCustomer.has(String(row.customerId)));
  const projectsByCustomer = new Map<string, Row[]>();
  for (const row of projectRows) {
    const customerId = String(row.customerId);
    projectsByCustomer.set(customerId, [...(projectsByCustomer.get(customerId) ?? []), row]);
  }
  const accountHref = (row: Row) => `/prospects/${encodeURIComponent(String(row.id))}#opportunities`;
  const opportunityItem = (row: Row): Item => {
    const account = accountById.get(String(row.prospectId));
    return {
      id: String(row.id),
      title: String(row.name || account?.name || "未命名机会"),
      subtitle: `${String(account?.name || "—")} · ${String(row.ownerName || account?.ownerName || "未分配")}`,
      meta: row.expectedAmount != null ? money(row.expectedAmount, row.currency) : (row.nextFollowUpDate ? `下次跟进 ${String(row.nextFollowUpDate)}` : "待补充金额"),
      href: accountHref(account ?? { id: row.prospectId }),
    };
  };
  output.named = accounts
    .filter(row => row.status !== "closed" && !row.customerId && !accountsWithOpen.has(String(row.id)))
    .map(row => ({
      id: String(row.id),
      title: String(row.name || "未命名客户"),
      subtitle: String(row.ownerName || "未分配负责人"),
      meta: "待识别销售机会",
      href: accountHref(row),
    }));
  output.lead = open.filter(row => row.salesStage === "lead").map(opportunityItem);
  output.opportunity = open.filter(row => row.salesStage === "opportunity").map(opportunityItem);
  output.contract = opportunities.filter(row => row.status === "won").map(opportunityItem);
  const receivedItems: Item[] = [];
  const repeatItems: Item[] = [];
  for (const [customerId, projects] of projectsByCustomer) {
    const account = accountByCustomer.get(customerId);
    const customerName = String(projects[0]?.customerName || account?.name || "未命名客户");
    const received = projects.reduce((sum, project) => sum + Math.max(0, Number(project.receivedRevenueUsd ?? 0)), 0);
    if (received > 0) receivedItems.push({ id: `received:${customerId}`, title: customerName, subtitle: `${projects.length} 个正式项目`, meta: `已回款 ${money(received, "USD")}`, href: `/customers/${encodeURIComponent(customerId)}` });
    if (projects.length >= 2) repeatItems.push({ id: `repeat:${customerId}`, title: customerName, subtitle: `${projects.length} 次合作 · 复购客户`, meta: "可继续挖掘升级需求", href: `/customers/${encodeURIComponent(customerId)}` });
  }
  output.received = receivedItems;
  output.repeat = repeatItems;
  output.upgrade = open
    .filter(row => {
      const account = accountById.get(String(row.prospectId));
      const customerId = String(account?.customerId ?? row.customerId ?? "");
      return customerId && (projectsByCustomer.get(customerId) ?? []).some(project =>
        new Date(String(project.createdAt)).getTime() < new Date(String(row.createdAt)).getTime(),
      );
    })
    .map(row => ({ ...opportunityItem(row), meta: `存量客户新增机会 · ${opportunityItem(row).meta}` }));
  return Object.fromEntries(Object.entries(output).map(([key, items]) => [key, items.slice(0, 200)])) as PipelinePreviews;
}
