import { COST_PAYMENT_PROJECT_LABEL_SQL } from "./cost-payment-project";
import { normalizeBankSerialNo } from "./bank-serial-no";
import { createHash, randomUUID } from "node:crypto";
import * as XLSX from "xlsx";
import { executeRaw, queryRows, queryRowsRaw, withTransaction, queryRowsInTransaction, executeInTransaction, type Row } from "./db";
import { assertCloudRowEditable, isCloudFinancialField, isCloudRowConfirmed } from "./cloud-row-edit-policy";
import { calculateCloudTaxGroup, confirmedCloudInvoiceAmounts, confirmedCloudCollectionAmounts, CLOUD_TAX_GROUPS, type CloudTaxGroup } from "./cloud-tax";
import {
  buildCloudImportFieldMap,
  normalizeCloudImportHeader,
  normalizeCloudInvoiceStatus,
  resolveCloudImportField,
} from "./cloud-import-headers";
import { computeCloudSettlementGrossProfit } from "./cloud-gross-profit";
import { appendCloudPeriodConditions } from "./cloud-period-filter";
import { statementInvoiceEntries } from "./statement-invoice-ledger";
import { attachEffectiveBusinessOwners } from "./business-owner-service";
import { CLOUD_INVOICE_EDIT_FIELDS } from "./cloud-row-edit-policy";
import { formatDisplayValue } from "./display-format";
import type { OperationActor } from "./operation-actor";
import { appendTableInFilter, formatTableDateExpression, getTableSort, listSqlFilterOptions } from "./table-query";

const CLOUD_ROW_COLUMNS = [
  "period", "batchCode", "customer", "account", "owner", "cloudReconciler", "collectionEntity", "catalogAmount", "partnerAmount",
  "voucherCustomerAmount", "voucherSupplierAmount", "supplierPayablePayer", "supplierPayablePayee", "supplierPayableNetAmount",
  "supplierTaxRate", "supplierTaxAmount", "supplierPayableTotalAmount", "supplierPayable", "customerReceivablePayer", "customerReceivablePayee",
  "customerReceivableNetAmount", "customerTaxRate", "customerReceivableTaxAmount", "customerReceivableTotalAmount", "customerReceivable",
  "theoreticalGrossProfit", "settlementGrossProfit", "grossProfit", "calculationLogic", "customerDiscount", "remark", "collectionInvoice",
  "collected", "paymentDate", "collectionPayer", "collectionPayee", "collectionCurrency", "collectionExchangeRate",
  "collectionPayerCustomerId", "collectionPayeeUndertakingUnitId",
  "collectionNetAmount", "collectionTaxRate", "collectionTaxAmount", "collectionTotalAmount", "collectionDate", "bankSerialNo", "invoiceNo", "invoiceCurrency",
  "invoicePayer", "invoicePayee", "invoicePayerCustomerId", "invoicePayeeUndertakingUnitId",
  "invoiceNetAmount", "invoiceTaxRate", "invoiceTaxAmount", "invoiceTotalAmount", "invoiceExchangeRate", "invoiceDate", "receivableDate",
] as const;

/**
 * 对账行表（查询里不加别名）按账号找服务映射的表达式。
 *
 * `CLOUD_ACCOUNT_MAPPING_ID_SQL` 是别名 `r` 的版本，只能在给行表起别名 `r` 的查询里用；
 * 筛选/搜索场景下 FROM 直接是 `merge_cloud_rows`，需要这一份。
 */
const CLOUD_ROW_ACCOUNT_MAPPING_ID_SQL = `(SELECT a.mappingId FROM merge_cloud_mapping_accounts a
  WHERE FIND_IN_SET(
    LOWER(REPLACE(REPLACE(TRIM(COALESCE(merge_cloud_rows.account, '')), ' ', ''), '\\t', '')),
    LOWER(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(TRIM(COALESCE(a.account, '')), ' ', ''), '\\t', ''), '，', ','), ';', ','), '；', ','), '\\r', ','), '\\n', ','))
  ) > 0
  ORDER BY a.updatedAt DESC LIMIT 1)`;

const CLOUD_ROW_MAPPING_ID_SQL = `COALESCE(NULLIF(merge_cloud_rows.mappingId, ''), ${CLOUD_ROW_ACCOUNT_MAPPING_ID_SQL})`;
const CLOUD_EFFECTIVE_OWNER_NAME_SQL = `COALESCE(
  (SELECT COALESCE(NULLIF(employee.name, ''), assignment.ownerNameSnapshot, assignment.ownerOpenId)
     FROM merge_common_business_owner_assignments assignment
     LEFT JOIN merge_common_feishu_employees employee ON employee.openId=assignment.ownerOpenId
    WHERE assignment.entityType='cloud_row' AND assignment.entityId=merge_cloud_rows.id
    ORDER BY assignment.isPrimary DESC,assignment.createdAt,assignment.ownerOpenId
    LIMIT 1),
  (SELECT COALESCE(NULLIF(employee.name, ''), assignment.ownerNameSnapshot, assignment.ownerOpenId)
     FROM merge_common_business_owner_assignments assignment
     LEFT JOIN merge_common_feishu_employees employee ON employee.openId=assignment.ownerOpenId
    WHERE assignment.entityType='cloud_mapping' AND assignment.entityId=${CLOUD_ROW_MAPPING_ID_SQL}
    ORDER BY assignment.isPrimary DESC,assignment.createdAt,assignment.ownerOpenId
    LIMIT 1),
  (SELECT COALESCE(NULLIF(employee.name, ''), ownerDefault.ownerNameSnapshot, ownerDefault.ownerOpenId)
     FROM merge_common_business_owner_defaults ownerDefault
     LEFT JOIN merge_common_feishu_employees employee ON employee.openId=ownerDefault.ownerOpenId
    WHERE ownerDefault.moduleKey='cloud' AND ownerDefault.enabled=1
      AND ((ownerDefault.scopeType='account' AND ownerDefault.scopeId=${CLOUD_ROW_MAPPING_ID_SQL})
        OR (ownerDefault.scopeType='customer' AND ownerDefault.scopeId=merge_cloud_rows.customerId)
        OR (ownerDefault.scopeType='module' AND ownerDefault.scopeId='*'))
    ORDER BY CASE ownerDefault.scopeType WHEN 'account' THEN 0 WHEN 'customer' THEN 1 WHEN 'country' THEN 2 ELSE 3 END,
             ownerDefault.updatedAt DESC,ownerDefault.id
    LIMIT 1),
  '待分配'
)`;
const CLOUD_EFFECTIVE_OWNER_OPEN_ID_SQL = `COALESCE(
  (SELECT assignment.ownerOpenId
     FROM merge_common_business_owner_assignments assignment
    WHERE assignment.entityType='cloud_row' AND assignment.entityId=merge_cloud_rows.id
    ORDER BY assignment.isPrimary DESC,assignment.createdAt,assignment.ownerOpenId
    LIMIT 1),
  (SELECT assignment.ownerOpenId
     FROM merge_common_business_owner_assignments assignment
    WHERE assignment.entityType='cloud_mapping' AND assignment.entityId=${CLOUD_ROW_MAPPING_ID_SQL}
    ORDER BY assignment.isPrimary DESC,assignment.createdAt,assignment.ownerOpenId
    LIMIT 1),
  (SELECT ownerDefault.ownerOpenId
     FROM merge_common_business_owner_defaults ownerDefault
    WHERE ownerDefault.moduleKey='cloud' AND ownerDefault.enabled=1
      AND ((ownerDefault.scopeType='account' AND ownerDefault.scopeId=${CLOUD_ROW_MAPPING_ID_SQL})
        OR (ownerDefault.scopeType='customer' AND ownerDefault.scopeId=merge_cloud_rows.customerId)
        OR (ownerDefault.scopeType='module' AND ownerDefault.scopeId='*'))
    ORDER BY CASE ownerDefault.scopeType WHEN 'account' THEN 0 WHEN 'customer' THEN 1 WHEN 'country' THEN 2 ELSE 3 END,
             ownerDefault.updatedAt DESC,ownerDefault.id
    LIMIT 1),
  ''
)`;

/** 客户实收折合 USD；非 USD 且没有汇率时返回 NULL，不能按原币当 USD。 */
const CLOUD_COLLECTION_USD_SQL = `(CASE
  WHEN COALESCE(NULLIF(collectionCurrency, ''), 'USD') = 'USD' THEN COALESCE(collectionTotalAmount, 0)
  WHEN collectionExchangeRate > 0 THEN COALESCE(collectionTotalAmount, 0) / collectionExchangeRate
  ELSE NULL END)`;

/** 已收清：显式勾了已收款，或折合 USD 已覆盖客户应收。 */
export const CLOUD_COLLECTION_PAID_SQL = `(collected = 1 OR (
  ${CLOUD_COLLECTION_USD_SQL} IS NOT NULL
  AND COALESCE(customerReceivableTotalAmount, customerReceivable, 0) > 0
  AND ${CLOUD_COLLECTION_USD_SQL} >= COALESCE(customerReceivableTotalAmount, customerReceivable, 0) - 0.01
))`;

/**
 * 对账行"客户名称 / 供应商名称"的展示口径（按 ID / 服务映射回查档案当前名称）。
 *
 * 列表展示用的是这套口径，但关键词搜索与三横杠筛选原来直接比 `customer`、`supplierName`
 * 这些**保存当时的文本**：客户档案改名后，列表显示新简称、搜索却只能搜到旧简称
 * （例如改成 Hengshan 之后搜 Hengshan 出不来、搜 OTOMORIA 才出来）。这里统一成同一口径。
 */
const CLOUD_ROW_CUSTOMER_NAME_SQL = `COALESCE(
  (SELECT COALESCE(NULLIF(c.shortName, ''), NULLIF(c.nameCn, ''), NULLIF(c.name, ''), NULLIF(c.customerCode, ''))
     FROM merge_common_customers c
    WHERE c.customerId = merge_cloud_rows.customerId OR c.customerCode = merge_cloud_rows.customerId
    LIMIT 1),
  NULLIF(merge_cloud_rows.customer, ''),
  NULLIF(merge_cloud_rows.customerId, ''))`;

const CLOUD_ROW_SUPPLIER_NAME_SQL = `COALESCE(
  (SELECT COALESCE(NULLIF(s.shortName, ''), NULLIF(s.nameCn, ''), NULLIF(s.nameEn, ''), NULLIF(s.supplierCode, ''))
     FROM merge_common_suppliers s
    WHERE s.supplierId = merge_cloud_rows.supplierId OR s.supplierCode = merge_cloud_rows.supplierId
    LIMIT 1),
  (SELECT COALESCE(NULLIF(ms.shortName, ''), NULLIF(ms.nameCn, ''), NULLIF(ms.nameEn, ''), NULLIF(ms.supplierCode, ''))
     FROM merge_cloud_mappings m
     JOIN merge_common_suppliers ms ON ms.supplierId = m.supplierId OR ms.supplierCode = m.supplierId
    WHERE m.id = COALESCE(NULLIF(merge_cloud_rows.mappingId, ''), ${CLOUD_ROW_ACCOUNT_MAPPING_ID_SQL})
    LIMIT 1),
  NULLIF(merge_cloud_rows.supplierName, ''))`;

const CLOUD_ROW_FILTER_EXPRESSIONS: Record<string, string> = {
  period: "period",
  batchCode: "batchCode",
  customer: CLOUD_ROW_CUSTOMER_NAME_SQL,
  account: "account",
  owner: "owner",
  businessOwnerName: CLOUD_EFFECTIVE_OWNER_NAME_SQL,
  cloudReconciler: "cloudReconciler",
  collectionEntity: "collectionEntity",
  supplierName: CLOUD_ROW_SUPPLIER_NAME_SQL,
  catalogAmount: "catalogAmount",
  partnerAmount: "partnerAmount",
  voucherCustomerAmount: "voucherCustomerAmount",
  voucherSupplierAmount: "voucherSupplierAmount",
  supplierPayablePayer: "supplierPayablePayer",
  supplierPayablePayee: "supplierPayablePayee",
  supplierPayableNetAmount: "supplierPayableNetAmount",
  supplierTaxRate: "supplierTaxRate",
  supplierTaxAmount: "supplierTaxAmount",
  supplierPayableTotalAmount: "supplierPayableTotalAmount",
  customerReceivablePayer: "customerReceivablePayer",
  customerReceivablePayee: "customerReceivablePayee",
  customerReceivableNetAmount: "customerReceivableNetAmount",
  customerTaxRate: "customerTaxRate",
  customerReceivableTaxAmount: "customerReceivableTaxAmount",
  customerReceivableTotalAmount: "customerReceivableTotalAmount",
  theoreticalGrossProfit: "theoreticalGrossProfit",
  settlementGrossProfit: "settlementGrossProfit",
  calculationLogic: "calculationLogic",
  customerDiscount: "customerDiscount",
  remark: "remark",
  collectionPayer: "collectionPayer",
  collectionPayee: "collectionPayee",
  collectionCurrency: "collectionCurrency",
  collectionNetAmount: "collectionNetAmount",
  collectionTaxRate: "collectionTaxRate",
  collectionTaxAmount: "collectionTaxAmount",
  collectionTotalAmount: "collectionTotalAmount",
  collectionDate: formatTableDateExpression("collectionDate"),
  bankSerialNo: "bankSerialNo",
  receivableDate: formatTableDateExpression("receivableDate"),
  status: "CASE WHEN confirmed = 1 THEN '已确认' ELSE '未确认' END",
  collectionInvoice: "CASE WHEN collectionInvoice = 'issued' THEN '已开票' ELSE '未开票' END",
  collected: "CASE WHEN collected = 1 THEN '已收款' ELSE '未收款' END",
  confirmed: "CASE WHEN confirmed = 1 THEN '是' ELSE '否' END",
  invoiceNo: "invoiceNo",
  invoiceCurrency: "invoiceCurrency",
  invoicePayer: "invoicePayer",
  invoicePayee: "invoicePayee",
  invoiceNetAmount: "invoiceNetAmount",
  invoiceTaxRate: "invoiceTaxRate",
  invoiceTaxAmount: "invoiceTaxAmount",
  invoiceTotalAmount: "invoiceTotalAmount",
  invoiceExchangeRate: "invoiceExchangeRate",
  invoiceDate: formatTableDateExpression("invoiceDate"),
  createdAt: "createdAt",
  updatedAt: "updatedAt",
  confirmedAt: formatTableDateExpression("confirmedAt"),
};

/**
 * 服务映射里的供应商 / 承接单位 / 客户都只存了"当时"的名称文本，档案改名后不会跟着变。
 * 列表与筛选统一按 ID 回查档案取当前值，只有档案被删除时才退回表里的旧文本。
 */
const CLOUD_MAPPING_FROM = `(SELECT m.*, GROUP_CONCAT(a.account ORDER BY a.account SEPARATOR ', ') AS accounts,
  MAX(COALESCE(NULLIF(c.shortName, ''), NULLIF(c.nameCn, ''), NULLIF(c.name, ''), NULLIF(c.customerCode, ''), NULLIF(m.customerName, ''), NULLIF(m.customerId, ''))) AS customerDisplayName,
  MAX(COALESCE(NULLIF(su.shortName, ''), NULLIF(su.nameCn, ''), NULLIF(su.supplierCode, ''), NULLIF(m.supplierName, ''), NULLIF(m.supplierId, ''))) AS supplierDisplayName,
  MAX(COALESCE(NULLIF(uu.shortName, ''), NULLIF(uu.entityName, ''), NULLIF(uu.name, ''), NULLIF(uu.undertakingUnitCode, ''), NULLIF(m.undertakingUnitName, ''), NULLIF(m.undertakingUnitId, ''))) AS undertakingUnitDisplayName
  FROM merge_cloud_mappings m
  LEFT JOIN merge_cloud_mapping_accounts a ON a.mappingId = m.id
  LEFT JOIN merge_common_customers c ON c.customerId = m.customerId OR c.customerCode = m.customerId
  LEFT JOIN merge_common_suppliers su ON su.supplierId = m.supplierId OR su.supplierCode = m.supplierId
  LEFT JOIN merge_common_undertaking_units uu ON uu.undertakingUnitId = m.undertakingUnitId OR uu.undertakingUnitCode = m.undertakingUnitId OR uu.entityCode = m.undertakingUnitId
  GROUP BY m.id) AS cloudMappingRows`;

const CLOUD_MAPPING_FILTER_EXPRESSIONS: Record<string, string> = {
  supplierName: "supplierDisplayName",
  undertakingUnitName: "undertakingUnitDisplayName",
  customerName: "customerDisplayName",
  accounts: "accounts",
  reconciler: "reconciler",
  calculationLogic: "calculationLogic",
  userDiscount: "userDiscount",
};

const CLOUD_PAYMENT_FILTER_EXPRESSIONS: Record<string, string> = {
  period: "period",
  supplierName: "supplierName",
  accountCount: "accountCount",
  supplierPayableCurrency: "supplierPayableCurrency",
  supplierPayableNetAmount: "supplierPayableNetAmount",
  supplierTaxRate: "supplierTaxRate",
  supplierTaxAmount: "supplierTaxAmount",
  supplierPayableTotalAmount: "supplierPayableTotalAmount",
  payerUnitName: "payerUnitName",
  currency: "currency",
  paymentExchangeRate: "paymentExchangeRate",
  paymentNetAmount: "paymentNetAmount",
  paymentTaxRate: "paymentTaxRate",
  paymentTaxAmount: "paymentTaxAmount",
  paymentTotalAmount: "paymentTotalAmount",
  paymentApprovalStatus: "paymentApprovalStatus",
  receivableDate: formatTableDateExpression("receivableDate"),
  invoiceNo: "invoiceNo",
  invoiceCurrency: "invoiceCurrency",
  invoiceExchangeRate: "invoiceExchangeRate",
  invoiceNetAmount: "invoiceNetAmount",
  invoiceTaxRate: "invoiceTaxRate",
  invoiceTaxAmount: "invoiceTaxAmount",
  invoiceTotalAmount: "invoiceTotalAmount",
  invoiceStatus: "invoiceStatus",
  paid: "CASE WHEN paid = 1 THEN '是' ELSE '否' END",
  paymentDate: formatTableDateExpression("paymentDate"),
  invoiceDate: formatTableDateExpression("invoiceDate"),
  createdAt: "createdAt",
  updatedAt: "updatedAt",
};

