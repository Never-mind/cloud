import { queryRows, type Row } from "./db";
import { invoicePartyFields } from "./invoice-party-fields";
import {
  buildInvoicePrefill,
  getInvoice,
  previewGeneratedInvoice,
  readInvoiceFile,
  resolveInvoiceParties,
  saveInvoice,
  type InvoiceDraftInput,
  type InvoiceLinePayload,
  type InvoicePrefill,
  type InvoiceSourceType,
} from "./invoice-service";
import { deriveInvoiceTaxAmounts, validateInvoiceTaxAmounts } from "./invoice-tax";
import { defaultInvoicePaymentTermDays } from "./invoice-payment-terms";
import {
  prepareSettlementIssueInvoice,
  settlementInvoiceDraftDefaults,
} from "./settlement-project-service";
import {
  CFDI_OPTIONS,
  PAYMENT_METHOD_OPTIONS,
  buildInvoiceApprovalPrefill,
  resolveInvoiceApprovalParty,
  submitInvoiceApprovalFromSource,
} from "./feishu-approval-service";
import type { OperationActor } from "./operation-actor";

export const LOCAL_INVOICE_ACTION_TYPE = "issue_local_invoice";

const CURRENCY_WORDS: Record<string, string> = {
  USD: "USD", USDT: "USD", 美元: "USD", 美金: "USD",
  CNY: "CNY", RMB: "CNY", 人民币: "CNY", 人民币元: "CNY", 元: "CNY",
  MXN: "MXN", 墨西哥比索: "MXN", 比索: "MXN",
  BRL: "BRL", 巴西雷亚尔: "BRL", 雷亚尔: "BRL",
  CLP: "CLP", 智利比索: "CLP",
  SGD: "SGD", 新加坡元: "SGD", 新币: "SGD",
  HKD: "HKD", 港币: "HKD", 港元: "HKD",
  EUR: "EUR", 欧元: "EUR",
};
const CURRENCY_TOKEN = String.raw`(?:USDT|USD|CNY|RMB|MXN|BRL|CLP|SGD|HKD|EUR|美元|美金|人民币元|人民币|墨西哥比索|巴西雷亚尔|智利比索|比索|雷亚尔|新加坡元|新币|港元|港币|欧元|元)`;

export type LocalInvoiceIntent = {
  mode: "local" | "approval";
  projectNo: string;
  projectQuery: string;
  amount?: number;
  amountKind?: "gross" | "net";
  currency?: string;
  taxRate?: number;
  exchangeRate?: number;
  invoiceDate?: string;
  dueDate?: string;
  comment?: string;
  message: string;
};

export type LocalInvoiceOverrides = {
  amount?: number;
  amountKind?: "gross" | "net";
  currency?: string;
  taxRate?: number;
  exchangeRate?: number;
  invoiceDate?: string;
  dueDate?: string;
  comment?: string;
};

export type LocalInvoicePreview = {
  projectId: string;
  projectNo: string;
  projectName: string;
  customerName: string;
  sellerName: string;
  invoiceDate: string;
  dueDate: string;
  currency: string;
  exchangeRate: string;
  amountExcludingTax: string;
  taxRate: string;
  taxAmount: string;
  amountIncludingTax: string;
  lines: InvoiceLinePayload[];
  comment: string;
  warnings: string[];
};

export type ApprovalInvoicePreview = {
  branch: "mx" | "cl" | "br" | null;
  companyText: string;
  warnings: string[];
  blockers: string[];
};

export type LocalInvoiceIssuePlan = {
  version: 1;
  actionType: typeof LOCAL_INVOICE_ACTION_TYPE;
  mode: "local" | "approval";
  project: {
    id: string;
    projectNo: string;
    projectName: string;
  };
  plannedSourceId: string;
  baseFingerprint: string;
  baseDraft: InvoiceDraftInput;
  overrides: LocalInvoiceOverrides;
  preview: LocalInvoicePreview;
  approval?: ApprovalInvoicePreview;
};

type InvoicePrefillFull = InvoicePrefill & {
  suggestedInvoiceNo?: string;
  dueDate?: string;
  paymentTermDays?: number | string;
  comment?: string;
  customerName?: string;
  sellerName?: string;
  lines?: Array<{ date?: string; desc?: string; cost?: string | number }>;
  missing?: string[];
  warnings?: string[];
};

function text(value: unknown) {
  return String(value ?? "").trim();
}

function numeric(value: unknown): number | null {
  const raw = text(value).replace(/,/g, "");
  if (!raw) return null;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : null;
}

function localDateOnly(date = new Date()) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function addDays(dateOnly: string, days: number) {
  const base = new Date(`${dateOnly}T00:00:00`);
  if (Number.isNaN(base.getTime())) return dateOnly;
  base.setDate(base.getDate() + days);
  return localDateOnly(base);
}

function parseDateValue(value: unknown) {
  const match = text(value).match(/^(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})[日号]?$/);
  if (!match) return "";
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    month < 1 || month > 12
    || date.getUTCFullYear() !== year
    || date.getUTCMonth() !== month - 1
    || date.getUTCDate() !== day
  ) return "";
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function normalizeCurrency(value: unknown) {
  const raw = text(value).normalize("NFKC").trim();
  if (!raw) return "";
  const mapped = CURRENCY_WORDS[raw.toUpperCase()] ?? CURRENCY_WORDS[raw] ?? raw.toUpperCase();
  return /^[A-Z]{3}$/.test(mapped) ? mapped : "";
}

function stripInvoiceProjectWrappers(value: string) {
  let output = text(value).normalize("NFKC").trim();
  const leading = /^(?:麻烦|请|帮我|帮忙|帮我给|给我|给|为|把|将|这张|这个|项目(?:名称|名)?(?:是|为|叫|[:：])?)+/u;
  for (let index = 0; index < 6; index += 1) {
    const next = output.replace(leading, "").trim();
    if (next === output) break;
    output = next;
  }
  output = output
    .replace(/(?:走)?(?:飞书)?审批|走飞书/gu, "")
    .replace(new RegExp(String.raw`(?:${CURRENCY_TOKEN}\s*[0-9][0-9,]*(?:\.[0-9]+)?|[0-9][0-9,]*(?:\.[0-9]+)?\s*${CURRENCY_TOKEN}).*$`, "iu"), "")
    .replace(/(?:里面|中|下|里)?(?:的)?(?:本地|直接|系统)?(?:开票|开发票|开一张|开个|开具(?:一张|个)?发票|开.{0,8}发票).*$/u, "")
    .replace(/(?:金额|含税金额|未税金额|不含税金额|币种|税率|税点|汇率|开票日期|开票日|收款日|约定收款日|到期日|应收日|用途|备注).*$/u, "")
    .replace(/(?:项目)$/u, "")
    .replace(/^的+|的$/gu, "")
    .replace(/[，,。；;：:\s]+$/gu, "")
    .trim();
  return output;
}

