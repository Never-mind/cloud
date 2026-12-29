import { queryRows, type Row } from "./db";

function text(value: unknown) {
  return String(value ?? "").trim();
}

export async function listCustomerOpportunities(customerIdValue: unknown, prospectIdValue?: unknown) {
  const customerId = text(customerIdValue);
  const prospectId = text(prospectIdValue);
  if (customerId) {
    return queryRows<Row>(
      `SELECT id,name,opportunityNo,customerId,prospectId,status,salesStage
         FROM merge_common_crm_opportunities
        WHERE customerId=:customerId
        ORDER BY updatedAt DESC,id DESC`,
      { customerId },
    );
  }
  if (prospectId) {
    return queryRows<Row>(
      `SELECT id,name,opportunityNo,customerId,prospectId,status,salesStage
         FROM merge_common_crm_opportunities
        WHERE prospectId=:prospectId
        ORDER BY updatedAt DESC,id DESC`,
      { prospectId },
    );
  }
  return [] as Row[];
}

export async function resolveCustomerOpportunityLink(input: {
  customerId?: unknown;
  opportunityId?: unknown;
  prospectId?: unknown;
  requireWhenMultiple?: boolean;
}) {
  let customerId = text(input.customerId);
  let prospectId = text(input.prospectId);
  const opportunityId = text(input.opportunityId);

  if (opportunityId) {
    const [opportunity] = await queryRows<Row>(
      `SELECT id,name,customerId,prospectId
         FROM merge_common_crm_opportunities
        WHERE id=:id
        LIMIT 1`,
      { id: opportunityId },
    );
    if (!opportunity) throw new Error("所选CRM商机不存在");
    const opportunityCustomerId = text(opportunity.customerId);
    if (!customerId && opportunityCustomerId) customerId = opportunityCustomerId;
    if (customerId && opportunityCustomerId && customerId !== opportunityCustomerId) {
      throw new Error("所选CRM商机不属于该客户");
    }
    if (!prospectId) prospectId = text(opportunity.prospectId);
    return {
      customerId: customerId || null,
      prospectId: prospectId || null,
      opportunityId,
      opportunityCount: 1,
      autoLinked: false,
    };
  }

  const opportunities = await listCustomerOpportunities(customerId, prospectId);
  if (opportunities.length === 1) {
    const opportunity = opportunities[0];
    return {
      customerId: customerId || text(opportunity.customerId) || null,
      prospectId: prospectId || text(opportunity.prospectId) || null,
      opportunityId: text(opportunity.id),
      opportunityCount: 1,
      autoLinked: true,
    };
  }
  if (opportunities.length > 1 && input.requireWhenMultiple) {
    throw new Error(`该客户有 ${opportunities.length} 个CRM商机，请选择关联商机后再保存`);
  }
  return {
    customerId: customerId || null,
    prospectId: prospectId || null,
    opportunityId: null,
    opportunityCount: opportunities.length,
    autoLinked: false,
  };
}
