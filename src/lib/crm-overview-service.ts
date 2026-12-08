import { CRM_BUSINESS_LINE, isProspectStage } from "./prospect";
import { CRM_DATE_TIME_ZONE, recentCrmMonthRange } from "./crm-date-range";
import {
  buildCrmPipelineSnapshot,
  evaluateCrmFunnel,
  exclusiveCrmStageScope,
  type CrmAccountSource,
  type CrmOpportunityLinkSource,
  type CrmOpportunitySource,
  type CrmProjectSource,
  type CrmStageEventSource,
} from "./crm-pipeline";
import { queryRowsRaw, type Row } from "./db";
import { zonedDayBoundary } from "./time-zone-date";

export type PipelinePreviewItem = {
  id: string;
  title: string;
  subtitle: string;
  meta: string;
  href: string;
  customerName?: string;
  statusLabel?: string;
};

export type PipelinePreviews = Record<"named" | "lead" | "opportunity" | "contract" | "received" | "repeat" | "upgrade", PipelinePreviewItem[]>;
export type FunnelPreviews = Record<"leads" | "followed" | "opportunities" | "quoted" | "projects", PipelinePreviewItem[]>;
export type ActiveFunnelSummary = Record<"leads" | "followed" | "opportunities" | "quoted" | "projects", number>;
export type CustomerListKey = "potential" | "formal" | "repeat" | "upgradeable";
export type CustomerListSummary = Record<CustomerListKey, number>;
export type CustomerListPreviews = Record<CustomerListKey, PipelinePreviewItem[]>;

type LegacyPipelineSource = {
  id: string;
  active: boolean;
  reachesProject: boolean;
  preview: PipelinePreviewItem;
};

