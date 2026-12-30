import { execute, queryRows, type Row } from "./db";
import { updateCloudRow } from "./cloud-service";
import { serviceFeeSettlementNotRequired } from "./service-fee-finance-status";
import { updateServiceFeeRepayment } from "./service-fee-service";
import { updateSettlementInvoice } from "./settlement-project-service";
import { localDateInMexico } from "./feishu-bot-cloud-receipt";
import { matchBotProjects, type BotProjectCandidateRow } from "./feishu-bot-project-match";
import { recordOperationLog } from "./operation-log";
import type { OperationActor } from "./operation-actor";

export const RECEIPT_REGISTRATION_ACTION_TYPE = "receipt_registration";
export const RECEIPT_IMAGE_CONTEXT_MODE = "awaiting_receipt_target";

export type ReceiptModule = "cloud" | "power" | "project";
export type ReceiptAmountMode = "invoice" | "explicit";

export type ReceiptImageFacts = {
  module?: ReceiptModule;
  snapshotNo?: string;
  period?: string;
  countryCode?: string;
  customerQuery?: string;
  accountQuery?: string;
  batchCode?: string;
  projectNo?: string;
  projectQuery?: string;
  invoiceNo?: string;
  amount?: number;
  currency?: string;
  receiptDate?: string;
  bankSerialNo?: string;
};

export type ReceiptRegistrationIntent = {
  module: ReceiptModule;
  snapshotNo?: string;
  period?: string;
  countryCode?: string;
  customerQuery?: string;
  accountQuery?: string;
  batchCode?: string;
  projectNo?: string;
  projectQuery?: string;
  invoiceNo?: string;
  amountMode: ReceiptAmountMode;
  amount?: number;
  currency?: string;
  receiptDate: string;
  bankSerialNo?: string;
  message: string;
};

export type ReceiptRegistrationOperation = {
  module: ReceiptModule;
  entityId: string;
  projectId?: string;
  label: string;
  detail?: string;
  invoiceNo?: string;
  currency: string;
  amountNet: number | null;
  taxRate: number | null;
  amountTotal: number;
  amountSource: ReceiptAmountMode;
  receiptDate: string;
  bankSerialNo: string;
  before: Row;
  patch: Row;
};

export type ReceiptRegistrationPlan = {
  version: 1;
  actionType: typeof RECEIPT_REGISTRATION_ACTION_TYPE;
  intent: ReceiptRegistrationIntent;
  module: ReceiptModule;
  operations: ReceiptRegistrationOperation[];
};

export type ReceiptRegistrationExecutionResult = {
  ok: true;
  module: ReceiptModule;
  updated: number;
  operations: Array<{
    label: string;
    currency: string;
    amountTotal: number;
    receiptDate: string;
    bankSerialNo: string;
  }>;
};

const MODULE_LABELS: Record<ReceiptModule, string> = {
  cloud: "华为云对账",
  power: "算力服务费对账单",
  project: "集采项目结算",
};

const SUPPORTED_CURRENCIES = new Set(["USD", "CNY", "MXN", "BRL", "CLP", "SGD", "HKD", "EUR"]);

function text(value: unknown) {
  return String(value ?? "").trim();
}

function normalized(value: unknown) {
  return text(value).normalize("NFKC").toLocaleLowerCase("zh-CN").replace(/\s+/g, "");
}

function numeric(value: unknown): number | null {
  const raw = text(value).replace(/,/g, "");
  if (!raw) return null;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : null;
}

function positive(value: unknown): number | null {
  const parsed = numeric(value);
  return parsed !== null && parsed > 0 ? parsed : null;
}

function rateValue(value: unknown): number | null {
  const raw = text(value).replace(/,/g, "");
  if (!raw) return null;
  const percent = raw.endsWith("%");
  const parsed = Number(percent ? raw.slice(0, -1) : raw);
  if (!Number.isFinite(parsed)) return null;
  return percent || parsed > 1 ? parsed / 100 : parsed;
}

function round(value: number, digits = 6) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function normalizeCurrency(value: unknown) {
  const raw = text(value).normalize("NFKC").toUpperCase();
  if (!raw) return "";
  const currency = raw === "RMB" ? "CNY" : raw;
  return SUPPORTED_CURRENCIES.has(currency) ? currency : "";
}

function normalizePeriod(value: unknown) {
  const raw = text(value).normalize("NFKC");
  const match = raw.match(/^(20\d{2})[-/.年]?(\d{1,2})月?$/u);
  if (!match) return "";
  const month = Number(match[2]);
  return month >= 1 && month <= 12 ? `${match[1]}${String(month).padStart(2, "0")}` : "";
}

