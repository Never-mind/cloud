import type { SettlementDetail } from "./settlement-project-service";
import { extractProjectQuery } from "./feishu-bot-project-match";
import { parseCloudPeriod } from "./feishu-bot-cloud-receipt";

export type BotProjectQueryIntent = {
  query: string;
  message: string;
};

export type BotQueryIntent =
  | { kind: "project"; query: string; message: string }
  | { kind: "invoice"; query: string; message: string }
  | { kind: "cloud_period"; period: string; customerQuery: string; message: string }
  | { kind: "customer"; query: string; message: string };

const QUERY_PREFIX = /^(?:(?:帮我|请|麻烦|麻烦帮我|给我)\s*)?(?:查询一下|查询下|查询|查一下|查下|查看一下|查看|看看|看一下|查查|查)\s*/u;
const PROJECT_STATE_WORDS = /(?:进度|状态|情况|详情|怎么样|如何|到哪了|到哪一步了|什么情况|怎样)/u;
const WRITE_WORDS = /(?:录入|上传|登记|确认|修改|改成|改为|取消)/u;
const QUERY_BLOCKED_ACTIONS = /(?:本地开票|直接开票|使用.{0,6}开票|进行.{0,6}开票|开票后|开一张|开具.{0,8}发票|录到|录进|录入|上传|登记|确认|修改|改成|改为|取消|发我|发送给我)/u;

function text(value: unknown) {
  return String(value ?? "").trim();
}

/**
 * 解析只读项目查询。写操作由更靠前的指令解析器处理，本函数不接收包含写动作的句子。
 */
export function parseBotProjectQueryIntent(content: string): BotProjectQueryIntent | null {
  const raw = text(content).normalize("NFKC");
  if (!raw || WRITE_WORDS.test(raw)) return null;

  const projectNo = raw.match(/\b(PJ-[A-Za-z0-9-]+)\b/i)?.[1]?.toUpperCase() ?? "";
  const hasPrefix = QUERY_PREFIX.test(raw);
  const hasProjectWord = /项目/u.test(raw);
  const hasProjectState = PROJECT_STATE_WORDS.test(raw);
  const hasProjectNoQuery = Boolean(projectNo) && hasProjectState;
  if (!hasPrefix && !(hasProjectWord && hasProjectState) && !hasProjectNoQuery) return null;
  if (projectNo) return { query: projectNo, message: raw };

  let candidate = raw.replace(QUERY_PREFIX, "");
  candidate = candidate
    .replace(/^(?:关于|有关)\s*/u, "")
    .replace(/^项目\s*[:：]?\s*/u, "")
    .replace(/(?:这个|那个)?项目(?:现在|目前|当前)?的?(?:进度|状态|情况|详情|怎么样|如何|到哪了|到哪一步了|什么情况|怎样)[？?。!！\s]*$/u, "")
    .replace(/(?:的)?(?:进度|状态|情况|详情|怎么样|如何|到哪了|到哪一步了|什么情况|怎样)[？?。!！\s]*$/u, "")
    .replace(/项目$/u, "")
    .trim();
  const query = text(extractProjectQuery(candidate) || candidate);
  if (!query) return null;
  return { query, message: raw };
}

function parseInvoiceQuery(raw: string): BotQueryIntent | null {
  if (!/发票/u.test(raw) || WRITE_WORDS.test(raw)) return null;
  if (!QUERY_PREFIX.test(raw) && !/(?:发票号|发票编号|查.{0,4}发票)/u.test(raw)) return null;
  const labelled = raw.match(/发票(?:号码?|编号)?\s*(?:是|为|[:：])?\s*([A-Za-z0-9][A-Za-z0-9/_-]{2,})/u)?.[1] ?? "";
  const candidates = [
    labelled,
    ...(raw.match(/[A-Za-z][A-Za-z0-9/_-]*\d[A-Za-z0-9/_-]*|\b\d{6,}\b/g) ?? []),
  ]
    .map((value) => value.replace(/^[：:，,。]+|[，,。；;]+$/gu, "").trim())
    .filter((value) => value.length >= 3 && !/^20\d{2}$/u.test(value) && !/^20\d{6}$/u.test(value));
  const query = candidates[0]?.toUpperCase() ?? "";
  return query ? { kind: "invoice", query, message: raw } : null;
}