function extractInvoiceProjectQuery(message: string) {
  const raw = message.normalize("NFKC");
  const projectNo = raw.match(/\b(PJ-[A-Za-z0-9-]+)\b/i)?.[1]?.toUpperCase() ?? "";
  if (projectNo) return { projectNo, projectQuery: projectNo };

  const explicit = [
    /(?:项目名称|项目名|所属项目|对应项目|项目号|项目编号)\s*(?:是|为|叫|[:：])?\s*([^\n，,。；;]{1,80})/u,
    /(?:给|为|开给|开票给|开到|放到|录到)\s*([^\n，,。；;]{1,80})/u,
    /(?:把|将)\s*([^\n，,。；;]{1,80}?)\s*(?:开票|开发票|开一张|开个)/u,
  ];
  for (const pattern of explicit) {
    const captured = stripInvoiceProjectWrappers(pattern.exec(raw)?.[1] ?? "");
    if (captured) return { projectNo: "", projectQuery: captured };
  }

  const actionIndex = raw.search(/(?:本地|直接|系统)?(?:开票|开发票|开一张|开个|开具(?:一张|个)?发票)/u);
  if (actionIndex > 0) {
    const captured = stripInvoiceProjectWrappers(raw.slice(0, actionIndex));
    if (captured) return { projectNo: "", projectQuery: captured };
  }
  return { projectNo: "", projectQuery: "" };
}

function extractAmount(message: string) {
  const patterns: Array<{
    regex: RegExp;
    kind: "gross" | "net";
    amountGroup: number;
    currencyGroup?: number;
  }> = [
    {
      regex: new RegExp(String.raw`(?:未税金额|不含税金额|发票未税金额)\s*[:：]?(?:为|是|=)?\s*(${CURRENCY_TOKEN})?\s*([0-9][0-9,]*(?:\.[0-9]+)?)`, "iu"),
      kind: "net",
      amountGroup: 2,
      currencyGroup: 1,
    },
    {
      regex: new RegExp(String.raw`(?:含税金额|开票金额|总金额|金额)\s*[:：]?(?:为|是|=)?\s*(${CURRENCY_TOKEN})?\s*([0-9][0-9,]*(?:\.[0-9]+)?)`, "iu"),
      kind: "gross",
      amountGroup: 2,
      currencyGroup: 1,
    },
    {
      regex: new RegExp(String.raw`(${CURRENCY_TOKEN})\s*[:：]?\s*([0-9][0-9,]*(?:\.[0-9]+)?)`, "iu"),
      kind: "gross",
      amountGroup: 2,
      currencyGroup: 1,
    },
    {
      regex: new RegExp(String.raw`([0-9][0-9,]*(?:\.[0-9]+)?)\s*(${CURRENCY_TOKEN})`, "iu"),
      kind: "gross",
      amountGroup: 1,
      currencyGroup: 2,
    },
  ];
  for (const pattern of patterns) {
    const match = pattern.regex.exec(message);
    if (!match) continue;
    const amount = numeric(match[pattern.amountGroup]);
    if (amount === null || amount <= 0) continue;
    return {
      amount,
      amountKind: pattern.kind,
      currency: normalizeCurrency(pattern.currencyGroup ? match[pattern.currencyGroup] : ""),
    };
  }

  const afterIssue = message.match(/(?:开(?:一张|个|张)?(?:收入)?发票|开票)\s*[:：，,]?\s*([0-9][0-9,]*(?:\.[0-9]+)?)(?![年月日号%])/u);
  if (afterIssue) {
    const amount = numeric(afterIssue[1]);
    if (amount !== null && amount > 0) return { amount, amountKind: "gross" as const, currency: "" };
  }
  return { amount: undefined, amountKind: undefined, currency: "" };
}

function extractDate(message: string, labels: string[]) {
  const labelPattern = labels.join("|");
  const regex = new RegExp(String.raw`(?:${labelPattern})\s*(?:改为|改成|是|为|[:：])?\s*(\d{4}[-/.年]\d{1,2}[-/.月]\d{1,2}[日号]?)`, "u");
  return parseDateValue(regex.exec(message)?.[1] ?? "");
}

export function parseLocalInvoiceIssueIntent(
  content: string,
  options: { today?: string } = {},
): LocalInvoiceIntent | null {
  const message = text(content).normalize("NFKC");
  if (!message) return null;
  if (/(?:查看|查询|打开|导出|下载|找一下|显示).{0,16}(?:开票|发票)/u.test(message)) return null;
  if (/(?:怎么|如何|能否|是否).{0,8}(?:开票|开发票|开具发票)|开票流程|开票说明/u.test(message)) return null;

  const approval = /飞书审批|走审批|审批开票|发起.{0,8}审批|飞书开票/u.test(message);
  const hasLocalIssue = /本地开票|直接开票|系统开票/u.test(message);
  const hasIssue = approval
    || hasLocalIssue
    || /开(?:一张|一个|张)?(?:收入)?发票|开发票|开具.{0,12}发票/u.test(message)
    || /(?:帮我|给我|请|我要|需要).{0,30}(?:开票|开.{0,8}发票|开发票)/u.test(message)
    || /(?:给|为|帮我把|把).{0,40}开票/u.test(message)
    || /(?:开票|开发票)给.{1,40}/u.test(message)
    || /项目.{0,30}开票/u.test(message)
    || /(?:^|[，,])\s*[^，,。；;]{1,40}?(?:开票|开发票)(?:$|[，,\s0-9])/u.test(message);
  if (!hasIssue) return null;

  const project = extractInvoiceProjectQuery(message);
  const amount = extractAmount(message);
  const currencyMatch = message.match(new RegExp(String.raw`(?:币种|货币)\s*[:：]?(?:为|是)?\s*(${CURRENCY_TOKEN})`, "iu"));
  const allCurrencies = [...message.matchAll(new RegExp(CURRENCY_TOKEN, "giu"))]
    .map((match) => normalizeCurrency(match[0]))
    .filter(Boolean);
  const currency = normalizeCurrency(currencyMatch?.[1])
    || amount.currency
    || (new Set(allCurrencies).size === 1 ? allCurrencies[0] : "");
  const taxMatch = message.match(/(?:税率|税点)\s*[:：]?(?:为|是)?\s*([0-9]+(?:\.[0-9]+)?)\s*%?/u);
  const exchangeMatch = message.match(/(?:发票汇率|汇率)\s*[:：]?(?:为|是|=)?\s*([0-9]+(?:\.[0-9]+)?)/u);
  const invoiceDate = extractDate(message, ["开票日期", "开票日", "开票时间"]) || (/(?:今天|今日)开票/u.test(message) ? options.today || localDateOnly() : "");
  const dueDate = extractDate(message, ["约定收款日", "收款日", "到期日", "应收日", "应收时间"]);
  const commentMatch = message.match(/(?:用途|备注|开票内容)\s*[:：]?\s*([^\n，,。；;]+?)(?=\s*(?:金额|未税金额|含税金额|币种|税率|汇率|开票日期|收款日|约定收款日|到期日|$))/u);

  return {
    mode: approval && !hasLocalIssue ? "approval" : "local",
    projectNo: project.projectNo,
    projectQuery: project.projectQuery,
    ...(amount.amount !== undefined ? { amount: amount.amount, amountKind: amount.amountKind } : {}),
    ...(currency ? { currency } : {}),
    ...(taxMatch && numeric(taxMatch[1]) !== null ? { taxRate: numeric(taxMatch[1])! } : {}),
    ...(exchangeMatch && numeric(exchangeMatch[1]) !== null ? { exchangeRate: numeric(exchangeMatch[1])! } : {}),
    ...(invoiceDate ? { invoiceDate } : {}),
    ...(dueDate ? { dueDate } : {}),
    ...(commentMatch?.[1] ? { comment: text(commentMatch[1]) } : {}),
    message,
  };
}