function normalizeDate(value: unknown) {
  const match = text(value).match(/^(20\d{2})[-/.年](\d{1,2})[-/.月](\d{1,2})日?/u);
  if (!match) return "";
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  if (
    parsed.getUTCFullYear() !== year
    || parsed.getUTCMonth() !== month - 1
    || parsed.getUTCDate() !== day
  ) return "";
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function dateOnly(value: unknown) {
  return text(value).match(/^\d{4}-\d{2}-\d{2}/)?.[0] ?? "";
}

function safeDecode(value: string) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function extractReceiptSnapshotNo(value: unknown) {
  const decoded = safeDecode(text(value).normalize("NFKC"));
  const match = decoded.match(/FWF-[A-Z0-9]+(?:-[A-Z0-9]+)+/i);
  return match?.[0]?.toUpperCase() ?? "";
}

function extractProjectNo(value: string) {
  return value.match(/\bPJ-[A-Z0-9-]{4,}\b/i)?.[0]?.toUpperCase() ?? "";
}

function extractPeriod(value: string) {
  const match = safeDecode(value)
    .replace(/FWF-[A-Z0-9-]+/gi, " ")
    .match(/(?:^|[^\d])(20\d{2})(?:[-/.年]?)(0?[1-9]|1[0-2])(?:月)?(?!\d)/u);
  return match ? normalizePeriod(`${match[1]}${match[2]}`) : "";
}

function extractDate(message: string, fallback: string) {
  const explicit = message.match(/(20\d{2})[-/.年](\d{1,2})[-/.月](\d{1,2})日?/u);
  if (explicit) {
    const value = normalizeDate(explicit[0]);
    if (value) return value;
  }
  return fallback;
}

function extractBankSerialNo(message: string) {
  const stripped = message.replace(/\[[^\]]*\]\([^)]*\)/g, " ");
  const labeled = stripped.match(
    /(?:回款编号|回款流水号|银行流水号|交易流水号|流水号|交易号|参考号|附言|备注|ref(?:erence)?(?:\s*no)?)\s*(?:是|为|:|：|#)?\s*([A-Za-z0-9][A-Za-z0-9._/-]{2,})/iu,
  );
  if (labeled?.[1]) return labeled[1].replace(/[),，。；;]+$/u, "");
  const prefixed = stripped.match(/\b(?:FBSN|FK)[A-Z0-9_-]{3,}\b/i);
  return prefixed?.[0] ?? "";
}

function extractExplicitAmount(message: string) {
  const stripped = message.replace(/\[[^\]]*\]\([^)]*\)/g, " ");
  const patterns = [
    /(?:回款|实收|收款|到账)?金额\s*(?:为|是|:|：)?\s*([0-9][0-9,]*(?:\.[0-9]+)?)\s*(USD|CNY|MXN|BRL|CLP|SGD|HKD|EUR|RMB)?/iu,
    /(?:已回款|已收款|收到|到账)\s*(?:金额)?\s*([0-9][0-9,]*(?:\.[0-9]+)?)\s*(USD|CNY|MXN|BRL|CLP|SGD|HKD|EUR|RMB)?/iu,
  ];
  for (const pattern of patterns) {
    const match = stripped.match(pattern);
    if (!match) continue;
    const amount = positive(match[1]);
    if (amount === null) continue;
    const currency = normalizeCurrency(match[2]);
    return { amount, currency: currency || undefined };
  }
  return null;
}

function inferModule(message: string, facts?: ReceiptImageFacts): ReceiptModule | "" {
  if (facts?.module) return facts.module;
  if (extractReceiptSnapshotNo(message) || /算力|服务费/u.test(message)) return "power";
  if (extractProjectNo(message) || /集采|项目/u.test(message)) return "project";
  if (/华为\s*云|huawei\s*cloud/iu.test(message)) return "cloud";
  return "";
}

export function parseReceiptRegistrationIntent(
  content: string,
  options: { today?: string; imageFacts?: ReceiptImageFacts } = {},
): ReceiptRegistrationIntent | null {
  const raw = text(content).normalize("NFKC");
  if (!raw) return null;
  const facts = options.imageFacts;
  const today = options.today || localDateInMexico();
  const module = inferModule(raw, facts);
  if (!module) return null;

  const saysReceived = /(?:已回款|已收款)/u.test(raw)
    || /(?:改为|改成|标记为?|登记为?|设为|设置为).{0,8}(?:已回款|已收款|回款)/u.test(raw);
  const imageImpliesPayment = Boolean(facts?.amount && (facts.receiptDate || facts.bankSerialNo));
  if (!saysReceived && !imageImpliesPayment) return null;

  const invoiceMode = /按(?:照)?(?:该)?发票(?:金额|数据)?|发票金额/u.test(raw);
  const explicit = invoiceMode
    ? null
    : (extractExplicitAmount(raw) ?? (facts?.amount ? { amount: facts.amount, currency: facts.currency } : null));
  if (!invoiceMode && !explicit?.amount) return null;

  const snapshotNo = extractReceiptSnapshotNo(raw) || text(facts?.snapshotNo).toUpperCase();
  const period = extractPeriod(raw) || normalizePeriod(facts?.period);
  const projectNo = extractProjectNo(raw) || text(facts?.projectNo).toUpperCase();
  const invoiceNo = text(facts?.invoiceNo);
  const customerQuery = text(facts?.customerQuery);
  const accountQuery = text(facts?.accountQuery);
  const batchCode = text(facts?.batchCode);

  if (module === "power" && !snapshotNo && !(period && (facts?.countryCode || customerQuery))) return null;
  if (
    module === "cloud"
    && !(
      (period && (customerQuery || accountQuery || batchCode || invoiceNo))
      || (!period && (customerQuery || accountQuery || batchCode || invoiceNo))
    )
  ) return null;
  if (module === "project" && (!facts || (!projectNo && !facts.projectQuery))) return null;

  const bankSerialNo = extractBankSerialNo(raw) || text(facts?.bankSerialNo);
  const currency = normalizeCurrency(explicit?.currency || facts?.currency);
  return {
    module,
    ...(snapshotNo ? { snapshotNo } : {}),
    ...(period ? { period } : {}),
    ...(facts?.countryCode ? { countryCode: text(facts.countryCode).toUpperCase() } : {}),
    ...(customerQuery ? { customerQuery } : {}),
    ...(accountQuery ? { accountQuery } : {}),
    ...(batchCode ? { batchCode } : {}),
    ...(projectNo ? { projectNo } : {}),
    ...(facts?.projectQuery ? { projectQuery: facts.projectQuery } : {}),
    ...(invoiceNo ? { invoiceNo } : {}),
    amountMode: invoiceMode ? "invoice" : "explicit",
    ...(!invoiceMode && explicit ? { amount: explicit.amount } : {}),
    ...(currency ? { currency } : {}),
    receiptDate: extractDate(raw, normalizeDate(facts?.receiptDate) || today),
    ...(bankSerialNo ? { bankSerialNo } : {}),
    message: raw,
  };
}

