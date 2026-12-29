import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock("./db", () => ({ queryRows: mocks.query }));

import { resolveCustomerOpportunityLink } from "./customer-opportunity-link";

describe("customer PO opportunity link", () => {
  beforeEach(() => mocks.query.mockReset());

  it("auto-links the only opportunity under the selected customer", async () => {
    mocks.query.mockResolvedValueOnce([
      { id: "opp-1", name: "滴滴集采机会", customerId: "cust-1", prospectId: "prospect-1" },
    ]);
    await expect(resolveCustomerOpportunityLink({
      customerId: "cust-1",
      opportunityId: "",
      requireWhenMultiple: true,
    })).resolves.toEqual({
      customerId: "cust-1",
      prospectId: "prospect-1",
      opportunityId: "opp-1",
      opportunityCount: 1,
      autoLinked: true,
    });
  });

  it("requires a manual choice when the customer has multiple opportunities", async () => {
    mocks.query.mockResolvedValueOnce([
      { id: "opp-1", name: "机会一", customerId: "cust-1" },
      { id: "opp-2", name: "机会二", customerId: "cust-1" },
    ]);
    await expect(resolveCustomerOpportunityLink({
      customerId: "cust-1",
      opportunityId: "",
      requireWhenMultiple: true,
    })).rejects.toThrow(/2 个CRM商机/);
  });

  it("keeps the link empty for project creation when multiple opportunities exist", async () => {
    mocks.query.mockResolvedValueOnce([
      { id: "opp-1", name: "机会一", customerId: "cust-1" },
      { id: "opp-2", name: "机会二", customerId: "cust-1" },
    ]);
    await expect(resolveCustomerOpportunityLink({
      customerId: "cust-1",
      opportunityId: "",
      requireWhenMultiple: false,
    })).resolves.toMatchObject({
      opportunityId: null,
      opportunityCount: 2,
      autoLinked: false,
    });
  });

  it("rejects an opportunity that belongs to another customer", async () => {
    mocks.query.mockResolvedValueOnce([
      { id: "opp-1", name: "别的客户", customerId: "cust-2", prospectId: "prospect-2" },
    ]);
    await expect(resolveCustomerOpportunityLink({
      customerId: "cust-1",
      opportunityId: "opp-1",
    })).rejects.toThrow(/不属于该客户/);
  });

  it("returns an empty link when the customer has no opportunity", async () => {
    mocks.query.mockResolvedValueOnce([]);
    await expect(resolveCustomerOpportunityLink({
      customerId: "cust-1",
      opportunityId: "",
      requireWhenMultiple: true,
    })).resolves.toEqual({
      customerId: "cust-1",
      prospectId: null,
      opportunityId: null,
      opportunityCount: 0,
      autoLinked: false,
    });
  });
});