export function buildInvoiceDraftFromPrefill(
  prefillValue: InvoicePrefill,
  sourceType: InvoiceSourceType,
): InvoiceDraftInput {
  const prefill = prefillValue as InvoicePrefillFull;
  const partyFields = invoicePartyFields(prefill as unknown as Row);
  const lines: InvoiceLinePayload[] = (prefill.lines ?? []).map((line) => ({
    periodLabel: text(line.date),
    description: text(line.desc),
    amount: text(line.cost),
  }));
  return {
    ...partyFields,
    source: "generated",
    sourceType,
    sourceId: text(prefill.sourceId),
    sourceNo: text(prefill.sourceNo),
    period: text(prefill.period),
    template: "normal",
    customerId: text(prefill.customerId),
    undertakingUnitId: text(prefill.undertakingUnitId),
    invoiceDate: text(prefill.invoiceDate),
    dueDate: text(prefill.dueDate) || addDays(text(prefill.invoiceDate), defaultInvoicePaymentTermDays(prefill.paymentTermDays)),
    paymentTermDays: defaultInvoicePaymentTermDays(prefill.paymentTermDays),
    currency: text(prefill.currency) || "USD",
    exchangeRate: text(prefill.exchangeRate) || "1",
    amountExcludingTax: text(prefill.amountExcludingTax),
    taxRate: text(prefill.taxRate),
    taxAmount: text(prefill.taxAmount),
    amountIncludingTax: text(prefill.amountIncludingTax),
    comment: text(prefill.comment),
    lines,
  };
}

function draftFromParties(input: {
  project: Row;
  parties: Awaited<ReturnType<typeof resolveInvoiceParties>>;
  invoiceDate: string;
  period: string;
  currency: string;
  amountExcludingTax: string;
  taxRate: string;
  taxAmount: string;
  amountIncludingTax: string;
}): InvoiceDraftInput {
  const paymentTermDays = defaultInvoicePaymentTermDays(input.parties.paymentTermDays);
  return {
    source: "generated",
    sourceType: "settlement_invoice",
    sourceId: "",
    sourceNo: `${text(input.project.projectNo)} · 未填发票号`,
    period: input.period,
    template: "normal",
    customerId: text(input.parties.customerId),
    undertakingUnitId: text(input.parties.undertakingUnitId),
    customerName: text(input.parties.customerName),
    customerAddress: text(input.parties.customerAddress),
    customerTaxNumber: text(input.parties.customerTaxNumber),
    customerContact: text(input.parties.customerContact),
    customerContactPhone: text(input.parties.customerContactPhone),
    customerContactEmail: text(input.parties.customerContactEmail),
    sellerName: text(input.parties.sellerName),
    sellerCountry: text(input.parties.sellerCountry),
    sellerAddress: text(input.parties.sellerAddress),
    sellerTelephone: text(input.parties.sellerTelephone),
    sellerContactName: text(input.parties.sellerContactName),
    sellerFinanceEmail: text(input.parties.sellerFinanceEmail),
    bankAccountId: text(input.parties.bankAccountId),
    bankAccountName: text(input.parties.bankAccountName) || text(input.parties.sellerName),
    bankName: text(input.parties.bankName),
    bankAccount: text(input.parties.bankAccount),
    bankSwiftCode: text(input.parties.bankSwiftCode),
    bankCode: text(input.parties.bankCode),
    bankAddress: text(input.parties.bankAddress),
    invoiceDate: input.invoiceDate,
    dueDate: addDays(input.invoiceDate, 30),
    paymentTermDays,
    currency: input.currency,
    exchangeRate: "1",
    amountExcludingTax: input.amountExcludingTax,
    taxRate: input.taxRate,
    taxAmount: input.taxAmount,
    amountIncludingTax: input.amountIncludingTax,
    lines: [{
      periodLabel: invoicePeriodLabel(input.period),
      description: `${text(input.project.projectName) || text(input.project.projectNo)} ${invoicePeriodLabel(input.period)}`.trim(),
      amount: input.amountIncludingTax,
    }],
  };
}

function invoicePeriodLabel(period: string) {
  return /^\d{6}$/.test(period) ? `${period.slice(0, 4)}-${period.slice(4)}` : period;
}

function readLocalInvoiceBase(draft: InvoiceDraftInput) {
  return {
    customerId: text(draft.customerId),
    undertakingUnitId: text(draft.undertakingUnitId),
    invoiceDate: text(draft.invoiceDate),
    dueDate: text(draft.dueDate),
    currency: text(draft.currency).toUpperCase(),
    exchangeRate: numeric(draft.exchangeRate) ?? 0,
    amountExcludingTax: numeric(draft.amountExcludingTax) ?? 0,
    taxRate: numeric(draft.taxRate) ?? 0,
    taxAmount: numeric(draft.taxAmount) ?? 0,
    amountIncludingTax: numeric(draft.amountIncludingTax) ?? 0,
    lines: (draft.lines ?? []).map((line) => ({
      periodLabel: text(line.periodLabel),
      description: text(line.description),
      amount: numeric(line.amount) ?? 0,
    })),
  };
}

