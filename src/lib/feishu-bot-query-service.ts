import { queryRows, type Row } from "./db";
import { listInvoices } from "./invoice-service";
import { getSettlementProjectDetail } from "./settlement-project-service";
import { matchBotProjects, type BotProjectCandidateRow } from "./feishu-bot-project-match";
import { formatBotProjectQueryResult } from "./feishu-bot-query";

function text(value: unknown) {
  return String(value ?? "").trim();
}

function normalize(value: unknown) {
  return text(value).normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}

function dateText(value: unknown) {
  if (value instanceof Date && Number.isFinite(value.getTime())) {
    return value.toISOString().slice(0, 10);
  }
  return text(value).match(/^\d{4}-\d{2}-\d{2}/)?.[0] ?? text(value);
}

function amount(value: unknown) {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed)
    ? parsed.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })
    : "0.00";
}

function link(baseUrl: string, path: string) {
  return `${baseUrl.replace(/\/+$/, "")}${path}`;
}

const PROJECT_STATUS_LABELS: Record<string, string> = {
  purchasing: "采购中",
  procurement_completed: "采购完成",
  accepting: "验收中",
  acceptance_completed: "验收完成",
  closed: "已完结",
};

const INVOICE_STATUS_LABELS: Record<string, string> = {
  draft: "草稿",
  issued: "已开具",
  void: "已作废",
};

const INVOICE_SOURCE_LABELS: Record<string, string> = {
  cloud_row: "华为云对账",
  billing_statement: "算力月账单",
  service_fee: "服务费对账单",
  settlement_invoice: "集采项目",
  prepayment_contract: "预付款",
  manual: "手工登记",
};

const CUSTOMER_COOPERATION_LABELS: Record<string, string> = {
  normal: "正常合作",
  suspended: "暂停合作",
  terminated: "终止合作",
  not_cooperated: "未合作",
};

export async function answerBotProjectQuery(query: string, baseUrl: string) {
  const rows = await queryRows<Row>(
    `SELECT id,projectNo,projectName,customerName,contractingUnitName,status
       FROM merge_po_settlement_projects
      ORDER BY updatedAt DESC,projectNo DESC`,
  );
  const candidates: BotProjectCandidateRow[] = rows.map((row) => ({
    id: text(row.id),
    projectNo: text(row.projectNo),
    projectName: text(row.projectName),
    customerName: text(row.customerName),
    contractingUnitName: text(row.contractingUnitName),
    status: text(row.status),
  }));
  const resolution = matchBotProjects(query, candidates);
  if (resolution.kind === "none") {
    return `没有找到项目「${query}」。请补充完整项目名称，或直接发送 PJ 项目编号后再查询。`;
  }
  if (resolution.kind === "ambiguous") {
    const lines = resolution.candidates.slice(0, 5).map((candidate, index) => {
      const project = candidate.project;
      return `${index + 1}. ${project.projectNo} ${project.projectName}${project.customerName ? `（客户：${project.customerName}）` : ""}`;
    });
    return `匹配到多个项目：\n${lines.join("\n")}\n请发送完整项目名称或 PJ 项目编号重新查询。`;
  }
  const detail = await getSettlementProjectDetail(resolution.match.project.id);
  return formatBotProjectQueryResult(detail, baseUrl);
}

function invoiceMatches(invoiceNo: unknown, query: string) {
  const target = normalize(query);
  const candidate = normalize(invoiceNo);
  return Boolean(target && candidate && (candidate === target || candidate.includes(target)));
}