// Cloud periods have historically been stored as both `YYYY-MM` and `YYYYMM`.
// Keep the old rows readable while making all comparisons and grouping use one
// canonical value at runtime. Writes are normalized as well, so new records do
// not introduce another format.
const CLOUD_PERIOD_SQL = (expression: string) => `REPLACE(REPLACE(TRIM(COALESCE(${expression}, '')), '-', ''), '/', '')`;

function normalizeCloudPeriod(value: unknown) {
  const raw = text(value).replace(/[\/\-]/g, "");
  return /^\d{6}$/.test(raw) ? raw : text(value);
}

function currentCloudPeriod() {
  return new Date().toISOString().slice(0, 7).replace("-", "");
}

function normalizeCloudAccount(value: unknown) {
  return text(value).replace(/\s+/g, "").toLowerCase();
}

function cloudRowFilterExpression(field: string) {
  return field === "period" ? CLOUD_PERIOD_SQL("period") : CLOUD_ROW_FILTER_EXPRESSIONS[field] ?? field;
}

const CLOUD_SUPPLIER_PAYMENT_FROM = `(SELECT
    CONCAT(r.period, '::', COALESCE(NULLIF(r.supplierId, ''), CONCAT('name:', COALESCE(r.supplierName, '未匹配供应商')))) AS groupKey,
    CONCAT('supplier-payment:', r.period, ':', COALESCE(NULLIF(r.supplierId, ''), CONCAT('name:', COALESCE(r.supplierName, '未匹配供应商')))) AS id,
    MAX(p.id) AS paymentRecordId,
    ${CLOUD_PERIOD_SQL("r.period")} AS period,
    COALESCE(MAX(NULLIF(p.supplierId, '')), MAX(NULLIF(r.supplierId, ''))) AS supplierId,
    COALESCE(MAX(NULLIF(p.supplierName, '')), MAX(NULLIF(r.supplierName, '')), '未匹配供应商') AS supplierName,
    COUNT(*) AS accountCount,
    COALESCE(SUM(COALESCE(r.supplierPayableNetAmount, r.supplierPayable, 0)), 0) AS supplierPayableNetAmount,
    'USD' AS supplierPayableCurrency,
    MAX(COALESCE(r.supplierTaxRate, 0.16)) AS supplierTaxRate,
    COALESCE(SUM(COALESCE(r.supplierTaxAmount, COALESCE(r.supplierPayableNetAmount, r.supplierPayable, 0) * COALESCE(r.supplierTaxRate, 0.16))), 0) AS supplierTaxAmount,
    COALESCE(SUM(COALESCE(r.supplierPayableTotalAmount, COALESCE(r.supplierPayableNetAmount, r.supplierPayable, 0) + COALESCE(r.supplierTaxAmount, COALESCE(r.supplierPayableNetAmount, r.supplierPayable, 0) * COALESCE(r.supplierTaxRate, 0.16)))), 0) AS supplierPayableTotalAmount,
    MAX(p.payerUnitId) AS payerUnitId,
    MAX(p.payerUnitName) AS payerUnitName,
    MAX(p.currency) AS currency,
    MAX(p.paymentExchangeRate) AS paymentExchangeRate,
    MAX(p.paymentNetAmount) AS paymentNetAmount,
    MAX(p.paymentTaxRate) AS paymentTaxRate,
    MAX(p.paymentTaxAmount) AS paymentTaxAmount,
    MAX(p.paymentTotalAmount) AS paymentTotalAmount,
    MAX(p.paymentDate) AS paymentDate,
    MAX(p.receivableDate) AS receivableDate,
    MAX(p.invoiceNo) AS invoiceNo,
    MAX(p.invoiceCurrency) AS invoiceCurrency,
    MAX(p.invoiceExchangeRate) AS invoiceExchangeRate,
    MAX(p.invoiceNetAmount) AS invoiceNetAmount,
    MAX(p.invoiceTaxRate) AS invoiceTaxRate,
    MAX(p.invoiceTaxAmount) AS invoiceTaxAmount,
    MAX(p.invoiceTotalAmount) AS invoiceTotalAmount,
    MAX(p.invoiceDate) AS invoiceDate,
    COALESCE(MAX(p.invoiceStatus), 'not_issued') AS invoiceStatus,
    COALESCE(MAX(p.paid), 0) AS paid,
    MIN(r.createdAt) AS createdAt,
    GREATEST(MAX(r.updatedAt), COALESCE(MAX(p.updatedAt), MAX(r.updatedAt))) AS updatedAt,
    GROUP_CONCAT(DISTINCT CONCAT(COALESCE(r.customer, ''), ' ', COALESCE(r.account, '')) SEPARATOR ' ') AS searchText
  FROM merge_cloud_rows r
  LEFT JOIN merge_cloud_supplier_payments p ON ${CLOUD_PERIOD_SQL("p.period")} = ${CLOUD_PERIOD_SQL("r.period")}
    AND ((NULLIF(r.supplierId, '') IS NOT NULL AND p.supplierId = r.supplierId)
      OR (NULLIF(r.supplierId, '') IS NULL AND p.supplierId IS NULL AND p.supplierName = r.supplierName))
  GROUP BY ${CLOUD_PERIOD_SQL("r.period")}, COALESCE(NULLIF(r.supplierId, ''), CONCAT('name:', COALESCE(r.supplierName, '未匹配供应商')))) AS cloudSupplierPaymentRows`;

const CLOUD_SUPPLIER_KEY_SQL = `COALESCE(NULLIF(s.supplierId, ''), NULLIF(m.supplierId, ''), NULLIF(r.supplierId, ''), CONCAT('name:', COALESCE(NULLIF(m.supplierName, ''), NULLIF(r.supplierName, ''), '未匹配供应商')))`;
const CLOUD_SUPPLIER_NAME_SQL = `COALESCE(NULLIF(s.shortName, ''), NULLIF(s.nameCn, ''), NULLIF(m.supplierName, ''), NULLIF(r.supplierName, ''), '未匹配供应商')`;
const CLOUD_ACCOUNT_MAPPING_ID_SQL = `(SELECT a.mappingId FROM merge_cloud_mapping_accounts a
  WHERE FIND_IN_SET(
    LOWER(REPLACE(REPLACE(TRIM(COALESCE(r.account, '')), ' ', ''), '\\t', '')),
    LOWER(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(TRIM(COALESCE(a.account, '')), ' ', ''), '\\t', ''), '，', ','), ';', ','), '；', ','), '\\r', ','), '\\n', ','))
  ) > 0
  ORDER BY a.updatedAt DESC LIMIT 1)`;
const CLOUD_SUPPLIER_PAYMENT_GROUPS = `(SELECT
    ${CLOUD_SUPPLIER_KEY_SQL} AS groupKey,
    ${CLOUD_PERIOD_SQL("r.period")} AS period,
    MAX(CASE WHEN ${CLOUD_SUPPLIER_KEY_SQL} LIKE 'name:%' THEN NULL ELSE ${CLOUD_SUPPLIER_KEY_SQL} END) AS supplierId,
    ${CLOUD_SUPPLIER_NAME_SQL} AS supplierName,
    COUNT(DISTINCT r.account) AS accountCount,
    'USD' AS supplierPayableCurrency,
    COALESCE(SUM(COALESCE(r.supplierPayableNetAmount, r.supplierPayable, 0)), 0) AS supplierPayableNetAmount,
    MAX(COALESCE(r.supplierTaxRate, 0.16)) AS supplierTaxRate,
    COALESCE(SUM(COALESCE(r.supplierTaxAmount, COALESCE(r.supplierPayableNetAmount, r.supplierPayable, 0) * COALESCE(r.supplierTaxRate, 0.16))), 0) AS supplierTaxAmount,
    COALESCE(SUM(COALESCE(r.supplierPayableTotalAmount, COALESCE(r.supplierPayableNetAmount, r.supplierPayable, 0) + COALESCE(r.supplierTaxAmount, COALESCE(r.supplierPayableNetAmount, r.supplierPayable, 0) * COALESCE(r.supplierTaxRate, 0.16)))), 0) AS supplierPayableTotalAmount,
    MIN(r.createdAt) AS createdAt,
    MAX(r.updatedAt) AS updatedAt,
    GROUP_CONCAT(DISTINCT CONCAT(
      COALESCE(NULLIF(c.shortName, ''), NULLIF(c.nameCn, ''), NULLIF(c.name, ''), r.customer, ''), ' ',
      COALESCE(NULLIF(c.name, ''), NULLIF(c.nameCn, ''), ''), ' ',
      COALESCE(r.account, '')) SEPARATOR ' ') AS searchText
  FROM merge_cloud_rows r
  LEFT JOIN merge_cloud_mappings m ON m.id = COALESCE(${CLOUD_ACCOUNT_MAPPING_ID_SQL}, NULLIF(r.mappingId, ''))
  LEFT JOIN merge_common_suppliers s ON s.supplierId = COALESCE(NULLIF(m.supplierId, ''), NULLIF(r.supplierId, ''))
    OR s.supplierCode = COALESCE(NULLIF(m.supplierId, ''), NULLIF(r.supplierId, ''))
  LEFT JOIN merge_common_customers c ON c.customerId = r.customerId OR c.customerCode = r.customerId
  GROUP BY ${CLOUD_PERIOD_SQL("r.period")}, ${CLOUD_SUPPLIER_KEY_SQL}, ${CLOUD_SUPPLIER_NAME_SQL})`;
const CLOUD_SUPPLIER_PAYMENT_FROM_V2 = `(SELECT
    CONCAT(g.period, '::', g.groupKey) AS id,
    g.*,
    p.id AS paymentRecordId, p.payerUnitId, p.payerUnitName, p.currency, p.paymentExchangeRate,
    p.paymentNetAmount, p.paymentTaxRate, p.paymentTaxAmount, p.paymentTotalAmount, p.paymentDate, p.receivableDate,
    p.invoiceSupplierId, p.invoiceSupplierName, p.invoiceNo, p.invoiceCurrency, p.invoiceExchangeRate, p.invoiceNetAmount, p.invoiceTaxRate,
    p.invoiceTaxAmount, p.invoiceTotalAmount, p.invoiceDate, COALESCE(p.invoiceStatus, 'not_issued') AS invoiceStatus,
    COALESCE(p.paid, 0) AS paid,
    p.paymentApprovalId, paymentApproval.status AS paymentApprovalStatus,
    paymentApproval.serialNumber AS paymentApprovalNo,
              ${COST_PAYMENT_PROJECT_LABEL_SQL} AS paymentApprovalCostProject,
    paymentApproval.paymentConfirmedAt,
    p.updatedAt AS paymentUpdatedAt
  FROM ${CLOUD_SUPPLIER_PAYMENT_GROUPS} g
  LEFT JOIN merge_cloud_supplier_payments p ON ${CLOUD_PERIOD_SQL("p.period")} = g.period
    AND ((g.supplierId IS NOT NULL AND p.supplierId = g.supplierId)
      OR (g.supplierId IS NULL AND p.supplierId IS NULL AND p.supplierName = g.supplierName))
  LEFT JOIN merge_common_feishu_approvals paymentApproval ON paymentApproval.id = p.paymentApprovalId) AS cloudSupplierPaymentRows`;

export const CLOUD_IMPORT_HEADERS: Record<string, string> = {
  "期间": "period", "账期": "period", period: "period",
  "批次号": "batchCode", "批次": "batchCode", batch: "batchCode", batchcode: "batchCode",
  "客户": "customer", customer: "customer", "客户名称": "customer",
  "账号": "account", account: "account", "华为云账号": "account", "华为ID": "account", huaweid: "account",
  "所有者": "owner", owner: "owner", "归属人": "owner",
  "华为对账人": "cloudReconciler", cloudreconciler: "cloudReconciler",
  "收款主体": "collectionEntity", "收款实体": "collectionEntity", collectionentity: "collectionEntity",
  "目录价": "catalogAmount", catalogamount: "catalogAmount", "目录金额": "catalogAmount", "目录价（USD）": "catalogAmount",
  "伙伴金额": "partnerAmount", partneramount: "partnerAmount", "伙伴结算金额（USD）": "partnerAmount",
  "代金券-客户（USD）": "voucherCustomerAmount", voucherCustomeramount: "voucherCustomerAmount", vouchercustomeramount: "voucherCustomerAmount",
  "代金券-供应商（USD）": "voucherSupplierAmount", voucherSupplieramount: "voucherSupplierAmount", vouchersupplieramount: "voucherSupplierAmount",
  "承接单位→供应商": "supplierPayablePayer", "供应商应付单位": "supplierPayablePayee",
  "供应商应付": "supplierPayableNetAmount", supplierpayable: "supplierPayableNetAmount", "供应商应付（不含税）": "supplierPayableNetAmount",
  "供应商税率": "supplierTaxRate", suppliertaxrate: "supplierTaxRate",
  "供应商税金": "supplierTaxAmount", suppliertaxamount: "supplierTaxAmount",
  "供应商应付（含税）": "supplierPayableTotalAmount", supplierpayabletotalamount: "supplierPayableTotalAmount",
  "客户→承接单位": "customerReceivablePayee", "客户应收单位": "customerReceivablePayer",
  "客户应收": "customerReceivableNetAmount", customerreceivable: "customerReceivableNetAmount", "客户应收（不含税）": "customerReceivableNetAmount",
  "客户税率": "customerTaxRate", customertaxrate: "customerTaxRate",
  "客户承担税率": "customerTaxRate",
  "客户税金": "customerReceivableTaxAmount", customerreceivabletaxamount: "customerReceivableTaxAmount",
  "客户应收（含税）": "customerReceivableTotalAmount", customerreceivabletotalamount: "customerReceivableTotalAmount",
  "万众理论毛利（USD）": "theoreticalGrossProfit", theoreticalgrossprofit: "theoreticalGrossProfit",
  "万众结算毛利（USD）": "settlementGrossProfit", settlementgrossprofit: "settlementGrossProfit",
  "毛利": "settlementGrossProfit", grossprofit: "settlementGrossProfit",
  "计算逻辑": "calculationLogic", calculationlogic: "calculationLogic",
  "客户折扣": "customerDiscount", customerdiscount: "customerDiscount",
  "客户实收-付款单位": "collectionPayer", "客户实收-收款单位": "collectionPayee",
  "客户实收币种": "collectionCurrency", "客户实收未税金额": "collectionNetAmount", "客户实收税率": "collectionTaxRate",
  "客户实收汇率": "collectionExchangeRate",
  "客户实收税金": "collectionTaxAmount", "客户实收含税金额": "collectionTotalAmount", "客户实收日期": "collectionDate", "银行流水号": "bankSerialNo", "应收日期": "receivableDate", "客户实收应收日期": "receivableDate",
  "客户开票号": "invoiceNo", "客户开票币种": "invoiceCurrency", "客户开票-付款单位": "invoicePayer", "客户开票-收款单位": "invoicePayee",
  // 系统自身导出的文件会带这三列；不映射的话回导时会被静默丢弃。
  "客户开票状态": "collectionInvoice", collectioninvoice: "collectionInvoice",
  "已收款": "collected", collected: "collected",
  // 对账模板（业务口径）用「伙伴 / 应还金额」的叫法，和历史模板的「供应商 / 应收应付」并存。
  "伙伴结算金额": "partnerAmount",
  "伙伴结算金额（不含税）": "partnerAmount",
  "代金券-万众": "voucherSupplierAmount",
  "代金券-供应商": "voucherSupplierAmount",
  "供应商应付金额": "supplierPayableNetAmount",
  "供应商应付金额（不含税）": "supplierPayableNetAmount",
  "伙伴应还金额": "supplierPayableTotalAmount",
  "伙伴应还金额（含税）": "supplierPayableTotalAmount",
  "伙伴税金": "supplierTaxAmount",
  "客户应还金额": "customerReceivableNetAmount",
  "客户应还金额（不含税）": "customerReceivableNetAmount",
  "客户应还金额（含税）": "customerReceivableTotalAmount",
  "理论毛利": "theoreticalGrossProfit",
  "结算毛利": "settlementGrossProfit",
  // 模板里的「特殊折扣」就是原来的「客户折扣」，只是内容从数字改成了文本说明。
  "特殊折扣": "customerDiscount",
  "客户开票未税金额": "invoiceNetAmount", "客户开票税率": "invoiceTaxRate", "客户开票税金": "invoiceTaxAmount",
  "客户开票含税金额": "invoiceTotalAmount", "客户开票汇率": "invoiceExchangeRate", "客户开票日期": "invoiceDate",
  "备注": "remark", remark: "remark",
};

/** 归一化后的表头 → 字段，见 cloud-import-headers.ts 的说明。 */
const CLOUD_IMPORT_FIELD_BY_HEADER = buildCloudImportFieldMap(CLOUD_IMPORT_HEADERS);

/** 归一化后的"已知但不导入"的表头：业务模板里有、系统刻意不要，不参与未识别列提示。 */
const CLOUD_IGNORED_IMPORT_HEADERS = new Set(["万众margin"]);

function text(value: unknown) {
  return value === null || value === undefined ? "" : String(value).trim();
}