export function invoiceBaseFingerprint(draft: InvoiceDraftInput) {
  return JSON.stringify(readLocalInvoiceBase(draft));
}

function exchangeRateForCurrency(
  currency: string,
  rates: { exchangeRateUsd?: unknown; exchangeRateMxn?: unknown },
) {
  const code = currency.toUpperCase();
  if (code === "USD") return "1";
  const rateMxn = numeric(rates.exchangeRateMxn) ?? 0;
  const rateUsd = numeric(rates.exchangeRateUsd) ?? 0;
  if (code === "MXN") {
    if (rateMxn <= 0) return "1";
    return String(Math.round((rateMxn <= 1 ? 1 / rateMxn : rateMxn) * 1_000_000) / 1_000_000);
  }
  return rateUsd > 0 ? String(Math.round(rateUsd * 1_000_000) / 1_000_000) : "1";
}

export function applyLocalInvoiceOverrides(
  base: InvoiceDraftInput,
  overrides: LocalInvoiceOverrides,
  projectRates: { exchangeRateUsd?: unknown; exchangeRateMxn?: unknown } = {},
) {
  const draft: InvoiceDraftInput = {
    ...base,
    lines: (base.lines ?? []).map((line) => ({ ...line })),
  };
  const baseAmounts = deriveInvoiceTaxAmounts({
    netAmount: numeric(draft.amountExcludingTax),
    taxRate: numeric(draft.taxRate),
    taxAmount: numeric(draft.taxAmount),
    grossAmount: numeric(draft.amountIncludingTax),
  });
  const taxRate = overrides.taxRate ?? baseAmounts.taxRate;
  if (taxRate === null || taxRate < 0 || taxRate > 100) throw new Error("税率应在 0% 到 100% 之间");

  let amounts = baseAmounts;
  if (overrides.amount !== undefined) {
    if (!Number.isFinite(overrides.amount) || overrides.amount <= 0) throw new Error("开票金额必须大于 0");
    amounts = overrides.amountKind === "net"
      ? deriveInvoiceTaxAmounts({ netAmount: overrides.amount, taxRate, taxAmount: null, grossAmount: null })
      : deriveInvoiceTaxAmounts({ netAmount: null, taxRate, taxAmount: null, grossAmount: overrides.amount });
  } else if (overrides.taxRate !== undefined && baseAmounts.grossAmount !== null) {
    amounts = deriveInvoiceTaxAmounts({ netAmount: null, taxRate, taxAmount: null, grossAmount: baseAmounts.grossAmount });
  } else {
    amounts = deriveInvoiceTaxAmounts({ ...baseAmounts, taxRate });
  }
  const taxError = validateInvoiceTaxAmounts({
    netAmount: amounts.netAmount,
    taxRate: amounts.taxRate,
    taxAmount: amounts.taxAmount,
    grossAmount: amounts.grossAmount,
  });
  if (taxError) throw new Error(taxError);
  if (amounts.grossAmount === null || amounts.grossAmount <= 0) throw new Error("含税金额必须大于 0");

  const baseCurrency = text(base.currency).toUpperCase() || "USD";
  const currency = text(overrides.currency).toUpperCase() || baseCurrency;
  if (!/^[A-Z]{3}$/.test(currency)) throw new Error("开票币种格式不正确");
  if (overrides.exchangeRate !== undefined && (!Number.isFinite(overrides.exchangeRate) || overrides.exchangeRate <= 0)) {
    throw new Error("发票汇率必须大于 0");
  }
  const exchangeRate = overrides.exchangeRate !== undefined
    ? String(overrides.exchangeRate)
    : currency === baseCurrency
      ? text(base.exchangeRate) || "1"
      : exchangeRateForCurrency(currency, projectRates);
  const invoiceDate = overrides.invoiceDate || text(base.invoiceDate) || localDateOnly();
  if (!parseDateValue(invoiceDate)) throw new Error("开票日期格式不正确");
  const paymentTermDays = defaultInvoicePaymentTermDays(base.paymentTermDays);
  const dueDate = overrides.dueDate || (overrides.invoiceDate ? addDays(invoiceDate, paymentTermDays) : text(base.dueDate) || addDays(invoiceDate, paymentTermDays));
  if (!parseDateValue(dueDate)) throw new Error("约定收款日格式不正确");
  if (dueDate < invoiceDate) throw new Error("约定收款日不能早于开票日期");

  const lines = draft.lines ?? [];
  if (lines.length === 1) {
    lines[0] = {
      ...lines[0],
      periodLabel: text(lines[0].periodLabel) || invoicePeriodLabel(text(draft.period)),
      amount: amounts.grossAmount.toFixed(2),
    };
  } else if (overrides.amount !== undefined && lines.length > 1) {
    throw new Error("集采项目开票仅支持单条票面明细，暂不支持通过机器人修改多行金额");
  }

  return {
    ...draft,
    currency,
    exchangeRate,
    invoiceDate,
    dueDate,
    paymentTermDays,
    amountExcludingTax: (amounts.netAmount ?? 0).toFixed(2),
    taxRate: String(amounts.taxRate ?? taxRate),
    taxAmount: (amounts.taxAmount ?? 0).toFixed(2),
    amountIncludingTax: (amounts.grossAmount ?? 0).toFixed(2),
    lines,
    comment: overrides.comment ?? text(draft.comment),
  } satisfies InvoiceDraftInput;
}