export async function answerBotInvoiceQuery(query: string, baseUrl: string) {
  const common = await listInvoices({ keyword: query, pageSize: 20 });
  const commonExact = common.rows.filter((row) => normalize(row.invoiceNo) === normalize(query));
  const commonMatches = commonExact.length ? commonExact : common.rows.filter((row) => invoiceMatches(row.invoiceNo, query));
  if (commonMatches.length === 1) {
    const row = commonMatches[0];
    const invoiceNo = text(row.invoiceNo);
    return [
      "发票查询结果",
      `发票号：${invoiceNo}`,
      `状态：${INVOICE_STATUS_LABELS[text(row.status)] ?? text(row.status) ?? "-"}`,
      `客户：${text(row.customerDisplayName) || text(row.customerName) || "未填写"}`,
      `销售方：${text(row.sellerDisplayName) || text(row.sellerName) || "未填写"}`,
      `期间：${text(row.period) || "未填写"}`,
      `开票日期：${dateText(row.invoiceDate) || "未填写"}`,
      `金额：${text(row.currency) || "-"} ${amount(row.amountIncludingTax)}`,
      `来源：${INVOICE_SOURCE_LABELS[text(row.sourceType)] ?? text(row.sourceType) ?? "-"}`,
      `查看详情：${link(baseUrl, `/invoices?keyword=${encodeURIComponent(invoiceNo)}`)}`,
    ].join("\n");
  }
  if (commonMatches.length > 1) {
    const lines = commonMatches.slice(0, 5).map((row, index) => (
      `${index + 1}. ${text(row.invoiceNo)} · ${text(row.customerDisplayName) || text(row.customerName) || "未知客户"} · ${text(row.currency)} ${amount(row.amountIncludingTax)} · ${INVOICE_STATUS_LABELS[text(row.status)] ?? text(row.status)}`
    ));
    return `匹配到多张发票：\n${lines.join("\n")}\n请发送完整发票号重新查询。`;
  }

  const normalizedQuery = `%${normalize(query)}%`;
  const settlementMatches = await queryRows<Row>(
    `SELECT i.id,i.invoiceNo,i.type,i.invoiceTotal,i.currency,i.invoiceDate,i.isPaid,i.isInvoiced,
            p.id AS projectId,p.projectNo,p.projectName
       FROM merge_po_settlement_invoices i
       JOIN merge_po_settlement_projects p ON p.id=i.projectId
      WHERE REPLACE(REPLACE(REPLACE(UPPER(i.invoiceNo),'/',''),'-',''),'_','') LIKE :normalizedQuery
      ORDER BY i.invoiceDate DESC,i.createdAt DESC
      LIMIT 10`,
    { normalizedQuery },
  );
  if (!settlementMatches.length) {
    return `没有找到发票号包含「${query}」的发票。请确认发票号后再查询。`;
  }
  if (settlementMatches.length > 1) {
    const lines = settlementMatches.slice(0, 5).map((row, index) => (
      `${index + 1}. ${text(row.invoiceNo)} · ${text(row.type) === "income" ? "收入" : "成本"} · ${text(row.currency)} ${amount(row.invoiceTotal)} · ${text(row.projectNo)} ${text(row.projectName)}`
    ));
    return `匹配到多张项目结算发票：\n${lines.join("\n")}\n请发送完整发票号重新查询。`;
  }
  const row = settlementMatches[0];
  return [
    "发票查询结果",
    `发票号：${text(row.invoiceNo)}`,
    `类型：${text(row.type) === "income" ? "收入发票" : "成本发票"}`,
    `项目：${text(row.projectNo)} ${text(row.projectName)}`,
    `开票日期：${dateText(row.invoiceDate) || "未填写"}`,
    `金额：${text(row.currency) || "-"} ${amount(row.invoiceTotal)}`,
    `收款状态：${Number(row.isPaid) === 1 ? "已收款" : "未收款"}`,
    `查看项目：${link(baseUrl, `/po/settlement-projects/${encodeURIComponent(text(row.projectId))}`)}`,
  ].join("\n");
}

function cloudRowMatches(row: Row, customerQuery: string) {
  const target = normalize(customerQuery);
  if (!target) return true;
  return [
    row.customer,
    row.invoicePayer,
    row.collectionPayer,
    row.account,
    row.batchCode,
    row.invoiceNo,
  ].some((value) => {
    const candidate = normalize(value);
    return candidate && candidate.includes(target);
  });
}

function cloudRowExactCustomerMatch(row: Row, customerQuery: string) {
  const target = normalize(customerQuery);
  return Boolean(target) && [row.customer, row.invoicePayer, row.collectionPayer]
    .some((value) => normalize(value) === target);
}

