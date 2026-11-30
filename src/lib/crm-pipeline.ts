import type { ProspectStage } from "./prospect";

export type CrmProspectSource = {
  id: string;
  customerId: string | null;
  salesStage: ProspectStage;
  status: string;
  expectedAmount: number | null;
  createdAt: string;
};

export type CrmStageEventSource = {
  prospectId: string;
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
  prospects: CrmProspectSource[];
  events: CrmStageEventSource[];
  projects: CrmProjectSource[];
  from?: string;
  to?: string;
}): CrmPipelineSnapshot {
  const from = input.from ? new Date(`${input.from}T00:00:00`).getTime() : Number.NEGATIVE_INFINITY;
  const to = input.to ? new Date(`${input.to}T23:59:59.999`).getTime() : Number.POSITIVE_INFINITY;
  const cohort = input.prospects.filter((row) => {
    const created = new Date(row.createdAt).getTime();
    return created >= from && created <= to;
  });
  const cohortIds = new Set(cohort.map((row) => row.id));
  const events = input.events.filter((event) => cohortIds.has(event.prospectId));
  const reached = new Set(events.map((event) => `${event.prospectId}:${event.toStage}`));

  const current = {
    named: 0,
    lead: 0,
    opportunity: 0,
    contract: 0,
    received: 0,
    repeat: 0,
    upgrade: 0,
  };
  for (const row of input.prospects) {
    if (row.customerId || row.status === "converted") continue;
    if (row.status === "closed") continue;
    if (row.salesStage === "opportunity") current.opportunity += 1;
    else if (row.salesStage === "lead") current.lead += 1;
    else current.named += 1;
  }

  const projectsByCustomer = new Map<string, CrmProjectSource[]>();
  for (const project of input.projects) {
    const customerId = String(project.customerId ?? "").trim();
    if (!customerId) continue;
    const rows = projectsByCustomer.get(customerId) ?? [];
    rows.push(project);
    projectsByCustomer.set(customerId, rows);
  }
  const contractCustomers = new Set<string>();
  const receivedCustomers = new Set<string>();
  const repeatCustomers = new Set<string>();
  for (const row of input.prospects) {
    const customerId = String(row.customerId ?? "").trim();
    if (!customerId) continue;
    const projects = projectsByCustomer.get(customerId) ?? [];
    if (projects.length >= 2) repeatCustomers.add(customerId);
    else if (projects.some((project) => project.receivedRevenueUsd > 0)) receivedCustomers.add(customerId);
    else contractCustomers.add(customerId);
  }
  current.contract = contractCustomers.size;
  current.received = receivedCustomers.size;
  current.repeat = repeatCustomers.size;

  const leadIds = new Set(cohort
    .filter((row) => row.salesStage !== "named" || reached.has(`${row.id}:lead`))
    .map((row) => row.id));
  const opportunityIds = new Set(cohort
    .filter((row) => row.salesStage === "opportunity" || row.customerId || reached.has(`${row.id}:opportunity`))
    .map((row) => row.id));
  const contractIds = new Set(cohort
    .filter((row) => row.customerId || reached.has(`${row.id}:converted`))
    .map((row) => row.id));
  const projectIds = new Set(cohort
    .filter((row) => {
      const customerId = String(row.customerId ?? "");
      return customerId && (projectsByCustomer.get(customerId) ?? []).some((project) =>
        new Date(project.createdAt).getTime() >= new Date(row.createdAt).getTime(),
      );
    })
    .map((row) => row.id));

  const opportunityAmount = cohort.reduce((sum, row) => {
    return opportunityIds.has(row.id) ? sum + Number(row.expectedAmount ?? 0) : sum;
  }, 0);
  const contractCustomerIds = new Set(cohort
    .filter((row) => contractIds.has(row.id))
    .map((row) => String(row.customerId ?? ""))
    .filter(Boolean));
  const contractAmount = [...contractCustomerIds].reduce((sum, customerId) => {
    const projects = projectsByCustomer.get(customerId) ?? [];
    return sum + projects.reduce((total, project) => total + Math.max(0, Number(project.receivedRevenueUsd ?? 0)), 0);
  }, 0);
  const funnel = {
    prospects: cohort.length,
    leads: leadIds.size,
    opportunities: opportunityIds.size,
    contracts: contractIds.size,
    projects: projectIds.size,
  };

  return {
    current,
    funnel,
    conversionRates: {
      prospectToLead: ratio(funnel.leads, funnel.prospects),
      leadToOpportunity: ratio(funnel.opportunities, funnel.leads),
      opportunityToContract: ratio(funnel.contracts, funnel.opportunities),
      contractToProject: ratio(funnel.projects, funnel.contracts),
      overall: ratio(funnel.projects, funnel.prospects),
    },
    amounts: {
      opportunity: opportunityAmount,
      contract: contractAmount,
      currency: "USD",
    },
  };
}