async function loadSettlementInvoiceBase(projectId: string) {
  const projects = await queryRows<Row>(
    `SELECT p.id,p.projectNo,p.projectName,p.customerId,p.contractingUnitId,p.quotedSalesRevenueUsd,
            p.exchangeRateUsd,p.exchangeRateMxn,p.status
       FROM merge_po_settlement_projects p
      WHERE p.id=:projectId LIMIT 1`,
    { projectId },
  );
  const project = projects[0];
  if (!project) throw new Error("项目结算不存在");
  if (text(project.status) === "closed") throw new Error("项目已经完结，不能开具收入发票");

  const invoices = await queryRows<Row>(
    `SELECT id,isInvoiced,usdAmount,taxRate
       FROM merge_po_settlement_invoices
      WHERE projectId=:projectId AND type='income'
      ORDER BY createdAt DESC, id`,
    { projectId },
  );
  const pending = invoices.find((invoice) => !Number(invoice.isInvoiced));
  if (pending) {
    const prefill = await buildInvoicePrefill({
      sourceType: "settlement_invoice",
      sourceId: text(pending.id),
    }) as InvoicePrefillFull;
    return {
      project,
      plannedSourceId: text(pending.id),
      baseDraft: buildInvoiceDraftFromPrefill(prefill, "settlement_invoice"),
      warnings: [...(prefill.warnings ?? [])],
    };
  }

  const issuedNet = invoices.reduce((sum, invoice) => sum + (Number(invoice.isInvoiced) ? numeric(invoice.usdAmount) ?? 0 : 0), 0);
  const previousTaxRate = invoices.map((invoice) => numeric(invoice.taxRate)).find((rate) => rate !== null && rate > 0) ?? null;
  const defaults = settlementInvoiceDraftDefaults({
    revenueNet: numeric(project.quotedSalesRevenueUsd) ?? 0,
    issuedNet,
    previousTaxRate,
  });
  const invoiceDate = localDateOnly();
  const period = invoiceDate.slice(0, 7).replace("-", "");
  const parties = await resolveInvoiceParties({
    customerId: text(project.customerId),
    undertakingUnitId: text(project.contractingUnitId),
  });
  const baseDraft = draftFromParties({
    project,
    parties,
    invoiceDate,
    period,
    currency: "USD",
    amountExcludingTax: defaults.netAmount.toFixed(2),
    taxRate: String(defaults.taxRate),
    taxAmount: (defaults.invoiceTotal - defaults.netAmount).toFixed(2),
    amountIncludingTax: defaults.invoiceTotal.toFixed(2),
  });
  await previewGeneratedInvoice(baseDraft);
  const warnings: string[] = [];
  if (defaults.revenueNet > 0 && defaults.remainingNet <= 0.005) {
    warnings.push("项目预计收入已全部开票，本次默认仍按全额预计收入生成，请重点核对金额");
  }
  return { project, plannedSourceId: "", baseDraft, warnings };
}

function isCsfFileName(value: unknown) {
  const name = text(value).normalize("NFKC");
  return /(?:^|[^a-z])(?:csf|constancia(?:\s+de)?\s+situaci[oó]n\s+fiscal)(?:[^a-z]|$)/iu.test(name);
}

function approvalBlockers(input: {
  branch: "mx" | "cl" | "br" | null;
  customer?: Record<string, unknown> | null;
  csfCount: number;
  existingApproval?: { serialNumber?: unknown; instanceCode?: unknown; status?: unknown } | null;
}) {
  const blockers: string[] = [];
  if (!input.branch) blockers.push("承接单位对应不到飞书审批主体（需要 MXGS01 / CLGS01 / BRGS01 之一）");
  if (input.branch === "br") blockers.push("巴西主体不走飞书审批，请使用本地开票");
  if (input.branch === "mx") {
    const customer = input.customer ?? {};
    if (!text(customer.taxNumber)) blockers.push("客户档案缺少税号（TAX ID）");
    if (!text(customer.taxRegime)) blockers.push("客户档案缺少税制（Régimen Fiscal）");
    if (!text(customer.address)) blockers.push("客户档案缺少注册地址");
    if (!text(customer.postCode)) blockers.push("客户档案缺少邮编");
    if (!input.csfCount) blockers.push("客户档案缺少文件名包含 CSF 或 Constancia 的客户税务证明附件");
  }
  if (input.existingApproval) {
    const label = text(input.existingApproval.status) === "pending" ? "审批中" : "已通过、待回传发票";
    blockers.push(`该单据已有生效审批（${label}，单号 ${text(input.existingApproval.serialNumber) || text(input.existingApproval.instanceCode)}）`);
  }
  return blockers;
}

async function previewApprovalIssue(base: Awaited<ReturnType<typeof loadSettlementInvoiceBase>>, draft: InvoiceDraftInput): Promise<ApprovalInvoicePreview> {
  if (base.plannedSourceId) {
    const prefill = await buildInvoiceApprovalPrefill({
      sourceType: "settlement_invoice",
      sourceId: base.plannedSourceId,
      customerId: text(draft.customerId),
      undertakingUnitId: text(draft.undertakingUnitId),
    });
    const csfCount = prefill.customerAttachments.filter((file) => isCsfFileName(file.fileName)).length;
    const blockers = [
      ...prefill.blockers,
      ...approvalBlockers({
        branch: prefill.branch === "mx" || prefill.branch === "cl" || prefill.branch === "br" ? prefill.branch : null,
        customer: prefill.customer,
        csfCount,
        existingApproval: prefill.existingApproval,
      }),
    ];
    return {
      branch: prefill.branch === "mx" || prefill.branch === "cl" || prefill.branch === "br" ? prefill.branch : null,
      companyText: text(prefill.companyText),
      warnings: [...new Set([
        ...prefill.warnings,
        ...(csfCount > 1 ? ["检测到多份 CSF 附件，机器人将使用最新上传的一份。"] : []),
      ])],
      blockers: [...new Set(blockers)],
    };
  }

  const units = await queryRows<Row>(
    `SELECT undertakingUnitCode,shortName,entityName,name
       FROM merge_common_undertaking_units
      WHERE undertakingUnitId=:id OR undertakingUnitCode=:id OR entityCode=:id
      LIMIT 1`,
    { id: text(draft.undertakingUnitId) },
  );
  const unit = units[0];
  const party = resolveInvoiceApprovalParty({
    undertakingUnitCode: text(unit?.undertakingUnitCode),
    undertakingUnitName: [unit?.shortName, unit?.entityName, unit?.name].filter(Boolean).join(" "),
  });
  const customers = draft.customerId
    ? await queryRows<Row>(
        `SELECT customerId,taxNumber,taxRegime,address,postCode
           FROM merge_common_customers
          WHERE customerId=:id OR customerCode=:id
          LIMIT 1`,
        { id: text(draft.customerId) },
      )
    : [];
  const customer = customers[0] ?? null;
  const attachments = customer
    ? await queryRows<Row>(
        `SELECT attachmentId,fileName
           FROM merge_common_attachments
          WHERE ownerType='customers' AND ownerId=:customerId
          ORDER BY uploadedAt DESC, createdAt DESC`,
        { customerId: text(customer.customerId) },
      )
    : [];
  const csfCount = attachments.filter((file) => isCsfFileName(file.fileName)).length;
  const branch = party?.branch ?? null;
  return {
    branch,
    companyText: party?.companyText ?? "",
    warnings: [
      "当前项目还没有未开票收入行，确认后会先创建开票申请，再发起飞书审批。",
      ...(csfCount > 1 ? ["检测到多份 CSF 附件，机器人将使用最新上传的一份。"] : []),
    ],
    blockers: approvalBlockers({ branch, customer, csfCount }),
  };
}

