import type { ProspectStage } from "./prospect";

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
  createdAt: string;
};

export type CrmStageEventSource = {
  opportunityId: string;
  toStage: string;
};

export type CrmProjectSource = {
  id: string;
  customerId: string | null;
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
    prospects: number;
    leads: number;
    opportunities: number;
    contracts: number;
    projects: number;
  };
  conversionRates: {
    prospectToLead: number;
    leadToOpportunity: number;
    opportunityToContract: number;
    contractToProject: number;
    overall: number;
  };
  amounts: {
    opportunity: number;
    contract: number;
    currency: string;
  };
};

function ratio(numerator: number, denominator: number) {
  return denominator > 0 ? numerator / denominator : 0;
}

export function buildCrmPipelineSnapshot(input: {
  accounts: CrmAccountSource[];
  opportunities: CrmOpportunitySource[];
  events: CrmStageEventSource[];
  projects: CrmProjectSource[];
  from?: string;
  to?: string;
}): CrmPipelineSnapshot {
  const from = input.from ? new Date(`${input.from}T00:00:00`).getTime() : Number.NEGATIVE_INFINITY;
  const to = input.to ? new Date(`${input.to}T23:59:59.999`).getTime() : Number.POSITIVE_INFINITY;
  const accountCohort = input.accounts.filter(account => {
    const created = new Date(account.createdAt).getTime();
    return created >= from && created <= to;
  });
  const accountIds = new Set(accountCohort.map(account => account.id));
  const accountById = new Map(accountCohort.map(account => [account.id, account]));
  const opportunities = input.opportunities.filter(opportunity => {
    const created = new Date(opportunity.createdAt).getTime();
    return accountIds.has(opportunity.prospectId) && created >= from && created <= to;
  });
  const opportunityIds = new Set(opportunities.map(opportunity => opportunity.id));
  const events = input.events.filter(event => opportunityIds.has(event.opportunityId));
  const reached = new Set(events.map(event => `${event.opportunityId}:${event.toStage}`));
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

  const leadIds = new Set(opportunities
    .filter(opportunity => opportunity.salesStage !== "named" || reached.has(`${opportunity.id}:lead`))
    .map(opportunity => opportunity.id));
  const opportunityStageIds = new Set(opportunities
    .filter(opportunity => opportunity.salesStage === "opportunity" || reached.has(`${opportunity.id}:opportunity`))
    .map(opportunity => opportunity.id));
  const wonIds = new Set(opportunities
    .filter(opportunity => opportunity.status === "won" || reached.has(`${opportunity.id}:won`) || reached.has(`${opportunity.id}:converted`))
    .map(opportunity => opportunity.id));
  const wonCustomerIds = new Set(opportunities
    .filter(opportunity => wonIds.has(opportunity.id))
    .map(opportunity => String(opportunity.customerId ?? ""))
    .filter(Boolean));
  const leadAccountIds = new Set(opportunities.filter(opportunity => leadIds.has(opportunity.id)).map(opportunity => opportunity.prospectId));
  const opportunityAccountIds = new Set(opportunities.filter(opportunity => opportunityStageIds.has(opportunity.id)).map(opportunity => opportunity.prospectId));
  const wonAccountIds = new Set(opportunities.filter(opportunity => wonIds.has(opportunity.id)).map(opportunity => opportunity.prospectId));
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
      prospects: accountCohort.length,
      leads: leadAccountIds.size,
      opportunities: opportunityAccountIds.size,
      contracts: wonAccountIds.size,
      projects: projectCustomerIds.size,
    },
    conversionRates: {
      prospectToLead: ratio(leadAccountIds.size, accountCohort.length),
      leadToOpportunity: ratio(opportunityAccountIds.size, leadAccountIds.size),
      opportunityToContract: ratio(wonAccountIds.size, opportunityAccountIds.size),
      contractToProject: ratio(projectCustomerIds.size, wonAccountIds.size),
      overall: ratio(projectCustomerIds.size, accountCohort.length),
    },
    amounts: {
      opportunity: opportunityAmount,
      contract: contractAmount,
      currency: "USD",
    },
  };
}