function dateOnly(value: unknown) {
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, "0")}-${String(value.getDate()).padStart(2, "0")}`;
  }
  const raw = text(value);
  if (!raw) return null;
  if (raw.includes("T") || /\d{4}[-\/]\d{1,2}[-\/]\d{1,2}\s+\d/.test(raw)) {
    const parsed = new Date(raw);
    if (!Number.isNaN(parsed.getTime())) {
      return `${parsed.getFullYear()}-${String(parsed.getMonth() + 1).padStart(2, "0")}-${String(parsed.getDate()).padStart(2, "0")}`;
    }
  }
  const match = raw.match(/^(\d{4})[-\/](\d{1,2})[-\/](\d{1,2})/);
  if (!match) return raw.slice(0, 10);
  return `${match[1]}-${match[2].padStart(2, "0")}-${match[3].padStart(2, "0")}`;
}

const CLOUD_DATE_ONLY_FIELDS = new Set(["collectionDate", "receivableDate", "invoiceDate", "paymentDate"]);
const CLOUD_DATE_TIME_FIELDS = new Set(["createdAt", "updatedAt", "confirmedAt", "paymentUpdatedAt"]);

function normalizeCloudDateFields(row: Row) {
  const normalized = { ...row };
  for (const field of CLOUD_DATE_ONLY_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(normalized, field)) normalized[field] = dateOnly(normalized[field]);
  }
  // 与实体列表保持一致：日期时间统一到分，避免前端各写一套格式化。
  for (const field of CLOUD_DATE_TIME_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(normalized, field) && normalized[field]) {
      normalized[field] = formatDisplayValue(normalized[field] as never, "datetime");
    }
  }
  return normalized;
}

function number(value: unknown) {
  const parsed = Number(String(value ?? "").replace(/,/g, ""));
  return Number.isFinite(parsed) ? parsed : 0;
}

function nullableNumber(value: unknown) {
  const raw = text(value).replace(/,/g, "");
  if (!raw) return null;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : null;
}

function rate(value: unknown, fallback: number | null = null) {
  const raw = text(value).replace(/,/g, "");
  if (!raw) return fallback;
  const percent = raw.endsWith("%");
  const parsed = Number(percent ? raw.slice(0, -1) : raw);
  if (!Number.isFinite(parsed)) return fallback;
  if (percent) return parsed / 100;
  return parsed > 1 ? parsed / 100 : parsed;
}

function taxAmount(net: number | null, taxRate: number | null, value: unknown) {
  const entered = nullableNumber(value);
  return entered ?? (net !== null && taxRate !== null ? net * taxRate : null);
}

function totalAmount(net: number | null, tax: number | null, value: unknown) {
  const entered = nullableNumber(value);
  return entered ?? (net !== null && tax !== null ? net + tax : null);
}

function changedCloudTaxFields(existing: Row, merged: Row, fields: readonly string[], group: CloudTaxGroup) {
  const keys = CLOUD_TAX_GROUPS[group];
  return [keys.netKey, keys.rateKey, keys.taxKey, keys.totalKey].filter((key) => {
    if (!fields.includes(key)) return false;
    return key === keys.rateKey
      ? rate(existing[key]) !== rate(merged[key])
      : nullableNumber(existing[key]) !== nullableNumber(merged[key]);
  });
}

const CLOUD_NUMERIC_COLUMNS = new Set([
  "catalogAmount", "partnerAmount", "voucherCustomerAmount", "voucherSupplierAmount", "supplierPayableNetAmount", "supplierTaxAmount",
  "supplierPayableTotalAmount", "supplierPayable", "customerReceivableNetAmount", "customerReceivableTaxAmount", "customerReceivableTotalAmount",
  "customerReceivable", "theoreticalGrossProfit", "settlementGrossProfit", "grossProfit", "collectionExchangeRate",
  "collectionNetAmount", "collectionTaxAmount", "collectionTotalAmount", "invoiceNetAmount", "invoiceTaxAmount", "invoiceTotalAmount", "invoiceExchangeRate",
  "paymentExchangeRate", "paymentNetAmount", "paymentTaxAmount", "paymentTotalAmount",
]);

function pageParams(params: URLSearchParams) {
  const page = Math.max(1, Number(params.get("page") ?? 1) || 1);
  const pageSize = Math.min(100, Math.max(1, Number(params.get("pageSize") ?? 20) || 20));
  return { page, pageSize, offset: (page - 1) * pageSize };
}

type CloudQueryOptions = { currentOwnerOpenId?: string };

function appendCloudMineOwnerCondition(
  conditions: string[],
  values: Row,
  params: URLSearchParams,
  options?: CloudQueryOptions,
) {
  if (params.get("mine") !== "1") return;
  const ownerOpenId = text(options?.currentOwnerOpenId);
  if (!ownerOpenId) {
    conditions.push("1 = 0");
    return;
  }
  conditions.push(`${CLOUD_EFFECTIVE_OWNER_OPEN_ID_SQL} = :mineOwnerOpenId`);
  values.mineOwnerOpenId = ownerOpenId;
}

export function buildCloudRowWhere(params: URLSearchParams, options?: CloudQueryOptions) {
  const { conditions, values } = cloudBaseWhere(params);
  for (const field of Object.keys(CLOUD_ROW_FILTER_EXPRESSIONS)) {
    appendTableInFilter(conditions, values, cloudRowFilterExpression(field), field, params, "cloudFilter");
  }
  appendCloudMineOwnerCondition(conditions, values, params, options);
  return { where: conditions.length ? `WHERE ${conditions.join(" AND ")}` : "", values };
}

function cloudWhere(params: URLSearchParams, options?: CloudQueryOptions) {
  return buildCloudRowWhere(params, options);
}

export function cloudRowSortOrder(params: URLSearchParams) {
  return getTableSort(params, Object.fromEntries(
    Object.keys(CLOUD_ROW_FILTER_EXPRESSIONS).map((field) => [field, cloudRowFilterExpression(field)]),
  ));
}

function cloudBaseWhere(params: URLSearchParams) {
  const conditions: string[] = [];
  const values: Record<string, unknown> = {};
  const keyword = text(params.get("keyword"));
  if (keyword) {
    /**
     * 关键词除了匹配本行存的文本，还要按 ID / 服务映射匹配往来方档案的**当前名称**，
     * 否则档案改名后搜新简称搜不到（列表已经显示新简称）。
     */
    conditions.push(`(bankSerialNo LIKE :keyword OR customer LIKE :keyword OR account LIKE :keyword OR batchCode LIKE :keyword OR supplierName LIKE :keyword
      OR EXISTS (SELECT 1 FROM merge_common_customers c
        WHERE (c.customerId = merge_cloud_rows.customerId OR c.customerCode = merge_cloud_rows.customerId)
          AND (c.shortName LIKE :keyword OR c.nameCn LIKE :keyword OR c.name LIKE :keyword OR c.customerCode LIKE :keyword))
      OR EXISTS (SELECT 1 FROM merge_cloud_mappings m
        JOIN merge_common_suppliers s ON s.supplierId = m.supplierId OR s.supplierCode = m.supplierId
        WHERE m.id = COALESCE(NULLIF(merge_cloud_rows.mappingId, ''), ${CLOUD_ROW_ACCOUNT_MAPPING_ID_SQL})
          AND (s.shortName LIKE :keyword OR s.nameCn LIKE :keyword OR s.nameEn LIKE :keyword OR s.supplierCode LIKE :keyword))
      OR EXISTS (SELECT 1 FROM merge_cloud_mappings m
        JOIN merge_common_undertaking_units u ON u.undertakingUnitId = m.undertakingUnitId OR u.undertakingUnitCode = m.undertakingUnitId OR u.entityCode = m.undertakingUnitId
        WHERE m.id = COALESCE(NULLIF(merge_cloud_rows.mappingId, ''), ${CLOUD_ROW_ACCOUNT_MAPPING_ID_SQL})
          AND (u.shortName LIKE :keyword OR u.entityName LIKE :keyword OR u.name LIKE :keyword OR u.nameCn LIKE :keyword OR u.undertakingUnitCode LIKE :keyword))
      OR EXISTS (SELECT 1 FROM merge_common_business_owner_assignments assignment
        LEFT JOIN merge_common_feishu_employees employee ON employee.openId=assignment.ownerOpenId
        WHERE assignment.moduleKey='cloud'
          AND ((assignment.entityType='cloud_row' AND assignment.entityId=merge_cloud_rows.id)
            OR (assignment.entityType='cloud_mapping' AND assignment.entityId=COALESCE(NULLIF(merge_cloud_rows.mappingId, ''), ${CLOUD_ROW_ACCOUNT_MAPPING_ID_SQL})))
          AND (employee.name LIKE :keyword OR assignment.ownerNameSnapshot LIKE :keyword))
      OR ${CLOUD_EFFECTIVE_OWNER_NAME_SQL} LIKE :keyword)`);
    values.keyword = `%${keyword}%`;
  }
  appendCloudPeriodConditions(params, conditions, values);
  for (const key of ["confirmed", "collected", "collectionInvoice"] as const) {
    const value = text(params.get(key));
    if (value && value !== "all") {
      conditions.push(`${key} = :${key}`);
      values[key] = key === "confirmed" || key === "collected" ? (value === "true" || value === "1" ? 1 : 0) : value;
    }
  }
  if (text(params.get("collectionStatus")) === "open") {
    conditions.push(`NOT ${CLOUD_COLLECTION_PAID_SQL}`);
  }
  return { conditions, values };
}

type CloudAccountMapping = {
  mappingId: string;
  account: string;
  supplierId: string | null;
  supplierName: string;
  /** 映射表里保存的（改名前的）名称文本，用于识别"行里存的就是这份快照"。 */
  supplierNameRaw: string;
  undertakingUnitId: string | null;
  undertakingUnitName: string;
  undertakingUnitNameRaw: string;
  customerId: string | null;
  customerName: string;
  customerNameRaw: string;
  reconciler: string;
};

function splitCloudAccounts(value: unknown) {
  return text(value).split(/[,，;；\r\n]+/).map((account) => account.trim()).filter(Boolean);
}

async function findCloudAccountMappings(accounts: string[]) {
  const normalizedAccounts = new Set(accounts.map(normalizeCloudAccount).filter(Boolean));
  if (!normalizedAccounts.size) return new Map<string, CloudAccountMapping>();
  const rows = await queryRowsRaw<CloudAccountMapping>(
    `SELECT a.account, m.id AS mappingId,
       COALESCE(NULLIF(s.supplierId, ''), NULLIF(m.supplierId, '')) AS supplierId,
       COALESCE(NULLIF(s.shortName, ''), NULLIF(s.nameCn, ''), NULLIF(m.supplierName, ''), '未匹配供应商') AS supplierName,
       COALESCE(NULLIF(s.shortName, ''), NULLIF(s.nameCn, ''), NULLIF(m.supplierName, ''), '') AS supplierNameRaw,
       COALESCE(NULLIF(u.undertakingUnitId, ''), NULLIF(m.undertakingUnitId, '')) AS undertakingUnitId,
       COALESCE(NULLIF(u.shortName, ''), NULLIF(u.entityName, ''), NULLIF(u.nameCn, ''), NULLIF(u.name, ''), NULLIF(m.undertakingUnitName, ''), '未匹配承接单位') AS undertakingUnitName,
       COALESCE(NULLIF(m.undertakingUnitName, ''), '') AS undertakingUnitNameRaw,
       COALESCE(NULLIF(c.customerId, ''), NULLIF(m.customerId, '')) AS customerId,
       COALESCE(NULLIF(c.shortName, ''), NULLIF(c.nameCn, ''), NULLIF(c.name, ''), NULLIF(m.customerName, ''), '未匹配客户') AS customerName,
       COALESCE(NULLIF(m.customerName, ''), '') AS customerNameRaw,
       m.reconciler
     FROM merge_cloud_mapping_accounts a
     INNER JOIN merge_cloud_mappings m ON m.id = a.mappingId
      LEFT JOIN merge_common_suppliers s ON s.supplierId = m.supplierId OR s.supplierCode = m.supplierId
      LEFT JOIN merge_common_undertaking_units u ON u.undertakingUnitId = m.undertakingUnitId OR u.undertakingUnitCode = m.undertakingUnitId OR u.entityCode = m.undertakingUnitId
      LEFT JOIN merge_common_customers c ON c.customerId = m.customerId OR c.customerCode = m.customerId
     WHERE a.account IS NOT NULL AND TRIM(a.account) <> ''
     ORDER BY m.updatedAt DESC, a.account`,
  );
  const result = new Map<string, CloudAccountMapping>();
  for (const row of rows) {
    for (const account of splitCloudAccounts(row.account)) {
      const accountKey = normalizeCloudAccount(account);
      if (normalizedAccounts.has(accountKey) && !result.has(accountKey)) result.set(accountKey, { ...row, account });
    }
  }
  return result;
}

function getCloudAccountMapping(mappings: Map<string, CloudAccountMapping>, account: unknown) {
  return mappings.get(normalizeCloudAccount(account));
}

/**
 * 三张往来方档案的"按 ID / 编码取当前名称"口径。
 *
 * 华为云各表（服务映射、对账行、供应商付款）都同时存了 ID 和名称文本，
 * 名称文本只是保存当时的快照：档案改了简称以后，旧文本不会自己更新。
 * 凡是要展示名称的地方都先按 ID 回查这里，查不到才退回旧文本。
 */
const CLOUD_PARTY_MASTERS = {
  supplier: {
    table: "merge_common_suppliers",
    idColumn: "supplierId",
    codeColumn: "supplierCode",
    // 供应商档案没有 name 列，回退顺序是 简称 → 中文名 → 英文名 → 编码
    nameSql: "COALESCE(NULLIF(shortName, ''), NULLIF(nameCn, ''), NULLIF(nameEn, ''), supplierCode)",
  },
  undertakingUnit: {
    table: "merge_common_undertaking_units",
    idColumn: "undertakingUnitId",
    codeColumn: "undertakingUnitCode",
    nameSql: "COALESCE(NULLIF(shortName, ''), NULLIF(entityName, ''), NULLIF(name, ''), NULLIF(nameCn, ''), undertakingUnitCode)",
  },
  customer: {
    table: "merge_common_customers",
    idColumn: "customerId",
    codeColumn: "customerCode",
    nameSql: "COALESCE(NULLIF(shortName, ''), NULLIF(nameCn, ''), NULLIF(name, ''), customerCode)",
  },
} as const;

type CloudPartyKind = keyof typeof CLOUD_PARTY_MASTERS;

async function findCloudPartyMaster(kind: CloudPartyKind, reference: unknown) {
  const raw = text(reference);
  if (!raw) return null;
  const config = CLOUD_PARTY_MASTERS[kind];
  const rows = await queryRowsRaw<Row>(
    `SELECT ${config.idColumn} AS id, ${config.nameSql} AS name
       FROM ${config.table}
      WHERE ${config.idColumn} = :reference OR ${config.codeColumn} = :reference
      LIMIT 1`,
    { reference: raw },
  );
  const match = rows[0];
  return match ? { id: text(match.id), name: text(match.name) } : null;
}

/**
 * 把一批行里"按 ID 关联"的往来方名称统一刷成档案当前值。
 *
 * `pairs` 的每一项是 [名称字段, 关联 ID 字段, 档案类型]，
 * 只有在 ID 能查到档案时才覆盖，避免把手工填的历史文本冲掉。
 */
async function resolveCloudPartyNames(rows: Row[], pairs: Array<[string, string, CloudPartyKind]>) {
  if (!rows.length || !pairs.length) return rows;
  const kinds = Array.from(new Set(pairs.map(([, , kind]) => kind)));
  const masters = new Map<CloudPartyKind, Map<string, string>>();
  await Promise.all(kinds.map(async (kind) => {
    const config = CLOUD_PARTY_MASTERS[kind];
    const references = new Set<string>();
    for (const row of rows) {
      for (const [, idField, pairKind] of pairs) {
        if (pairKind !== kind) continue;
        const value = text(row[idField]);
        if (value) references.add(value);
      }
    }
    if (!references.size) return;
    const list = [...references];
    const placeholders = list.map((_, index) => `:reference${index}`).join(", ");
    const values = Object.fromEntries(list.map((value, index) => [`reference${index}`, value]));
    const found = await queryRowsRaw<Row>(
      `SELECT ${config.idColumn} AS id, ${config.codeColumn} AS code, ${config.nameSql} AS name
         FROM ${config.table}
        WHERE ${config.idColumn} IN (${placeholders}) OR ${config.codeColumn} IN (${placeholders})`,
      values,
    );
    const lookup = new Map<string, string>();
    for (const item of found) {
      const name = text(item.name);
      if (!name) continue;
      lookup.set(text(item.id), name);
      if (text(item.code)) lookup.set(text(item.code), name);
    }
    masters.set(kind, lookup);
  }));
  if (!masters.size) return rows;
  return rows.map((row) => {
    const next = { ...row };
    for (const [nameField, idField, kind] of pairs) {
      const resolved = masters.get(kind)?.get(text(row[idField]));
      if (resolved) next[nameField] = resolved;
    }
    return next;
  });
}

/**
 * 有些字段保存时就是"另一张表的当时名称"，之后档案改名不会回写，
 * 这里只在"存的就是那份快照"时才用当前名称替换，避免冲掉手工/导入填的其它往来方。
 */
export function preferLivePartyName(stored: unknown, rawName: unknown, liveName: unknown) {
  const current = text(stored);
  const live = text(liveName);
  if (!live) return stored;
  if (!current) return live;
  return current === text(rawName) ? live : stored;
}

function applyCloudAccountMapping(row: Row, mapping: CloudAccountMapping | undefined) {
  if (!mapping) return row;
  return {
    ...row,
    mappingId: mapping.mappingId,
    supplierId: mapping.supplierId,
    supplierName: mapping.supplierName,
    undertakingUnitId: mapping.undertakingUnitId,
    customerId: mapping.customerId,
    customer: mapping.customerName,
    cloudReconciler: mapping.reconciler || row.cloudReconciler || row.owner || null,
    supplierPayablePayer: mapping.undertakingUnitName,
    supplierPayablePayee: mapping.supplierName,
    // 客户应收 / 客户实收 / 客户开票的付款方默认就是"本行客户"，承接单位默认取服务映射；
    // 只把等于映射表旧名称的文本换成当前名称，手工填的其它往来方保持原样。
    customerReceivablePayer: preferLivePartyName(row.customerReceivablePayer, mapping.customerNameRaw, mapping.customerName),
    customerReceivablePayee: preferLivePartyName(row.customerReceivablePayee, mapping.undertakingUnitNameRaw, mapping.undertakingUnitName),
    collectionPayer: preferLivePartyName(row.collectionPayer, mapping.customerNameRaw, mapping.customerName),
    collectionPayee: preferLivePartyName(row.collectionPayee, mapping.undertakingUnitNameRaw, mapping.undertakingUnitName),
    invoicePayer: preferLivePartyName(row.invoicePayer, mapping.customerNameRaw, mapping.customerName),
    invoicePayee: preferLivePartyName(row.invoicePayee, mapping.undertakingUnitNameRaw, mapping.undertakingUnitName),
  };
}

async function applyCloudAccountMappings(rows: Row[]) {
  const mappings = await findCloudAccountMappings(rows.map((row) => text(row.account)));
  return rows.map((row) => applyCloudAccountMapping(row, getCloudAccountMapping(mappings, row.account)));
}

/** 对账行里"自己有 ID"的往来方字段 → 展示时按该 ID 取档案当前名称。 */
const CLOUD_ROW_PARTY_PAIRS: Array<[string, string, CloudPartyKind]> = [
  ["customer", "customerId", "customer"],
  ["supplierName", "supplierId", "supplier"],
  ["collectionPayer", "collectionPayerCustomerId", "customer"],
  ["collectionPayee", "collectionPayeeUndertakingUnitId", "undertakingUnit"],
  ["invoicePayer", "invoicePayerCustomerId", "customer"],
  ["invoicePayee", "invoicePayeeUndertakingUnitId", "undertakingUnit"],
];

/**
 * 客户应收 / 客户实收 / 客户开票的「付款方」没有独立 ID 时，它保存的就是本行客户的当时名称，
 * 所以这几列要跟着客户档案的当前简称走；有独立 ID 的（实收、开票）优先按自己的 ID 解析。
 */
const CLOUD_ROW_CUSTOMER_NAME_FIELDS = ["customerReceivablePayer", "collectionPayer", "invoicePayer"] as const;
const CLOUD_ROW_CUSTOMER_ID_FIELDS: Record<string, string> = {
  collectionPayer: "collectionPayerCustomerId",
  invoicePayer: "invoicePayerCustomerId",
};

/**
 * 只读场景（列表 / 导出 / 详情）统一的展示口径：
 * 先按账号套服务映射，再按 ID 把往来方名称刷成档案当前值。
 */
export async function resolveCloudRowsDisplayNames(rows: Row[]) {
  // 先记下"保存时的客户文本"：付款方字段是它的快照，用它判断这一格是不是只是旧客户名
  const storedCustomers = rows.map((row) => text(row.customer));
  const mapped = await applyCloudAccountMappings(rows);
  const resolved = await resolveCloudPartyNames(mapped, CLOUD_ROW_PARTY_PAIRS);
  return resolved.map((row, index) => {
    const liveCustomer = text(row.customer);
    if (!liveCustomer) return row;
    const next = { ...row };
    for (const field of CLOUD_ROW_CUSTOMER_NAME_FIELDS) {
      const ownIdField = CLOUD_ROW_CUSTOMER_ID_FIELDS[field];
      if (ownIdField && text(row[ownIdField])) continue;
      const stored = text(row[field]);
      // 只在"空着 / 就是本行客户的旧名称 / 已是当前名称"时改写，不动手工或导入填的其它往来方
      if (!stored || stored === storedCustomers[index] || stored === liveCustomer) next[field] = liveCustomer;
    }
    return next;
  });
}

export async function listCloudRows(params: URLSearchParams, options?: CloudQueryOptions) {
  if (params.get("field")) return listCloudRowFilterOptions(params, options);
  const { page, pageSize, offset } = pageParams(params);
  const { where, values } = cloudWhere(params, options);
  // 收款视图切到「全部」时不带 collected 过滤；这两个计数始终按当前搜索/账期条件统计全部行。
  const collectionCountParams = new URLSearchParams(params);
  collectionCountParams.delete("collected");
  collectionCountParams.delete("collectionStatus");
  const { where: collectionWhere, values: collectionValues } = cloudWhere(collectionCountParams, options);
  const requestedSort = cloudRowSortOrder(params);
  const [count, rows, periodRows, collectionCountRows, collectionGroupRows] = await Promise.all([
    queryRowsRaw<{ total: number }>(`SELECT COUNT(*) AS total FROM merge_cloud_rows ${where}`, values),
    queryRowsRaw<Row>(`SELECT * FROM merge_cloud_rows ${where} ${requestedSort || "ORDER BY period DESC, updatedAt DESC"} LIMIT :limit OFFSET :offset`, { ...values, limit: pageSize, offset }),
      queryRowsRaw<{ period: string; rowCount: number; receivable: number; collected: number }>(
      `SELECT ${CLOUD_PERIOD_SQL("period")} AS period, COUNT(*) AS rowCount, COALESCE(SUM(COALESCE(customerReceivableTotalAmount, customerReceivable)), 0) AS receivable,
               COALESCE(SUM(CASE WHEN collected = 1 THEN COALESCE(customerReceivableTotalAmount, customerReceivable) ELSE 0 END), 0) AS collected
         FROM merge_cloud_rows GROUP BY ${CLOUD_PERIOD_SQL("period")} ORDER BY ${CLOUD_PERIOD_SQL("period")} DESC LIMIT 24`,
    ),
    queryRowsRaw<{ total: number; openCount: number; paidCount: number }>(
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN NOT ${CLOUD_COLLECTION_PAID_SQL} THEN 1 ELSE 0 END) AS openCount,
              SUM(CASE WHEN ${CLOUD_COLLECTION_PAID_SQL} THEN 1 ELSE 0 END) AS paidCount
         FROM merge_cloud_rows ${collectionWhere}`,
      collectionValues,
    ),
    queryRowsRaw<{ currency: string; amount: number; usdAmount: number; missingRateCount: number }>(
      `SELECT COALESCE(NULLIF(collectionCurrency, ''), 'USD') AS currency,
              COALESCE(SUM(COALESCE(collectionTotalAmount, CASE WHEN collected = 1 THEN COALESCE(customerReceivableTotalAmount, customerReceivable) ELSE 0 END)), 0) AS amount,
              COALESCE(SUM(CASE
                WHEN COALESCE(NULLIF(collectionCurrency, ''), 'USD') = 'USD'
                  THEN COALESCE(collectionTotalAmount, CASE WHEN collected = 1 THEN COALESCE(customerReceivableTotalAmount, customerReceivable) ELSE 0 END)
                WHEN collectionExchangeRate > 0
                  THEN COALESCE(collectionTotalAmount, CASE WHEN collected = 1 THEN COALESCE(customerReceivableTotalAmount, customerReceivable) ELSE 0 END) / collectionExchangeRate
                ELSE 0 END), 0) AS usdAmount,
              SUM(CASE WHEN COALESCE(NULLIF(collectionCurrency, ''), 'USD') <> 'USD'
                AND collectionTotalAmount IS NOT NULL AND (collectionExchangeRate IS NULL OR collectionExchangeRate <= 0) THEN 1 ELSE 0 END) AS missingRateCount
         FROM merge_cloud_rows ${collectionWhere}
        GROUP BY currency
        ORDER BY currency`,
      collectionValues,
    ),
  ]);
  const summaryRows = await queryRowsRaw<{ receivable: number; overdueCount: number }>(
    `SELECT COALESCE(SUM(COALESCE(customerReceivableTotalAmount, customerReceivable)), 0) AS receivable,
            SUM(CASE WHEN collected = 0 AND COALESCE(receivableDate, paymentDate) IS NOT NULL AND COALESCE(receivableDate, paymentDate) < CURRENT_DATE THEN 1 ELSE 0 END) AS overdueCount
       FROM merge_cloud_rows ${collectionWhere}`,
    collectionValues,
  );
  const collectionByCurrency = collectionGroupRows.map((row) => ({
    currency: String(row.currency ?? "USD"),
    amount: Number(row.amount ?? 0),
    usdAmount: Number(row.usdAmount ?? 0),
    missingRateCount: Number(row.missingRateCount ?? 0),
  }));
  const receivable = Number(summaryRows[0]?.receivable ?? 0);
  const collected = collectionByCurrency.reduce((sum, row) => sum + row.usdAmount, 0);
  const missingRateCount = collectionByCurrency.reduce((sum, row) => sum + row.missingRateCount, 0);
  /**
   * 表尾合计：**按每一列自己的币种**分组，不能按行取币种。
   *
   * 同一行里不同列本来就不是同一币种：目录价 / 伙伴结算金额 / 代金券 / 理论毛利固定按 USD，
   * 供应商应付与客户应收也按 USD（它们没有独立币种列，列表展示同样是 USD），
   * 客户实收、客户开票则各自带币种列。按行取币种会把 USD 的列合计进 CNY 行里，
   * 所以这里分三段：USD 组只出 USD 列，实收、开票各自按自己的币种分行。
   * 别名与表格列 key 保持一致，表尾行才能直接按列取值。
   */
  const usdTotalsSql = `SELECT 'USD' AS currency,
            ROUND(SUM(COALESCE(catalogAmount, 0)), 4) AS catalogAmount,
            ROUND(SUM(COALESCE(partnerAmount, 0)), 4) AS partnerAmount,
            ROUND(SUM(COALESCE(voucherCustomerAmount, 0)), 4) AS voucherCustomerAmount,
            ROUND(SUM(COALESCE(voucherSupplierAmount, 0)), 4) AS voucherSupplierAmount,
            ROUND(SUM(COALESCE(supplierPayableNetAmount, supplierPayable, 0)), 4) AS supplierPayableNetAmount,
            ROUND(SUM(COALESCE(supplierTaxAmount, COALESCE(supplierPayableNetAmount, supplierPayable) * supplierTaxRate, 0)), 4) AS supplierTaxAmount,
            ROUND(SUM(COALESCE(supplierPayableTotalAmount, 0)), 4) AS supplierPayableTotalAmount,
            ROUND(SUM(COALESCE(customerReceivableNetAmount, customerReceivable, 0)), 4) AS customerReceivableNetAmount,
            ROUND(SUM(COALESCE(customerReceivableTaxAmount, COALESCE(customerReceivableNetAmount, customerReceivable) * customerTaxRate, 0)), 4) AS customerReceivableTaxAmount,
            ROUND(SUM(COALESCE(customerReceivableTotalAmount, customerReceivable, 0)), 4) AS customerReceivableTotalAmount,
            NULL AS collectionNetAmount, NULL AS collectionTaxAmount,
            NULL AS collectionTotalAmount,
            NULL AS invoiceNetAmount, NULL AS invoiceTaxAmount,
            NULL AS invoiceTotalAmount,
            ROUND(SUM(COALESCE(theoreticalGrossProfit, 0)), 4) AS theoreticalGrossProfit,
            ROUND(SUM(COALESCE(settlementGrossProfit, grossProfit, 0)), 4) AS settlementGrossProfit
       FROM merge_cloud_rows ${where}`;
  const collectionTotalsSql = `SELECT COALESCE(NULLIF(collectionCurrency, ''), 'USD') AS currency,
            NULL AS catalogAmount, NULL AS partnerAmount, NULL AS voucherCustomerAmount, NULL AS voucherSupplierAmount,
            NULL AS supplierPayableNetAmount, NULL AS supplierTaxAmount, NULL AS supplierPayableTotalAmount,
            NULL AS customerReceivableNetAmount, NULL AS customerReceivableTaxAmount, NULL AS customerReceivableTotalAmount,
            ROUND(SUM(COALESCE(collectionNetAmount, 0)), 4) AS collectionNetAmount,
            ROUND(SUM(COALESCE(collectionTaxAmount, 0)), 4) AS collectionTaxAmount,
            ROUND(SUM(COALESCE(collectionTotalAmount, 0)), 4) AS collectionTotalAmount,
            NULL AS invoiceNetAmount, NULL AS invoiceTaxAmount,
            NULL AS invoiceTotalAmount, NULL AS theoreticalGrossProfit, NULL AS settlementGrossProfit
       FROM merge_cloud_rows ${where}
      GROUP BY currency`;
  const invoiceTotalsSql = `SELECT COALESCE(NULLIF(invoiceCurrency, ''), 'USD') AS currency,
            NULL AS catalogAmount, NULL AS partnerAmount, NULL AS voucherCustomerAmount, NULL AS voucherSupplierAmount,
            NULL AS supplierPayableNetAmount, NULL AS supplierTaxAmount, NULL AS supplierPayableTotalAmount,
            NULL AS customerReceivableNetAmount, NULL AS customerReceivableTaxAmount, NULL AS customerReceivableTotalAmount,
            NULL AS collectionNetAmount, NULL AS collectionTaxAmount, NULL AS collectionTotalAmount,
            ROUND(SUM(COALESCE(invoiceNetAmount, 0)), 4) AS invoiceNetAmount,
            ROUND(SUM(COALESCE(invoiceTaxAmount, 0)), 4) AS invoiceTaxAmount,
            ROUND(SUM(COALESCE(invoiceTotalAmount, 0)), 4) AS invoiceTotalAmount,
            NULL AS theoreticalGrossProfit, NULL AS settlementGrossProfit
       FROM merge_cloud_rows ${where}
      GROUP BY currency`;
  const currencyTotals = await queryRowsRaw<Row>(
    `${usdTotalsSql} UNION ALL ${collectionTotalsSql} UNION ALL ${invoiceTotalsSql} ORDER BY currency`,
    values,
  );
  // 三段结果按币种合并成一行，避免表尾出现"每行只有一两格有值"的空洞行。
  const totalsByCurrency = new Map<string, Row>();
  for (const row of currencyTotals) {
    const key = String(row.currency ?? "USD");
    const merged = totalsByCurrency.get(key) ?? { currency: key };
    for (const [field, value] of Object.entries(row)) {
      if (field === "currency" || value === null || value === undefined) continue;
      merged[field] = value;
    }
    totalsByCurrency.set(key, merged);
  }
  const mergedCurrencyTotals = [...totalsByCurrency.values()].sort((left, right) =>
    String(left.currency).localeCompare(String(right.currency)),
  );
  const resolvedRows = await attachCloudRowApprovalStatus(await attachCloudInvoices((await resolveCloudRowsDisplayNames(rows)).map(normalizeCloudDateFields)));
  return {
    items: await attachEffectiveBusinessOwners("cloud", "cloud_row", resolvedRows, (row) => ({
      accountId: text(row.mappingId),
      customerId: text(row.customerId),
    })),
    total: Number(count[0]?.total ?? 0),
    page,
    pageSize,
    summary: {
      receivable,
      collected,
      outstanding: Math.max(receivable - collected, 0),
      overdueCount: Number(summaryRows[0]?.overdueCount ?? 0),
      collectionByCurrency,
      missingRateCount,
    },
    collectionCounts: {
      total: Number(collectionCountRows[0]?.total ?? 0),
      open: Number(collectionCountRows[0]?.openCount ?? 0),
      paid: Number(collectionCountRows[0]?.paidCount ?? 0),
    },
    currencyTotals: mergedCurrencyTotals,
    periods: periodRows,
  };
}