export async function previewLocalInvoiceIssue(
  projectId: string,
  intent?: Partial<LocalInvoiceIntent>,
): Promise<LocalInvoiceIssuePlan> {
  const mode = intent?.mode === "approval" ? "approval" : "local";
  const base = await loadSettlementInvoiceBase(projectId);
  if (base.baseDraft.sourceType === "settlement_invoice" && !text(base.baseDraft.sourceId)) {
    await previewGeneratedInvoice(base.baseDraft);
  }
  const overrides: LocalInvoiceOverrides = {
    ...(intent?.amount !== undefined ? { amount: intent.amount, amountKind: intent.amountKind ?? "gross" } : {}),
    ...(intent?.currency ? { currency: intent.currency } : {}),
    ...(intent?.taxRate !== undefined ? { taxRate: intent.taxRate } : {}),
    ...(intent?.exchangeRate !== undefined ? { exchangeRate: intent.exchangeRate } : {}),
    ...(intent?.invoiceDate ? { invoiceDate: intent.invoiceDate } : {}),
    ...(intent?.dueDate ? { dueDate: intent.dueDate } : {}),
    ...(intent?.comment ? { comment: intent.comment } : {}),
  };
  const finalDraft = applyLocalInvoiceOverrides(base.baseDraft, overrides, base.project);
  await previewGeneratedInvoice(finalDraft);
  const approval = mode === "approval" ? await previewApprovalIssue(base, finalDraft) : undefined;
  if (approval?.blockers.length) {
    throw new Error(`暂时不能发起审批：${approval.blockers.join("；")}`);
  }
  const lines = (finalDraft.lines ?? []).map((line) => ({
    periodLabel: text(line.periodLabel),
    description: text(line.description),
    amount: text(line.amount),
  }));
  return {
    version: 1,
    actionType: LOCAL_INVOICE_ACTION_TYPE,
    mode,
    project: {
      id: text(base.project.id),
      projectNo: text(base.project.projectNo),
      projectName: text(base.project.projectName),
    },
    plannedSourceId: base.plannedSourceId,
    baseFingerprint: invoiceBaseFingerprint(base.baseDraft),
    baseDraft: base.baseDraft,
    overrides,
    preview: {
      projectId: text(base.project.id),
      projectNo: text(base.project.projectNo),
      projectName: text(base.project.projectName),
      customerName: text(finalDraft.customerName),
      sellerName: text(finalDraft.sellerName),
      invoiceDate: text(finalDraft.invoiceDate),
      dueDate: text(finalDraft.dueDate),
      currency: text(finalDraft.currency),
      exchangeRate: text(finalDraft.exchangeRate),
      amountExcludingTax: text(finalDraft.amountExcludingTax),
      taxRate: text(finalDraft.taxRate),
      taxAmount: text(finalDraft.taxAmount),
      amountIncludingTax: text(finalDraft.amountIncludingTax),
      lines,
      comment: text(finalDraft.comment),
      warnings: base.warnings,
    },
    ...(approval ? { approval } : {}),
  };
}

export async function executeLocalInvoiceIssuePlan(input: {
  plan: LocalInvoiceIssuePlan;
  user: OperationActor;
  actionId: string;
}) {
  const remark = `feishu-bot:${input.actionId}`;
  const existing = await queryRows<Row>(
    "SELECT id FROM merge_common_invoices WHERE remark=:remark LIMIT 1",
    { remark },
  );
  let invoiceId = text(existing[0]?.id);
  if (!invoiceId) {
    const current = await loadSettlementInvoiceBase(input.plan.project.id);
    if (
      (input.plan.plannedSourceId && current.plannedSourceId !== input.plan.plannedSourceId)
      || invoiceBaseFingerprint(current.baseDraft) !== input.plan.baseFingerprint
    ) {
      throw new Error("项目开票资料或未开票记录在确认前发生了变化，请重新发起开票");
    }
    const prepared = await prepareSettlementIssueInvoice(input.plan.project.id, input.user);
    if (input.plan.plannedSourceId && prepared.invoiceId !== input.plan.plannedSourceId) {
      throw new Error("原未开票记录已发生变化，请重新发起开票");
    }
    const draft = applyLocalInvoiceOverrides(
      { ...input.plan.baseDraft, sourceId: prepared.invoiceId },
      input.plan.overrides,
      current.project,
    );
    draft.remark = remark;
    const saved = await saveInvoice(draft, {
      userId: text(input.user.userId),
      name: text(input.user.displayName),
    });
    invoiceId = text(saved?.id);
    if (!invoiceId) throw new Error("发票写入后未返回记录ID");
  }
  const invoice = await getInvoice(invoiceId);
  if (!invoice) throw new Error("已生成的发票记录不存在");
  const file = await readInvoiceFile(invoiceId);
  if (!file) throw new Error("已生成的发票PDF不存在");
  return { invoiceId, invoice, file };
}

export type ApprovalInvoiceExecutionResult = {
  approvalId: string;
  instanceCode: string;
  approvalCode: string;
  existing: boolean;
};

function selectApprovalOption(
  options: Array<{ key: string; value: string; label: string }>,
  pattern: RegExp,
  fallback: string,
) {
  return options.find((option) => pattern.test(option.label) || pattern.test(option.key))?.value || fallback;
}

/**
 * 集采项目飞书审批开票：确认后才创建未开票来源并提交审批，不在预览阶段写库。
 */