export async function answerBotCloudPeriodQuery(period: string, customerQuery: string, baseUrl: string) {
  const periodRows = await queryRows<Row>(
    `SELECT id,period,batchCode,account,customer,customerId,invoicePayer,collectionPayer,
            invoiceNo,collectionInvoice,invoiceTotalAmount,invoiceCurrency,invoiceNetAmount,
            collected,collectionTotalAmount,collectionCurrency,
            customerReceivable,customerReceivableTotalAmount,receivableDate
       FROM merge_cloud_rows
      WHERE period=:period
      ORDER BY customer,batchCode,id`,
    { period },
  );
  if (!periodRows.length) return `本地没有华为云 ${text(period).slice(0, 4)}-${text(period).slice(4, 6)} 的对账记录。`;
  const rawMatches = customerQuery
    ? periodRows.filter((row) => cloudRowMatches(row, customerQuery))
    : periodRows;
  if (!rawMatches.length) {
    return `没有找到华为云 ${period} / ${customerQuery} 的对账记录。请确认账期和客户名称。`;
  }
  const exactMatches = customerQuery ? rawMatches.filter((row) => cloudRowExactCustomerMatch(row, customerQuery)) : [];
  const matches = exactMatches.length ? exactMatches : rawMatches;
  const customerGroups = new Map<string, Row[]>();
  for (const row of matches) {
    const key = normalize(row.customer) || normalize(row.invoicePayer) || normalize(row.collectionPayer) || text(row.id);
    customerGroups.set(key, [...(customerGroups.get(key) ?? []), row]);
  }
  if (customerQuery && customerGroups.size > 1) {
    const lines = [...customerGroups.values()].slice(0, 5).map((rows, index) => {
      const first = rows[0];
      return `${index + 1}. ${text(first.customer) || text(first.invoicePayer) || text(first.collectionPayer)}（${rows.length} 条）`;
    });
    return `客户「${customerQuery}」在 ${period} 命中多个对象：\n${lines.join("\n")}\n请补充更完整的客户名称后重新查询。`;
  }

  const invoiced = matches.filter((row) => text(row.collectionInvoice) === "issued" || Boolean(text(row.invoiceNo)));
  const collected = matches.filter((row) => Number(row.collected) === 1);
  const receivableUsd = matches.reduce((sum, row) => {
    const value = row.customerReceivableTotalAmount ?? row.customerReceivable ?? 0;
    const numeric = Number(value);
    return sum + (Number.isFinite(numeric) ? numeric : 0);
  }, 0);
  const selectedLabel = customerQuery
    ? [...customerGroups.values()].map((rows) => text(rows[0].customer) || text(rows[0].invoicePayer) || text(rows[0].collectionPayer)).filter(Boolean).join("、")
    : "全部客户";
  const groupLines = [...customerGroups.values()].slice(0, 6).map((rows) => {
    const first = rows[0];
    const name = text(first.customer) || text(first.invoicePayer) || text(first.collectionPayer) || "未命名客户";
    const issuedCount = rows.filter((row) => text(row.collectionInvoice) === "issued" || Boolean(text(row.invoiceNo))).length;
    const paidCount = rows.filter((row) => Number(row.collected) === 1).length;
    const groupReceivable = rows.reduce((sum, row) => {
      const numeric = Number(row.customerReceivableTotalAmount ?? row.customerReceivable ?? 0);
      return sum + (Number.isFinite(numeric) ? numeric : 0);
    }, 0);
    return `- ${name}：${rows.length} 条，已开票 ${issuedCount}，已收款 ${paidCount}，应收合计 USD ${amount(groupReceivable)}`;
  });
  return [
    "华为云账期查询结果",
    `账期：${text(period).slice(0, 4)}-${text(period).slice(4, 6)}`,
    `范围：${selectedLabel}`,
    `记录：${matches.length} 条，已开票 ${invoiced.length} 条，已收款 ${collected.length} 条`,
    `客户应收合计（USD）：${amount(receivableUsd)}`,
    groupLines.length ? "客户汇总：" : "",
    ...groupLines,
    customerGroups.size > groupLines.length ? `其余 ${customerGroups.size - groupLines.length} 个客户请进入对账页面查看。` : "",
    `查看详情：${link(baseUrl, `/cloud/reconciliation?period=${encodeURIComponent(period)}${customerQuery ? `&keyword=${encodeURIComponent(customerQuery)}` : ""}`)}`,
  ].filter(Boolean).join("\n");
}