function parseCloudPeriodQuery(raw: string): BotQueryIntent | null {
  if (!/(?:华为云|huawei\s*cloud)/i.test(raw) || WRITE_WORDS.test(raw)) return null;
  const period = parseCloudPeriod(raw);
  if (!period) return null;
  if (!QUERY_PREFIX.test(raw) && !PROJECT_STATE_WORDS.test(raw) && !/(?:开票|收款|实收|对账|明细)/u.test(raw)) return null;
  let cleaned = raw
    .replace(QUERY_PREFIX, "")
    .replace(/(?:华为云|huawei\s*cloud)/giu, "")
    .replace(/(?:^|[^\d])(?:20\d{2})(?:年\d{1,2}月|[-/]\d{1,2}|\d{2})(?!\d)/gu, " ")
    .replace(/^(?:的|对账|账单|记录)+/u, "")
    .replace(/[，,。；;：:!?！？]/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  cleaned = cleaned
    .split(/(?:的)?(?:开票|发票|收款|实收|对账|情况|状态|进度|明细|记录|怎么样|如何)/u)[0]
    .replace(/(?:现在|目前|当前|最新)$/u, "")
    .replace(/^的+|的$/gu, "")
    .trim();
  return { kind: "cloud_period", period, customerQuery: cleaned, message: raw };
}

function parseCustomerQuery(raw: string): BotQueryIntent | null {
  if (!/客户/u.test(raw) || WRITE_WORDS.test(raw)) return null;
  const hasCue = QUERY_PREFIX.test(raw)
    || /^客户/u.test(raw)
    || /客户.{0,8}(?:情况|概览|资料|详情|合作|回款|发票|怎么样)/u.test(raw);
  if (!hasCue) return null;
  let query = raw
    .replace(QUERY_PREFIX, "")
    .replace(/^关于|^有关/u, "")
    .replace(/客户/gu, "")
    .replace(/(?:现在|目前|当前)?的?(?:情况|概览|资料|详情|合作|回款|发票|怎么样|如何)[？?。!！\s]*$/u, "")
    .replace(/^的+|的$/gu, "")
    .trim();
  if (!query || /^(?:这个|那个|该|所有|全部)$/u.test(query)) return null;
  return { kind: "customer", query, message: raw };
}

export function parseBotQueryIntent(content: string): BotQueryIntent | null {
  const raw = text(content).normalize("NFKC");
  if (!raw || QUERY_BLOCKED_ACTIONS.test(raw)) return null;
  const cloud = parseCloudPeriodQuery(raw);
  if (cloud) return cloud;
  const invoice = parseInvoiceQuery(raw);
  if (invoice) return invoice;
  const customer = parseCustomerQuery(raw);
  if (customer) return customer;
  const project = parseBotProjectQueryIntent(raw);
  if (project) return { kind: "project", query: project.query, message: raw };
  return null;
}

function amount(value: unknown) {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed)
    ? parsed.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })
    : "0.00";
}

const PROJECT_STATUS_LABELS: Record<string, string> = {
  purchasing: "采购中",
  procurement_completed: "采购完成",
  accepting: "验收中",
  acceptance_completed: "验收完成",
  closed: "已完结",
};

export function formatBotProjectQueryResult(detail: SettlementDetail, baseUrl: string) {
  const project = detail.project;
  const activeItems = detail.items.filter((item) => !item.cancelledAt);
  const purchasedCount = activeItems.filter((item) => item.ordered).length;
  const cancelledCount = detail.items.filter((item) => item.cancelledAt).length;
  const incomeInvoices = detail.invoices.filter((invoice) => invoice.type === "income");
  const costInvoices = detail.invoices.filter((invoice) => invoice.type === "cost");
  const paidIncomeCount = incomeInvoices.filter((invoice) => invoice.isPaid).length;
  const unpaidIncomeCount = incomeInvoices.length - paidIncomeCount;
  const incomeInvoiceUsd = incomeInvoices.reduce((sum, invoice) => sum + Number(invoice.usdAmount ?? 0), 0);
  const costInvoiceUsd = costInvoices.reduce((sum, invoice) => sum + Number(invoice.usdAmount ?? 0), 0);
  const status = PROJECT_STATUS_LABELS[text(project.status)] ?? text(project.status) ?? "进行中";
  const link = `${baseUrl.replace(/\/+$/, "")}/po/settlement-projects/${encodeURIComponent(text(project.id))}`;
  return [
    "项目查询结果",
    `项目：${text(project.projectNo)} ${text(project.projectName) || "未命名项目"}`,
    `状态：${status}`,
    `客户：${text(project.customerName) || "未填写"}`,
    `承接单位：${text(project.contractingUnitName) || "未填写"}`,
    `报价收入（USD）：${amount(project.quotedSalesRevenueUsd)}`,
    `已回款（未税 USD）：${amount(project.receivedRevenueUsd)}`,
    `项目毛利（USD）：${amount(project.grossProfitUsd)}`,
    `采购进度：${purchasedCount}/${activeItems.length} 行已采购${cancelledCount ? `，另有 ${cancelledCount} 行已取消` : ""}`,
    `收入发票：${incomeInvoices.length} 张，USD ${amount(incomeInvoiceUsd)}（${paidIncomeCount} 张已收款${unpaidIncomeCount ? `，${unpaidIncomeCount} 张待收款` : ""}）`,
    `成本发票：${costInvoices.length} 张，USD ${amount(costInvoiceUsd)}`,
    `查看详情：${link}`,
  ].join("\n");
}
