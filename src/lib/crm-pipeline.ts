import type { ProspectStage } from "./prospect";
import { CRM_DATE_TIME_ZONE } from "./crm-date-range";
import { zonedDayBoundary } from "./time-zone-date";

export type CrmAccountSource = {
  id: string;
  customerId: string | null;
  status: string;
  createdAt: string;
};

export type CrmOpportunitySource = {
  id: string;
  prospectId: string;
  customerId: string | null;
  salesStage: ProspectStage;
  status: string;
  expectedAmount: number | null;
  contactName?: string | null;
  needSummary?: string | null;
  expectedCloseDate?: string | null;
  createdAt: string;
};

export type CrmStageEventSource = {
  opportunityId: string;
  toStage: string;
};

export type CrmOpportunityLinkSource = {
  opportunityId: string | null;
};

export type CrmProjectSource = {
  id: string;
  customerId: string | null;
  opportunityId: string | null;
  status?: string | null;
  receivedRevenueUsd: number;
  createdAt: string;
};

export type CrmPipelineSnapshot = {
  current: {
    named: number;
    lead: number;
    opportunity: number;
    contract: number;
    received: number;
    repeat: number;
    upgrade: number;
  };
  funnel: {
    leads: number;
    followed: number;
    opportunities: number;
    quoted: number;
    projects: number;
  };
  conversionRates: {
    leadToFollowed: number;
    followedToOpportunity: number;
    opportunityToQuoted: number;
    quotedToProject: number;
    overall: number;
  };
  amounts: {
    opportunity: number;
    contract: number;
    currency: string;
  };
};

export type CrmFunnelEvaluation = {
  opportunities: CrmOpportunitySource[];
  leadIds: Set<string>;
  followedIds: Set<string>;
  opportunityIds: Set<string>;
  quotedIds: Set<string>;
  projectOpportunityIds: Set<string>;
  wonIds: Set<string>;
};

/**
 * 首页“销售管道 · 当前机会”按最靠后的当前阶段展示。
 * 累计漏斗仍使用各自的累计集合；本函数只计算当前阶段清单，
 * 避免同一销售机会同时出现在商机、报价和正式立项等多个卡片中。
 */
export function exclusiveCrmStageScope(input: {
  leads: Iterable<string>;
  followed: Iterable<string>;
  opportunities: Iterable<string>;
  quoted: Iterable<string>;
  projects: Iterable<string>;
}) {
  const projectIds = new Set(input.projects);
  const quotedIds = new Set([...input.quoted].filter(id => !projectIds.has(id)));
  const opportunityIds = new Set([...input.opportunities].filter(id => !projectIds.has(id) && !quotedIds.has(id)));
  const followedIds = new Set([...input.followed].filter(id => !projectIds.has(id) && !quotedIds.has(id) && !opportunityIds.has(id)));
  const leadIds = new Set([...input.leads].filter(id => !projectIds.has(id) && !quotedIds.has(id) && !opportunityIds.has(id) && !followedIds.has(id)));
  return { leadIds, followedIds, opportunityIds, quotedIds };
}

function ratio(numerator: number, denominator: number) {
  return denominator > 0 ? numerator / denominator : 0;
}

function qualifiedDirectOpportunity(opportunity: CrmOpportunitySource) {
  return opportunity.salesStage === "opportunity"
    && Boolean(String(opportunity.contactName ?? "").trim())
    && Boolean(String(opportunity.needSummary ?? "").trim())
    && Number(opportunity.expectedAmount ?? 0) > 0
    && Boolean(String(opportunity.expectedCloseDate ?? "").trim());
}

export function evaluateCrmFunnel(input: {
  opportunities: CrmOpportunitySource[];
  events: CrmStageEventSource[];
  followups?: CrmOpportunityLinkSource[];
  quotes?: CrmOpportunityLinkSource[];
  projects: CrmProjectSource[];
}, fromDate?: string, toDate?: string): CrmFunnelEvaluation {
  const from = fromDate ? zonedDayBoundary(fromDate, CRM_DATE_TIME_ZONE) : Number.NEGATIVE_INFINITY;
  const to = toDate ? zonedDayBoundary(toDate, CRM_DATE_TIME_ZONE, true) : Number.POSITIVE_INFINITY;
  const opportunities = input.opportunities.filter(opportunity => {
    const created = new Date(opportunity.createdAt).getTime();
    return created >= from && created <= to;
  });
  const opportunityIds = new Set(opportunities.map(opportunity => opportunity.id));
  const events = input.events.filter(event => opportunityIds.has(event.opportunityId));
  const reached = new Set(events.map(event => `${event.opportunityId}:${event.toStage}`));

  // 同一批线索按销售机会 ID 累计到达，每一层都从上一层继续筛选。
  const leadIds = new Set(opportunities.map(opportunity => opportunity.id));
  const followedIds = new Set<string>((input.followups ?? [])
    .map(row => String(row.opportunityId ?? ""))
    .filter(id => leadIds.has(id)));
  for (const opportunity of opportunities) {
    if (qualifiedDirectOpportunity(opportunity)) followedIds.add(opportunity.id);
  }
  const stageOpportunityIds = new Set(opportunities
    .filter(opportunity => followedIds.has(opportunity.id))
    .filter(opportunity => opportunity.salesStage === "opportunity" || reached.has(`${opportunity.id}:opportunity`))
    .map(opportunity => opportunity.id));
  const wonIds = new Set(opportunities
    .filter(opportunity => opportunity.status === "won" || reached.has(`${opportunity.id}:won`) || reached.has(`${opportunity.id}:converted`))
    .map(opportunity => opportunity.id));
  const quotedIds = new Set((input.quotes ?? [])
    .map(row => String(row.opportunityId ?? ""))
    .filter(id => stageOpportunityIds.has(id)));
  const projectOpportunityIds = new Set(input.projects
    .map(project => String(project.opportunityId ?? ""))
    .filter(id => id && quotedIds.has(id) && wonIds.has(id)));

  return {
    opportunities,
    leadIds,
    followedIds,
    opportunityIds: stageOpportunityIds,
    quotedIds,
    projectOpportunityIds,
    wonIds,
  };
}