/**
 * 给对账行挂上飞书开票审批状态（供「客户开票」列展示）。
 * 只有审批中 / 已通过的会带上，字段名以 invoiceApproval 开头，不参与筛选排序。
 */
async function attachCloudInvoices(rows: Row[]) {
  const entries = await statementInvoiceEntries("cloud_row", rows.map(row => String(row.id)));
  return rows.map(row => ({ ...row, registeredInvoices: entries.filter(invoice => invoice.sourceId === row.id) }));
}

async function attachCloudRowApprovalStatus(rows: Row[]) {
  if (!rows.length) return rows;
  try {
    const ids = Array.from(new Set(rows.map((row) => String(row.id ?? "").trim()).filter(Boolean)));
    if (!ids.length) return rows;
    // 这里直接查审批台账，避免 cloud-service 与 feishu-approval-service 互相 import
    const approvals = await queryRows<{ ownerId: string; allocationSourceIds?:string; status: string; serialNumber: string; instanceCode: string; submittedAt: string; invoiceId: string | null; invoiceStatus: string | null; syncError?: string; invoiceParseJson?: string }>(
      `SELECT a.ownerId, a.allocationSourceIds, a.status, a.serialNumber, a.instanceCode, a.invoiceId, a.syncError, a.invoiceParseJson, i.status AS invoiceStatus, DATE_FORMAT(a.submittedAt, '%Y-%m-%d %H:%i') AS submittedAt
         FROM merge_common_feishu_approvals a
         LEFT JOIN merge_common_invoices i ON i.id = a.invoiceId
        WHERE a.ownerType = 'cloud_row' AND (a.ownerId IN (:ids) OR a.allocationSourceIds IS NOT NULL) AND a.status IN ('pending', 'returned', 'approved')
        ORDER BY a.submittedAt ASC`,
      { ids },
    );
    const map = new Map<string,(typeof approvals)[number]>();
    for(const approval of approvals)for(const id of [approval.ownerId,...String(approval.allocationSourceIds??"").split(",")])if(ids.includes(id))map.set(id,approval);
    for (const row of rows) {
      const approval = map.get(String(row.id ?? ""));
      if (!approval) continue;
      row.invoiceApprovalStatus = approval.status;
      row.invoiceApprovalNo = approval.serialNumber || approval.instanceCode;
      row.invoiceApprovalAt = approval.submittedAt;
      row.invoiceApprovalInvoiceId = approval.invoiceId;
      row.invoiceApprovalInvoiceStatus = approval.invoiceStatus;
      row.invoiceApprovalSyncError = approval.syncError || "";
      try { row.invoiceApprovalPendingReturns = JSON.parse(approval.invoiceParseJson || "{}").pending || 0; }
      catch { row.invoiceApprovalPendingReturns = 0; }
    }
  } catch (error) {
    // 审批状态只是展示附加信息，读不到不影响对账列表
    console.error("[cloud] 读取开票审批状态失败:", error instanceof Error ? error.message : error);
  }
  return rows;
}

async function listCloudRowFilterOptions(params: URLSearchParams, options?: CloudQueryOptions) {
  // 表头关键字只搜索本列候选值；页面搜索仍限定候选值所属的账单范围。
  const baseParams = new URLSearchParams(params);
  baseParams.set("keyword", params.get("listKeyword") ?? "");
  const base = cloudBaseWhere(baseParams);
  appendCloudMineOwnerCondition(base.conditions, base.values, params, options);
  return listSqlFilterOptions({
    from: "merge_cloud_rows",
    expressions: Object.fromEntries(Object.keys(CLOUD_ROW_FILTER_EXPRESSIONS).map((field) => [field, cloudRowFilterExpression(field)])),
    searchParams: params,
    conditions: base.conditions,
    params: base.values,
  });
}