export function buildReceiptIntentFromImageFacts(
  facts: ReceiptImageFacts,
  options: { today?: string; message?: string } = {},
): ReceiptRegistrationIntent | null {
  const today = options.today || localDateInMexico();
  const module = facts.module;
  if (!module) return null;
  const currency = normalizeCurrency(facts.currency);
  const amount = positive(facts.amount);
  const receiptDate = normalizeDate(facts.receiptDate) || today;
  const snapshotNo = text(facts.snapshotNo).toUpperCase();
  const period = normalizePeriod(facts.period);
  const projectNo = text(facts.projectNo).toUpperCase();
  if (module === "power" && !snapshotNo && !(period && facts.customerQuery)) return null;
  if (module === "cloud" && !period && !facts.customerQuery && !facts.accountQuery && !facts.batchCode && !facts.invoiceNo) return null;
  if (module === "project" && !projectNo && !facts.projectQuery) return null;
  if (!amount && module === "project" && !facts.invoiceNo) {
    // 项目可按唯一待回款发票处理；其他模块需要明确金额或按发票指令。
    return {
      module,
      projectNo: projectNo || undefined,
      projectQuery: facts.projectQuery,
      amountMode: "invoice",
      receiptDate,
      bankSerialNo: facts.bankSerialNo,
      message: options.message || "图片识别回款",
    };
  }
  if (!amount) return null;
  return {
    module,
    ...(snapshotNo ? { snapshotNo } : {}),
    ...(period ? { period } : {}),
    ...(facts.countryCode ? { countryCode: facts.countryCode.toUpperCase() } : {}),
    ...(facts.customerQuery ? { customerQuery: facts.customerQuery } : {}),
    ...(facts.accountQuery ? { accountQuery: facts.accountQuery } : {}),
    ...(facts.batchCode ? { batchCode: facts.batchCode } : {}),
    ...(projectNo ? { projectNo } : {}),
    ...(facts.projectQuery ? { projectQuery: facts.projectQuery } : {}),
    ...(facts.invoiceNo ? { invoiceNo: facts.invoiceNo } : {}),
    amountMode: "explicit",
    amount,
    ...(currency ? { currency } : {}),
    receiptDate,
    ...(facts.bankSerialNo ? { bankSerialNo: facts.bankSerialNo } : {}),
    message: options.message || "图片识别回款",
  };
}

export function formatReceiptImageFacts(facts: ReceiptImageFacts) {
  const lines = [
    facts.amount !== undefined ? `金额：${facts.currency || ""} ${facts.amount}`.trim() : "",
    facts.receiptDate ? `日期：${facts.receiptDate}` : "",
    facts.bankSerialNo ? `回款编号：${facts.bankSerialNo}` : "",
    facts.customerQuery ? `客户：${facts.customerQuery}` : "",
    facts.projectQuery || facts.projectNo ? `项目：${facts.projectNo || facts.projectQuery}` : "",
    facts.snapshotNo ? `对账单：${facts.snapshotNo}` : "",
  ].filter(Boolean);
  return lines.join("\n");
}

function isCompleteTarget(intent: ReceiptRegistrationIntent) {
  if (intent.module === "power") return Boolean(intent.snapshotNo || (intent.period && (intent.countryCode || intent.customerQuery)));
  if (intent.module === "cloud") return Boolean(intent.period && (intent.customerQuery || intent.accountQuery || intent.batchCode || intent.invoiceNo));
  return Boolean(intent.projectNo || intent.projectQuery);
}