export async function executeApprovalInvoiceIssuePlan(input: {
  plan: LocalInvoiceIssuePlan;
  user: OperationActor;
  starterOpenId: string;
  actionId: string;
}): Promise<ApprovalInvoiceExecutionResult> {
  if (input.plan.mode !== "approval") throw new Error("该计划不是飞书审批开票");
  const current = await loadSettlementInvoiceBase(input.plan.project.id);
  if (
    (input.plan.plannedSourceId && current.plannedSourceId !== input.plan.plannedSourceId)
    || invoiceBaseFingerprint(current.baseDraft) !== input.plan.baseFingerprint
  ) {
    throw new Error("项目开票资料或未开票记录在确认前发生了变化，请重新发起审批");
  }

  let sourceId = text(input.plan.plannedSourceId);
  if (!sourceId) {
    const prepared = await prepareSettlementIssueInvoice(input.plan.project.id, input.user);
    sourceId = text(prepared.invoiceId);
    if (!sourceId) throw new Error("创建开票申请后未返回来源单据ID");
  }
  const draft = applyLocalInvoiceOverrides(
    { ...input.plan.baseDraft, sourceId },
    input.plan.overrides,
    current.project,
  );
  const prefill = await buildInvoiceApprovalPrefill({
    sourceType: "settlement_invoice",
    sourceId,
    customerId: text(draft.customerId),
    undertakingUnitId: text(draft.undertakingUnitId),
  });
  if (prefill.existingApproval) {
    const existingRows = await queryRows<Row>(
      `SELECT id,instanceCode,approvalCode,serialNumber,status
         FROM merge_common_feishu_approvals
        WHERE instanceCode=:instanceCode LIMIT 1`,
      { instanceCode: prefill.existingApproval.instanceCode },
    );
    const existing = existingRows[0];
    return {
      approvalId: text(existing?.id),
      instanceCode: text(prefill.existingApproval.instanceCode),
      approvalCode: text(existing?.approvalCode),
      existing: true,
    };
  }

  const branch = prefill.branch === "mx" || prefill.branch === "cl" || prefill.branch === "br" ? prefill.branch : null;
  const csfFiles = prefill.customerAttachments.filter((file) => isCsfFileName(file.fileName));
  const blockers = [
    ...prefill.blockers,
    ...approvalBlockers({ branch, customer: prefill.customer, csfCount: csfFiles.length }),
  ];
  const uniqueBlockers = [...new Set(blockers)];
  if (uniqueBlockers.length) throw new Error(`暂时不能发起审批：${uniqueBlockers.join("；")}`);

  const mx = branch === "mx";
  const cl = branch === "cl";
  const paymentMethodKey = selectApprovalOption(
    prefill.options.paymentMethods,
    /PPD|分期|延后/u,
    PAYMENT_METHOD_OPTIONS.PPD.key,
  );
  const cfdiCodeKey = selectApprovalOption(prefill.options.cfdiCodes, /G03|Gastos/iu, CFDI_OPTIONS.G03.key);
  const chileInvoiceTypeKey = selectApprovalOption(
    prefill.options.chileInvoiceTypes,
    /Computer Service(?!.*Prepayment)|(?<!Prepayment\s)Service/iu,
    prefill.options.chileInvoiceTypes[0]?.value ?? "",
  );
  const chileNote2Key = selectApprovalOption(
    prefill.options.chileNote2,
    /Computing Power Service(?!.*Prepayment)|Service/iu,
    prefill.options.chileNote2[0]?.value ?? "",
  );
  const purpose = `${invoicePeriodLabel(text(draft.period))} ${text(input.plan.project.projectName)}`.trim();
  const result = await submitInvoiceApprovalFromSource({
    sourceType: "settlement_invoice",
    sourceId,
    customerId: text(draft.customerId),
    undertakingUnitId: text(draft.undertakingUnitId),
    starterOpenId: input.starterOpenId,
    starterUserId: text(input.user.userId),
    starterName: text(input.user.displayName),
    purpose,
    paymentReceivedTime: text(draft.dueDate),
    paymentTermDays: String(defaultInvoicePaymentTermDays(draft.paymentTermDays)),
    invoiceContent: text(draft.comment) || "project",
    amountIncludingTax: numeric(draft.amountIncludingTax) ?? undefined,
    amountCurrency: text(draft.currency),
    taxRate: text(draft.taxRate),
    ...(mx
      ? {
          paymentMethodKey,
          cfdiCodeKey,
          attachmentRefs: [{
            source: "customer" as const,
            attachmentId: text(csfFiles[0].attachmentId),
            isCsf: true,
          }],
        }
      : {}),
    ...(cl
      ? {
          chile: {
            invoiceTypeKey: chileInvoiceTypeKey,
            amountIncludingTax: numeric(draft.amountIncludingTax) ?? 0,
            note1: purpose,
            note2Key: chileNote2Key,
            note3: 0,
            note4: 0,
            customerLabel: `Customer: ${text(prefill.customer?.name)}`.trim(),
          },
        }
      : {}),
  });
  return {
    approvalId: text(result.id),
    instanceCode: text(result.instanceCode),
    approvalCode: text(result.approvalCode),
    existing: false,
  };
}

export async function readIssuedInvoiceForSending(invoiceId: string) {
  const invoice = await getInvoice(invoiceId);
  if (!invoice) throw new Error("已登记的发票记录不存在");
  if (text(invoice.status) !== "issued") throw new Error("该发票不是有效已开票状态，不能发送");
  const file = await readInvoiceFile(invoiceId);
  if (!file) throw new Error("该发票的文件不存在，不能发送");
  return { invoice, file };
}

function amountText(value: unknown) {
  const parsed = Number(value);
  return Number.isFinite(parsed)
    ? parsed.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })
    : text(value);
}

export function buildLocalInvoiceConfirmationCard(plan: LocalInvoiceIssuePlan, token: string) {
  const preview = plan.preview;
  const approval = plan.mode === "approval";
  const allWarnings = [...new Set([...preview.warnings, ...(plan.approval?.warnings ?? [])])];
  const warnings = allWarnings.length
    ? `\n**注意**\n${allWarnings.map((warning) => `- ${warning}`).join("\n")}`
    : "";
  const lines = preview.lines
    .map((line, index) => `${index + 1}. ${text(line.periodLabel)} ${text(line.description)}：${preview.currency} ${amountText(line.amount)}`)
    .join("\n");
  return {
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      template: approval ? "turquoise" : "blue",
      title: { tag: "plain_text", content: approval ? "飞书审批开票待确认" : "本地开票待确认" },
    },
    elements: [
      {
        tag: "div",
        text: {
          tag: "lark_md",
          content:
            `**开票方式**：${approval ? "飞书审批开票（审批通过并回传发票后登记，再发送PDF）" : "本地开票（系统生成正式PDF）"}\n` +
            `**项目**：${preview.projectNo} ${preview.projectName}\n` +
            `**客户**：${preview.customerName || "-"}\n` +
            `**开票主体**：${preview.sellerName || "-"}\n` +
            (approval && plan.approval?.companyText ? `**审批主体**：${plan.approval.companyText}\n` : "") +
            `**开票日期**：${preview.invoiceDate}\n` +
            `**约定收款日**：${preview.dueDate}\n` +
            `**币种**：${preview.currency}　**发票汇率**：${preview.exchangeRate}\n` +
            `**未税金额**：${preview.currency} ${amountText(preview.amountExcludingTax)}\n` +
            `**税率**：${preview.taxRate}%　**税金**：${preview.currency} ${amountText(preview.taxAmount)}\n` +
            `**含税金额**：${preview.currency} ${amountText(preview.amountIncludingTax)}\n` +
            `**票面明细**\n${lines || "-"}${preview.comment ? `\n**备注**：${preview.comment}` : ""}${warnings}\n\n` +
            (approval
              ? "确认后将以你的飞书身份发起审批；审批通过并回传真实发票后自动登记，并把PDF发送到当前飞书会话。"
              : "确认后将自动生成票号、写入开票台账，并把PDF发送到当前飞书会话。"),
        },
      },
      {
        tag: "action",
        actions: [
          {
            tag: "button",
            text: { tag: "plain_text", content: approval ? "确认发起审批" : "确认开票并发送PDF" },
            type: "primary",
            value: { action: "confirm_local_invoice", token },
          },
          {
            tag: "button",
            text: { tag: "plain_text", content: "取消" },
            type: "default",
            value: { action: "cancel_bot_action", token },
          },
        ],
      },
    ],
  };
}