export async function answerBotCustomerQuery(query: string, baseUrl: string) {
  const target = normalize(query);
  if (target.length < 2) return "客户名称太短，请至少提供两个有效字符后重新查询。";
  const customers = await queryRows<Row>(
    `SELECT customerId,customerCode,name,nameCn,nameEn,shortName,status,cooperationStatus,country
       FROM merge_common_customers
      WHERE status='active'
      ORDER BY customerCode,customerId`,
  );
  const fields = (row: Row) => [row.name, row.nameCn, row.nameEn, row.shortName, row.customerCode];
  const exact = customers.filter((row) => fields(row).some((value) => normalize(value) === target));
  const matches = exact.length
    ? exact
    : customers.filter((row) => fields(row).some((value) => normalize(value).includes(target)));
  if (!matches.length) return `没有找到名称包含「${query}」的启用客户。`;
  if (matches.length > 1) {
    const lines = matches.slice(0, 5).map((row, index) => (
      `${index + 1}. ${text(row.shortName) || text(row.nameCn) || text(row.name)}${text(row.customerCode) ? `（${text(row.customerCode)}）` : ""}`
    ));
    return `匹配到多个客户：\n${lines.join("\n")}\n请发送更完整的客户名称或客户编码重新查询。`;
  }
  const customer = matches[0];
  const customerId = text(customer.customerId);
  const [projectRows, invoiceRows, cloudRows] = await Promise.all([
    queryRows<Row>(
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN status<>'closed' THEN 1 ELSE 0 END) AS activeCount,
              COALESCE(SUM(quotedSalesRevenueUsd),0) AS quotedRevenueUsd,
              COALESCE(SUM(receivedRevenueUsd),0) AS receivedRevenueUsd,
              COALESCE(SUM(grossProfitUsd),0) AS grossProfitUsd
         FROM merge_po_settlement_projects
        WHERE customerId=:customerId OR customerId=:customerCode`,
      { customerId, customerCode: text(customer.customerCode) },
    ),
    queryRows<Row>(
      `SELECT currency,status,COUNT(*) AS count,COALESCE(SUM(amountIncludingTax),0) AS total
         FROM merge_common_invoices
        WHERE customerId=:customerId
        GROUP BY currency,status
        ORDER BY currency,status`,
      { customerId },
    ),
    queryRows<Row>(
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN collected=1 THEN 1 ELSE 0 END) AS collectedCount,
              COALESCE(SUM(COALESCE(customerReceivableTotalAmount,customerReceivable,0)),0) AS receivableUsd
         FROM merge_cloud_rows
        WHERE customerId=:customerId`,
      { customerId },
    ),
  ]);
  const project = projectRows[0] ?? {};
  const cloud = cloudRows[0] ?? {};
  const invoiceSummary = invoiceRows.length
    ? invoiceRows.map((row) => `${text(row.status)} ${text(row.currency)} ${amount(row.total)}（${Number(row.count ?? 0)} 张）`).join("；")
    : "暂无本地发票";
  const displayName = text(customer.shortName) || text(customer.nameCn) || text(customer.name) || text(customer.nameEn);
  return [
    "客户查询结果",
    `客户：${displayName}${text(customer.customerCode) ? `（${text(customer.customerCode)}）` : ""}`,
    `合作状态：${CUSTOMER_COOPERATION_LABELS[text(customer.cooperationStatus)] ?? (text(customer.cooperationStatus) || "未填写")}`,
    `集采项目：共 ${Number(project.total ?? 0)} 个，进行中 ${Number(project.activeCount ?? 0)} 个`,
    `集采报价收入（USD）：${amount(project.quotedRevenueUsd)}，已回款（未税 USD）：${amount(project.receivedRevenueUsd)}，毛利（USD）：${amount(project.grossProfitUsd)}`,
    `本地发票：${invoiceSummary}`,
    `华为云对账：${Number(cloud.total ?? 0)} 条，已收款 ${Number(cloud.collectedCount ?? 0)} 条，应收合计（USD）：${amount(cloud.receivableUsd)}`,
    `查看客户：${link(baseUrl, `/customers/${encodeURIComponent(customerId)}`)}`,
  ].join("\n");
}