export function mergeReceiptImageFacts(
  intent: ReceiptRegistrationIntent | null,
  facts?: ReceiptImageFacts,
): ReceiptRegistrationIntent | null {
  if (!intent || !facts) return intent;
  const explicit = intent.amountMode === "explicit" ? intent.amount : undefined;
  const merged: ReceiptRegistrationIntent = {
    ...intent,
    ...(!intent.snapshotNo && facts.snapshotNo ? { snapshotNo: facts.snapshotNo.toUpperCase() } : {}),
    ...(!intent.period && normalizePeriod(facts.period) ? { period: normalizePeriod(facts.period) } : {}),
    ...(!intent.countryCode && facts.countryCode ? { countryCode: facts.countryCode.toUpperCase() } : {}),
    ...(!intent.customerQuery && facts.customerQuery ? { customerQuery: facts.customerQuery } : {}),
    ...(!intent.accountQuery && facts.accountQuery ? { accountQuery: facts.accountQuery } : {}),
    ...(!intent.batchCode && facts.batchCode ? { batchCode: facts.batchCode } : {}),
    ...(!intent.projectNo && facts.projectNo ? { projectNo: facts.projectNo.toUpperCase() } : {}),
    ...(!intent.projectQuery && facts.projectQuery ? { projectQuery: facts.projectQuery } : {}),
    ...(!intent.invoiceNo && facts.invoiceNo ? { invoiceNo: facts.invoiceNo } : {}),
    ...(!intent.bankSerialNo && facts.bankSerialNo ? { bankSerialNo: facts.bankSerialNo } : {}),
  };
  if (intent.amountMode === "invoice") return merged;
  const amount = explicit ?? positive(facts.amount);
  const currency = normalizeCurrency(intent.currency || facts.currency);
  return {
    ...merged,
    amountMode: "explicit",
    ...(amount !== null && amount !== undefined ? { amount } : {}),
    ...(currency ? { currency } : {}),
  };
}

async function resolvePartyNames(receivingUnitId: string, payerCustomerId: string) {
  const [unitRows, customerRows] = await Promise.all([
    receivingUnitId
      ? queryRows<Row>(
        `SELECT COALESCE(NULLIF(shortName,''),NULLIF(entityName,''),NULLIF(name,''),undertakingUnitId) AS name
           FROM merge_common_undertaking_units
          WHERE undertakingUnitId=:id OR undertakingUnitCode=:id OR entityCode=:id
          LIMIT 1`,
        { id: receivingUnitId },
      )
      : [],
    payerCustomerId
      ? queryRows<Row>(
        `SELECT COALESCE(NULLIF(shortName,''),NULLIF(nameCn,''),NULLIF(name,''),customerId) AS name
           FROM merge_common_customers
          WHERE customerId=:id OR customerCode=:id
          LIMIT 1`,
        { id: payerCustomerId },
      )
      : [],
  ]);
  return {
    receivingUnitName: text(unitRows[0]?.name) || receivingUnitId,
    payerCustomerName: text(customerRows[0]?.name) || payerCustomerId,
  };
}