export function buildApprovalInvoiceSubmittedCard(input: {
  token: string;
  instanceCode: string;
  serialNumber?: string;
  approvalId?: string;
}) {
  return {
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      template: "blue",
      title: { tag: "plain_text", content: "飞书审批已发起" },
    },
    elements: [
      {
        tag: "div",
        text: {
          tag: "lark_md",
          content:
            `**审批状态**：审批中\n` +
            `**审批单号**：${text(input.serialNumber) || input.instanceCode}\n` +
            `**Instance Code**：${input.instanceCode}\n\n` +
            "审批通过并回传真实发票后，系统会自动登记发票并把 PDF 发送到当前飞书私聊。也可以点击下方按钮主动刷新状态。",
        },
      },
      {
        tag: "action",
        actions: [
          {
            tag: "button",
            text: { tag: "plain_text", content: "刷新审批状态" },
            type: "primary",
            value: { action: "sync_approval_status", token: input.token },
          },
        ],
      },
    ],
  };
}

export function buildApprovalInvoiceStatusCard(input: {
  token: string;
  instanceCode: string;
  serialNumber?: string;
  status: string;
  rejectReason?: string;
  invoice?: Row | null;
  fileName?: string;
  sent?: boolean;
  error?: string;
  link?: string;
}) {
  const hasInvoice = Boolean(input.invoice);
  const presentation = input.status === "completed"
    ? { color: "green", title: "审批通过，发票已回传" }
    : input.status === "rejected"
      ? { color: "red", title: "飞书审批已驳回" }
      : input.status === "canceled"
        ? { color: "grey", title: "飞书审批已撤回" }
        : input.status === "returned"
          ? { color: "orange", title: "飞书审批已退回" }
          : input.status === "approved"
            ? { color: "orange", title: hasInvoice ? "审批通过，发票已回传" : "审批已通过，等待回传发票" }
            : { color: "blue", title: "飞书审批进行中" };
  const statusLabel = input.status === "completed"
    ? "已完成"
    : input.status === "rejected"
      ? "已驳回"
      : input.status === "canceled"
        ? "已撤回"
        : input.status === "returned"
          ? "已退回"
          : input.status === "approved"
            ? "已通过、待回传发票"
            : "审批中";
  const actions: Array<Record<string, unknown>> = [];
  if (["pending", "returned", "approved"].includes(input.status)) {
    actions.push({
      tag: "button",
      text: { tag: "plain_text", content: "刷新审批状态" },
      type: "primary",
      value: { action: "sync_approval_status", token: input.token },
    });
  }
  if (hasInvoice) {
    actions.push({
      tag: "button",
      text: { tag: "plain_text", content: "再次发送PDF" },
      type: input.sent === false ? "primary" : "default",
      value: { action: "resend_invoice_file", token: input.token },
    });
  }
  const invoiceText = hasInvoice
    ? `\n**发票号**：${text(input.invoice?.invoiceNo)}\n` +
      `**含税金额**：${text(input.invoice?.currency)} ${amountText(input.invoice?.amountIncludingTax)}\n` +
      (input.fileName ? `**文件**：${input.fileName}\n` : "") +
      (input.sent === true
        ? "PDF已发送到当前飞书私聊。"
        : input.sent === false
          ? `PDF发送失败：${text(input.error) || "未知错误"}`
          : "")
    : "";
  return {
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      template: presentation.color,
      title: { tag: "plain_text", content: presentation.title },
    },
    elements: [
      {
        tag: "div",
        text: {
          tag: "lark_md",
          content:
            `**审批状态**：${statusLabel}\n` +
            `**审批单号**：${text(input.serialNumber) || input.instanceCode}\n` +
            (input.rejectReason ? `**退回/驳回原因**：${input.rejectReason}\n` : "") +
            (input.error && !hasInvoice ? `**同步提示**：${input.error}\n` : "") +
            invoiceText +
            (input.link ? `\n[在系统中查看](${input.link})` : ""),
        },
      },
      ...(actions.length ? [{ tag: "action", actions }] : []),
    ],
  };
}

export function buildLocalInvoiceResultCard(input: {
  token: string;
  invoice: Row;
  fileName: string;
  sent: boolean;
  error?: string;
}) {
  const invoiceNo = text(input.invoice.invoiceNo);
  const currency = text(input.invoice.currency);
  const amount = amountText(input.invoice.amountIncludingTax);
  return {
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      template: input.sent ? "green" : "orange",
      title: {
        tag: "plain_text",
        content: input.sent ? "发票已开具并发送" : "发票已开具，但发送失败",
      },
    },
    elements: [
      {
        tag: "div",
        text: {
          tag: "lark_md",
          content:
            `**发票号**：${invoiceNo}\n` +
            `**含税金额**：${currency} ${amount}\n` +
            `**文件**：${input.fileName}\n` +
            (input.sent
              ? "PDF已发送到当前飞书私聊。"
              : `发票已写入系统，请勿重复开票。发送失败原因：${text(input.error) || "未知错误"}`),
        },
      },
      {
        tag: "action",
        actions: [
          {
            tag: "button",
            text: { tag: "plain_text", content: "再次发送PDF" },
            type: input.sent ? "default" : "primary",
            value: { action: "resend_invoice_file", token: input.token },
          },
        ],
      },
    ],
  };
}
