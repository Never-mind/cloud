import { afterEach, describe, expect, it, vi } from "vitest";
import {
  businessOwnerDisplayNames,
  businessOwnerEntityTypeAllowed,
  preferredBusinessOwnerDepartments,
  selectBusinessOwnerRule,
  uniqueBusinessOwners,
  type BusinessOwnerRule,
} from "./business-owner-config";

const rules: BusinessOwnerRule[] = [
  { moduleKey: "power", scopeType: "module", scopeId: "*", ownerOpenId: "ou_module", ownerName: "模块" },
  { moduleKey: "power", scopeType: "country", scopeId: "BR", ownerOpenId: "ou_country", ownerName: "巴西" },
  { moduleKey: "power", scopeType: "customer", scopeId: "customer-1", ownerOpenId: "ou_customer", ownerName: "客户" },
  { moduleKey: "power", scopeType: "account", scopeId: "mapping-1", ownerOpenId: "ou_account", ownerName: "账号" },
  { moduleKey: "cloud", scopeType: "customer", scopeId: "customer-1", ownerOpenId: "ou_cloud", ownerName: "华为云" },
];

describe("business owner resolution", () => {
  it("applies account > customer > country > module priority within the selected module", () => {
    expect(selectBusinessOwnerRule(rules, "power", {
      accountId: "mapping-1",
      customerId: "customer-1",
      countryCode: "br",
    })?.ownerOpenId).toBe("ou_account");
    expect(selectBusinessOwnerRule(rules, "power", { customerId: "customer-1", countryCode: "BR" })?.ownerOpenId).toBe("ou_customer");
    expect(selectBusinessOwnerRule(rules, "power", { countryCode: "br" })?.ownerOpenId).toBe("ou_country");
    expect(selectBusinessOwnerRule(rules, "power", { countryCode: "MX" })?.ownerOpenId).toBe("ou_module");
    expect(selectBusinessOwnerRule(rules, "cloud", { customerId: "customer-1", countryCode: "BR" })?.ownerOpenId).toBe("ou_cloud");
    expect(selectBusinessOwnerRule(rules, "project", { customerId: "customer-1" })).toBeNull();
  });

  it("keeps entity types scoped to their owning business", () => {
    expect(businessOwnerEntityTypeAllowed("cloud", "cloud_row")).toBe(true);
    expect(businessOwnerEntityTypeAllowed("cloud", "cloud_mapping")).toBe(true);
    expect(businessOwnerEntityTypeAllowed("cloud", "settlement_project")).toBe(false);
    expect(businessOwnerEntityTypeAllowed("power", "power_snapshot")).toBe(true);
    expect(businessOwnerEntityTypeAllowed("project", "settlement_project")).toBe(true);
  });

  it("deduplicates owners and display names", () => {
    const owners = uniqueBusinessOwners([
      { ownerOpenId: "ou_a", ownerName: "甲" },
      { ownerOpenId: "ou_a", ownerName: "重复" },
      { ownerOpenId: "ou_b", ownerName: "乙" },
    ]);
    expect(owners).toHaveLength(2);
    expect(businessOwnerDisplayNames([{ ownerName: "甲" }, { ownerName: "甲" }, { ownerName: "乙" }])).toEqual(["甲", "乙"]);
  });
});

describe("preferred business owner departments", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("prioritizes Cloud by default", () => {
    vi.stubEnv("BUSINESS_OWNER_PREFERRED_DEPARTMENTS", "");
    vi.stubEnv("BUSINESS_OWNER_PREFERRED_DEPARTMENT_IDS", "");
    expect(preferredBusinessOwnerDepartments()).toEqual({ names: ["Cloud"], ids: [] });
  });

  it("parses configured department names and ids without duplicates", () => {
    vi.stubEnv("BUSINESS_OWNER_PREFERRED_DEPARTMENTS", "Cloud, 云部门, cloud");
    vi.stubEnv("BUSINESS_OWNER_PREFERRED_DEPARTMENT_IDS", "od_cloud, od_cloud, od_ops");
    expect(preferredBusinessOwnerDepartments()).toEqual({
      names: ["Cloud", "云部门"],
      ids: ["od_cloud", "od_ops"],
    });
  });
});