async function resolvePowerPlan(intent: ReceiptRegistrationIntent): Promise<ReceiptRegistrationPlan> {
  const rows = await queryRows<Row>(
    `SELECT s.snapshotNo,s.countryCode,DATE_FORMAT(COALESCE(s.writeOffMonth,s.startMonth,s.endMonth),'%Y%m') AS period,
            s.serviceFeeTotal,s.serviceFeeCurrency,s.repaymentStatus,s.repaymentCurrency,
            s.repaymentAmount,s.repaymentAmountExcludingTax,s.repaymentVatRate,DATE_FORMAT(s.repaymentDate,'%Y-%m-%d') AS repaymentDate,
            s.receivingUnitId,s.payerCustomerId,s.bankSerialNo,
            s.invoiceNo,s.invoiceCurrency,s.invoiceAmountExcludingTax,s.invoiceAmountIncludingTax,s.invoiceVatRate,
            s.invoiceReceivingUnitId,s.invoicePayerCustomerId,
            COALESCE((SELECT GROUP_CONCAT(DISTINCT COALESCE(NULLIF(c.shortName,''),NULLIF(c.nameCn,''),NULLIF(c.name,''),c.customerId) SEPARATOR ', ')
                        FROM merge_power_servicefeesnapshotitems i
                        LEFT JOIN merge_common_customers c ON c.customerId=i.customerId OR c.customerCode=i.customerId
                       WHERE i.snapshotNo=s.snapshotNo),'') AS customerName
       FROM merge_power_servicefeesnapshots s
      WHERE (:snapshotNo<>'' AND s.snapshotNo=:snapshotNo)
         OR (:snapshotNo='' AND (:period='' OR DATE_FORMAT(COALESCE(s.writeOffMonth,s.startMonth,s.endMonth),'%Y%m')=:period)
             AND (:countryCode='' OR UPPER(s.countryCode)=:countryCode))
      ORDER BY s.snapshotNo`,
    {
      snapshotNo: intent.snapshotNo || "",
      period: intent.period || "",
      countryCode: text(intent.countryCode).toUpperCase(),
    },
  );
  const filtered = intent.customerQuery
    ? rows.filter((row) => normalized(row.customerName).includes(normalized(intent.customerQuery)))
    : rows;
  if (!filtered.length) throw new Error("没有找到匹配的算力服务费对账单");
  if (filtered.length > 1) {
    throw new Error(`匹配到 ${filtered.length} 条算力服务费对账单，请补充 FWF 对账单号`);
  }
  const row = filtered[0];
  if (serviceFeeSettlementNotRequired(row.serviceFeeTotal)) {
    throw new Error(`${text(row.snapshotNo)} 的当期服务费绝对值小于1，系统状态为无需回款`);
  }
  const receivingUnitId = text(row.invoiceReceivingUnitId || row.receivingUnitId);
  const payerCustomerId = text(row.invoicePayerCustomerId || row.payerCustomerId);
  if (!receivingUnitId || !payerCustomerId) {
    throw new Error(`${text(row.snapshotNo)} 缺少收款单位或付款单位，请先补充发票/对账单资料`);
  }
  const currency = normalizeCurrency(
    intent.amountMode === "invoice"
      ? row.invoiceCurrency
      : intent.currency || row.invoiceCurrency || row.repaymentCurrency || row.serviceFeeCurrency,
  );
  if (!currency) throw new Error(`${text(row.snapshotNo)} 缺少回款币种`);
  const rate = rateValue(row.invoiceVatRate ?? row.repaymentVatRate) ?? 0;
  let amountTotal: number | null;
  let amountNet: number | null;
  if (intent.amountMode === "invoice") {
    amountTotal = positive(row.invoiceAmountIncludingTax);
    amountNet = positive(row.invoiceAmountExcludingTax)
      ?? (amountTotal !== null ? round(amountTotal / (1 + rate)) : null);
  } else {
    amountTotal = positive(intent.amount);
    const explicitNet = positive(row.invoiceAmountExcludingTax);
    amountNet = amountTotal !== null
      ? round(amountTotal / (1 + rate))
      : explicitNet;
  }
  if (amountTotal === null || amountTotal <= 0) {
    throw new Error(
      intent.amountMode === "invoice"
        ? `${text(row.snapshotNo)} 尚未登记有效发票金额，不能按发票金额回填`
        : "请提供有效的回款金额",
    );
  }
  const partyNames = await resolvePartyNames(receivingUnitId, payerCustomerId);
  const patch: Row = {
    repaymentStatus: "已回款",
    receivingUnitId,
    payerCustomerId,
    repaymentCurrency: currency,
    repaymentAmount: amountTotal,
    repaymentAmountExcludingTax: amountNet,
    repaymentVatRate: rate,
    repaymentDate: intent.receiptDate,
    bankSerialNo: intent.bankSerialNo || text(row.bankSerialNo),
  };
  return {
    version: 1,
    actionType: RECEIPT_REGISTRATION_ACTION_TYPE,
    intent,
    module: "power",
    operations: [{
      module: "power",
      entityId: text(row.snapshotNo),
      label: text(row.snapshotNo),
      detail: `${text(row.countryCode)} · ${text(row.period).slice(0, 4)}-${text(row.period).slice(4, 6)} · ${text(row.customerName)}`,
      invoiceNo: text(row.invoiceNo),
      currency,
      amountNet,
      taxRate: rate,
      amountTotal,
      amountSource: intent.amountMode,
      receiptDate: intent.receiptDate,
      bankSerialNo: text(patch.bankSerialNo),
      before: {
        repaymentStatus: text(row.repaymentStatus),
        repaymentCurrency: text(row.repaymentCurrency),
        repaymentAmount: numeric(row.repaymentAmount),
        repaymentAmountExcludingTax: numeric(row.repaymentAmountExcludingTax),
        repaymentVatRate: rateValue(row.repaymentVatRate),
        repaymentDate: dateOnly(row.repaymentDate),
        bankSerialNo: text(row.bankSerialNo),
      },
      patch,
    }],
  };
}

function cloudRowMatches(row: Row, intent: ReceiptRegistrationIntent) {
  if (intent.customerQuery && !normalized(row.customer).includes(normalized(intent.customerQuery))) return false;
  if (intent.accountQuery && !normalized(row.account).includes(normalized(intent.accountQuery))) return false;
  if (intent.batchCode && !normalized(row.batchCode).includes(normalized(intent.batchCode))) return false;
  if (intent.invoiceNo && !normalized(row.invoiceNo).includes(normalized(intent.invoiceNo))) return false;
  return true;
}