export async function createCloudRow(body: Row, actor: OperationActor | null) {
  const period = normalizeCloudPeriod(text(body.period) || currentCloudPeriod());
  const account = text(body.account);
  const accountMapping = getCloudAccountMapping(await findCloudAccountMappings([account]), account);
  const selectedCustomer = await resolveCloudPartner("customers", text(body.customerId) || body.customer);
  const customer = accountMapping?.customerName || selectedCustomer.name;
  if (!customer || !account) throw new Error("客户和华为云账号不能为空，且华为ID必须已配置或手动填写客户");
  const source = applyCloudAccountMapping({ ...body, customer }, accountMapping);

  const batchCode = text(body.batchCode) || `HC-${period.replace(/[^0-9]/g, "") || "MANUAL"}-M-${Date.now().toString().slice(-6)}`;
  const supplierNet = nullableNumber(body.supplierPayableNetAmount) ?? nullableNumber(body.supplierPayable) ?? 0;
  const supplierTaxRate = rate(body.supplierTaxRate, 0.16);
  const customerNet = nullableNumber(body.customerReceivableNetAmount) ?? nullableNumber(body.customerReceivable) ?? 0;
  const customerTaxRate = rate(body.customerTaxRate);
  const collectionNet = nullableNumber(body.collectionNetAmount);
  const collectionTaxRate = rate(body.collectionTaxRate);
  const invoiceNet = nullableNumber(body.invoiceNetAmount);
  const invoiceTaxRate = rate(body.invoiceTaxRate);
  const supplierTax = taxAmount(supplierNet, supplierTaxRate, body.supplierTaxAmount);
  const customerTax = taxAmount(customerNet, customerTaxRate, body.customerReceivableTaxAmount);
  const collectionTax = taxAmount(collectionNet, collectionTaxRate, body.collectionTaxAmount);
  const invoiceTax = taxAmount(invoiceNet, invoiceTaxRate, body.invoiceTaxAmount);
  // 未填结算毛利时，按 客户应收（不含税） − 供应商应付（不含税） 兜底计算。
  const settlementGrossProfit = nullableNumber(body.settlementGrossProfit)
    ?? nullableNumber(body.grossProfit)
    ?? computeCloudSettlementGrossProfit({ customerReceivableNet: customerNet, supplierPayableNet: supplierNet })
    ?? 0;
  const row: Row = {
    id: randomUUID(),
    importBatchId: null,
    period,
    batchCode,
    mappingId: text(source.mappingId) || null,
    supplierId: text(source.supplierId) || null,
    supplierName: text(source.supplierName) || null,
    undertakingUnitId: text(source.undertakingUnitId) || null,
    customerId: text(source.customerId) || selectedCustomer.id || null,
    customer,
    account,
    owner: text(body.owner) || null,
    cloudReconciler: text(source.cloudReconciler) || text(source.owner) || null,
    collectionEntity: text(body.collectionEntity) || null,
    catalogAmount: nullableNumber(body.catalogAmount) ?? 0,
    partnerAmount: nullableNumber(body.partnerAmount),
    voucherCustomerAmount: nullableNumber(body.voucherCustomerAmount),
    voucherSupplierAmount: nullableNumber(body.voucherSupplierAmount),
    supplierPayablePayer: text(source.supplierPayablePayer) || "承接单位",
    supplierPayablePayee: text(source.supplierPayablePayee) || text(source.supplierName) || "供应商",
    supplierPayableNetAmount: supplierNet,
    supplierTaxRate,
    supplierTaxAmount: supplierTax,
    supplierPayableTotalAmount: totalAmount(supplierNet, supplierTax, body.supplierPayableTotalAmount),
    supplierPayable: supplierNet,
    customerReceivablePayer: text(source.customerReceivablePayer) || customer,
    customerReceivablePayee: text(source.customerReceivablePayee) || "承接单位",
    customerReceivableNetAmount: customerNet,
    customerTaxRate,
    customerReceivableTaxAmount: customerTax,
    customerReceivableTotalAmount: totalAmount(customerNet, customerTax, body.customerReceivableTotalAmount),
    customerReceivable: customerNet,
    theoreticalGrossProfit: nullableNumber(body.theoreticalGrossProfit),
    settlementGrossProfit,
    grossProfit: settlementGrossProfit,
    calculationLogic: text(body.calculationLogic) || null,
    // 特殊折扣是文本（如「伙伴85%，客户100%」），不能再按数字解析。
    customerDiscount: text(body.customerDiscount) || null,
    remark: text(body.remark) || null,
    collectionInvoice: text(body.collectionInvoice) || "not_issued",
    collected: body.collected ? 1 : 0,
    collectionPayer: text(source.collectionPayer) || null,
    collectionPayee: text(source.collectionPayee) || null,
    collectionPayerCustomerId: text(body.collectionPayerCustomerId) || null,
    collectionPayeeUndertakingUnitId: text(body.collectionPayeeUndertakingUnitId) || null,
    collectionCurrency: text(body.collectionCurrency) || null,
    collectionExchangeRate: nullableNumber(body.collectionExchangeRate),
    collectionNetAmount: collectionNet,
    collectionTaxRate,
    collectionTaxAmount: collectionTax,
    collectionTotalAmount: totalAmount(collectionNet, collectionTax, body.collectionTotalAmount),
    collectionDate: dateOnly(body.collectionDate),
    bankSerialNo: normalizeBankSerialNo(body.bankSerialNo),
    receivableDate: dateOnly(body.receivableDate),
    invoiceNo: text(body.invoiceNo) || null,
    invoiceCurrency: text(body.invoiceCurrency) || null,
    invoicePayer: text(source.invoicePayer) || null,
    invoicePayee: text(source.invoicePayee) || null,
    invoicePayerCustomerId: text(body.invoicePayerCustomerId) || null,
    invoicePayeeUndertakingUnitId: text(body.invoicePayeeUndertakingUnitId) || null,
    invoiceNetAmount: invoiceNet,
    invoiceTaxRate,
    invoiceTaxAmount: invoiceTax,
    invoiceTotalAmount: totalAmount(invoiceNet, invoiceTax, body.invoiceTotalAmount),
    invoiceExchangeRate: nullableNumber(body.invoiceExchangeRate),
    invoiceDate: dateOnly(body.invoiceDate),
    createdByUserId: actor?.userId ?? null,
    createdByName: actor?.displayName ?? null,
    updatedByUserId: actor?.userId ?? null,
    updatedByName: actor?.displayName ?? null,
  };
  await executeRaw(`INSERT INTO merge_cloud_rows
    (id,importBatchId,period,batchCode,mappingId,supplierId,supplierName,undertakingUnitId,customerId,customer,account,owner,collectionEntity,
     cloudReconciler,catalogAmount,partnerAmount,voucherCustomerAmount,voucherSupplierAmount,supplierPayablePayer,supplierPayablePayee,supplierPayableNetAmount,
     supplierTaxRate,supplierTaxAmount,supplierPayableTotalAmount,supplierPayable,customerReceivablePayer,customerReceivablePayee,customerReceivableNetAmount,
     customerTaxRate,customerReceivableTaxAmount,customerReceivableTotalAmount,customerReceivable,theoreticalGrossProfit,settlementGrossProfit,grossProfit,
     calculationLogic,customerDiscount,remark,collectionInvoice,collected,collectionPayer,collectionPayee,collectionPayerCustomerId,collectionPayeeUndertakingUnitId,collectionCurrency,collectionExchangeRate,
     collectionNetAmount,collectionTaxRate,collectionTaxAmount,collectionTotalAmount,collectionDate,bankSerialNo,receivableDate,invoiceNo,invoiceCurrency,invoicePayer,invoicePayee,
     invoiceNetAmount,invoiceTaxRate,invoiceTaxAmount,invoiceTotalAmount,invoiceExchangeRate,invoiceDate,createdByUserId,createdByName,updatedByUserId,updatedByName)
    VALUES (:id,:importBatchId,:period,:batchCode,:mappingId,:supplierId,:supplierName,:undertakingUnitId,:customerId,:customer,:account,:owner,:collectionEntity,
     :cloudReconciler,:catalogAmount,:partnerAmount,:voucherCustomerAmount,:voucherSupplierAmount,:supplierPayablePayer,:supplierPayablePayee,:supplierPayableNetAmount,
     :supplierTaxRate,:supplierTaxAmount,:supplierPayableTotalAmount,:supplierPayable,:customerReceivablePayer,:customerReceivablePayee,:customerReceivableNetAmount,
     :customerTaxRate,:customerReceivableTaxAmount,:customerReceivableTotalAmount,:customerReceivable,:theoreticalGrossProfit,:settlementGrossProfit,:grossProfit,
     :calculationLogic,:customerDiscount,:remark,:collectionInvoice,:collected,:collectionPayer,:collectionPayee,:collectionPayerCustomerId,:collectionPayeeUndertakingUnitId,:collectionCurrency,:collectionExchangeRate,
     :collectionNetAmount,:collectionTaxRate,:collectionTaxAmount,:collectionTotalAmount,:collectionDate,:bankSerialNo,:receivableDate,:invoiceNo,:invoiceCurrency,:invoicePayer,:invoicePayee,
     :invoiceNetAmount,:invoiceTaxRate,:invoiceTaxAmount,:invoiceTotalAmount,:invoiceExchangeRate,:invoiceDate,:createdByUserId,:createdByName,:updatedByUserId,:updatedByName)`, row);
  await syncCloudSupplierPaymentPeriods([period]);
  return (await queryRowsRaw<Row>("SELECT * FROM merge_cloud_rows WHERE id = :id", { id: row.id }))[0] ?? null;
}

export async function updateCloudRow(id: string, body: Row, actor: OperationActor | null) {
  const result = await withTransaction(async (connection) => {
    const existing = (await queryRowsInTransaction<Row>(connection, "SELECT * FROM merge_cloud_rows WHERE id = :id FOR UPDATE", { id }))[0];
    if (!existing) throw new Error("对账单不存在");
    assertCloudRowEditable(existing.confirmed, body);
    if (CLOUD_INVOICE_EDIT_FIELDS.some(key => Object.prototype.hasOwnProperty.call(body, key))) {
      const invoices = await statementInvoiceEntries("cloud_row", [id], connection);
      if (invoices.length > 1) throw new Error("该账期关联多张发票，开票合计由发票台账自动计算，请逐张核对或调整分摊，不能覆盖合计");
      if (invoices.length && body.collectionInvoice === "not_issued") throw new Error("该账期仍有有效发票，请先在发票管理中核对并作废对应发票");
    }
    const accountMapping = Object.prototype.hasOwnProperty.call(body, "account")
      ? getCloudAccountMapping(await findCloudAccountMappings([text(body.account)]), body.account)
      : undefined;
    const mappedBody = accountMapping ? applyCloudAccountMapping(body, accountMapping) : { ...body };
    if (Object.prototype.hasOwnProperty.call(mappedBody, "supplierPayable") && !Object.prototype.hasOwnProperty.call(mappedBody, "supplierPayableNetAmount")) {
      mappedBody.supplierPayableNetAmount = mappedBody.supplierPayable;
    }
    if (Object.prototype.hasOwnProperty.call(mappedBody, "customerReceivable") && !Object.prototype.hasOwnProperty.call(mappedBody, "customerReceivableNetAmount")) {
      mappedBody.customerReceivableNetAmount = mappedBody.customerReceivable;
    }
    const fields: string[] = CLOUD_ROW_COLUMNS.filter((key) => Object.prototype.hasOwnProperty.call(mappedBody, key));
    if (accountMapping) {
      for (const key of ["mappingId", "supplierId", "supplierName", "undertakingUnitId", "customerId", "customer", "cloudReconciler", "supplierPayablePayer", "supplierPayablePayee", "customerReceivablePayer", "customerReceivablePayee"] as const) {
        if (!fields.includes(key)) fields.push(key);
      }
    }
    if (!fields.length) throw new Error("没有可保存的字段");
    const merged = { ...existing, ...mappedBody };
    const assignmentFields = new Set(fields);
    const assignments = fields.map((key) => `${key} = :${key}`);
    const values: Row = { id };
    for (const key of fields) {
      values[key] = key === "bankSerialNo" ? normalizeBankSerialNo(merged[key]) : key.endsWith("TaxRate") ? rate(merged[key]) : ["collectionDate", "receivableDate", "invoiceDate"].includes(key) ? dateOnly(merged[key]) : CLOUD_NUMERIC_COLUMNS.has(key) ? nullableNumber(merged[key]) : merged[key];
    }
    const setDerivedValue = (key: string, value: number | null) => {
      if (!assignmentFields.has(key)) { assignmentFields.add(key); assignments.push(`${key} = :${key}`); }
      values[key] = value;
    };
    for (const group of Object.keys(CLOUD_TAX_GROUPS) as CloudTaxGroup[]) {
      const changedFields = changedCloudTaxFields(existing, merged, fields, group);
      if (!changedFields.length) continue;
      const calculation = (group === "invoice" ? confirmedCloudInvoiceAmounts(merged, fields)
        : group === "collection" ? confirmedCloudCollectionAmounts(merged, fields) : null) ?? calculateCloudTaxGroup(merged, group, changedFields);
      const keys = CLOUD_TAX_GROUPS[group];
      if (calculation.source === "net-rate") {
        setDerivedValue(keys.taxKey, calculation.tax);
        setDerivedValue(keys.totalKey, calculation.total);
      } else if (calculation.source === "total") {
        setDerivedValue(keys.netKey, calculation.net);
        setDerivedValue(keys.taxKey, calculation.tax);
      } else if (calculation.source === "tax") {
        setDerivedValue(keys.totalKey, calculation.total);
      }
      const legacyKey = group === "supplierPayable" ? "supplierPayable" : group === "customerReceivable" ? "customerReceivable" : null;
      if (legacyKey && calculation.source) setDerivedValue(legacyKey, calculation.net);
    }
    if (actor) {
      assignments.push("updatedByUserId = :updatedByUserId", "updatedByName = :updatedByName");
      values.updatedByUserId = actor.userId;
      values.updatedByName = actor.displayName;
    }
    await executeInTransaction(connection, `UPDATE merge_cloud_rows SET ${assignments.join(", ")} WHERE id = :id`, values);
    return {
      row: (await queryRowsInTransaction<Row>(connection, "SELECT * FROM merge_cloud_rows WHERE id = :id", { id }))[0] ?? null,
      // 实收和开票变更不触发应付汇总重建。
      payablePeriods: fields.some((field) => !isCloudFinancialField(field)) ? [text(existing.period), text(merged.period)] : [],
    };
  });
  if (result.payablePeriods.length) await syncCloudSupplierPaymentPeriods(result.payablePeriods);
  return result.row;
}

export async function confirmCloudRow(id: string, confirmed: boolean, actor: OperationActor | null) {
  await executeRaw(
    `UPDATE merge_cloud_rows SET confirmed = :confirmed, confirmedAt = CASE WHEN :confirmed = 1 THEN CURRENT_TIMESTAMP ELSE NULL END,
       confirmedByUserId = CASE WHEN :confirmed = 1 THEN :userId ELSE NULL END,
       confirmedByName = CASE WHEN :confirmed = 1 THEN :userName ELSE NULL END WHERE id = :id`,
    { id, confirmed: confirmed ? 1 : 0, userId: actor?.userId ?? null, userName: actor?.displayName ?? null },
  );
  return (await queryRowsRaw<Row>("SELECT * FROM merge_cloud_rows WHERE id = :id", { id }))[0] ?? null;
}

export async function deleteCloudRow(id: string) {
  const period = await withTransaction(async (connection) => {
    const existing = (await queryRowsInTransaction<Row>(connection, "SELECT id, period, confirmed FROM merge_cloud_rows WHERE id = :id FOR UPDATE", { id }))[0];
    if (!existing) throw new Error("对账单不存在");
    if (isCloudRowConfirmed(existing.confirmed)) throw new Error("对账单已确认，不能删除；请先取消确认");
    await executeInTransaction(connection, "DELETE FROM merge_cloud_attachments WHERE ownerType IN ('reconciliation', 'collection', 'invoice') AND ownerId = :id", { id });
    await executeInTransaction(connection, "DELETE FROM merge_cloud_rows WHERE id = :id", { id });
    return text(existing.period);
  });
  await syncCloudSupplierPaymentPeriods([period]);
  return { ok: true };
}

export async function listCloudMappings(params: URLSearchParams) {
  if (params.get("field")) return listCloudMappingFilterOptions(params);
  const { page, pageSize, offset } = pageParams(params);
  const keyword = text(params.get("keyword"));
  const conditions: string[] = [];
  const values: Row = {};
  if (keyword) { conditions.push("(supplierDisplayName LIKE :keyword OR undertakingUnitDisplayName LIKE :keyword OR customerDisplayName LIKE :keyword OR reconciler LIKE :keyword OR accounts LIKE :keyword)"); values.keyword = `%${keyword}%`; }
  for (const [field, expression] of Object.entries(CLOUD_MAPPING_FILTER_EXPRESSIONS)) appendTableInFilter(conditions, values, expression, field, params, "mappingFilter");
  const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
  const requestedSort = getTableSort(params, CLOUD_MAPPING_FILTER_EXPRESSIONS);
  const [count, rawRows] = await Promise.all([
    queryRows<Row>(`SELECT COUNT(*) AS total FROM ${CLOUD_MAPPING_FROM} ${where}`, values),
    queryRows<Row>(`SELECT * FROM ${CLOUD_MAPPING_FROM} ${where} ${requestedSort || "ORDER BY updatedAt DESC"} LIMIT :limit OFFSET :offset`, { ...values, limit: pageSize, offset }),
  ]);
  const rows = rawRows.map(({ customerDisplayName, supplierDisplayName, undertakingUnitDisplayName, ...row }) =>
    normalizeCloudDateFields({
      ...row,
      customerName: customerDisplayName ?? row.customerName,
      supplierName: supplierDisplayName ?? row.supplierName,
      undertakingUnitName: undertakingUnitDisplayName ?? row.undertakingUnitName,
    }),
  );
  return {
    items: await attachEffectiveBusinessOwners("cloud", "cloud_mapping", rows, (row) => ({ accountId: text(row.id) })),
    total: Number(count[0]?.total ?? 0),
    page,
    pageSize,
  };
}

async function listCloudMappingFilterOptions(params: URLSearchParams) {
  return listSqlFilterOptions({ from: CLOUD_MAPPING_FROM, expressions: CLOUD_MAPPING_FILTER_EXPRESSIONS, searchParams: params });
}

