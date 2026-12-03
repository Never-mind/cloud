import { describe, expect, it } from "vitest";
import {
  WORKSPACE_MASTER_DATA_CHANGED,
  WORKSPACE_TAB_ACTIVATED,
  shouldRefreshCrmPipeline,
} from "./workspace-events";

describe("CRM 首页刷新条件", () => {
  it("线索、商机、客户和项目结算变化时刷新", () => {
    for (const entity of ["prospects", "crm-opportunities", "customers", "settlement-projects"]) {
      expect(shouldRefreshCrmPipeline({ type: WORKSPACE_MASTER_DATA_CHANGED, entity })).toBe(true);
    }
  });

  it("无关档案变化不刷新", () => {
    expect(shouldRefreshCrmPipeline({ type: WORKSPACE_MASTER_DATA_CHANGED, entity: "suppliers" })).toBe(false);
  });

  it("标签页重新激活时刷新", () => {
    expect(shouldRefreshCrmPipeline({ type: WORKSPACE_TAB_ACTIVATED })).toBe(true);
  });
});