async function resolveCloudPlan(intent: ReceiptRegistrationIntent): Promise<ReceiptRegistrationPlan> {
  if (!intent.period) throw new Error("华为云回款登记需要明确账期（YYYY-MM）");
  const rows = await queryRows<Row>(
    `SELECT id,period,batchCode,account,customer,collectionEntity,collectionPayer,collectionPayee,
            collectionCurrency,collectionExchangeRate,collectionPayerCustomerId,collectionPayeeUndertakingUnitId,
            collectionNetAmount,collectionTaxRate,collectionTaxAmount,collectionTotalAmount,
            DATE_FORMAT(collectionDate,'%Y-%m-%d') AS collectionDate,collected,
            invoiceNo,invoiceCurrency,invoiceNetAmount,invoiceTaxRate,invoiceTaxAmount,invoiceTotalAmount,invoiceExchangeRate,
            invoicePayer,invoicePayee,invoicePayerCustomerId,invoicePayeeUndertakingUnitId,bankSerialNo
       FROM merge_cloud_rows
      WHERE period=:period
      ORDER BY customer,batchCode,id`,
    { period: intent.period },
  );
  const matches = rows.filter((row) => cloudRowMatches(row, intent));
  if (!matches.length) throw new Error(`没有找到华为云 ${intent.period} 对应的对账记录`);
  if (intent.amountMode === "explicit" && matches.length !== 1) {
    throw new Error(`匹配到 ${matches.length} 条华为云对账记录，指定金额时请补充客户、账号、批次或发票号`);
  }
  if (matches.length > 10) throw new Error(`匹配到 ${matches.length} 条华为云对账记录，请缩小范围后再试`);
  const operations: ReceiptRegistrationOperation[] = [];
  for (const row of matches) {
    const rate = rateValue(
      intent.amountMode === "invoice" ? row.invoiceTaxRate : row.collectionTaxRate ?? row.invoiceTaxRate,
    ) ?? 0;
    const currency = normalizeCurrency(
      intent.amountMode === "invoice"
        ? row.invoiceCurrency
        : intent.currency || row.collectionCurrency || row.invoiceCurrency || "USD",
    );
    if (!currency) throw new Error(`对账记录 ${text(row.batchCode) || text(row.id)} 缺少回款币种`);
    let total: number | null;
    let net: number | null;
    if (intent.amountMode === "invoice") {
      total = positive(row.invoiceTotalAmount);
      net = numeric(row.invoiceNetAmount);
      if (total === null) throw new Error(`对账记录 ${text(row.batchCode) || text(row.id)} 缺少发票金额`);
    } else {
      total = positive(intent.amount);
      net = total !== null ? round(total / (1 + rate)) : null;
    }
    if (total === null) throw new Error(`对账记录 ${text(row.batchCode) || text(row.id)} 缺少有效回款金额`);
    const effectiveNet = net ?? round(total / (1 + rate));
    const tax = round(total - effectiveNet);
    const exchangeRate = positive(row.collectionExchangeRate)
      ?? positive(row.invoiceExchangeRate)
      ?? (currency === "USD" ? 1 : null);
    const bankSerialNo = intent.bankSerialNo || text(row.bankSerialNo);
    const patch: Row = {
      collectionCurrency: currency,
      ...(exchangeRate !== null ? { collectionExchangeRate: exchangeRate } : {}),
      collectionNetAmount: effectiveNet,
      collectionTaxRate: rate,
      collectionTaxAmount: tax,
      collectionTotalAmount: total,
      collectionDate: intent.receiptDate,
      collected: 1,
      ...(bankSerialNo ? { bankSerialNo } : {}),
      ...(text(row.collectionPayer) || !text(row.invoicePayer)
        ? {}
        : { collectionPayer: text(row.invoicePayer) }),
      ...(text(row.collectionPayee) || !text(row.invoicePayee)
        ? {}
        : { collectionPayee: text(row.invoicePayee) }),
      ...(text(row.collectionPayerCustomerId)
        ? {}
        : text(row.invoicePayerCustomerId) ? { collectionPayerCustomerId: text(row.invoicePayerCustomerId) } : {}),
      ...(text(row.collectionPayeeUndertakingUnitId)
        ? {}
        : text(row.invoicePayeeUndertakingUnitId) ? { collectionPayeeUndertakingUnitId: text(row.invoicePayeeUndertakingUnitId) } : {}),
    };
    operations.push({
      module: "cloud",
      entityId: text(row.id),
      label: `${text(row.batchCode) || text(row.id)} · ${text(row.customer) || text(row.account)}`,
      detail: text(row.account),
      invoiceNo: text(row.invoiceNo),
      currency,
      amountNet: effectiveNet,
      taxRate: rate,
      amountTotal: total,
      amountSource: intent.amountMode,
      receiptDate: intent.receiptDate,
      bankSerialNo,
      before: {
        collected: Boolean(Number(row.collected)),
        collectionCurrency: text(row.collectionCurrency),
        collectionNetAmount: numeric(row.collectionNetAmount),
        collectionTaxRate: rateValue(row.collectionTaxRate),
        collectionTaxAmount: numeric(row.collectionTaxAmount),
        collectionTotalAmount: numeric(row.collectionTotalAmount),
        collectionDate: dateOnly(row.collectionDate),
        bankSerialNo: text(row.bankSerialNo),
      },
      patch,
    });
  }
  return {
    version: 1,
    actionType: RECEIPT_REGISTRATION_ACTION_TYPE,
    intent,
    module: "cloud",
    operations,
  };
}