export async function saveCloudMapping(body: Row, id: string | null, actor: OperationActor | null) {
  const mappingId = id || randomUUID();
  // 名称一律按 ID 回查档案当前值，避免把档案改名前的旧文本又写回映射表。
  const [customer, supplier, undertakingUnit] = await Promise.all([
    findCloudPartyMaster("customer", body.customerId),
    findCloudPartyMaster("supplier", body.supplierId),
    findCloudPartyMaster("undertakingUnit", body.undertakingUnitId),
  ]);
  const values = {
    id: mappingId,
    supplierId: supplier?.id ?? text(body.supplierId), supplierName: supplier?.name ?? text(body.supplierName),
    undertakingUnitId: undertakingUnit?.id ?? text(body.undertakingUnitId), undertakingUnitName: undertakingUnit?.name ?? text(body.undertakingUnitName),
    customerId: customer?.id ?? text(body.customerId), customerName: customer?.name ?? text(body.customerName),
    reconciler: text(body.reconciler), calculationLogic: text(body.calculationLogic) || "catalog",
    customCalculationLogic: text(body.customCalculationLogic) || null, userDiscount: body.userDiscount ?? null, remark: text(body.remark) || null,
    createdByUserId: actor?.userId ?? null, createdByName: actor?.displayName ?? null,
    updatedByUserId: actor?.userId ?? null, updatedByName: actor?.displayName ?? null,
  };
  if (id) {
    await executeRaw(`UPDATE merge_cloud_mappings SET supplierId=:supplierId, supplierName=:supplierName, undertakingUnitId=:undertakingUnitId,
      undertakingUnitName=:undertakingUnitName, customerId=:customerId, customerName=:customerName, reconciler=:reconciler,
      calculationLogic=:calculationLogic, customCalculationLogic=:customCalculationLogic, userDiscount=:userDiscount, remark=:remark,
      updatedByUserId=:updatedByUserId, updatedByName=:updatedByName WHERE id=:id`, values);
  } else {
    await executeRaw(`INSERT INTO merge_cloud_mappings
      (id,supplierId,supplierName,undertakingUnitId,undertakingUnitName,customerId,customerName,reconciler,calculationLogic,customCalculationLogic,userDiscount,remark,createdByUserId,createdByName,updatedByUserId,updatedByName)
      VALUES (:id,:supplierId,:supplierName,:undertakingUnitId,:undertakingUnitName,:customerId,:customerName,:reconciler,:calculationLogic,:customCalculationLogic,:userDiscount,:remark,:createdByUserId,:createdByName,:updatedByUserId,:updatedByName)`, values);
  }
  await executeRaw("DELETE FROM merge_cloud_mapping_accounts WHERE mappingId = :mappingId", { mappingId });
  const accounts = Array.isArray(body.accounts) ? body.accounts.flatMap(splitCloudAccounts) : splitCloudAccounts(body.accounts);
  for (const account of accounts) await executeRaw("INSERT IGNORE INTO merge_cloud_mapping_accounts (id,mappingId,account) VALUES (:id,:mappingId,:account)", { id: randomUUID(), mappingId, account });
  // 服务映射决定每个账号归属的供应商，改动后所有账期的供应商汇总都需要重算。
  await syncAllCloudSupplierPayments();
  return (await queryRowsRaw<Row>("SELECT * FROM merge_cloud_mappings WHERE id = :id", { id: mappingId }))[0] ?? null;
}

export async function deleteCloudMapping(id: string) {
  await executeRaw("DELETE FROM merge_cloud_mapping_accounts WHERE mappingId = :id", { id });
  await executeRaw("DELETE FROM merge_cloud_mappings WHERE id = :id", { id });
  await syncAllCloudSupplierPayments();
}

export async function cloudMasterData(keyword = "") {
  const like = `%${keyword}%`;
  const [suppliers, undertakingUnits, customers] = await Promise.all([
    queryRowsRaw<Row>("SELECT supplierId AS id, supplierCode AS code, nameCn AS name, shortName, nameEn, taxNumber FROM merge_common_suppliers WHERE status='active' AND (supplierCode LIKE :like OR nameCn LIKE :like OR shortName LIKE :like OR nameEn LIKE :like OR taxNumber LIKE :like) ORDER BY COALESCE(NULLIF(shortName, ''), nameCn) LIMIT 100", { like }),
    queryRowsRaw<Row>("SELECT undertakingUnitId AS id, undertakingUnitCode AS code, COALESCE(NULLIF(shortName, ''), NULLIF(entityName, ''), name) AS name, shortName, nameEn, nameCn, entityName, taxNumber FROM merge_common_undertaking_units WHERE status='active' AND (undertakingUnitCode LIKE :like OR name LIKE :like OR shortName LIKE :like OR entityName LIKE :like OR nameCn LIKE :like OR nameEn LIKE :like OR taxNumber LIKE :like) ORDER BY COALESCE(NULLIF(shortName, ''), NULLIF(entityName, ''), name) LIMIT 100", { like }),
    queryRowsRaw<Row>("SELECT customerId AS id, customerCode AS code, COALESCE(NULLIF(shortName, ''), NULLIF(nameCn, ''), name) AS name, shortName, nameEn, nameCn, taxNumber FROM merge_common_customers WHERE status='active' AND (customerCode LIKE :like OR name LIKE :like OR nameCn LIKE :like OR shortName LIKE :like OR nameEn LIKE :like OR taxNumber LIKE :like) ORDER BY COALESCE(NULLIF(shortName, ''), NULLIF(nameCn, ''), name) LIMIT 100", { like }),
  ]);
  return { suppliers, undertakingUnits, customers };
}

/** 供应商付款汇总行里带 ID 的往来方字段。 */
const CLOUD_PAYMENT_PARTY_PAIRS: Array<[string, string, CloudPartyKind]> = [
  ["supplierName", "supplierId", "supplier"],
  ["payerUnitName", "payerUnitId", "undertakingUnit"],
];

export async function listCloudSupplierPayments(params: URLSearchParams) {
  if (params.get("field")) return listCloudSupplierPaymentFilterOptions(params);
  const { page, pageSize, offset } = pageParams(params);
  const keyword = text(params.get("keyword"));
  const conditions = ["1=1"];
  const values: Row = { limit: pageSize, offset };
  if (keyword) { conditions.push("(supplierName LIKE :keyword OR searchText LIKE :keyword)"); values.keyword = `%${keyword}%`; }
  appendCloudPeriodConditions(params, conditions, values);
  for (const [field, expression] of Object.entries(CLOUD_PAYMENT_FILTER_EXPRESSIONS)) appendTableInFilter(conditions, values, expression, field, params, "paymentFilter");
  const where = `WHERE ${conditions.join(" AND ")}`;
  const requestedSort = getTableSort(params, CLOUD_PAYMENT_FILTER_EXPRESSIONS);
  const [count, rows] = await Promise.all([
    queryRowsRaw<{ total: number }>(`SELECT COUNT(*) AS total FROM ${CLOUD_SUPPLIER_PAYMENT_FROM_V2} ${where}`, values),
    queryRowsRaw<Row>(`SELECT * FROM ${CLOUD_SUPPLIER_PAYMENT_FROM_V2} ${where} ${requestedSort || "ORDER BY period DESC, supplierName ASC"} LIMIT :limit OFFSET :offset`, values),
  ]);
  const items = await Promise.all(rows.map(async (row) => {
    const children = await queryRowsRaw<Row>(
      `SELECT r.id, ${CLOUD_PERIOD_SQL("r.period")} AS period, r.customer, r.customerId, r.account, 'USD' AS supplierPayableCurrency,
         COALESCE(r.supplierPayableNetAmount, r.supplierPayable, 0) AS supplierPayableNetAmount,
         COALESCE(r.supplierTaxRate, 0.16) AS supplierTaxRate,
         COALESCE(r.supplierTaxAmount, COALESCE(r.supplierPayableNetAmount, r.supplierPayable, 0) * COALESCE(r.supplierTaxRate, 0.16)) AS supplierTaxAmount,
         COALESCE(r.supplierPayableTotalAmount, COALESCE(r.supplierPayableNetAmount, r.supplierPayable, 0) + COALESCE(r.supplierTaxAmount, COALESCE(r.supplierPayableNetAmount, r.supplierPayable, 0) * COALESCE(r.supplierTaxRate, 0.16))) AS supplierPayableTotalAmount,
         r.createdAt, r.updatedAt
       FROM merge_cloud_rows r
       LEFT JOIN merge_cloud_mappings m ON m.id = COALESCE(NULLIF(r.mappingId, ''), ${CLOUD_ACCOUNT_MAPPING_ID_SQL})
       LEFT JOIN merge_common_suppliers s ON s.supplierId = COALESCE(NULLIF(m.supplierId, ''), NULLIF(r.supplierId, ''))
         OR s.supplierCode = COALESCE(NULLIF(m.supplierId, ''), NULLIF(r.supplierId, ''))
       WHERE ${CLOUD_PERIOD_SQL("r.period")} = :detailPeriod AND ${CLOUD_SUPPLIER_KEY_SQL} = :detailGroupKey
       ORDER BY r.customer ASC, r.account ASC`,
      { detailPeriod: normalizeCloudPeriod(row.period), detailGroupKey: row.groupKey },
    );
    const [resolved] = await resolveCloudPartyNames([row], CLOUD_PAYMENT_PARTY_PAIRS);
    const resolvedChildren = await resolveCloudPartyNames(children, [["customer", "customerId", "customer"]]);
    return normalizeCloudDateFields({ ...resolved, children: resolvedChildren.map(normalizeCloudDateFields) });
  }));
  return { items, total: Number(count[0]?.total ?? 0), page, pageSize };
}

async function listCloudSupplierPaymentFilterOptions(params: URLSearchParams) {
  const conditions: string[] = ["1=1"];
  const values: Row = {};
  const keyword = text(params.get("keyword"));
  if (keyword) { conditions.push("(supplierName LIKE :keyword OR searchText LIKE :keyword)"); values.keyword = `%${keyword}%`; }
  appendCloudPeriodConditions(params, conditions, values);
  return listSqlFilterOptions({ from: CLOUD_SUPPLIER_PAYMENT_FROM_V2, expressions: CLOUD_PAYMENT_FILTER_EXPRESSIONS, searchParams: params, conditions, params: values });
}

export async function updateCloudSupplierPayment(id: string, body: Row, actor: OperationActor | null) {
  const allowed = ["invoiceSupplierId", "invoiceSupplierName", "payerUnitId", "payerUnitName", "currency", "paymentExchangeRate", "paymentNetAmount", "paymentTaxRate", "paymentTaxAmount", "paymentTotalAmount", "paymentDate", "receivableDate", "invoiceNo", "invoiceCurrency", "invoiceExchangeRate", "invoiceNetAmount", "invoiceTaxRate", "invoiceTaxAmount", "invoiceTotalAmount", "invoiceDate", "invoiceStatus", "paid"];
  body = { ...body };
  if (Object.prototype.hasOwnProperty.call(body, "invoiceSupplierId")) {
    const supplier = await findCloudPartyMaster("supplier", body.invoiceSupplierId);
    if (text(body.invoiceSupplierId) && !supplier) throw new Error("所选实际开票供应商不存在，请重新选择");
    body.invoiceSupplierId = supplier?.id ?? null;
    body.invoiceSupplierName = supplier?.name ?? null;
  } else if (Object.prototype.hasOwnProperty.call(body, "invoiceSupplierName")) {
    delete body.invoiceSupplierName;
  }
  const fields = allowed.filter((key) => Object.prototype.hasOwnProperty.call(body, key));
  if (!fields.length) throw new Error("没有可保存的付款字段");
  const target = (await queryRowsRaw<Row>("SELECT * FROM merge_cloud_supplier_payments WHERE id = :id", { id }))[0]
    ?? (text(body.period) ? (await queryRowsRaw<Row>(
      `SELECT * FROM merge_cloud_supplier_payments WHERE ${CLOUD_PERIOD_SQL("period")} = :period
         AND ((:supplierId <> '' AND supplierId = :supplierId) OR (:supplierId = '' AND supplierId IS NULL AND supplierName = :supplierName)) LIMIT 1`,
      { period: normalizeCloudPeriod(body.period), supplierId: text(body.supplierId), supplierName: text(body.supplierName) },
    ))[0] : undefined);
  const values: Row = { id: target?.id ?? randomUUID() };
  // 首次登记时也固化默认开票方，后续修改业务档案不会改变这次发票的主体名称。
  if (!Object.prototype.hasOwnProperty.call(body, "invoiceSupplierId") && !text(target?.invoiceSupplierId)
    && (text(body.invoiceNo) || text(body.invoiceDate) || body.invoiceStatus === "issued")) {
    const supplier = await findCloudPartyMaster("supplier", target?.supplierId ?? body.supplierId);
    if (supplier) {
      body.invoiceSupplierId = supplier.id;
      body.invoiceSupplierName = supplier.name;
      fields.push("invoiceSupplierId", "invoiceSupplierName");
    }
  }
  if (target && text(body.invoiceSupplierId) === text(target.invoiceSupplierId) && text(target.invoiceSupplierName)) body.invoiceSupplierName = target.invoiceSupplierName;
  const merged = { ...(target ?? {}), ...body };
  if (fields.some(key => key.startsWith("invoice")) && text(merged.invoiceNo) && text(merged.invoiceSupplierId || merged.supplierId)) {
    const duplicate = await queryRowsRaw("SELECT id FROM merge_cloud_supplier_payments WHERE COALESCE(NULLIF(invoiceSupplierId, ''), supplierId) = :supplierId AND invoiceNo = :invoiceNo AND id <> :id LIMIT 1", { supplierId: text(merged.invoiceSupplierId || merged.supplierId), invoiceNo: text(merged.invoiceNo), id: values.id });
    const invoiceChanged = !target || fields.some(key => {
      if (!key.startsWith("invoice") || key === "invoiceSupplierName") return false;
      if (key === "invoiceSupplierId") return text(merged.invoiceSupplierId || merged.supplierId) !== text(target.invoiceSupplierId || target.supplierId);
      if (/Amount$|Rate$/.test(key)) return Number(merged[key] ?? 0) !== Number(target[key] ?? 0);
      if (key === "invoiceDate") return dateOnly(merged[key]) !== dateOnly(target[key]);
      return text(merged[key]) !== text(target[key]);
    });
    if (duplicate.length && invoiceChanged) throw new Error("该供应商发票涉及多个账期，请勾选相关账期使用“发票跨账期分摊”统一登记或修改，不能重复登记整票金额");
  }
  const assignmentFields = new Set(fields);
  const assignments = fields.map((key) => `${key} = :${key}`);
  for (const key of fields) values[key] = key === "period" ? normalizeCloudPeriod(merged[key]) : key.endsWith("TaxRate") ? rate(merged[key]) : ["paymentDate", "receivableDate", "invoiceDate"].includes(key) ? dateOnly(merged[key]) : ["paymentExchangeRate", "invoiceExchangeRate", "paymentNetAmount", "paymentTaxAmount", "paymentTotalAmount", "invoiceNetAmount", "invoiceTaxAmount", "invoiceTotalAmount"].includes(key) ? nullableNumber(merged[key]) : ["payerUnitId", "payerUnitName", "currency", "invoiceNo", "invoiceCurrency", "invoiceStatus"].includes(key) ? text(merged[key]) || null : key === "paid" ? (merged[key] ? 1 : 0) : merged[key];
  const setDerivedValue = (key: string, value: number | null) => {
    if (!assignmentFields.has(key)) { assignmentFields.add(key); assignments.push(`${key} = :${key}`); }
    values[key] = value;
  };
  const taxCalculations = new Map<CloudTaxGroup, ReturnType<typeof calculateCloudTaxGroup>>();
  for (const group of ["payment", "invoice"] as const) {
    const changedFields = changedCloudTaxFields(target ?? {}, merged, fields, group);
    const calculation = (group === "invoice" ? confirmedCloudInvoiceAmounts(merged, fields) : null) ?? calculateCloudTaxGroup(merged, group, changedFields);
    taxCalculations.set(group, calculation);
    const keys = CLOUD_TAX_GROUPS[group];
    if (calculation.source === "net-rate") {
      setDerivedValue(keys.taxKey, calculation.tax);
      setDerivedValue(keys.totalKey, calculation.total);
    } else if (calculation.source === "total") {
      setDerivedValue(keys.netKey, calculation.net);
      setDerivedValue(keys.taxKey, calculation.tax);
    } else if (calculation.source === "tax") {
      setDerivedValue(keys.totalKey, calculation.total);
    }
  }
  const paymentTaxValues = taxCalculations.get("payment") ?? calculateCloudTaxGroup(merged, "payment", []);
  const invoiceTaxValues = taxCalculations.get("invoice") ?? calculateCloudTaxGroup(merged, "invoice", []);
  if (actor) { assignments.push("updatedByUserId = :userId", "updatedByName = :userName"); values.userId = actor.userId; values.userName = actor.displayName; }
  if (target) {
    await executeRaw(`UPDATE merge_cloud_supplier_payments SET ${assignments.join(", ")} WHERE id = :id`, values);
  } else {
    await executeRaw(`INSERT INTO merge_cloud_supplier_payments
      (id,period,supplierId,supplierName,invoiceSupplierId,invoiceSupplierName,payerUnitId,payerUnitName,currency,paymentExchangeRate,paymentNetAmount,paymentTaxRate,paymentTaxAmount,paymentTotalAmount,paymentDate,receivableDate,
       invoiceNo,invoiceCurrency,invoiceExchangeRate,invoiceNetAmount,invoiceTaxRate,invoiceTaxAmount,invoiceTotalAmount,invoiceDate,invoiceStatus,paid,createdByUserId,createdByName,updatedByUserId,updatedByName)
      VALUES (:id,:period,:supplierId,:supplierName,:invoiceSupplierId,:invoiceSupplierName,:payerUnitId,:payerUnitName,:currency,:paymentExchangeRate,:paymentNetAmount,:paymentTaxRate,:paymentTaxAmount,:paymentTotalAmount,:paymentDate,:receivableDate,
       :invoiceNo,:invoiceCurrency,:invoiceExchangeRate,:invoiceNetAmount,:invoiceTaxRate,:invoiceTaxAmount,:invoiceTotalAmount,:invoiceDate,:invoiceStatus,:paid,:createdByUserId,:createdByName,:updatedByUserId,:updatedByName)`, {
      ...values,
      period: normalizeCloudPeriod(body.period), supplierId: text(body.supplierId) || null, supplierName: text(body.supplierName) || "未匹配供应商",
      invoiceSupplierId: text(merged.invoiceSupplierId) || null, invoiceSupplierName: text(merged.invoiceSupplierName) || null,
      payerUnitId: text(merged.payerUnitId) || null, payerUnitName: text(merged.payerUnitName) || null, currency: text(merged.currency) || null,
      paymentExchangeRate: nullableNumber(merged.paymentExchangeRate), paymentNetAmount: nullableNumber(merged.paymentNetAmount), paymentTaxRate: rate(merged.paymentTaxRate),
      paymentTaxAmount: paymentTaxValues.tax, paymentTotalAmount: paymentTaxValues.total, paymentDate: dateOnly(merged.paymentDate), receivableDate: dateOnly(merged.receivableDate),
      invoiceNo: text(merged.invoiceNo) || null, invoiceCurrency: text(merged.invoiceCurrency) || null, invoiceExchangeRate: nullableNumber(merged.invoiceExchangeRate), invoiceNetAmount: nullableNumber(merged.invoiceNetAmount), invoiceTaxRate: rate(merged.invoiceTaxRate),
      invoiceTaxAmount: invoiceTaxValues.tax, invoiceTotalAmount: invoiceTaxValues.total, invoiceDate: dateOnly(merged.invoiceDate),
      invoiceStatus: text(merged.invoiceStatus) || "not_issued", paid: merged.paid ? 1 : 0,
      createdByUserId: actor?.userId ?? null, createdByName: actor?.displayName ?? null, updatedByUserId: actor?.userId ?? null, updatedByName: actor?.displayName ?? null,
    });
  }
  // 顺带刷新该账期的应付快照：即使账期数据在本次功能上线前就已存在，保存付款信息后也会补齐。
  await syncCloudSupplierPaymentPeriods([text(target?.period) || text(body.period)]);
  return (await queryRowsRaw<Row>("SELECT * FROM merge_cloud_supplier_payments WHERE id = :id", { id: values.id }))[0] ?? null;
}