export function buildCrmPipelineSnapshot(input: {
  accounts: CrmAccountSource[];
  opportunities: CrmOpportunitySource[];
  events: CrmStageEventSource[];
  followups?: CrmOpportunityLinkSource[];
  quotes?: CrmOpportunityLinkSource[];
  projects: CrmProjectSource[];
  from?: string;
  to?: string;
}): CrmPipelineSnapshot {
  const from = input.from ? zonedDayBoundary(input.from, CRM_DATE_TIME_ZONE) : Number.NEGATIVE_INFINITY;
  const to = input.to ? zonedDayBoundary(input.to, CRM_DATE_TIME_ZONE, true) : Number.POSITIVE_INFINITY;
  const accountCohort = input.accounts.filter(account => {
    const created = new Date(account.createdAt).getTime();
    return created >= from && created <= to;
  });
  const accountIds = new Set(input.accounts.map(account => account.id));
  const accountById = new Map(input.accounts.map(account => [account.id, account]));
  const funnelCohort = evaluateCrmFunnel({
    opportunities: input.opportunities.filter(opportunity => accountIds.has(opportunity.prospectId)),
    events: input.events,
    followups: input.followups,
    quotes: input.quotes,
    projects: input.projects,
  }, input.from, input.to);
  const opportunities = funnelCohort.opportunities;
  const openOpportunities = opportunities.filter(opportunity => opportunity.status === "open");
  const accountsWithOpenOpportunity = new Set(openOpportunities.map(opportunity => opportunity.prospectId));

  const projectsByCustomer = new Map<string, CrmProjectSource[]>();
  for (const project of input.projects) {
    const customerId = String(project.customerId ?? "").trim();
    if (!customerId) continue;
    const rows = projectsByCustomer.get(customerId) ?? [];
    rows.push(project);
    projectsByCustomer.set(customerId, rows);
  }

  const customerIds = [...new Set(accountCohort.map(account => account.customerId).filter((value): value is string => Boolean(value)))];
  const receivedCustomers = customerIds.filter(customerId => (projectsByCustomer.get(customerId) ?? []).some(project => project.receivedRevenueUsd > 0));
  const repeatCustomers = customerIds.filter(customerId => (projectsByCustomer.get(customerId) ?? []).length >= 2);
  const upgradeOpportunities = openOpportunities.filter(opportunity => {
    const customerId = String(accountById.get(opportunity.prospectId)?.customerId ?? opportunity.customerId ?? "");
    return customerId && (projectsByCustomer.get(customerId) ?? []).some(project =>
      new Date(project.createdAt).getTime() < new Date(opportunity.createdAt).getTime(),
    );
  });

  const wonIds = funnelCohort.wonIds;
  const opportunityStageIds = funnelCohort.opportunityIds;
  const wonCustomerIds = new Set(opportunities
    .filter(opportunity => wonIds.has(opportunity.id))
    .map(opportunity => String(opportunity.customerId ?? ""))
    .filter(Boolean));
  const projectCustomerIds = new Set(input.projects
    .filter(project => project.customerId && wonCustomerIds.has(project.customerId))
    .map(project => String(project.customerId)));
  const opportunityAmount = opportunities.reduce((sum, opportunity) => {
    return opportunityStageIds.has(opportunity.id) && opportunity.status === "open"
      ? sum + Number(opportunity.expectedAmount ?? 0)
      : sum;
  }, 0);
  const contractAmount = [...wonCustomerIds].reduce((sum, customerId) => {
    return sum + (projectsByCustomer.get(customerId) ?? []).reduce((total, project) => total + Math.max(0, Number(project.receivedRevenueUsd ?? 0)), 0);
  }, 0);

  return {
    current: {
      named: accountCohort.filter(account => account.status !== "closed" && !account.customerId && !accountsWithOpenOpportunity.has(account.id)).length,
      lead: openOpportunities.filter(opportunity => opportunity.salesStage === "lead").length,
      opportunity: openOpportunities.filter(opportunity => opportunity.salesStage === "opportunity").length,
      contract: wonIds.size,
      received: receivedCustomers.length,
      repeat: repeatCustomers.length,
      upgrade: upgradeOpportunities.length,
    },
    funnel: {
      leads: funnelCohort.leadIds.size,
      followed: funnelCohort.followedIds.size,
      opportunities: funnelCohort.opportunityIds.size,
      quoted: funnelCohort.quotedIds.size,
      projects: funnelCohort.projectOpportunityIds.size,
    },
    conversionRates: {
      leadToFollowed: ratio(funnelCohort.followedIds.size, funnelCohort.leadIds.size),
      followedToOpportunity: ratio(funnelCohort.opportunityIds.size, funnelCohort.followedIds.size),
      opportunityToQuoted: ratio(funnelCohort.quotedIds.size, funnelCohort.opportunityIds.size),
      quotedToProject: ratio(funnelCohort.projectOpportunityIds.size, funnelCohort.quotedIds.size),
      overall: ratio(funnelCohort.projectOpportunityIds.size, funnelCohort.leadIds.size),
    },
    amounts: {
      opportunity: opportunityAmount,
      contract: contractAmount,
      currency: "USD",
    },
  };
}