async function resolveProjectPlan(intent: ReceiptRegistrationIntent): Promise<ReceiptRegistrationPlan> {
  const projects = await queryRows<Row>(
    `SELECT id,projectNo,projectName,customerName,contractingUnitName,status
       FROM merge_po_settlement_projects
      ORDER BY updatedAt DESC,projectNo DESC`,
  );
  const candidates: BotProjectCandidateRow[] = projects.map((row) => ({
    id: text(row.id),
    projectNo: text(row.projectNo),
    projectName: text(row.projectName),
    customerName: text(row.customerName),
    contractingUnitName: text(row.contractingUnitName),
    status: text(row.status),
  }));
  let project: Row | null = null;
  if (intent.projectNo) {
    const exact = projects.find((row) => text(row.projectNo).toUpperCase() === intent.projectNo?.toUpperCase());
    project = exact ?? null;
  } else if (intent.projectQuery) {
    const match = matchBotProjects(intent.projectQuery, candidates);
    if (match.kind === "ambiguous") {
      throw new Error(`项目“${intent.projectQuery}”匹配到多个，请补充项目编号`);
    }
    if (match.kind === "matched") {
      project = projects.find((row) => text(row.id) === text(match.match.project.id)) ?? null;
    }
  }
  if (!project) throw new Error("没有找到对应的集采项目");
  const invoices = await queryRows<Row>(
    `SELECT id,projectId,type,invoiceNo,invoiceDate,accountingDate,invoiceTotal,invoiceTaxExcludedTotal,
            taxRate,invoiceTaxAmount,currency,exchangeRate,usdAmount,isPaid,isInvoiced,
            DATE_FORMAT(receivableDate,'%Y-%m-%d') AS receivableDate,
            DATE_FORMAT(actualReceiptDate,'%Y-%m-%d') AS actualReceiptDate,
            bankSerialNo
       FROM merge_po_settlement_invoices
      WHERE projectId=:projectId AND type='income'
      ORDER BY createdAt DESC,id`,
    { projectId: text(project.id) },
  );
  let matches = invoices;
  if (intent.invoiceNo) {
    matches = invoices.filter((row) => normalized(row.invoiceNo).includes(normalized(intent.invoiceNo)));
  } else {
    matches = invoices.filter((row) => !Number(row.isPaid));
    const invoiced = matches.filter((row) => Number(row.isInvoiced));
    if (invoiced.length) matches = invoiced;
  }
  if (!matches.length) throw new Error(`${text(project.projectNo)} 没有找到待回款的收入发票`);
  if (matches.length > 1) {
    throw new Error(`项目下有多张待回款收入发票（${matches.slice(0, 5).map((row) => text(row.invoiceNo) || text(row.id)).join("、")}），请补充发票号`);
  }
  const invoice = matches[0];
  const total = positive(invoice.invoiceTotal);
  if (total === null) throw new Error("该收入发票金额为空，不能登记回款");
  const currency = normalizeCurrency(invoice.currency);
  if (!currency) throw new Error("该收入发票币种无效");
  if (intent.amountMode === "explicit") {
    const explicit = positive(intent.amount);
    if (explicit === null) throw new Error("图片或文字中没有识别到有效回款金额");
    if (Math.abs(explicit - total) > 0.011) {
      throw new Error(`图片/文字金额 ${currency} ${explicit} 与项目收入发票金额 ${currency} ${total} 不一致；集采发票只支持按发票金额确认已回款`);
    }
    if (intent.currency && intent.currency !== currency) {
      throw new Error(`回款币种 ${intent.currency} 与项目收入发票币种 ${currency} 不一致`);
    }
  }
  const ratePercent = numeric(invoice.taxRate) ?? 0;
  const net = numeric(invoice.invoiceTaxExcludedTotal);
  const bankSerialNo = intent.bankSerialNo || text(invoice.bankSerialNo);
  const patch: Row = {
    ...invoice,
    type: "income",
    isPaid: true,
    isInvoiced: Boolean(Number(invoice.isInvoiced)),
    actualReceiptDate: intent.receiptDate,
    bankSerialNo,
  };
  return {
    version: 1,
    actionType: RECEIPT_REGISTRATION_ACTION_TYPE,
    intent,
    module: "project",
    operations: [{
      module: "project",
      entityId: text(invoice.id),
      projectId: text(project.id),
      label: `${text(project.projectNo)} ${text(project.projectName)}`,
      detail: text(invoice.invoiceNo) || "收入发票",
      invoiceNo: text(invoice.invoiceNo),
      currency,
      amountNet: net,
      taxRate: ratePercent,
      amountTotal: total,
      amountSource: intent.amountMode,
      receiptDate: intent.receiptDate,
      bankSerialNo,
      before: {
        isPaid: Boolean(Number(invoice.isPaid)),
        actualReceiptDate: dateOnly(invoice.actualReceiptDate),
        bankSerialNo: text(invoice.bankSerialNo),
      },
      patch,
    }],
  };
}

export async function resolveReceiptRegistrationPlan(intent: ReceiptRegistrationIntent) {
  if (!isCompleteTarget(intent)) throw new Error("回款目标不完整，请补充对账单号、账期/客户或项目名称");
  if (intent.module === "power") return resolvePowerPlan(intent);
  if (intent.module === "cloud") return resolveCloudPlan(intent);
  return resolveProjectPlan(intent);
}

