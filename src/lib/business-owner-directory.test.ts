import { describe, expect, it } from "vitest";
import { buildFeishuEmployeeDirectory } from "./business-owner-directory";

describe("Feishu employee directory", () => {
  it("matches an unbound local account to Feishu by enterprise email", () => {
    const result = buildFeishuEmployeeDirectory({
      departments: [{ id: "dept-1", name: "Cloud" }],
      contacts: [
        {
          openId: "ou_winni",
          feishuUserId: "user-winni",
          unionId: "on-winni",
          name: "",
          enName: null,
          email: "junni.ke@luzcorp.com",
          avatarUrl: null,
          departmentIds: ["dept-1"],
          isResigned: false,
        },
      ],
      localUsers: [
        {
          userId: "local-winni",
          feishuOpenId: null,
          feishuUnionId: null,
          feishuName: null,
          displayName: "Winni",
          email: "junni.ke@luzcorp.com",
          status: "active",
        },
      ],
      existingEmployees: [],
    });

    expect(result.records).toHaveLength(1);
    expect(result.records[0]).toMatchObject({
      openId: "ou_winni",
      name: "Winni",
      email: "junni.ke@luzcorp.com",
      departmentNames: "Cloud",
      source: "feishu",
      active: 1,
    });
    expect(result.completeDirectory).toBe(true);
    expect(result.emailFallbackCount).toBe(0);
  });

  it("keeps contacts searchable by email when Feishu does not return names", () => {
    const result = buildFeishuEmployeeDirectory({
      departments: [],
      contacts: [
        {
          openId: "ou_alice",
          feishuUserId: null,
          unionId: "on_alice",
          name: "",
          enName: null,
          email: "alice.chen@luzcorp.com",
          avatarUrl: null,
          departmentIds: [],
          isResigned: false,
        },
      ],
      localUsers: [],
      existingEmployees: [],
    });

    expect(result.records).toHaveLength(1);
    expect(result.records[0]).toMatchObject({
      openId: "ou_alice",
      name: "alice.chen",
      email: "alice.chen@luzcorp.com",
      source: "feishu_email",
    });
    expect(result.emailFallbackCount).toBe(1);
    expect(result.completeDirectory).toBe(true);
  });

  it("does not promote an email-prefix fallback to a real name on later syncs", () => {
    const contact = {
      openId: "ou_alice",
      feishuUserId: null,
      unionId: null,
      name: "",
      enName: null,
      email: "alice.chen@luzcorp.com",
      avatarUrl: null,
      departmentIds: [],
      isResigned: false,
    };
    const result = buildFeishuEmployeeDirectory({
      departments: [],
      contacts: [contact],
      localUsers: [],
      existingEmployees: [{
        openId: "ou_alice",
        name: "alice.chen",
        email: "alice.chen@luzcorp.com",
        source: "feishu",
      }],
    });

    expect(result.records[0]).toMatchObject({
      name: "alice.chen",
      source: "feishu_email",
    });
    expect(result.emailFallbackCount).toBe(1);
  });

  it("preserves a previously known name and does not mark missing contacts inactive", () => {
    const result = buildFeishuEmployeeDirectory({
      departments: [],
      contacts: [
        {
          openId: "ou_known",
          feishuUserId: null,
          unionId: null,
          name: "",
          enName: null,
          email: null,
          avatarUrl: null,
          departmentIds: [],
          isResigned: false,
        },
        {
          openId: "ou_unknown",
          feishuUserId: null,
          unionId: null,
          name: "",
          enName: null,
          email: null,
          avatarUrl: null,
          departmentIds: [],
          isResigned: false,
        },
      ],
      localUsers: [],
      existingEmployees: [
        {
          openId: "ou_known",
          name: "已有姓名",
          source: "feishu",
        },
      ],
    });

    expect(result.records).toHaveLength(1);
    expect(result.records[0]).toMatchObject({ openId: "ou_known", name: "已有姓名", source: "feishu" });
    expect(result.skippedNoName).toBe(1);
    expect(result.completeDirectory).toBe(false);
  });

  it("does not add duplicate local aliases for employees already in Feishu", () => {
    const result = buildFeishuEmployeeDirectory({
      departments: [],
      contacts: [
        {
          openId: "ou_claire",
          feishuUserId: null,
          unionId: null,
          name: "",
          enName: null,
          email: null,
          avatarUrl: null,
          departmentIds: [],
          isResigned: false,
        },
      ],
      localUsers: [
        {
          userId: "feishu-ou_claire",
          feishuOpenId: "ou_claire",
          feishuUnionId: null,
          feishuName: "平华Claire",
          displayName: "平华Claire",
          email: "ou_claire@feishu.local",
          status: "active",
        },
        {
          userId: "local-claire",
          feishuOpenId: null,
          feishuUnionId: null,
          feishuName: null,
          displayName: "Claire",
          email: "claire@luzcorp.com",
          status: "active",
        },
      ],
      existingEmployees: [],
    });

    expect(result.records).toHaveLength(1);
    expect(result.records[0].name).toBe("平华Claire");
    expect(result.matchedLocalUsers).toBe(2);
  });
});