export const CLOUD_SUPPLIER_PAYABLE_COLUMNS = [
  "supplierPayableCurrency",
  "supplierPayableNetAmount",
  "supplierTaxRate",
  "supplierTaxAmount",
  "supplierPayableTotalAmount",
] as const;

const CLOUD_SUPPLIER_PAYMENT_USER_COLUMNS = [
  "invoiceSupplierId", "invoiceSupplierName",
  "payerUnitId", "payerUnitName", "currency", "paymentExchangeRate", "paymentNetAmount", "paymentTaxRate",
  "paymentTaxAmount", "paymentTotalAmount", "paymentDate", "receivableDate", "invoiceNo", "invoiceCurrency",
  "invoiceExchangeRate", "invoiceNetAmount", "invoiceTaxRate", "invoiceTaxAmount", "invoiceTotalAmount", "invoiceDate",
] as const;

/**
 * 汇总分组与付款行的匹配键：账期 + 供应商身份（有供应商 ID 用 ID，否则退回名称）。
 *
 * 账期必须参与匹配。付款行的唯一键是 (period, supplierId)，而汇总分组是按账期逐条来的：
 * 如果键里只有供应商，某账期的分组可能"吃掉"另一账期的付款行，更新时把那一行的 period
 * 改成当前账期，直接撞上 uk_cloud_supplier_payment_period
 * （Duplicate entry '202601-xxxx'，导入补充数据时会直接报错）。
 */
export function cloudSupplierPaymentMatchKey(row: Row) {
  const supplierId = text(row.supplierId);
  const supplier = supplierId ? `id:${supplierId}` : `name:${text(row.supplierName)}`;
  return `${normalizeCloudPeriod(row.period)}|${supplier}`;
}

/** 付款行上是否已有业务手工录入的实付/开票数据，重算汇总时不能静默删除。 */
export function cloudSupplierPaymentHasUserData(row: Row) {
  if (CLOUD_SUPPLIER_PAYMENT_USER_COLUMNS.some((key) => text(row[key]) !== "")) return true;
  if (Number(row.paid ?? 0) !== 0) return true;
  const invoiceStatus = text(row.invoiceStatus);
  return Boolean(invoiceStatus) && invoiceStatus !== "not_issued";
}

function cloudSupplierPaymentRowId(period: string, key: string) {
  const raw = `supplier-payment:${period}:${key}`;
  // id 列长度 80；超长名称用摘要收尾，避免截断后互相撞车。
  return raw.length <= 80 ? raw : `${raw.slice(0, 64)}:${createHash("sha1").update(raw).digest("hex").slice(0, 12)}`;
}

type CloudSupplierPaymentSyncResult = {
  periods: string[];
  created: number;
  updated: number;
  removed: number;
  cleared: number;
};

/**
 * 把指定账期的供应商应付汇总写回 merge_cloud_supplier_payments。
 *
 * - 账期数据（merge_cloud_rows）变化后调用，保证数据库里的应付字段与页面口径一致；
 * - 只写应付字段，不覆盖业务录入的实付、开票和付款状态；
 * - 账期中已不存在的供应商：没有任何实付/开票信息的汇总行直接删除，
 *   已录入过数据的行保留并清零应付金额。
 */
const CLOUD_SUPPLIER_PAYER_UNIT_KEY = "cloud.supplierPayerUnit";

type CloudSupplierPayerUnit = { id: string; name: string };

function parsePreferenceValue(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  if (typeof value === "string" && value.trim()) {
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }
  return {};
}

/**
 * 供应商付款的默认付款单位：优先取界面配置（merge_common_user_preferences 的 system 记录），
 * 未配置时退化为"表里最近一次非空的付款单位"，都没有则返回 null（不猜）。
 */
export async function getCloudSupplierPayerUnitDefault(): Promise<CloudSupplierPayerUnit | null> {
  const configured = (await queryRowsRaw<Row>(
    "SELECT preferenceValue FROM merge_common_user_preferences WHERE userId = 'system' AND preferenceKey = :key LIMIT 1",
    { key: CLOUD_SUPPLIER_PAYER_UNIT_KEY },
  ))[0];
  const parsed = parsePreferenceValue(configured?.preferenceValue);
  const configuredId = text(parsed.undertakingUnitId);
  if (configuredId) return { id: configuredId, name: text(parsed.undertakingUnitName) };

  const latest = (await queryRowsRaw<Row>(
    "SELECT payerUnitId, payerUnitName FROM merge_cloud_supplier_payments WHERE payerUnitId IS NOT NULL AND payerUnitId <> '' ORDER BY updatedAt DESC LIMIT 1",
  ))[0];
  if (!latest) return null;
  // 名称按 ID 取承接单位档案当前简称，档案改名后这里也要跟着变。
  const unit = await findCloudPartyMaster("undertakingUnit", latest.payerUnitId);
  return { id: text(latest.payerUnitId), name: unit?.name || text(latest.payerUnitName) };
}

/** 保存默认付款单位（承接单位），并立即把付款单位为空的付款记录补齐。 */
export async function setCloudSupplierPayerUnitDefault(undertakingUnitId: string) {
  const reference = text(undertakingUnitId);
  if (!reference) throw new Error("请选择默认付款单位");
  const unit = (await queryRowsRaw<Row>(
    "SELECT undertakingUnitId, COALESCE(NULLIF(shortName, ''), NULLIF(entityName, ''), NULLIF(name, ''), undertakingUnitCode) AS displayName FROM merge_common_undertaking_units WHERE undertakingUnitId = :reference OR undertakingUnitCode = :reference LIMIT 1",
    { reference },
  ))[0];
  if (!unit) throw new Error("承接单位不存在");
  const value = { undertakingUnitId: text(unit.undertakingUnitId), undertakingUnitName: text(unit.displayName) };
  const existing = (await queryRowsRaw<Row>(
    "SELECT internalId FROM merge_common_user_preferences WHERE userId = 'system' AND preferenceKey = :key LIMIT 1",
    { key: CLOUD_SUPPLIER_PAYER_UNIT_KEY },
  ))[0];
  if (existing) {
    await executeRaw(
      "UPDATE merge_common_user_preferences SET preferenceValue = :value WHERE userId = 'system' AND preferenceKey = :key",
      { key: CLOUD_SUPPLIER_PAYER_UNIT_KEY, value: JSON.stringify(value) },
    );
  } else {
    await executeRaw(
      "INSERT INTO merge_common_user_preferences (userId, preferenceKey, preferenceValue) VALUES ('system', :key, :value)",
      { key: CLOUD_SUPPLIER_PAYER_UNIT_KEY, value: JSON.stringify(value) },
    );
  }
  const filled = (await executeRaw(
    "UPDATE merge_cloud_supplier_payments SET payerUnitId = :unitId, payerUnitName = :unitName WHERE payerUnitId IS NULL OR payerUnitId = ''",
    { unitId: value.undertakingUnitId, unitName: value.undertakingUnitName },
  )) as { affectedRows?: number };
  return { ...value, filledRows: Number(filled?.affectedRows ?? 0) };
}

export async function syncCloudSupplierPaymentPeriods(periods: readonly string[]): Promise<CloudSupplierPaymentSyncResult> {
  const normalizedPeriods = Array.from(new Set(periods.map((period) => normalizeCloudPeriod(period)).filter(Boolean)));
  if (!normalizedPeriods.length) return { periods: [], created: 0, updated: 0, removed: 0, cleared: 0 };

  const [groupRows, paymentRows] = await Promise.all([
    queryRowsRaw<Row>(
      `SELECT period, supplierId, supplierName, ${CLOUD_SUPPLIER_PAYABLE_COLUMNS.join(", ")}
         FROM ${CLOUD_SUPPLIER_PAYMENT_GROUPS} g
        WHERE g.period IN (:periods)`,
      { periods: normalizedPeriods },
    ),
    queryRowsRaw<Row>(
      `SELECT id, period, supplierId, supplierName, paid, invoiceStatus, ${CLOUD_SUPPLIER_PAYMENT_USER_COLUMNS.join(", ")}
         FROM merge_cloud_supplier_payments
        WHERE ${CLOUD_PERIOD_SQL("period")} IN (:periods)`,
      { periods: normalizedPeriods },
    ),
  ]);

  const remaining = new Map<string, Row[]>();
  const defaultPayerUnit = await getCloudSupplierPayerUnitDefault();
  for (const row of paymentRows) {
    const key = cloudSupplierPaymentMatchKey(row);
    remaining.set(key, [...(remaining.get(key) ?? []), row]);
  }

  let created = 0;
  let updated = 0;
  for (const group of groupRows) {
    const key = cloudSupplierPaymentMatchKey(group);
    const period = normalizeCloudPeriod(group.period);
    const payable: Row = {
      period,
      supplierId: text(group.supplierId) || null,
      supplierName: text(group.supplierName) || "未匹配供应商",
      supplierPayableCurrency: text(group.supplierPayableCurrency) || "USD",
      supplierPayableNetAmount: nullableNumber(group.supplierPayableNetAmount),
      supplierTaxRate: rate(group.supplierTaxRate),
      supplierTaxAmount: nullableNumber(group.supplierTaxAmount),
      supplierPayableTotalAmount: nullableNumber(group.supplierPayableTotalAmount),
    };
    const queue = remaining.get(key);
    const existing = queue?.shift();
    if (queue && !queue.length) remaining.delete(key);
    if (existing) {
      await executeRaw(
        `UPDATE merge_cloud_supplier_payments
            SET period = :period, supplierId = :supplierId, supplierName = :supplierName,
                supplierPayableCurrency = :supplierPayableCurrency,
                supplierPayableNetAmount = :supplierPayableNetAmount,
                supplierTaxRate = :supplierTaxRate,
                supplierTaxAmount = :supplierTaxAmount,
                supplierPayableTotalAmount = :supplierPayableTotalAmount
                , payerUnitId = COALESCE(NULLIF(payerUnitId, ''), :defaultPayerUnitId)
                , payerUnitName = COALESCE(NULLIF(payerUnitName, ''), :defaultPayerUnitName)
          WHERE id = :id`,
        { ...payable, id: existing.id, defaultPayerUnitId: defaultPayerUnit?.id ?? null, defaultPayerUnitName: defaultPayerUnit?.name ?? null },
      );
      updated += 1;
      continue;
    }
    await executeRaw(
        `INSERT INTO merge_cloud_supplier_payments
         (id, period, supplierId, supplierName, supplierPayableCurrency, supplierPayableNetAmount,
          supplierTaxRate, supplierTaxAmount, supplierPayableTotalAmount, payerUnitId, payerUnitName)
       VALUES
         (:id, :period, :supplierId, :supplierName, :supplierPayableCurrency, :supplierPayableNetAmount,
          :supplierTaxRate, :supplierTaxAmount, :supplierPayableTotalAmount, :defaultPayerUnitId, :defaultPayerUnitName)`,
      { ...payable, id: cloudSupplierPaymentRowId(period, key), defaultPayerUnitId: defaultPayerUnit?.id ?? null, defaultPayerUnitName: defaultPayerUnit?.name ?? null },
    );
    created += 1;
  }

  let removed = 0;
  let cleared = 0;
  for (const row of [...remaining.values()].flat()) {
    if (cloudSupplierPaymentHasUserData(row)) {
      await executeRaw(
        `UPDATE merge_cloud_supplier_payments
            SET period = :period, supplierPayableNetAmount = 0, supplierTaxAmount = 0, supplierPayableTotalAmount = 0
          WHERE id = :id`,
        { id: row.id, period: normalizeCloudPeriod(row.period) },
      );
      cleared += 1;
    } else {
      await executeRaw("DELETE FROM merge_cloud_supplier_payments WHERE id = :id", { id: row.id });
      removed += 1;
    }
  }

  return { periods: normalizedPeriods, created, updated, removed, cleared };
}

/** 重算全部账期：服务映射会改变供应商归集，历史回填也走这里。 */
export async function syncAllCloudSupplierPayments() {
  const rows = await queryRowsRaw<{ period: string }>(`SELECT DISTINCT ${CLOUD_PERIOD_SQL("period")} AS period FROM merge_cloud_rows`);
  return syncCloudSupplierPaymentPeriods(rows.map((row) => text(row.period)).filter(Boolean));
}

async function resolveCloudPartner(kind: "customers" | "undertakingUnits", value: unknown) {
  const raw = text(value);
  if (!raw) return { id: null, name: "" };
  const candidates = Array.from(new Set([raw, raw.split(/\s+-\s+/)[0]?.trim() ?? raw]));
  const config = kind === "customers"
    ? { table: "merge_common_customers", id: "customerId", code: "customerCode", names: ["name", "nameCn", "shortName"] }
    : { table: "merge_common_undertaking_units", id: "undertakingUnitId", code: "undertakingUnitCode", names: ["name", "nameCn", "entityName", "shortName"] };
  const conditions = candidates.flatMap((_, index) => [`${config.id} = :value${index}`, `${config.code} = :value${index}`, ...config.names.map((field) => `${field} = :value${index}`)]);
  const values = Object.fromEntries(candidates.map((candidate, index) => [`value${index}`, candidate]));
  const rows = await queryRowsRaw<Row>(
    `SELECT ${config.id} AS id, ${config.code} AS code, ${config.names.map((field) => `${field} AS ${field}`).join(", ")}
       FROM ${config.table} WHERE status = 'active' AND (${conditions.join(" OR ")}) LIMIT 1`,
    values,
  );
  const match = rows[0];
  if (!match) return { id: null, name: "" };
  return { id: String(match.id), name: text(match.shortName) || text(match.nameCn) || text(match.entityName) || text(match.name) || text(match.code) };
}