function amountText(value: unknown) {
  const parsed = Number(value);
  return Number.isFinite(parsed)
    ? parsed.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })
    : text(value);
}

function percentText(value: unknown) {
  const rate = rateValue(value);
  return rate === null ? "-" : `${round(rate * 100, 4)}%`;
}

export function buildReceiptRegistrationConfirmationCard(plan: ReceiptRegistrationPlan, token: string) {
  const lines = plan.operations.map((operation, index) => {
    const prefix = plan.operations.length > 1 ? `${index + 1}. ` : "";
    const beforeStatus = operation.module === "power"
      ? text(operation.before.repaymentStatus) || "未回款"
      : operation.module === "cloud"
        ? Number(operation.before.collected) ? "已收款" : "未收款"
        : Number(operation.before.isPaid) ? "已收款" : "未收款";
    return (
      `${prefix}**${operation.label}**${operation.detail ? `（${operation.detail}）` : ""}\n` +
      `${operation.invoiceNo ? `- 发票：${operation.invoiceNo}\n` : ""}` +
      `- 状态：${beforeStatus} → 已回款\n` +
      `- 回款金额：${operation.currency} ${amountText(operation.amountTotal)}\n` +
      `- 未税金额：${operation.currency} ${amountText(operation.amountNet)}\n` +
      `- 税率：${percentText(operation.taxRate)}\n` +
      `- 回款日期：${operation.receiptDate}\n` +
      `- 回款编号：${operation.bankSerialNo || "保持为空"}`
    );
  });
  return {
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      template: "blue",
      title: { tag: "plain_text", content: `${MODULE_LABELS[plan.module]}回款待确认` },
    },
    elements: [
      {
        tag: "div",
        text: {
          tag: "lark_md",
          content:
            `**操作**：登记为已回款\n` +
            `**金额来源**：${plan.intent.amountMode === "invoice" ? "按发票金额" : "按填写/识别金额"}\n\n` +
            lines.join("\n\n") +
            "\n\n确认后才会写入对应单据。",
        },
      },
      {
        tag: "action",
        actions: [
          {
            tag: "button",
            text: { tag: "plain_text", content: "确认回款登记" },
            type: "primary",
            value: { action: "confirm_receipt_registration", token },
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

export async function executeReceiptRegistrationPlan(
  plan: ReceiptRegistrationPlan,
  actor: OperationActor,
  actionId: string,
): Promise<ReceiptRegistrationExecutionResult> {
  const completed: ReceiptRegistrationExecutionResult["operations"] = [];
  for (const operation of plan.operations) {
    if (operation.module === "power") {
      const saved = await updateServiceFeeRepayment(operation.entityId, operation.patch);
      await recordOperationLog({
        actor,
        domainKey: "power",
        moduleKey: "service-fee-snapshots",
        action: "update",
        entityType: "service-fee-snapshot",
        entityId: operation.entityId,
        requestId: `feishu-bot:${actionId}`,
        detail: {
          result: "success",
          source: "feishu-bot",
          operation: "receipt_registration",
          amountSource: operation.amountSource,
          before: operation.before,
          after: saved,
        },
      });
    } else if (operation.module === "cloud") {
      const saved = await updateCloudRow(operation.entityId, operation.patch, actor);
      await recordOperationLog({
        actor,
        domainKey: "cloud",
        moduleKey: "huawei-cloud",
        action: "update",
        entityType: "cloud-row",
        entityId: operation.entityId,
        requestId: `feishu-bot:${actionId}`,
        detail: {
          result: "success",
          source: "feishu-bot",
          operation: "receipt_registration",
          amountSource: operation.amountSource,
          before: operation.before,
          after: saved ?? operation.patch,
        },
      });
    } else {
      await updateSettlementInvoice(
        text(operation.projectId),
        operation.entityId,
        operation.patch,
        actor,
      );
      await recordOperationLog({
        actor,
        domainKey: "po",
        moduleKey: "settlement-projects",
        action: "update",
        entityType: "settlement-invoice",
        entityId: operation.entityId,
        requestId: `feishu-bot:${actionId}`,
        detail: {
          result: "success",
          source: "feishu-bot",
          operation: "receipt_registration",
          projectId: operation.projectId,
          amountSource: operation.amountSource,
          before: operation.before,
          after: operation.patch,
        },
      });
    }
    completed.push({
      label: operation.label,
      currency: operation.currency,
      amountTotal: operation.amountTotal,
      receiptDate: operation.receiptDate,
      bankSerialNo: operation.bankSerialNo,
    });
  }
  return {
    ok: true,
    module: plan.module,
    updated: completed.length,
    operations: completed,
  };
}

export function formatReceiptRegistrationResult(result: ReceiptRegistrationExecutionResult) {
  const lines = result.operations.map((operation) =>
    `${operation.label}：${operation.currency} ${amountText(operation.amountTotal)}，`
    + `回款日期 ${operation.receiptDate}，回款编号 ${operation.bankSerialNo || "未填写"}`,
  );
  return `回款登记已完成，共更新 ${result.updated} 条${MODULE_LABELS[result.module]}。\n${lines.join("\n")}`;
}