function defaultRange() {
  return recentCrmMonthRange();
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
  const accountRows: Row[] = (await queryRowsRaw<Row>(
    `SELECT id, customerId, name, shortName, ownerName, status,
            UNIX_TIMESTAMP(createdAt) AS createdAtEpoch
       FROM merge_common_prospects
      WHERE businessLine=:businessLine
        ${ownerFilter}
      ORDER BY createdAt ASC`,
    accountValues,
  )).map((row): Row => ({
    ...row,
    createdAt: new Date(Number(row.createdAtEpoch) * 1000).toISOString(),
  }));
  const accounts: CrmAccountSource[] = accountRows.map((row) => ({
    id: String(row.id),
    customerId: row.customerId ? String(row.customerId) : null,
    status: String(row.status ?? "new"),
    createdAt: String(row.createdAt),
  }));

  const accountIds = accounts.map(row => row.id);
  const opportunityRows: Row[] = accountIds.length
    ? (await queryRowsRaw<Row>(
        `SELECT id,prospectId,customerId,name,ownerName,salesStage,status,expectedAmount,currency,
                contactName,needSummary,DATE_FORMAT(expectedCloseDate,'%Y-%m-%d') AS expectedCloseDate,
                DATE_FORMAT(nextFollowUpDate,'%Y-%m-%d') AS nextFollowUpDate,
                UNIX_TIMESTAMP(createdAt) AS createdAtEpoch
           FROM merge_common_crm_opportunities
          WHERE businessLine=:businessLine AND prospectId IN (:accountIds)
          ORDER BY createdAt ASC`,
        { businessLine: CRM_BUSINESS_LINE, accountIds },
      )).map((row): Row => ({
        ...row,
        createdAt: new Date(Number(row.createdAtEpoch) * 1000).toISOString(),
      }))
    : [];
  const opportunities: CrmOpportunitySource[] = opportunityRows.map(row => ({
    id: String(row.id),
    prospectId: String(row.prospectId),
    customerId: row.customerId ? String(row.customerId) : null,
    salesStage: isProspectStage(row.salesStage) ? row.salesStage : "lead",
    status: String(row.status ?? "open"),
    expectedAmount: row.expectedAmount === null || row.expectedAmount === undefined ? null : Number(row.expectedAmount),
    contactName: row.contactName ? String(row.contactName) : null,
    needSummary: row.needSummary ? String(row.needSummary) : null,
    expectedCloseDate: row.expectedCloseDate ? String(row.expectedCloseDate) : null,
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
  const [followupRows, quoteRows] = opportunityIds.length
    ? await Promise.all([
        queryRowsRaw<Row>(
          `SELECT DISTINCT opportunityId
             FROM merge_common_prospect_followups
            WHERE opportunityId IN (:opportunityIds)`,
          { opportunityIds },
        ),
        queryRowsRaw<Row>(
          `SELECT DISTINCT opportunityId
             FROM merge_po_quotations
            WHERE opportunityId IN (:opportunityIds)
           UNION
           SELECT DISTINCT opportunityId
             FROM merge_po_customer_pos
            WHERE status='confirmed' AND opportunityId IN (:opportunityIds)`,
          { opportunityIds },
        ),
      ])
    : [[], []];
  const followups: CrmOpportunityLinkSource[] = followupRows.map(row => ({
    opportunityId: row.opportunityId ? String(row.opportunityId) : null,
  }));
  const quotes: CrmOpportunityLinkSource[] = quoteRows.map(row => ({
    opportunityId: row.opportunityId ? String(row.opportunityId) : null,
  }));

  const projectRows: Row[] = (await queryRowsRaw<Row>(
    `SELECT p.id,p.projectNo,p.projectName,p.customerId,p.opportunityId,p.status,COALESCE(p.receivedRevenueUsd,0) AS receivedRevenueUsd,
              UNIX_TIMESTAMP(p.createdAt) AS createdAtEpoch,
              COALESCE(NULLIF(c.shortName,''),NULLIF(c.nameCn,''),c.name) AS customerName
         FROM merge_po_settlement_projects p
         LEFT JOIN merge_common_customers c ON c.customerId=p.customerId
        ORDER BY p.createdAt DESC`,
    )).map((row): Row => ({
      ...row,
      createdAt: new Date(Number(row.createdAtEpoch) * 1000).toISOString(),
    }));
  const projects: CrmProjectSource[] = projectRows.map((row) => ({
    id: String(row.id),
    customerId: row.customerId ? String(row.customerId) : null,
    opportunityId: row.opportunityId ? String(row.opportunityId) : null,
    status: row.status ? String(row.status) : null,
    receivedRevenueUsd: Number(row.receivedRevenueUsd ?? 0),
    createdAt: String(row.createdAt),
  }));
  const [unprojectedQuoteRows, unprojectedPoRows] = await Promise.all([
    queryRowsRaw<Row>(
      `SELECT q.id,q.quotationNo,q.projectName,q.customerId,q.opportunityId,q.prospectId,q.status,q.totalAmount,q.currency,
              COALESCE(NULLIF(c.shortName,''),NULLIF(c.nameCn,''),c.name) AS customerName
         FROM merge_po_quotations q
         LEFT JOIN merge_common_customers c ON c.customerId=q.customerId
         LEFT JOIN merge_po_settlement_projects sp ON sp.quotationId=q.id OR sp.quotationNo=q.quotationNo
        WHERE sp.id IS NULL AND q.status IN ('draft','confirmed')
        ORDER BY q.createdAt DESC`,
    ),
    queryRowsRaw<Row>(
      `SELECT p.id,p.poNo,p.projectName,p.customerId,p.opportunityId,p.prospectId,p.status,p.currency,
              COALESCE(NULLIF(c.shortName,''),NULLIF(c.nameCn,''),c.name) AS customerName
         FROM merge_po_customer_pos p
         LEFT JOIN merge_common_customers c ON c.customerId=p.customerId
         LEFT JOIN merge_po_quotations q ON q.sourcePoId=p.id OR q.sourcePoNo=p.poNo
         LEFT JOIN merge_po_settlement_projects sp ON sp.quotationId=q.id OR sp.quotationNo=q.quotationNo
        WHERE q.id IS NULL AND sp.id IS NULL AND p.status IN ('draft','confirmed')
        ORDER BY p.createdAt DESC`,
    ),
  ]);

  const snapshot = buildCrmPipelineSnapshot({ accounts, opportunities, events, followups, quotes, projects, from, to });
  const funnelCohort = evaluateCrmFunnel({ opportunities, events, followups, quotes, projects }, from, to);
  const accountById = new Map(accountRows.map(row => [String(row.id), row]));
  const opportunityById = new Map(opportunityRows.map(row => [String(row.id), row]));
  const opportunityPreviewById = new Map(
    opportunityRows.map(row => [String(row.id), opportunityPreviewItem(row, accountById)]),
  );
  const projectStatusLabel = (status: unknown) => ({
    purchasing: "采购中",
    procurement_completed: "采购完成",
    accepting: "验收中",
    acceptance_completed: "验收完成",
    closed: "已完结",
  } as Record<string, string>)[String(status ?? "")] || "进行中";
  const quoteStatusLabel = (status: unknown) => ({
    draft: "草稿",
    confirmed: "已确认",
  } as Record<string, string>)[String(status ?? "")] || "报价中";

  const projectSources: LegacyPipelineSource[] = projectRows.map(row => {
    const linkedOpportunityId = String(row.opportunityId ?? "");
    const useRealOpportunity = Boolean(linkedOpportunityId && funnelCohort.leadIds.has(linkedOpportunityId));
    return {
      id: useRealOpportunity ? linkedOpportunityId : `legacy-project:${String(row.id)}`,
      active: String(row.status ?? "") !== "closed",
      reachesProject: true,
      preview: {
        id: useRealOpportunity ? linkedOpportunityId : `legacy-project:${String(row.id)}`,
        title: String(row.projectName || row.projectNo || "未命名项目"),
        subtitle: `${String(row.projectNo || "—")} · ${String(row.customerName || "—")}`,
        meta: projectStatusLabel(row.status),
        href: `/po/settlement-projects/${encodeURIComponent(String(row.id))}`,
        customerName: String(row.customerName || "—"),
        statusLabel: projectStatusLabel(row.status),
      },
    };
  });
  const projectPreviewBySourceId = new Map(projectSources.map(source => [source.id, source.preview]));
  const projectPreviewByProjectId = new Map(
    projectRows.map((row, index) => [String(row.id), projectSources[index].preview]),
  );

  const commercialSources: LegacyPipelineSource[] = [
    ...unprojectedQuoteRows.map((row): LegacyPipelineSource | null => {
      const linkedOpportunityId = String(row.opportunityId ?? "");
      if (linkedOpportunityId && funnelCohort.leadIds.has(linkedOpportunityId)) return null;
      const id = `legacy-quotation:${String(row.id)}`;
      return {
        id,
        active: true,
        reachesProject: false,
        preview: {
          id,
          title: String(row.projectName || row.quotationNo || "未立项报价"),
          subtitle: `${String(row.quotationNo || "—")} · ${String(row.customerName || "—")}`,
          meta: `报价${quoteStatusLabel(row.status)}`,
          href: `/quotation/list/${encodeURIComponent(String(row.id))}`,
          customerName: String(row.customerName || "—"),
          statusLabel: row.status === "draft" ? "报价中" : "报价已确认",
        },
      };
    }),
    ...unprojectedPoRows.map((row): LegacyPipelineSource | null => {
      const linkedOpportunityId = String(row.opportunityId ?? "");
      if (linkedOpportunityId && funnelCohort.leadIds.has(linkedOpportunityId)) return null;
      const id = `legacy-po:${String(row.id)}`;
      return {
        id,
        active: true,
        reachesProject: false,
        preview: {
          id,
          title: String(row.projectName || row.poNo || "未立项客户PO"),
          subtitle: `${String(row.poNo || "—")} · ${String(row.customerName || "—")}`,
          meta: `客户PO · ${quoteStatusLabel(row.status)}`,
          href: `/customer-pos/${encodeURIComponent(String(row.id))}`,
          customerName: String(row.customerName || "—"),
          statusLabel: row.status === "draft" ? "PO草稿" : "PO已确认",
        },
      };
    }),
  ].filter((source): source is LegacyPipelineSource => source !== null);

  const legacySources = [...projectSources, ...commercialSources];
  const sourcePreviewById = new Map([
    ...opportunityPreviewById,
    ...legacySources.map(source => [source.id, source.preview] as const),
  ]);
  const funnelItemsIncludingLegacy = (ids: Set<string>, meta?: string) => [...ids]
    .map(id => {
      const opportunity = opportunityById.get(id);
      if (opportunity) {
        const preview = opportunityPreviewItem(opportunity, accountById);
        return { ...preview, meta: meta ?? preview.meta };
      }
      const preview = sourcePreviewById.get(id);
      return preview ? { ...preview, meta: meta ?? preview.meta } : null;
    })
    .filter((item): item is PipelinePreviewItem => Boolean(item))
    .slice(0, 200);

  const funnelLeadIds = new Set(funnelCohort.leadIds);
  const funnelFollowedIds = new Set(funnelCohort.followedIds);
  const funnelOpportunityIds = new Set(funnelCohort.opportunityIds);
  const funnelQuotedIds = new Set(funnelCohort.quotedIds);
  const funnelProjectIds = new Set(funnelCohort.projectOpportunityIds);
  for (const source of legacySources) {
    funnelLeadIds.add(source.id);
    funnelFollowedIds.add(source.id);
    funnelOpportunityIds.add(source.id);
    funnelQuotedIds.add(source.id);
    if (source.reachesProject) funnelProjectIds.add(source.id);
  }
  for (const source of projectSources) {
    funnelQuotedIds.add(source.id);
    funnelProjectIds.add(source.id);
  }
  const funnel = {
    leads: funnelLeadIds.size,
    followed: funnelFollowedIds.size,
    opportunities: funnelOpportunityIds.size,
    quoted: funnelQuotedIds.size,
    projects: funnelProjectIds.size,
  };
  const funnelPreviews: FunnelPreviews = {
    leads: funnelItemsIncludingLegacy(funnelLeadIds),
    followed: funnelItemsIncludingLegacy(funnelFollowedIds, "有效线索"),
    opportunities: funnelItemsIncludingLegacy(funnelOpportunityIds, "已进入商机"),
    quoted: funnelItemsIncludingLegacy(funnelQuotedIds, "项目报价"),
    projects: [...funnelProjectIds]
      .map(id => projectPreviewBySourceId.get(id) ?? sourcePreviewById.get(id))
      .filter((item): item is PipelinePreviewItem => Boolean(item))
      .slice(0, 200),
  };
  const activeOpportunityIds = (ids: Set<string>) => new Set(
    [...ids].filter(id => opportunityById.get(id)?.status === "open"),
  );
  const activeLeadIds = activeOpportunityIds(funnelLeadIds);
  const activeFollowedIds = activeOpportunityIds(funnelFollowedIds);
  const activeOpportunityStageIds = activeOpportunityIds(funnelOpportunityIds);
  const activeQuotedIds = activeOpportunityIds(funnelQuotedIds);
  const activeProjectRows = projectRows.filter(row => String(row.status ?? "") !== "closed");
  // 历史基线只用于累计漏斗；进行中的项目只出现在“正式立项”，
  // 不再重复占用线索、商机或报价阶段。
  for (const source of projectSources) {
    activeLeadIds.delete(source.id);
    activeFollowedIds.delete(source.id);
    activeOpportunityStageIds.delete(source.id);
    activeQuotedIds.delete(source.id);
  }
  // 尚未生成项目的报价/PO只停留在“项目报价”，不反向前移到线索或商机。
  for (const source of commercialSources) {
    if (source.active) activeQuotedIds.add(source.id);
  }
  const exclusiveActive = exclusiveCrmStageScope({
    leads: activeLeadIds,
    followed: activeFollowedIds,
    opportunities: activeOpportunityStageIds,
    quoted: activeQuotedIds,
    projects: projectSources.map(source => source.id),
  });
  const activeFunnel: ActiveFunnelSummary = {
    leads: exclusiveActive.leadIds.size,
    followed: exclusiveActive.followedIds.size,
    opportunities: exclusiveActive.opportunityIds.size,
    quoted: exclusiveActive.quotedIds.size,
    projects: activeProjectRows.length,
  };
  const activeFunnelPreviews: FunnelPreviews = {
    leads: funnelItemsIncludingLegacy(exclusiveActive.leadIds),
    followed: funnelItemsIncludingLegacy(exclusiveActive.followedIds, "有效线索 · 进行中"),
    opportunities: funnelItemsIncludingLegacy(exclusiveActive.opportunityIds, "商机 · 进行中"),
    quoted: funnelItemsIncludingLegacy(exclusiveActive.quotedIds, "项目报价 · 进行中"),
    projects: activeProjectRows.map(row => projectPreviewByProjectId.get(String(row.id)))
      .filter((item): item is PipelinePreviewItem => Boolean(item)),
  };
  const customerRows: Row[] = await queryRowsRaw<Row>(
    `SELECT customerId,customerCode,name,nameCn,shortName,status
       FROM merge_common_customers
      WHERE status='active'
      ORDER BY customerCode ASC`,
  );
  const customerById = new Map(customerRows.map(row => [String(row.customerId), row]));
  const projectsByCustomer = new Map<string, Row[]>();
  for (const project of projectRows) {
    const customerId = String(project.customerId ?? "");
    if (!customerId) continue;
    projectsByCustomer.set(customerId, [...(projectsByCustomer.get(customerId) ?? []), project]);
  }
  const potentialAccounts = accountRows.filter(row =>
    row.status !== "closed" && row.status !== "converted" && !row.customerId,
  );
  const crmCustomerIds = new Set([
    ...accounts.map(row => String(row.customerId ?? "")).filter(Boolean),
    ...projectRows.map(row => String(row.customerId ?? "")).filter(Boolean),
  ]);
  const formalCustomerIds = [...customerById.keys()].filter(customerId => crmCustomerIds.has(customerId));
  const repeatCustomerIds = formalCustomerIds.filter(customerId =>
    (projectsByCustomer.get(customerId) ?? []).length >= 2,
  );
  const upgradeCustomerOpportunities = new Map<string, Row>();
  for (const opportunity of opportunityRows.filter(row => row.status === "open")) {
    const account = accountById.get(String(opportunity.prospectId));
    const customerId = String(account?.customerId ?? opportunity.customerId ?? "");
    if (!customerId) continue;
    const hasEarlierProject = (projectsByCustomer.get(customerId) ?? []).some(project =>
      new Date(String(project.createdAt)).getTime() < new Date(String(opportunity.createdAt)).getTime(),
    );
    if (hasEarlierProject) upgradeCustomerOpportunities.set(customerId, opportunity);
  }
  const customerListSummary: CustomerListSummary = {
    potential: potentialAccounts.length,
    formal: formalCustomerIds.length,
    repeat: repeatCustomerIds.length,
    upgradeable: upgradeCustomerOpportunities.size,
  };
  const customerName = (customerId: string) => {
    const customer = customerById.get(customerId);
    return String(customer?.shortName || customer?.nameCn || customer?.name || customer?.customerCode || customerId);
  };
  const prospectStatusLabel = (status: unknown) => ({
    new: "待联系",
    following: "跟进中",
    paused: "暂缓",
    closed: "已终止",
  } as Record<string, string>)[String(status ?? "")] || "潜在客户";
  const customerListPreviews: CustomerListPreviews = {
    potential: potentialAccounts.map(row => ({
      id: `potential:${String(row.id)}`,
      title: String(row.name || "未命名潜在客户"),
      subtitle: String(row.ownerName || "未分配负责人"),
      meta: prospectStatusLabel(row.status),
      href: `/prospects/${encodeURIComponent(String(row.id))}#opportunities`,
    })),
    formal: formalCustomerIds.map(customerId => ({
      id: `formal:${customerId}`,
      title: customerName(customerId),
      subtitle: String(customerById.get(customerId)?.customerCode || "正式客户"),
      meta: `合作 ${(projectsByCustomer.get(customerId) ?? []).length} 次`,
      href: `/customers/${encodeURIComponent(customerId)}`,
    })),
    repeat: repeatCustomerIds.map(customerId => ({
      id: `repeat:${customerId}`,
      title: customerName(customerId),
      subtitle: String(customerById.get(customerId)?.customerCode || "正式客户"),
      meta: `合作 ${(projectsByCustomer.get(customerId) ?? []).length} 次`,
      href: `/customers/${encodeURIComponent(customerId)}`,
    })),
    upgradeable: [...upgradeCustomerOpportunities.entries()].map(([customerId, opportunity]) => ({
      id: `upgradeable:${customerId}`,
      title: customerName(customerId),
      subtitle: String(opportunity.name || "存量客户新增机会"),
      meta: opportunity.expectedAmount == null
        ? "可继续升级"
        : `${String(opportunity.currency || "USD")} ${Number(opportunity.expectedAmount).toLocaleString()}`,
      href: `/customers/${encodeURIComponent(customerId)}#crm-opportunities`,
    })),
  };

  return {
    ...snapshot,
    funnel,
    previews: buildPipelinePreviews({ accountRows, opportunityRows, projectRows, from, to }),
    funnelPreviews,
    activeFunnel,
    activeFunnelPreviews,
    projectSummary: {
      active: activeProjectRows.length,
      total: projectRows.length,
    },
    customerListSummary,
    customerListPreviews,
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

function opportunityPreviewItem(row: Row, accountById: Map<string, Row>): PipelinePreviewItem {
  const account = accountById.get(String(row.prospectId));
  return {
    id: String(row.id),
    title: String(row.name || account?.name || "未命名机会"),
    subtitle: `${String(account?.name || "—")} · ${String(row.ownerName || account?.ownerName || "未分配")}`,
    meta: row.expectedAmount != null ? money(row.expectedAmount, row.currency) : (row.nextFollowUpDate ? `下次跟进 ${String(row.nextFollowUpDate)}` : "待补充金额"),
    href: `/prospects/${encodeURIComponent(String(row.prospectId))}#opportunities`,
    customerName: String(account?.shortName || account?.name || "—"),
    statusLabel: row.status === "won" ? "已成交" : row.status === "lost" ? "已终止" : "跟进中",
  };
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
  const fromTime = zonedDayBoundary(input.from, CRM_DATE_TIME_ZONE);
  const toTime = zonedDayBoundary(input.to, CRM_DATE_TIME_ZONE, true);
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
  const opportunityItem = (row: Row): Item => opportunityPreviewItem(row, accountById);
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