export async function importCloudWorkbook(buffer: Buffer, fileName: string, period: string, actor: OperationActor | null) {
  const workbook = XLSX.read(buffer, { type: "buffer", cellDates: true });
  const sheet = workbook.Sheets[workbook.SheetNames[0]];
  if (!sheet) throw new Error("工作簿没有可导入的工作表");
  const raw = XLSX.utils.sheet_to_json<Record<string, unknown>>(sheet, { defval: "" });
  if (!raw.length) throw new Error("工作表没有数据");
  // 认不出来的列名单独收集：以前这类列会被静默丢弃，用户只看到"这个月是 0"，查不出原因。
  const unmappedHeaders = new Set<string>();
  const normalized = raw
    .map((source) => Object.fromEntries(Object.entries(source).map(([key, value]) => {
      const field = resolveCloudImportField(key, CLOUD_IMPORT_FIELD_BY_HEADER);
      if (field) return [field, value];
      // sheet_to_json 会给空列生成 __EMPTY 之类的占位键，不算"没识别的业务列"。
      if (key && !key.startsWith("__EMPTY") && !CLOUD_IGNORED_IMPORT_HEADERS.has(normalizeCloudImportHeader(key))) {
        unmappedHeaders.add(key);
      }
      return [key, value];
    })))
    .filter((source) => !isCloudImportNoteRow(source));
  if (!normalized.length) throw new Error("工作表没有可导入的账单数据");
  const accountMappings = await findCloudAccountMappings(normalized.map((source) => text(source.account)));
  const invalidRow = normalized.findIndex((source) => !text(source.account) || (!text(source.customer) && !getCloudAccountMapping(accountMappings, source.account)));
  if (invalidRow >= 0) {
    throw new Error(`第 ${invalidRow + 2} 行客户和华为ID不能为空，或该华为ID未配置服务映射`);
  }
  const resolvedPeriod = normalizeCloudPeriod(period || text(normalized[0]?.period) || currentCloudPeriod());
  const batchId = randomUUID();
  const batchCode = `HC-${resolvedPeriod.replace(/[^0-9]/g, "")}-${Date.now().toString().slice(-6)}`;
  await executeRaw(`INSERT INTO merge_cloud_import_batches (id,batchCode,period,fileName,rowCount,importedByUserId,importedByName) VALUES (:id,:batchCode,:period,:fileName,:rowCount,:userId,:userName)`, { id: batchId, batchCode, period: resolvedPeriod, fileName, rowCount: normalized.length, userId: actor?.userId ?? null, userName: actor?.displayName ?? null });
  const affectedPeriods = new Set<string>();
  // 先按账期把已有行捞出来，供"账期+账号"匹配：命中就更新，没命中才新增。
  const targetPeriods = Array.from(new Set(
    normalized
      .map((source) => normalizeCloudPeriod(text(source.period) || resolvedPeriod))
      .filter(Boolean),
  ));
  const existingRows = targetPeriods.length
    ? await queryRowsRaw<Row>(
      `SELECT id, period, account, confirmed FROM merge_cloud_rows WHERE ${CLOUD_PERIOD_SQL("period")} IN (:periods)`,
      { periods: targetPeriods },
    )
    : [];
  const existingByKey = new Map<string, Row>();
  for (const existing of existingRows) {
    existingByKey.set(`${normalizeCloudPeriod(existing.period)}|${text(existing.account)}`, existing);
  }
  let createdRows = 0;
  let updatedRows = 0;
  const skippedConfirmed: { period: string; account: string }[] = [];
  for (const source of normalized) {
    const account = text(source.account);
    const sourcePeriod = normalizeCloudPeriod(text(source.period) || resolvedPeriod);
    if (isCloudRowConfirmed(existingByKey.get(`${sourcePeriod}|${account}`)?.confirmed)) {
      skippedConfirmed.push({ period: sourcePeriod, account });
      continue;
    }
    const accountMapping = getCloudAccountMapping(accountMappings, account);
    const mappedSource = applyCloudAccountMapping(source, accountMapping);
    const supplierNet = nullableNumber(source.supplierPayableNetAmount) ?? 0;
    const supplierTaxRate = rate(source.supplierTaxRate, 0.16);
    const customerNet = nullableNumber(source.customerReceivableNetAmount) ?? 0;
    const customerTaxRate = rate(source.customerTaxRate);
    const collectionNet = nullableNumber(source.collectionNetAmount);
    const collectionTaxRate = rate(source.collectionTaxRate);
    const invoiceNet = nullableNumber(source.invoiceNetAmount);
    const invoiceTaxRate = rate(source.invoiceTaxRate);
    const supplierTax = taxAmount(supplierNet, supplierTaxRate, source.supplierTaxAmount);
    const customerTax = taxAmount(customerNet, customerTaxRate, source.customerReceivableTaxAmount);
    const collectionTax = taxAmount(collectionNet, collectionTaxRate, source.collectionTaxAmount);
    const invoiceTax = taxAmount(invoiceNet, invoiceTaxRate, source.invoiceTaxAmount);
    // 文件里没填结算毛利时，按 客户应收（不含税） − 供应商应付（不含税） 兜底计算；
    // 文件里有值就保留原值（实际存在带额外扣减的行，不能被公式覆盖）。
    const settlementGrossProfit = nullableNumber(source.settlementGrossProfit)
      ?? computeCloudSettlementGrossProfit({ customerReceivableNet: customerNet, supplierPayableNet: supplierNet })
      ?? 0;
    const supplierFlow = accountMapping ? [accountMapping.undertakingUnitName, accountMapping.supplierName] : text(source.supplierPayablePayer).split(/\s*(?:→|->)\s*/).filter(Boolean);
    const customerFlow = accountMapping ? [accountMapping.customerName, accountMapping.undertakingUnitName] : text(source.customerReceivablePayee).split(/\s*(?:→|->)\s*/).filter(Boolean);
    const collectionPayer = await resolveCloudPartner("customers", mappedSource.collectionPayer);
    const collectionPayee = await resolveCloudPartner("undertakingUnits", mappedSource.collectionPayee);
    const invoicePayer = await resolveCloudPartner("customers", mappedSource.invoicePayer);
    const invoicePayee = await resolveCloudPartner("undertakingUnits", mappedSource.invoicePayee);
    const row: Row = {
      id: randomUUID(), importBatchId: batchId, period: normalizeCloudPeriod(text(source.period) || resolvedPeriod), batchCode,
      mappingId: accountMapping?.mappingId ?? null, supplierId: accountMapping?.supplierId ?? null, supplierName: accountMapping?.supplierName ?? null,
      undertakingUnitId: accountMapping?.undertakingUnitId ?? null, customerId: accountMapping?.customerId ?? null,
      customer: text(mappedSource.customer), account, owner: text(source.owner), cloudReconciler: text(mappedSource.cloudReconciler) || text(source.owner),
      collectionEntity: text(source.collectionEntity), catalogAmount: nullableNumber(source.catalogAmount) ?? 0, partnerAmount: nullableNumber(source.partnerAmount),
      voucherCustomerAmount: nullableNumber(source.voucherCustomerAmount), voucherSupplierAmount: nullableNumber(source.voucherSupplierAmount),
      supplierPayablePayer: supplierFlow[0] || text(source.supplierPayablePayer) || "承接单位", supplierPayablePayee: supplierFlow[1] || text(source.supplierPayablePayee) || "供应商", supplierPayableNetAmount: supplierNet,
      supplierTaxRate, supplierTaxAmount: supplierTax, supplierPayableTotalAmount: totalAmount(supplierNet, supplierTax, source.supplierPayableTotalAmount), supplierPayable: supplierNet,
      customerReceivablePayer: text(mappedSource.customerReceivablePayer) || customerFlow[0] || text(source.customer), customerReceivablePayee: text(mappedSource.customerReceivablePayee) || customerFlow[1] || text(source.customerReceivablePayee) || "承接单位", customerReceivableNetAmount: customerNet,
      customerTaxRate, customerReceivableTaxAmount: customerTax, customerReceivableTotalAmount: totalAmount(customerNet, customerTax, source.customerReceivableTotalAmount), customerReceivable: customerNet,
      theoreticalGrossProfit: nullableNumber(source.theoreticalGrossProfit), settlementGrossProfit, grossProfit: settlementGrossProfit,
      calculationLogic: text(source.calculationLogic), customerDiscount: text(source.customerDiscount) || null, remark: text(source.remark),
      collectionInvoice: normalizeCloudInvoiceStatus(source.collectionInvoice) || "not_issued", collected: text(source.collected) === "是" || text(source.collected) === "1" ? 1 : 0,
       collectionPayer: collectionPayer.name || text(mappedSource.collectionPayer), collectionPayee: collectionPayee.name || text(mappedSource.collectionPayee), collectionPayerCustomerId: collectionPayer.id, collectionPayeeUndertakingUnitId: collectionPayee.id, collectionCurrency: text(source.collectionCurrency),
      collectionExchangeRate: nullableNumber(source.collectionExchangeRate),
       collectionNetAmount: collectionNet, collectionTaxRate, collectionTaxAmount: collectionTax, collectionTotalAmount: totalAmount(collectionNet, collectionTax, source.collectionTotalAmount), collectionDate: dateOnly(source.collectionDate), bankSerialNo: normalizeBankSerialNo(source.bankSerialNo == null ? null : String(source.bankSerialNo)), receivableDate: dateOnly(source.receivableDate),
       invoiceNo: text(source.invoiceNo), invoiceCurrency: text(source.invoiceCurrency), invoicePayer: invoicePayer.name || text(mappedSource.invoicePayer), invoicePayee: invoicePayee.name || text(mappedSource.invoicePayee), invoicePayerCustomerId: invoicePayer.id, invoicePayeeUndertakingUnitId: invoicePayee.id,
      invoiceNetAmount: invoiceNet, invoiceTaxRate, invoiceTaxAmount: invoiceTax, invoiceTotalAmount: totalAmount(invoiceNet, invoiceTax, source.invoiceTotalAmount), invoiceDate: dateOnly(source.invoiceDate),
      invoiceExchangeRate: nullableNumber(source.invoiceExchangeRate),
      createdByUserId: actor?.userId ?? null, createdByName: actor?.displayName ?? null, updatedByUserId: actor?.userId ?? null, updatedByName: actor?.displayName ?? null,
    };
    const rowKey = `${text(row.period)}|${account}`;
    const existingRow = existingByKey.get(rowKey);
    if (existingRow) {
      // 只更新文件里确实给了值的字段：空的单元格保持库里原值，
      // 避免用导入文件的空白把已经录入的实收/开票等信息抹掉。
      const providedFields = new Set(["mappingId", "supplierId", "supplierName", "undertakingUnitId", "customerId"]);
      for (const [sourceKey, sourceValue] of Object.entries(source)) {
        if (sourceValue === null || sourceValue === undefined || String(sourceValue).trim() === "") continue;
        const field = resolveCloudImportField(sourceKey, CLOUD_IMPORT_FIELD_BY_HEADER) ?? sourceKey;
        if (field in row && field !== "id") providedFields.add(field);
      }
      const assignments = [...providedFields].map((field) => `\`${field}\` = :${field}`);
      const updateValues: Row = { id: existingRow.id };
      for (const field of providedFields) updateValues[field] = row[field];
      // customerReceivable / supplierPayable 是历史别名列，跟着未税金额一起同步。
      assignments.push("`customerReceivable` = :customerReceivable", "`supplierPayable` = :supplierPayable");
      updateValues.customerReceivable = row.customerReceivable;
      updateValues.supplierPayable = row.supplierPayable;
      // grossProfit 与 settlementGrossProfit 在库里是同一个口径，两者一起改。
      if (providedFields.has("settlementGrossProfit")) {
        assignments.push("`grossProfit` = :grossProfit");
        updateValues.grossProfit = row.grossProfit;
      }
      if (actor) {
        assignments.push("`updatedByUserId` = :userId", "`updatedByName` = :userName");
        updateValues.userId = actor.userId;
        updateValues.userName = actor.displayName;
      }
      const updated = await withTransaction(async (connection) => {
        // 导入期间可能有人确认账单；锁定行后再检查，防止覆盖刚确认的数据。
        const current = (await queryRowsInTransaction<Row>(connection, "SELECT confirmed FROM merge_cloud_rows WHERE id = :id FOR UPDATE", { id: existingRow.id }))[0];
        if (!current) throw new Error(`账单 ${text(row.period)} / ${account} 已被删除，请刷新后重试`);
        if (isCloudRowConfirmed(current.confirmed)) return false;
        if (CLOUD_INVOICE_EDIT_FIELDS.some(field => providedFields.has(field)) && (await statementInvoiceEntries("cloud_row", [String(existingRow.id)], connection)).length > 1) {
          throw new Error(`账单 ${text(row.period)} / ${account} 关联多张发票，请去掉导入文件的开票字段，避免覆盖发票合计`);
        }
        await executeInTransaction(connection, `UPDATE merge_cloud_rows SET ${assignments.join(", ")} WHERE id = :id`, updateValues);
        return true;
      });
      if (!updated) {
        skippedConfirmed.push({ period: text(row.period), account });
        continue;
      }
      updatedRows += 1;
      affectedPeriods.add(text(row.period));
      continue;
    }
    await executeRaw(`INSERT INTO merge_cloud_rows
      (id,importBatchId,period,batchCode,mappingId,supplierId,supplierName,undertakingUnitId,customerId,customer,account,owner,cloudReconciler,collectionEntity,catalogAmount,partnerAmount,voucherCustomerAmount,voucherSupplierAmount,
       supplierPayablePayer,supplierPayablePayee,supplierPayableNetAmount,supplierTaxRate,supplierTaxAmount,supplierPayableTotalAmount,supplierPayable,
       customerReceivablePayer,customerReceivablePayee,customerReceivableNetAmount,customerTaxRate,customerReceivableTaxAmount,customerReceivableTotalAmount,customerReceivable,
       theoreticalGrossProfit,settlementGrossProfit,grossProfit,calculationLogic,customerDiscount,remark,collectionInvoice,collected,collectionPayer,collectionPayee,collectionPayerCustomerId,collectionPayeeUndertakingUnitId,collectionCurrency,collectionExchangeRate,
       collectionNetAmount,collectionTaxRate,collectionTaxAmount,collectionTotalAmount,collectionDate,bankSerialNo,receivableDate,invoiceNo,invoiceCurrency,invoicePayer,invoicePayee,invoicePayerCustomerId,invoicePayeeUndertakingUnitId,invoiceNetAmount,invoiceTaxRate,
       invoiceTaxAmount,invoiceTotalAmount,invoiceExchangeRate,invoiceDate,createdByUserId,createdByName,updatedByUserId,updatedByName)
      VALUES (:id,:importBatchId,:period,:batchCode,:mappingId,:supplierId,:supplierName,:undertakingUnitId,:customerId,:customer,:account,:owner,:cloudReconciler,:collectionEntity,:catalogAmount,:partnerAmount,:voucherCustomerAmount,:voucherSupplierAmount,
       :supplierPayablePayer,:supplierPayablePayee,:supplierPayableNetAmount,:supplierTaxRate,:supplierTaxAmount,:supplierPayableTotalAmount,:supplierPayable,
       :customerReceivablePayer,:customerReceivablePayee,:customerReceivableNetAmount,:customerTaxRate,:customerReceivableTaxAmount,:customerReceivableTotalAmount,:customerReceivable,
        :theoreticalGrossProfit,:settlementGrossProfit,:grossProfit,:calculationLogic,:customerDiscount,:remark,:collectionInvoice,:collected,:collectionPayer,:collectionPayee,:collectionPayerCustomerId,:collectionPayeeUndertakingUnitId,:collectionCurrency,:collectionExchangeRate,
        :collectionNetAmount,:collectionTaxRate,:collectionTaxAmount,:collectionTotalAmount,:collectionDate,:bankSerialNo,:receivableDate,:invoiceNo,:invoiceCurrency,:invoicePayer,:invoicePayee,:invoicePayerCustomerId,:invoicePayeeUndertakingUnitId,:invoiceNetAmount,:invoiceTaxRate,
       :invoiceTaxAmount,:invoiceTotalAmount,:invoiceExchangeRate,:invoiceDate,:createdByUserId,:createdByName,:updatedByUserId,:updatedByName)`, row);
    existingByKey.set(rowKey, { id: row.id });
    createdRows += 1;
    affectedPeriods.add(text(row.period));
  }
  // 账期一旦导入完成，立即生成该账期的供应商应付汇总，不再等到点击开票/付款。
  await syncCloudSupplierPaymentPeriods([...affectedPeriods]);
  return {
    batchId,
    batchCode,
    period: resolvedPeriod,
    rowCount: normalized.length,
    created: createdRows,
    updated: updatedRows,
    skippedConfirmed,
    unmappedHeaders: [...unmappedHeaders],
  };
}

function isCloudImportNoteRow(row: Record<string, unknown>) {
  const values = Object.values(row).map(text).filter(Boolean);
  if (!values.length) return true;
  if (values.every((value) => value === "必填" || value === "可选" || value.startsWith("必填：") || value.startsWith("可选："))) return true;
  // 模板底部常见的"合计/统计"行：只有金额、既没有账期也没有华为ID，不可能是账单数据。
  // 以前这种行会直接报"客户和华为ID不能为空"，导致业务自己的模板没法原样导入。
  return !text(row.period) && !text(row.account);
}

export async function listCloudAttachments(ownerType: string, ownerId: string) {
  return queryRowsRaw<Row>("SELECT id,ownerType,ownerId,fileName,fileType,fileSize,uploadedByName,uploadedAt FROM merge_cloud_attachments WHERE ownerType = :ownerType AND ownerId = :ownerId ORDER BY uploadedAt DESC", { ownerType, ownerId });
}

export async function addCloudAttachment(ownerType: string, ownerId: string, file: { fileName: string; fileType: string; fileSize: number; dataUrl: string }, actor: OperationActor | null) {
  return addCloudAttachmentRecord(ownerType, ownerId, file, actor);
}

/** 云附件入库（统一走这里，方便 OBS 与数据库两种存放方式并存）。 */
async function addCloudAttachmentRecord(
  ownerType: string,
  ownerId: string,
  file: { fileName: string; fileType: string; fileSize: number; dataUrl: string | null; storageProvider?: string; storageKey?: string | null },
  actor: OperationActor | null,
) {
  const id = randomUUID();
  await executeRaw(`INSERT INTO merge_cloud_attachments (id,ownerType,ownerId,fileName,fileType,fileSize,dataUrl,storageProvider,storageKey,uploadedByUserId,uploadedByName)
    VALUES (:id,:ownerType,:ownerId,:fileName,:fileType,:fileSize,:dataUrl,:storageProvider,:storageKey,:userId,:userName)`, {
    id, ownerType, ownerId, ...file,
    storageProvider: file.storageProvider ?? "db",
    storageKey: file.storageKey ?? null,
    userId: actor?.userId ?? null,
    userName: actor?.displayName ?? null,
  });
  // 带上 storageProvider/storageKey：调用方（例如飞书审批回传发票）要拿它去写发票记录的文件索引
  return (await queryRowsRaw<Row>(
    "SELECT id,ownerType,ownerId,fileName,fileType,fileSize,storageProvider,storageKey,uploadedByName,uploadedAt FROM merge_cloud_attachments WHERE id = :id",
    { id },
  ))[0] ?? null;
}

/** 云附件上传：先落 OBS（启用时），再写索引；OBS 不可用时回落到原来的 base64 入库。 */
export async function storeCloudAttachment(
  ownerType: string,
  ownerId: string,
  file: { fileName: string; fileType: string; bytes: Buffer },
  actor: OperationActor | null,
) {
  const { resolveCloudAttachmentContext, storeFile } = await import("./file-storage-service");
  const attachmentId = randomUUID();
  const stored = await storeFile({
    context: await resolveCloudAttachmentContext(ownerType, ownerId),
    attachmentId,
    fileName: file.fileName,
    fileType: file.fileType,
    bytes: file.bytes,
    isInvoice: ["invoice", "crm_invoice", "supplier_payment", "service_fee_invoice"].includes(ownerType) || /发票|invoice/i.test(file.fileName),
  });
  return addCloudAttachmentRecord(
    ownerType,
    ownerId,
    {
      fileName: stored.fileName.slice(0, 255),
      fileType: file.fileType,
      fileSize: file.bytes.length,
      dataUrl: stored.provider === "db" ? `data:${file.fileType};base64,${file.bytes.toString("base64")}` : null,
      storageProvider: stored.provider,
      storageKey: stored.storageKey,
    },
    actor,
  );
}

export async function findCloudAttachment(id: string) {
  return (await queryRowsRaw<Row>("SELECT * FROM merge_cloud_attachments WHERE id = :id", { id }))[0] ?? null;
}

export async function deleteCloudAttachment(id: string) {
  await executeRaw("DELETE FROM merge_cloud_attachments WHERE id = :id", { id });
}
