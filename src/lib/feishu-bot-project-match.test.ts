import { describe, expect, it } from "vitest";
import {
  extractProjectQuery,
  matchBotProjects,
  normalizeProjectQuery,
  parseProjectSelection,
  type BotProjectCandidateRow,
} from "./feishu-bot-project-match";

const projects: BotProjectCandidateRow[] = [
  {
    id: "p1",
    projectNo: "PJ-20261201-0001",
    projectName: "极兔2台交换机采购",
    customerName: "极兔速递",
    contractingUnitName: "LUZ NEWMEDIA",
  },
  {
    id: "p2",
    projectNo: "PJ-20261203-0002",
    projectName: "滴滴3月扩容项目",
    customerName: "滴滴出行",
    contractingUnitName: "香港万众科技有限公司",
  },
  {
    id: "p3",
    projectNo: "PJ-20261203-0003",
    projectName: "滴滴3月维修项目",
    customerName: "滴滴出行",
    contractingUnitName: "香港万众科技有限公司",
  },
  {
    id: "p4",
    projectNo: "PJ-20261204-0004",
    projectName: "滴滴年框订单",
    customerName: "滴滴出行",
    contractingUnitName: "LUZ NEWMEDIA",
  },
];

describe("feishu bot project matching", () => {
  it("normalizes spaces, punctuation and full-width characters", () => {
    expect(normalizeProjectQuery(" PJ-２０２６１２０１－０００１ ")).toBe("pj202612010001");
    expect(normalizeProjectQuery("极兔 2台，交换机")).toBe("极兔2台交换机");
  });

  it("extracts project hints from ordinary spoken sentences", () => {
    expect(extractProjectQuery("把这张发票录到极兔2台交换机采购项目")).toBe("极兔2台交换机采购");
    expect(extractProjectQuery("这是滴滴3月扩容项目的成本发票")).toBe("滴滴3月扩容");
    expect(extractProjectQuery("项目名称是滴滴年框")).toBe("滴滴年框");
    expect(extractProjectQuery("我上传的是极兔2台交换机采购的发票")).toBe("极兔2台交换机采购");
    expect(extractProjectQuery("不是这个，是滴滴3月扩容项目")).toBe("滴滴3月扩容");
  });

  it("matches exact project numbers and full names", () => {
    expect(matchBotProjects("PJ-20261201-0001", projects)).toMatchObject({
      kind: "matched",
      match: { project: { id: "p1" }, matchedBy: "projectNo" },
    });
    expect(matchBotProjects("滴滴年框订单", projects)).toMatchObject({
      kind: "matched",
      match: { project: { id: "p4" }, matchedBy: "projectName" },
    });
  });

  it("matches partial or abbreviated project names with high confidence", () => {
    expect(matchBotProjects("把发票放到极兔2台交换采购", projects)).toMatchObject({
      kind: "matched",
      match: { project: { id: "p1" } },
    });
    expect(matchBotProjects("滴滴3月扩容", projects)).toMatchObject({
      kind: "matched",
      match: { project: { id: "p2" } },
    });
  });

  it("does not let a shared customer name outrank a more specific project name", () => {
    const realisticProjects: BotProjectCandidateRow[] = [
      {
        id: "r1",
        projectNo: "PJ-20261110-0001",
        projectName: "极兔网络巡检",
        customerName: "极兔",
        contractingUnitName: "LUZ NEWMEDIA",
      },
      {
        id: "r2",
        projectNo: "PJ-20261110-0002",
        projectName: "11月滴滴年框首笔订单",
        customerName: "滴滴",
        contractingUnitName: "LUZ NEWMEDIA",
      },
      {
        id: "r3",
        projectNo: "PJ-20260901-0002",
        projectName: "滴滴二次扩容",
        customerName: "滴滴",
        contractingUnitName: "LUZ NEWMEDIA",
      },
    ];
    expect(matchBotProjects("极兔巡检", realisticProjects)).toMatchObject({
      kind: "matched",
      match: { project: { id: "r1" }, matchedBy: "projectName" },
    });
    expect(matchBotProjects("滴滴年框", realisticProjects)).toMatchObject({
      kind: "matched",
      match: { project: { id: "r2" }, matchedBy: "projectName" },
    });
    expect(matchBotProjects("滴滴", realisticProjects).kind).toBe("ambiguous");
  });

  it("combines a customer hint with a project keyword from natural speech", () => {
    const realisticProjects: BotProjectCandidateRow[] = [
      {
        id: "r1",
        projectNo: "PJ-1",
        projectName: "极兔网络巡检",
        customerName: "极兔",
      },
      {
        id: "r2",
        projectNo: "PJ-2",
        projectName: "滴滴3月维修项目",
        customerName: "滴滴",
      },
    ];
    expect(matchBotProjects("极兔那个巡检项目", realisticProjects)).toMatchObject({
      kind: "matched",
      match: { project: { id: "r1" }, matchedBy: "projectName" },
    });
  });

  it("tolerates a small typo in a project name", () => {
    expect(matchBotProjects("滴滴3月扩绒项目", projects)).toMatchObject({
      kind: "matched",
      match: { project: { id: "p2" } },
    });
  });

  it("returns candidates instead of guessing when the short name is shared", () => {
    const result = matchBotProjects("滴滴", projects);
    expect(result.kind).toBe("ambiguous");
    if (result.kind !== "ambiguous") return;
    expect(result.candidates.map((item) => item.project.id).sort()).toEqual(["p2", "p3", "p4"]);
  });

  it("puts non-closed projects before closed projects when candidate scores tie", () => {
    const result = matchBotProjects("滴滴", [
      { id: "closed", projectNo: "PJ-20260901-0001", projectName: "滴滴3月扩容项目", customerName: "滴滴", status: "closed" },
      { id: "active", projectNo: "PJ-20261110-0002", projectName: "11月滴滴年框首笔订单", customerName: "滴滴", status: "purchasing" },
    ]);
    expect(result.kind).toBe("ambiguous");
    if (result.kind !== "ambiguous") return;
    expect(result.candidates[0]?.project.id).toBe("active");
  });

  it("returns candidates for a customer that owns multiple projects", () => {
    const result = matchBotProjects("滴滴出行", projects);
    expect(result.kind).toBe("ambiguous");
    if (result.kind !== "ambiguous") return;
    expect(result.candidates.length).toBeGreaterThanOrEqual(3);
  });

  it("can restrict matching to an existing candidate set", () => {
    expect(matchBotProjects("极兔2台", projects, { candidateIds: ["p2", "p3"] })).toMatchObject({
      kind: "none",
      candidates: [],
    });
    expect(matchBotProjects("滴滴3月扩容", projects, { candidateIds: ["p2", "p3"] })).toMatchObject({
      kind: "matched",
      match: { project: { id: "p2" } },
    });
  });

  it("returns no match for unrelated text", () => {
    expect(matchBotProjects("帮我看看今天的天气", projects)).toEqual({
      kind: "none",
      candidates: [],
      query: "今天的天气",
    });
  });
});

describe("feishu bot project selection replies", () => {
  it.each([
    ["2", 2],
    ["第2个", 2],
    ["第二个", 2],
    ["选 3", 3],
    ["就选第4项", 4],
    ["二号吧", 2],
  ])("parses %s as index %s", (message, expected) => {
    expect(parseProjectSelection(message, 5)).toBe(expected);
  });

  it("does not misread a correction or full project name as a numeric choice", () => {
    expect(parseProjectSelection("不是第2个", 5)).toBeNull();
    expect(parseProjectSelection("极兔2台交换机采购", 5)).toBeNull();
    expect(parseProjectSelection("7", 5)).toBeNull();
    expect(parseProjectSelection("0", 5)).toBeNull();
  });
});
