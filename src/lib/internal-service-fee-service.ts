import { type Row } from "./db";
import { feeExecute as execute, feeQuery as queryRows, withInternalFeeTransaction } from "./internal-service-fee-db";
import { assertJcReadyToArchive, freezeJcMonth, hasJcEnrollment, jcSourceLedgerId, regenerateJcComponents } from "./internal-service-fee-jc-service";
import { parseJcMonth } from "./internal-service-fee-jc-workflow";
import { normalizeCurrencyCode, resolveExchangeRate } from "./exchange-rate-service";
import { cachedInternalServiceFeeRead } from "./internal-service-fee-cache";
import { DEFAULT_PAGE_SIZE, normalizePageSize } from "./pagination";
import { appendTableFilterOptionConditions, appendTableInFilter, formatTableDateExpression, getTableFilterOptionsOrderBy, getTableSort, listSqlFilterOptions } from "./table-query";
import {
  buildInternalServiceFeeSchedule,
  firstDayOfMonth,
  type InternalServiceAdjustment,
  type InternalServicePricingAdjustment,
  type InternalServiceLedgerInput,
  type InternalServiceMonthlyRow,
} from "./internal-service-fee-workflow";

type LedgerRow = InternalServiceLedgerInput & {
  internalServiceFeeTotal?: number;
  first24MonthPrice?: number;
  next36MonthPrice?: number;
  procurementCurrency?: string;
};

/**
 * 承接单位 / 供应商 / 客户在列表、筛选、排序里统一按“简称”取数。
 * 取不到简称时依次退回全称、编码，避免档案没录简称时列变空白。
 * 与 src/lib/party-display.ts 的展示口径保持一致。
 */
function partyShortNameExpression(party: "supplier" | "undertakingUnit" | "customer", idExpression: string) {
  const config = {
    supplier: { table: "merge_common_suppliers", idColumn: "supplierId", codeColumn: "supplierCode", nameColumns: ["shortName", "nameCn"] },
    undertakingUnit: { table: "merge_common_undertaking_units", idColumn: "undertakingUnitId", codeColumn: "undertakingUnitCode", nameColumns: ["shortName", "entityName", "name"] },
    customer: { table: "merge_common_customers", idColumn: "customerId", codeColumn: "customerCode", nameColumns: ["shortName", "nameCn", "name"] },
  }[party];
  const names = config.nameColumns.map((column) => `NULLIF(party.${column}, '')`).join(", ");
  return `(SELECT COALESCE(${names}, party.${config.codeColumn}) FROM ${config.table} party WHERE party.${config.idColumn} = ${idExpression} OR party.${config.codeColumn} = ${idExpression} LIMIT 1)`;
}

function partyCodeExpression(party: "supplier" | "undertakingUnit" | "customer", idExpression: string) {
  const config = {
    supplier: { table: "merge_common_suppliers", idColumn: "supplierId", codeColumn: "supplierCode" },
    undertakingUnit: { table: "merge_common_undertaking_units", idColumn: "undertakingUnitId", codeColumn: "undertakingUnitCode" },
    customer: { table: "merge_common_customers", idColumn: "customerId", codeColumn: "customerCode" },
  }[party];
  return `COALESCE((SELECT COALESCE(NULLIF(party.${config.codeColumn}, ''), ${idExpression}) FROM ${config.table} party WHERE party.${config.idColumn} = ${idExpression} OR party.${config.codeColumn} = ${idExpression} LIMIT 1), ${idExpression}, '')`;
}

function internalServicePartyNameExpressions(ids: { supplierId: string; undertakingUnitId: string; customerId: string }) {
  return {
    supplierName: `COALESCE(${partyShortNameExpression("supplier", ids.supplierId)}, ${ids.supplierId}, '')`,
    undertakingUnitName: `COALESCE(${partyShortNameExpression("undertakingUnit", ids.undertakingUnitId)}, ${ids.undertakingUnitId}, '')`,
    customerName: `COALESCE(${partyShortNameExpression("customer", ids.customerId)}, ${ids.customerId}, '')`,
  };
}

function internalServicePartyDisplayExpressions(ids: { supplierId: string; undertakingUnitId: string; customerId: string }) {
  return {
    supplierCode: partyCodeExpression("supplier", ids.supplierId),
    undertakingUnitCode: partyCodeExpression("undertakingUnit", ids.undertakingUnitId),
    customerCode: partyCodeExpression("customer", ids.customerId),
    ...internalServicePartyNameExpressions(ids),
  };
}

const AVAILABLE_REVENUE_INCLUDING_TAX = `(
  SELECT COALESCE(SUM(monthly.monthlyTotalAmount), 0)
  FROM monthlybillingwriteoffs monthly
  WHERE monthly.ledgerId = billing.ledgerId
)`;
const AVAILABLE_REVENUE_EXCLUDING_TAX = `ROUND(COALESCE(${AVAILABLE_REVENUE_INCLUDING_TAX}, 0) / (1 + COALESCE(country.vatRate, billing.vatRate, 0)), 2)`;
const AVAILABLE_PROCUREMENT_CURRENCY = "UPPER(COALESCE(NULLIF(purchaseItem.currency, ''), billing.contractCurrency))";
const AVAILABLE_PROCUREMENT_TO_CONTRACT_RATE = `(
  CASE
    WHEN ${AVAILABLE_PROCUREMENT_CURRENCY} = UPPER(billing.contractCurrency) THEN 1
    ELSE COALESCE(
      (
        SELECT direct_rate.rate
        FROM merge_common_exchange_rates direct_rate
        WHERE UPPER(direct_rate.sourceCurrency) = ${AVAILABLE_PROCUREMENT_CURRENCY}
          AND UPPER(direct_rate.targetCurrency) = UPPER(billing.contractCurrency)
          AND direct_rate.periodMonth <= DATE_FORMAT(billing.startMonth, '%Y-%m')
        ORDER BY direct_rate.periodMonth DESC
        LIMIT 1
      ),
      1 / NULLIF((
        SELECT inverse_rate.rate
        FROM merge_common_exchange_rates inverse_rate
        WHERE UPPER(inverse_rate.sourceCurrency) = UPPER(billing.contractCurrency)
          AND UPPER(inverse_rate.targetCurrency) = ${AVAILABLE_PROCUREMENT_CURRENCY}
          AND inverse_rate.periodMonth <= DATE_FORMAT(billing.startMonth, '%Y-%m')
        ORDER BY inverse_rate.periodMonth DESC
        LIMIT 1
      ), 0)
    )
  END
)`;
const AVAILABLE_PROCUREMENT_COST = `ROUND(
  COALESCE(billing.quantity, 0)
  * (COALESCE(purchaseItem.taxExcludedUnitPrice, billing.taxExcludedUnitPrice, 0)
     + COALESCE(purchaseItem.taxSurcharge, billing.taxSurcharge, 0))
  * ${AVAILABLE_PROCUREMENT_TO_CONTRACT_RATE},
  2
)`;
const AVAILABLE_PARTY_IDS = {
  supplierId: "COALESCE(NULLIF(billing.supplierId, ''), requestItem.supplierId, requestByBusinessKey.supplierId)",
  undertakingUnitId: "COALESCE(NULLIF(billing.undertakingUnitId, ''), requestItem.undertakingUnitId, requestByBusinessKey.undertakingUnitId)",
  customerId: "COALESCE(NULLIF(billing.customerId, ''), requestItem.customerId, requestByBusinessKey.customerId)",
};

export async function getInternalServiceInitializationSummary() {
  return cachedInternalServiceFeeRead("summary:initialization", 60_000, async () => {
    const [summary] = await queryRows<{totalLedgers:number;initializedLedgers:number;pendingLedgers:number;monthlyRows:number}>(`
      SELECT COUNT(*) AS totalLedgers,COALESCE(SUM(i.ledgerId IS NOT NULL),0) AS initializedLedgers,
        COALESCE(SUM(i.ledgerId IS NULL),0) AS pendingLedgers,
        (SELECT COUNT(*) FROM monthlyinternalservicefees) AS monthlyRows
      FROM billinginstanceledgers b LEFT JOIN internalserviceledgers i ON i.ledgerId=b.ledgerId`);
    return Object.fromEntries(Object.entries(summary).map(([key,value])=>[key,Number(value)]));
  });
}

export async function syncInternalServiceLedgers(ledgerIds?: string[]) {
  const requestedLedgerIds = Array.from(new Set((ledgerIds ?? []).map((ledgerId) => ledgerId.trim()).filter(Boolean)));
  const ledgers = await queryRows<LedgerRow>(
    `
      SELECT
        billing.ledgerId, billing.countryCode, billing.batchName, billing.requestNo, billing.poNo, billing.deviceCode, billing.modelCode, billing.nameEn,
        COALESCE(NULLIF(billing.supplierId, ''), requestItem.supplierId, requestByBusinessKey.supplierId) AS supplierId,
        COALESCE(NULLIF(billing.undertakingUnitId, ''), requestItem.undertakingUnitId, requestByBusinessKey.undertakingUnitId) AS undertakingUnitId,
        COALESCE(NULLIF(billing.customerId, ''), requestItem.customerId, requestByBusinessKey.customerId) AS customerId,
        billing.quantity, billing.contractCurrency AS currency, COALESCE(country.vatRate, billing.vatRate, 0) AS vatRate, billing.first24MonthPrice, billing.next36MonthPrice,
        COALESCE(purchaseItem.taxExcludedUnitPrice, billing.taxExcludedUnitPrice, 0) AS procurementTaxExcludedUnitPrice,
        COALESCE(purchaseItem.taxSurcharge, billing.taxSurcharge, 0) AS procurementTaxSurcharge,
        DATE_FORMAT(billing.startMonth, '%Y-%m-%d') AS startMonth
      FROM billinginstanceledgers billing
      LEFT JOIN countries country ON country.code = billing.countryCode
      LEFT JOIN purchaseorderitems purchaseItem ON purchaseItem.id = billing.purchaseOrderItemId
      LEFT JOIN requestitems requestItem ON requestItem.id = purchaseItem.requestItemId
      LEFT JOIN requestitems requestByBusinessKey ON requestByBusinessKey.requestNo = billing.requestNo AND requestByBusinessKey.deviceCode = billing.deviceCode
      ${requestedLedgerIds.length ? "WHERE billing.ledgerId IN (:ledgerIds)" : ""}
    `,
    requestedLedgerIds.length ? { ledgerIds: requestedLedgerIds } : {},
  );
  for (const ledger of ledgers) await regenerateInternalServiceLedger(ledger.ledgerId);
  return { count: ledgers.length };
}

export async function listAvailableInternalServiceLedgers(searchParams: URLSearchParams) {
  const keyword = searchParams.get("keyword")?.trim();
  const requestedPage = Math.max(1, Math.floor(Number(searchParams.get("page") ?? 1) || 1));
  const pageSize = normalizePageSize(Number(searchParams.get("pageSize") ?? DEFAULT_PAGE_SIZE));
  const conditions = ["internal.ledgerId IS NULL"];
  const params: Row = {};
  if (keyword) {
    conditions.push("(billing.requestNo LIKE :keyword OR billing.poNo LIKE :keyword OR billing.deviceCode LIKE :keyword OR billing.batchName LIKE :keyword)");
    params.keyword = `%${keyword}%`;
  }
  const filterExpressions: Record<string, string> = {
    countryCode: "billing.countryCode", batchName: "billing.batchName", requestNo: "billing.requestNo", poNo: "billing.poNo",
    deviceCode: "billing.deviceCode", modelCode: "billing.modelCode", nameEn: "billing.nameEn", quantity: "billing.quantity", currency: "billing.contractCurrency",
    revenueExcludingTax: AVAILABLE_REVENUE_EXCLUDING_TAX, procurementCost: AVAILABLE_PROCUREMENT_COST,
    expectedInternalServiceFee: `${AVAILABLE_REVENUE_EXCLUDING_TAX} - ${AVAILABLE_PROCUREMENT_COST}`,
    ...internalServicePartyNameExpressions(AVAILABLE_PARTY_IDS),
  };
  for (const [field, expression] of Object.entries(filterExpressions)) appendTableInFilter(conditions, params, expression, field, searchParams, "internalAvailable");
  const where = `WHERE ${conditions.join(" AND ")}`;
  const requestedSort = getTableSort(searchParams, filterExpressions);
  const sourceFrom = `
      FROM billinginstanceledgers billing
      LEFT JOIN internalserviceledgers internal ON internal.ledgerId = billing.ledgerId
      LEFT JOIN countries country ON country.code = billing.countryCode
      LEFT JOIN purchaseorderitems purchaseItem ON purchaseItem.id = billing.purchaseOrderItemId
      LEFT JOIN requestitems requestItem ON requestItem.id = purchaseItem.requestItemId
      LEFT JOIN requestitems requestByBusinessKey ON requestByBusinessKey.requestNo = billing.requestNo AND requestByBusinessKey.deviceCode = billing.deviceCode
      ${where}
  `;
  const party = internalServicePartyDisplayExpressions(AVAILABLE_PARTY_IDS);
  const selectRows = (rowsPage: number) => queryRows<Row>(
    `
      SELECT billing.ledgerId, billing.countryCode, billing.batchName, billing.requestNo, billing.poNo,
        billing.deviceCode, billing.modelCode, billing.nameEn,
        COALESCE(NULLIF(billing.supplierId, ''), requestItem.supplierId, requestByBusinessKey.supplierId) AS supplierId,
        COALESCE(NULLIF(billing.undertakingUnitId, ''), requestItem.undertakingUnitId, requestByBusinessKey.undertakingUnitId) AS undertakingUnitId,
        COALESCE(NULLIF(billing.customerId, ''), requestItem.customerId, requestByBusinessKey.customerId) AS customerId,
        ${party.supplierCode} AS supplierCode, ${party.supplierName} AS supplierName,
        ${party.undertakingUnitCode} AS undertakingUnitCode, ${party.undertakingUnitName} AS undertakingUnitName,
        ${party.customerCode} AS customerCode, ${party.customerName} AS customerName,
        billing.quantity, billing.contractCurrency AS currency,
        COALESCE(purchaseItem.taxExcludedUnitPrice, billing.taxExcludedUnitPrice, 0) AS taxExcludedUnitPrice,
        COALESCE(purchaseItem.taxSurcharge, billing.taxSurcharge, 0) AS taxSurcharge, COALESCE(country.vatRate, billing.vatRate, 0) AS vatRate, billing.startMonth,
        ${AVAILABLE_REVENUE_INCLUDING_TAX} AS revenueIncludingTax,
        ${AVAILABLE_REVENUE_EXCLUDING_TAX} AS revenueExcludingTax,
        ROUND(COALESCE(billing.quantity, 0) * (COALESCE(purchaseItem.taxExcludedUnitPrice, billing.taxExcludedUnitPrice, 0) + COALESCE(purchaseItem.taxSurcharge, billing.taxSurcharge, 0)), 2) AS procurementCost,
        ROUND(${AVAILABLE_REVENUE_EXCLUDING_TAX} - COALESCE(billing.quantity, 0) * (COALESCE(purchaseItem.taxExcludedUnitPrice, billing.taxExcludedUnitPrice, 0) + COALESCE(purchaseItem.taxSurcharge, billing.taxSurcharge, 0)), 2) AS expectedInternalServiceFee
      ${sourceFrom}
      ${requestedSort || "ORDER BY billing.createdAt DESC"}
      LIMIT :limit OFFSET :offset
    `,
    { ...params, limit: pageSize, offset: (rowsPage - 1) * pageSize },
  );
  const [countRows, initialRows] = await Promise.all([
    queryRows<{ total: number }>(`SELECT COUNT(*) AS total ${sourceFrom}`, params),
    selectRows(requestedPage),
  ]);
  const [{ total: totalValue }] = countRows;
  const total = Number(totalValue ?? 0);
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const page = Math.min(requestedPage, totalPages);
  const rows = page === requestedPage ? initialRows : await selectRows(page);
  return { rows, total, page, pageSize, totalPages };
}

export async function listAvailableInternalServiceFilterOptions(searchParams: URLSearchParams) {
  const expressions: Record<string, string> = {
    countryCode: "billing.countryCode", batchName: "billing.batchName", requestNo: "billing.requestNo", poNo: "billing.poNo",
    deviceCode: "billing.deviceCode", modelCode: "billing.modelCode", nameEn: "billing.nameEn", quantity: "billing.quantity", currency: "billing.contractCurrency",
    revenueExcludingTax: AVAILABLE_REVENUE_EXCLUDING_TAX, procurementCost: AVAILABLE_PROCUREMENT_COST,
    expectedInternalServiceFee: `${AVAILABLE_REVENUE_EXCLUDING_TAX} - ${AVAILABLE_PROCUREMENT_COST}`,
    ...internalServicePartyNameExpressions(AVAILABLE_PARTY_IDS),
  };
  return cachedInternalServiceFeeRead(`options:available:${searchParams.toString()}`, 300_000, () =>
    listSqlFilterOptions({
      expressions,
      searchParams,
      from: `billinginstanceledgers billing
        LEFT JOIN internalserviceledgers internal ON internal.ledgerId = billing.ledgerId
        LEFT JOIN countries country ON country.code = billing.countryCode
        LEFT JOIN purchaseorderitems purchaseItem ON purchaseItem.id = billing.purchaseOrderItemId
        LEFT JOIN requestitems requestItem ON requestItem.id = purchaseItem.requestItemId
        LEFT JOIN requestitems requestByBusinessKey ON requestByBusinessKey.requestNo = billing.requestNo AND requestByBusinessKey.deviceCode = billing.deviceCode`,
      conditions: ["internal.ledgerId IS NULL"],
    }),
  );
}

export async function listInternalServiceAdjustments(searchParams: URLSearchParams) {
  const keyword = searchParams.get("keyword")?.trim();
  const requestedPage = Math.max(1, Math.floor(Number(searchParams.get("page") ?? 1) || 1));
  const pageSize = normalizePageSize(Number(searchParams.get("pageSize") ?? DEFAULT_PAGE_SIZE));
  const conditions: string[] = [];
  const params: Row = {};
  if (keyword) {
    conditions.push("(adjustmentNo LIKE :keyword OR requestNo LIKE :keyword OR poNo LIKE :keyword OR deviceCode LIKE :keyword)");
    params.keyword = `%${keyword}%`;
  }
  const filterExpressions: Record<string, string> = {
    adjustmentNo: "adjustmentNo", countryCode: "countryCode", batchName: "batchName", requestNo: "requestNo", poNo: "poNo", deviceCode: "deviceCode",
    startMonth: formatTableDateExpression("startMonth"), endMonth: formatTableDateExpression("endMonth"), monthlyAmount: "monthlyAmount", reason: "reason", status: "status", confirmedAt: formatTableDateExpression("confirmedAt"), createdAt: formatTableDateExpression("createdAt"), updatedAt: formatTableDateExpression("updatedAt"),
    ...internalServicePartyNameExpressions({ supplierId: "supplierId", undertakingUnitId: "undertakingUnitId", customerId: "customerId" }),
  };
  for (const [field, expression] of Object.entries(filterExpressions)) appendTableInFilter(conditions, params, expression, field, searchParams, "internalAdjustment");
  const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
  const party = internalServicePartyDisplayExpressions({ supplierId: "supplierId", undertakingUnitId: "undertakingUnitId", customerId: "customerId" });
  const selectRows = (rowsPage: number) => queryRows<Row>(
    `
      SELECT adjustmentNo, ledgerId, countryCode, batchName, requestNo, poNo, deviceCode,
        supplierId, undertakingUnitId, customerId,
        ${party.supplierCode} AS supplierCode, ${party.supplierName} AS supplierName,
        ${party.undertakingUnitCode} AS undertakingUnitCode, ${party.undertakingUnitName} AS undertakingUnitName,
        ${party.customerCode} AS customerCode, ${party.customerName} AS customerName,
        DATE_FORMAT(startMonth, '%Y-%m-%d') AS startMonth,
        DATE_FORMAT(endMonth, '%Y-%m-%d') AS endMonth, monthlyAmount, reason, status,
        DATE_FORMAT(confirmedAt, '%Y-%m-%d') AS confirmedAt,
        DATE_FORMAT(createdAt, '%Y-%m-%d') AS createdAt,
        DATE_FORMAT(updatedAt, '%Y-%m-%d') AS updatedAt
      FROM internalservicefeeadjustments
      ${where}
      ${getTableSort(searchParams, filterExpressions) || "ORDER BY confirmedAt DESC, adjustmentNo DESC"}
      LIMIT :limit OFFSET :offset
    `,
    { ...params, limit: pageSize, offset: (rowsPage - 1) * pageSize },
  );
  const [countRows, initialRows] = await Promise.all([
    queryRows<{ total: number }>(`SELECT COUNT(*) AS total FROM internalservicefeeadjustments ${where}`, params),
    selectRows(requestedPage),
  ]);
  const [{ total: totalValue }] = countRows;
  const total = Number(totalValue ?? 0);
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const page = Math.min(requestedPage, totalPages);
  const rows = page === requestedPage ? initialRows : await selectRows(page);
  return { rows, total, page, pageSize, totalPages };
}

export async function listInternalServiceAdjustmentFilterOptions(searchParams: URLSearchParams) {
  const expressions: Record<string, string> = {
    adjustmentNo: "adjustmentNo", countryCode: "countryCode", batchName: "batchName", requestNo: "requestNo", poNo: "poNo", deviceCode: "deviceCode",
    startMonth: formatTableDateExpression("startMonth"), endMonth: formatTableDateExpression("endMonth"), monthlyAmount: "monthlyAmount", reason: "reason", status: "status", confirmedAt: formatTableDateExpression("confirmedAt"), createdAt: formatTableDateExpression("createdAt"), updatedAt: formatTableDateExpression("updatedAt"),
    ...internalServicePartyNameExpressions({ supplierId: "supplierId", undertakingUnitId: "undertakingUnitId", customerId: "customerId" }),
  };
  return cachedInternalServiceFeeRead(`options:adjustments:${searchParams.toString()}`, 300_000, () =>
    listSqlFilterOptions({ from: "internalservicefeeadjustments", expressions, searchParams }),
  );
}

export async function listInternalServiceSnapshots(searchParams: URLSearchParams) {
  const snapshotNo = searchParams.get("snapshotNo")?.trim();
  const requestedPage = Math.max(1, Math.floor(Number(searchParams.get("page") ?? 1) || 1));
  const pageSize = normalizePageSize(Number(searchParams.get("pageSize") ?? DEFAULT_PAGE_SIZE));
  const requestedItemPage = Math.max(1, Math.floor(Number(searchParams.get("itemPage") ?? 1) || 1));
  const itemPageSize = normalizePageSize(Number(searchParams.get("itemPageSize") ?? DEFAULT_PAGE_SIZE));
  const snapshotExpressions: Record<string, string> = {
    snapshotNo: "snapshotNo", archiveMonth: formatTableDateExpression("archiveMonth"), countryCode: "countryCode", itemCount: "itemCount",
    totalAmount: "totalAmount", reportingCurrency: "reportingCurrency", totalReportingAmount: "totalReportingAmount",
    confirmedAt: formatTableDateExpression("confirmedAt"), createdAt: formatTableDateExpression("createdAt"), updatedAt: formatTableDateExpression("updatedAt"),
  };
  const snapshotConditions: string[] = [];
  const params: Row = {};
  const snapshotSearchParams = new URLSearchParams(searchParams);
  if (searchParams.get("snapshotSortField")) snapshotSearchParams.set("sortField", searchParams.get("snapshotSortField") ?? "");
  if (searchParams.get("snapshotSortOrder")) snapshotSearchParams.set("sortOrder", searchParams.get("snapshotSortOrder") ?? "");
  for (const [field, expression] of Object.entries(snapshotExpressions)) appendTableInFilter(snapshotConditions, params, expression, field, searchParams, "internalSnapshot");
  const snapshotWhere = snapshotConditions.length ? `WHERE ${snapshotConditions.join(" AND ")}` : "";
  const [{ total: totalValue }] = await queryRows<{ total: number }>(`SELECT COUNT(*) AS total FROM internalservicefeesnapshots ${snapshotWhere}`, params);
  const total = Number(totalValue ?? 0);
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const page = Math.min(requestedPage, totalPages);
  const snapshots = await queryRows<Row>(
    `SELECT snapshotNo, DATE_FORMAT(archiveMonth, '%Y-%m-%d') AS archiveMonth, countryCode, itemCount, totalAmount,
       reportingCurrency, totalReportingAmount,
       DATE_FORMAT(confirmedAt, '%Y-%m-%d') AS confirmedAt,
       DATE_FORMAT(createdAt, '%Y-%m-%d') AS createdAt,
       DATE_FORMAT(updatedAt, '%Y-%m-%d') AS updatedAt
       FROM internalservicefeesnapshots ${snapshotWhere} ${getTableSort(snapshotSearchParams, snapshotExpressions) || "ORDER BY archiveMonth DESC, snapshotNo DESC"} LIMIT :limit OFFSET :offset`,
    { ...params, limit: pageSize, offset: (page - 1) * pageSize },
  );
  const itemExpressions: Record<string, string> = {
    writeOffMonth: formatTableDateExpression("writeOffMonth"), countryCode: "countryCode", batchName: "batchName", requestNo: "requestNo", poNo: "poNo", deviceCode: "deviceCode",
    currency: "currency", internalServiceFeeAmount: "internalServiceFeeAmount", reportingCurrency: "reportingCurrency",
    exchangeRate: "exchangeRate", internalServiceFeeReportingAmount: "internalServiceFeeReportingAmount",
    sourceType: "sourceType", adjustmentNo: "adjustmentNo", createdAt: formatTableDateExpression("createdAt"), updatedAt: formatTableDateExpression("updatedAt"),
    ...internalServicePartyNameExpressions({ supplierId: "supplierId", undertakingUnitId: "undertakingUnitId", customerId: "customerId" }),
  };
  const itemConditions: string[] = [];
  const itemParams: Row = {};
  if (snapshotNo) { itemConditions.push("snapshotNo = :snapshotNo"); itemParams.snapshotNo = snapshotNo; }
  for (const [field, expression] of Object.entries(itemExpressions)) appendTableInFilter(itemConditions, itemParams, expression, field, searchParams, "internalSnapshotItem", "itemFilter");
  const itemWhere = itemConditions.length ? `WHERE ${itemConditions.join(" AND ")}` : "WHERE 1 = 0";
  const [{ total: itemTotalValue }] = snapshotNo ? await queryRows<{ total: number }>(`SELECT COUNT(*) AS total FROM internalservicefeesnapshotitems ${itemWhere}`, itemParams) : [{ total: 0 }];
  const itemTotal = Number(itemTotalValue ?? 0);
  const itemTotalPages = Math.max(1, Math.ceil(itemTotal / itemPageSize));
  const itemPage = Math.min(requestedItemPage, itemTotalPages);
  const itemParty = internalServicePartyDisplayExpressions({ supplierId: "supplierId", undertakingUnitId: "undertakingUnitId", customerId: "customerId" });
  const items = snapshotNo ? await queryRows<Row>(
    `SELECT id, snapshotNo, monthlyFeeId, ledgerId,
       DATE_FORMAT(writeOffMonth, '%Y-%m-%d') AS writeOffMonth,
       countryCode, batchName, requestNo, poNo, deviceCode, supplierId, undertakingUnitId, customerId,
       ${itemParty.supplierCode} AS supplierCode, ${itemParty.supplierName} AS supplierName,
       ${itemParty.undertakingUnitCode} AS undertakingUnitCode, ${itemParty.undertakingUnitName} AS undertakingUnitName,
       ${itemParty.customerCode} AS customerCode, ${itemParty.customerName} AS customerName,
       currency, internalServiceFeeAmount, reportingCurrency, exchangeRate, internalServiceFeeReportingAmount, sourceType, adjustmentNo,
       DATE_FORMAT(createdAt, '%Y-%m-%d') AS createdAt,
       DATE_FORMAT(updatedAt, '%Y-%m-%d') AS updatedAt
       FROM internalservicefeesnapshotitems ${itemWhere} ${getTableSort(searchParams, itemExpressions) || "ORDER BY id"} LIMIT :limit OFFSET :offset`,
    { ...itemParams, limit: itemPageSize, offset: (itemPage - 1) * itemPageSize },
  ) : [];
  return { snapshots, items, total, page, pageSize, totalPages, itemTotal, itemPage, itemPageSize, itemTotalPages };
}

export async function listInternalServiceSnapshotFilterOptions(searchParams: URLSearchParams) {
  const itemScope = searchParams.get("scope") === "items";
  if (itemScope) {
    const expressions: Record<string, string> = {
      writeOffMonth: formatTableDateExpression("writeOffMonth"), countryCode: "countryCode", batchName: "batchName", requestNo: "requestNo", poNo: "poNo", deviceCode: "deviceCode",
      currency: "currency", internalServiceFeeAmount: "internalServiceFeeAmount", reportingCurrency: "reportingCurrency",
      exchangeRate: "exchangeRate", internalServiceFeeReportingAmount: "internalServiceFeeReportingAmount",
      sourceType: "sourceType", adjustmentNo: "adjustmentNo", createdAt: formatTableDateExpression("createdAt"), updatedAt: formatTableDateExpression("updatedAt"),
      ...internalServicePartyNameExpressions({ supplierId: "supplierId", undertakingUnitId: "undertakingUnitId", customerId: "customerId" }),
    };
    const snapshotNo = searchParams.get("snapshotNo")?.trim() ?? "";
    return cachedInternalServiceFeeRead(`options:snapshot-items:${searchParams.toString()}`, 300_000, () =>
      listSqlFilterOptions({ from: "internalservicefeesnapshotitems", expressions, searchParams, queryPrefix: "itemFilter", conditions: snapshotNo ? ["snapshotNo = :snapshotNo"] : ["1 = 0"], params: snapshotNo ? { snapshotNo } : {} }),
    );
  }
  const expressions: Record<string, string> = {
    snapshotNo: "snapshotNo", archiveMonth: "archiveMonth", countryCode: "countryCode", itemCount: "itemCount",
    totalAmount: "totalAmount", reportingCurrency: "reportingCurrency", totalReportingAmount: "totalReportingAmount",
    confirmedAt: "confirmedAt", createdAt: "createdAt", updatedAt: "updatedAt",
  };
  return cachedInternalServiceFeeRead(`options:snapshots:${searchParams.toString()}`, 300_000, () =>
    listSqlFilterOptions({ from: "internalservicefeesnapshots", expressions, searchParams }),
  );
}

export async function regenerateInternalServiceLedger(ledgerId: string) {
  return withInternalFeeTransaction(() => regenerateInternalServiceLedgerLocked(ledgerId));
}

async function regenerateInternalServiceLedgerLocked(ledgerId: string) {
  const sourceLedgerId = await jcSourceLedgerId(ledgerId);
  if (sourceLedgerId) ledgerId = sourceLedgerId;
  const ledger = await getLedger(ledgerId);
  if (!ledger) throw new Error("未找到对应的月账单合同");
  const separatedJc = await hasJcEnrollment(ledgerId);
  const [billingRows, existingRows, adjustments, pricingAdjustments] = await Promise.all([
    queryRows<Row>(
      "SELECT monthlyTotalAmount FROM monthlybillingwriteoffs WHERE ledgerId = :ledgerId ORDER BY monthIndex",
      { ledgerId },
    ),
    queryRows<Row>(
      `
        SELECT id, DATE_FORMAT(writeOffMonth, '%Y-%m-%d') AS writeOffMonth, monthIndex,
          internalServiceFeeAmount, sourceType, adjustmentNo, archived
        FROM monthlyinternalservicefees
        WHERE ledgerId = :ledgerId
        ORDER BY monthIndex
      `,
      { ledgerId },
    ),
    listConfirmedAdjustments(ledgerId),
    listPricingAdjustments(ledger),
  ]);
  if (billingRows.length !== 60) throw new Error("月账单每月明细不完整，无法生成管理费");

  const result = buildInternalServiceFeeSchedule({
    ledger,
    billingMonthlyAmounts: Array.from({ length: 60 }, (_, index) => Number(ledger.quantity ?? 0) * Number(index < 24 ? ledger.first24MonthPrice ?? 0 : ledger.next36MonthPrice ?? 0)),
    existingRows: existingRows.map((row) => ({
      ...ledger,
      id: String(row.id),
      writeOffMonth: String(row.writeOffMonth),
      monthIndex: Number(row.monthIndex),
      internalServiceFeeAmount: Number(row.internalServiceFeeAmount ?? 0),
      sourceType: String(row.sourceType) === "manual" ? "manual" : "auto",
      adjustmentNo: String(row.adjustmentNo ?? ""),
      archived: Boolean(row.archived),
    })) as InternalServiceMonthlyRow[],
    adjustments,
    pricingAdjustments: separatedJc ? [] : pricingAdjustments,
  });

  await execute(
    `
      INSERT INTO internalserviceledgers
        (ledgerId, countryCode, batchName, requestNo, poNo, deviceCode, modelCode, nameEn,
         supplierId, undertakingUnitId, customerId, quantity, currency, vatRate, procurementTaxExcludedUnitPrice,
         procurementTaxSurcharge, contractRevenueIncludingTax, contractRevenueExcludingTax,
         procurementCost, internalServiceFeeTotal, internalServiceFeeReportingTotal,
         reportingCurrency, exchangeRate, procurementCurrency, procurementToContractRate,
         archivedAmount, manualAmount, remainingAmount,
         unallocatedAmount, startMonth, status)
      VALUES
        (:ledgerId, :countryCode, :batchName, :requestNo, :poNo, :deviceCode, :modelCode, :nameEn,
         :supplierId, :undertakingUnitId, :customerId, :quantity, :currency, :vatRate, :procurementTaxExcludedUnitPrice,
         :procurementTaxSurcharge, :contractRevenueIncludingTax, :contractRevenueExcludingTax,
         :procurementCost, :internalServiceFeeTotal, :internalServiceFeeReportingTotal,
         :reportingCurrency, :exchangeRate, :procurementCurrency, :procurementToContractRate,
         :archivedAmount, :manualAmount, :remainingAmount,
         :unallocatedAmount, :startMonth, '已生成')
      ON DUPLICATE KEY UPDATE
        countryCode = VALUES(countryCode), batchName = VALUES(batchName), requestNo = VALUES(requestNo),
        poNo = VALUES(poNo), deviceCode = VALUES(deviceCode), modelCode = VALUES(modelCode), nameEn = VALUES(nameEn),
        supplierId = VALUES(supplierId), undertakingUnitId = VALUES(undertakingUnitId), customerId = VALUES(customerId), quantity = VALUES(quantity),
        currency = VALUES(currency), vatRate = VALUES(vatRate),
        procurementTaxExcludedUnitPrice = VALUES(procurementTaxExcludedUnitPrice),
        procurementTaxSurcharge = VALUES(procurementTaxSurcharge),
        contractRevenueIncludingTax = VALUES(contractRevenueIncludingTax),
        contractRevenueExcludingTax = VALUES(contractRevenueExcludingTax), procurementCost = VALUES(procurementCost),
        internalServiceFeeTotal = VALUES(internalServiceFeeTotal), archivedAmount = VALUES(archivedAmount),
        internalServiceFeeReportingTotal = VALUES(internalServiceFeeReportingTotal),
        reportingCurrency = VALUES(reportingCurrency), exchangeRate = VALUES(exchangeRate),
        procurementCurrency = VALUES(procurementCurrency), procurementToContractRate = VALUES(procurementToContractRate),
        manualAmount = VALUES(manualAmount), remainingAmount = VALUES(remainingAmount),
        unallocatedAmount = VALUES(unallocatedAmount), startMonth = VALUES(startMonth), status = VALUES(status)
    `,
    { ...ledger, ...result },
  );

  const monthlyFields = [
    "id", "ledgerId", "writeOffMonth", "monthIndex", "countryCode", "batchName", "requestNo", "poNo",
    "deviceCode", "modelCode", "nameEn", "supplierId", "undertakingUnitId", "customerId", "quantity", "currency",
    "internalServiceFeeAmount", "reportingCurrency", "exchangeRate", "internalServiceFeeReportingAmount",
    "sourceType", "adjustmentNo", "archived",
  ];
  const monthlyParams: Row = {};
  const monthlyValues = result.rows.map((row, rowIndex) =>
    `(${monthlyFields.map((field) => {
      const parameter = `r${rowIndex}_${field}`;
      monthlyParams[parameter] = (row as Row)[field];
      return `:${parameter}`;
    }).join(",")})`,
  ).join(",");
  if (monthlyValues) {
    await execute(
      `INSERT INTO monthlyinternalservicefees
        (${monthlyFields.join(",")})
       VALUES ${monthlyValues}
       ON DUPLICATE KEY UPDATE
        countryCode=VALUES(countryCode),batchName=VALUES(batchName),requestNo=VALUES(requestNo),poNo=VALUES(poNo),
        deviceCode=VALUES(deviceCode),modelCode=VALUES(modelCode),nameEn=VALUES(nameEn),
        quantity=VALUES(quantity),currency=VALUES(currency),
        internalServiceFeeAmount=VALUES(internalServiceFeeAmount),sourceType=VALUES(sourceType),
        reportingCurrency=VALUES(reportingCurrency),exchangeRate=VALUES(exchangeRate),
        internalServiceFeeReportingAmount=VALUES(internalServiceFeeReportingAmount),
        adjustmentNo=VALUES(adjustmentNo),supplierId=VALUES(supplierId),
        undertakingUnitId=VALUES(undertakingUnitId),customerId=VALUES(customerId),archived=VALUES(archived)`,
      monthlyParams,
    );
  }
  if (separatedJc) await regenerateJcComponents(ledgerId, ledger);
  return result;
}

export async function listInternalServiceFees(searchParams: URLSearchParams) {
  const params: Row = {};
  const where: string[] = [
    "NOT EXISTS (SELECT 1 FROM internalserviceledgers voided WHERE voided.ledgerId = fee.ledgerId AND voided.voidedAt IS NOT NULL)",
  ];
  const keyword = searchParams.get("keyword")?.trim();
  const countryCode = searchParams.get("countryCode")?.trim();
  const batchName = searchParams.get("batchName")?.trim();
  const startMonth = searchParams.get("startMonth")?.trim();
  const endMonth = searchParams.get("endMonth")?.trim();
  const exportAll = searchParams.get("export") === "1";
  const requestedPage = Math.max(1, Math.floor(Number(searchParams.get("page") ?? 1) || 1));
  const pageSize = normalizePageSize(Number(searchParams.get("pageSize") ?? DEFAULT_PAGE_SIZE));
  const filterExpressions: Record<string, string> = {
    writeOffMonth: "fee.writeOffMonth", countryCode: "fee.countryCode", batchName: "fee.batchName", requestNo: "fee.requestNo", poNo: "fee.poNo",
    deviceCode: "fee.deviceCode", modelCode: "fee.modelCode", nameEn: "fee.nameEn", quantity: "fee.quantity", currency: "fee.currency",
    internalServiceFeeAmount: "fee.internalServiceFeeAmount", reportingCurrency: "fee.reportingCurrency",
    exchangeRate: "fee.exchangeRate", internalServiceFeeReportingAmount: "fee.internalServiceFeeReportingAmount",
    sourceType: "fee.sourceType", adjustmentNo: "fee.adjustmentNo", archived: "fee.archived",
    ...internalServicePartyNameExpressions({ supplierId: "fee.supplierId", undertakingUnitId: "fee.undertakingUnitId", customerId: "fee.customerId" }),
  };
  for (const [field, expression] of Object.entries(filterExpressions)) appendTableInFilter(where, params, expression, field, searchParams, "internalServiceFee");
  if (keyword) {
    where.push("(fee.ledgerId LIKE :keyword OR fee.requestNo LIKE :keyword OR fee.poNo LIKE :keyword OR fee.deviceCode LIKE :keyword OR fee.nameEn LIKE :keyword)");
    params.keyword = `%${keyword}%`;
  }
  if (countryCode) { where.push("fee.countryCode = :countryCode"); params.countryCode = countryCode; }
  if (batchName) { where.push("fee.batchName = :batchName"); params.batchName = batchName; }
  if (startMonth) { where.push("fee.writeOffMonth >= :startMonth"); params.startMonth = firstDayOfMonth(startMonth); }
  if (endMonth) { where.push("fee.writeOffMonth <= :endMonth"); params.endMonth = firstDayOfMonth(endMonth); }
  const whereSql = where.length ? `WHERE ${where.join(" AND ")}` : "";
  const party = internalServicePartyDisplayExpressions({
    supplierId: "fee.supplierId",
    undertakingUnitId: "fee.undertakingUnitId",
    customerId: "fee.customerId",
  });
  const selectRows = (rowsPage: number) => queryRows<Row>(
    `
      SELECT fee.id, fee.ledgerId, DATE_FORMAT(fee.writeOffMonth, '%Y-%m-%d') AS writeOffMonth,
        fee.monthIndex, fee.countryCode, fee.batchName, fee.requestNo, fee.poNo, fee.deviceCode,
        fee.modelCode, fee.nameEn, fee.supplierId, fee.undertakingUnitId, fee.customerId,
        ${party.supplierCode} AS supplierCode, ${party.supplierName} AS supplierName,
        ${party.undertakingUnitCode} AS undertakingUnitCode, ${party.undertakingUnitName} AS undertakingUnitName,
        ${party.customerCode} AS customerCode, ${party.customerName} AS customerName,
        fee.quantity, fee.currency, fee.internalServiceFeeAmount, fee.reportingCurrency, fee.exchangeRate,
        fee.internalServiceFeeReportingAmount, fee.sourceType, fee.adjustmentNo,
        fee.archived, fee.archiveSnapshotNo, DATE_FORMAT(fee.archivedAt, '%Y-%m-%d') AS archivedAt,
        DATE_FORMAT(fee.createdAt, '%Y-%m-%d') AS createdAt,
        DATE_FORMAT(fee.updatedAt, '%Y-%m-%d') AS updatedAt
      FROM monthlyinternalservicefees fee
      ${whereSql}
      ${getTableSort(searchParams, filterExpressions) || "ORDER BY fee.writeOffMonth DESC, fee.ledgerId"}
      ${exportAll ? "" : "LIMIT :limit OFFSET :offset"}
    `,
    exportAll ? { ...params } : { ...params, limit: pageSize, offset: (requestedPage - 1) * pageSize },
  );
  const [summaryRows, initialRows] = await Promise.all([
    queryRows<{ total: number; totalAmount: number }>(
      `
        SELECT COUNT(*) AS total, COALESCE(SUM(fee.internalServiceFeeReportingAmount), 0) AS totalAmount
        FROM monthlyinternalservicefees AS fee
        ${whereSql}
      `,
      params,
    ),
    selectRows(requestedPage),
  ]);
  const [{ total, totalAmount }] = summaryRows;
  const normalizedTotal = Number(total ?? 0);
  const totalPages = Math.max(1, Math.ceil(normalizedTotal / pageSize));
  const page = exportAll ? 1 : Math.min(requestedPage, totalPages);
  const rows = exportAll || page === requestedPage ? initialRows : await selectRows(page);
  return {
    rows,
    total: normalizedTotal,
    totalAmount: Number(totalAmount ?? 0),
    page,
    pageSize,
    totalPages,
  };
}

/**
 * 一条来源记录一行的成本/合同价/管理费汇总视图。
 * 普通实例、备件、JC 分开列示，但使用同一组金额字段，便于横向比较。
 */
export async function listInternalServiceFeeSummary(searchParams: URLSearchParams) {
  const requestedPage = Math.max(1, Math.floor(Number(searchParams.get("page") ?? 1) || 1));
  const pageSize = normalizePageSize(Number(searchParams.get("pageSize") ?? DEFAULT_PAGE_SIZE));
  const keyword = searchParams.get("keyword")?.trim() ?? "";
  const countryCode = searchParams.get("countryCode")?.trim() ?? "";
  const summaryType = searchParams.get("summaryType")?.trim() ?? "";
  const conditions: string[] = [];
  const params: Row = {};
  if (keyword) {
    conditions.push("(s.batchName LIKE :keyword OR s.deviceCode LIKE :keyword OR s.modelCode LIKE :keyword OR s.nameEn LIKE :keyword OR s.requestNo LIKE :keyword OR s.poNo LIKE :keyword)");
    params.keyword = `%${keyword}%`;
  }
  if (countryCode) {
    conditions.push("s.countryCode=:countryCode");
    params.countryCode = countryCode;
  }
  if (summaryType) {
    conditions.push("s.summaryType=:summaryType");
    params.summaryType = summaryType;
  }
  const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
  const baseSql = `
    SELECT
      l.ledgerId,
      CASE WHEN l.ledgerType='spare' THEN 'spare' ELSE 'instance' END AS summaryType,
      l.countryCode,l.batchName,l.requestNo,l.poNo,l.deviceCode,l.modelCode,l.nameEn,l.quantity,
      l.contractRevenueIncludingTax AS contractIncludingTaxOriginal,
      l.contractRevenueExcludingTax AS contractExcludingTaxOriginal,
      l.procurementCost AS procurementCostOriginal,
      l.internalServiceFeeTotal AS managementFeeOriginal,
      COALESCE(NULLIF(l.currency,''),NULLIF(l.reportingCurrency,''),'USD') AS contractCurrency,
      l.procurementCurrency,
      COALESCE(l.reportingCurrency,l.currency,'USD') AS reportingCurrency,
      COALESCE(l.exchangeRate,1) AS exchangeRate,
      ROUND(l.procurementCost / NULLIF(COALESCE(l.exchangeRate,1),0),2) AS procurementCostReporting,
      ROUND(l.contractRevenueExcludingTax / NULLIF(COALESCE(l.exchangeRate,1),0),2) AS contractExcludingTaxReporting,
      l.status
    FROM internalserviceledgers l
    WHERE COALESCE(l.ledgerType,'instance')<>'history_adjustment'
      AND l.voidedAt IS NULL
    UNION ALL
    SELECT
      c.id AS ledgerId,
      'jc' AS summaryType,
      c.countryCode,CONCAT(c.batchName,'JC') AS batchName,source.requestNo,source.poNo,c.deviceCode,
      source.modelCode,source.nameEn,source.quantity,
      source.contractRevenueIncludingTax,
      source.contractRevenueExcludingTax,
      source.procurementCost,
      COALESCE(c.approvedTotal,c.ruleTotal) AS managementFeeOriginal,
      source.currency AS contractCurrency,
      source.procurementCurrency,
      COALESCE(c.reportingCurrency,source.reportingCurrency,source.currency,'USD') AS reportingCurrency,
      COALESCE(NULLIF(c.exchangeRate,0),source.exchangeRate,1) AS exchangeRate,
      ROUND(source.procurementCost / NULLIF(COALESCE(c.exchangeRate,source.exchangeRate,1),0),2) AS procurementCostReporting,
      ROUND(source.contractRevenueExcludingTax / NULLIF(COALESCE(c.exchangeRate,source.exchangeRate,1),0),2) AS contractExcludingTaxReporting,
      CASE
        WHEN c.confirmedAt IS NOT NULL THEN '已确认'
        WHEN c.approvedTotal IS NOT NULL THEN '已退回'
        ELSE '待核定'
      END AS status
    FROM merge_power_internalservicejccomponents c
    INNER JOIN internalserviceledgers source ON source.ledgerId=c.ledgerId AND source.voidedAt IS NULL
  `;
  const statsSql = `
    SELECT ledgerId,
           ROUND(SUM(internalServiceFeeReportingAmount),2) AS managementFeeReporting,
           ROUND(AVG(CASE WHEN monthIndex<=24 THEN internalServiceFeeReportingAmount END),2) AS first24MonthlyReporting,
           ROUND(AVG(CASE WHEN monthIndex>24 THEN internalServiceFeeReportingAmount END),2) AS next36MonthlyReporting,
           COUNT(*) AS monthCount,
           SUM(CASE WHEN archived=1 THEN 1 ELSE 0 END) AS archivedMonths,
           MAX(CASE WHEN archived=1 THEN 1 ELSE 0 END) AS hasArchived
      FROM monthlyinternalservicefees
     GROUP BY ledgerId
  `;
  const [countRows] = await Promise.all([
    queryRows<{ total: number }>(`SELECT COUNT(*) AS total FROM (${baseSql}) s ${where}`, params),
  ]);
  const total = Number(countRows[0]?.total ?? 0);
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const page = Math.min(requestedPage, totalPages);
  const rows = await queryRows<Row>(`
    SELECT s.*,COALESCE(m.managementFeeReporting,0) AS managementFeeReporting,
           COALESCE(m.first24MonthlyReporting,0) AS first24MonthlyReporting,
           COALESCE(m.next36MonthlyReporting,0) AS next36MonthlyReporting,
           COALESCE(m.monthCount,0) AS monthCount,
           COALESCE(m.archivedMonths,0) AS archivedMonths,
           COALESCE(m.hasArchived,0) AS hasArchived
      FROM (${baseSql}) s
      LEFT JOIN (${statsSql}) m ON m.ledgerId=s.ledgerId
      ${where}
     ORDER BY s.countryCode,s.batchName,s.deviceCode,s.summaryType
     LIMIT :limit OFFSET :offset
  `, { ...params, limit: pageSize, offset: (page - 1) * pageSize });
  return { rows, total, page, pageSize, totalPages };
}

export async function listInternalServiceFeeFilterOptions(searchParams: URLSearchParams) {
  const expressions: Record<string, string> = {
    writeOffMonth: formatTableDateExpression("writeOffMonth"), countryCode: "countryCode", batchName: "batchName", requestNo: "requestNo", poNo: "poNo", deviceCode: "deviceCode",
    modelCode: "modelCode", nameEn: "nameEn", quantity: "quantity", currency: "currency", internalServiceFeeAmount: "internalServiceFeeAmount",
    reportingCurrency: "reportingCurrency", exchangeRate: "exchangeRate", internalServiceFeeReportingAmount: "internalServiceFeeReportingAmount",
    sourceType: "sourceType", adjustmentNo: "adjustmentNo", archived: "archived",
    ...internalServicePartyNameExpressions({ supplierId: "supplierId", undertakingUnitId: "undertakingUnitId", customerId: "customerId" }),
  };
  const field = searchParams.get("field")?.trim() ?? "";
  const expression = expressions[field];
  if (!expression) return { options: [] as Array<{ value: string; count: number }> };
  const params: Row = {};
  const keyword = searchParams.get("keyword")?.trim() ?? "";
  const where = [
    `${expression} IS NOT NULL`,
    `TRIM(CAST(${expression} AS CHAR)) <> ''`,
    "NOT EXISTS (SELECT 1 FROM internalserviceledgers voided WHERE voided.ledgerId = monthlyinternalservicefees.ledgerId AND voided.voidedAt IS NOT NULL)",
  ];
  if (keyword) { where.push(`${expression} LIKE :optionKeyword`); params.optionKeyword = `%${keyword}%`; }
  appendTableFilterOptionConditions(where, params, expressions, searchParams, field);
  const rows = await cachedInternalServiceFeeRead(`options:fees:${searchParams.toString()}`, 300_000, () =>
    queryRows<{ value: string; count: number }>(`SELECT ${expression} AS value, COUNT(*) AS count FROM monthlyinternalservicefees WHERE ${where.join(" AND ")} GROUP BY ${expression} ORDER BY ${getTableFilterOptionsOrderBy(field, expression)} LIMIT 500`, params),
  );
  return { options: rows.map((row) => ({ value: String(row.value ?? ""), count: Number(row.count ?? 0) })) };
}

export async function saveInternalServiceAdjustment(input: Parameters<typeof saveInternalServiceAdjustmentLocked>[0]) {
  return withInternalFeeTransaction(() => saveInternalServiceAdjustmentLocked(input));
}

async function saveInternalServiceAdjustmentLocked(input: {
  ledgerId: string;
  startMonth: string;
  endMonth: string;
  monthlyAmount: unknown;
  reason?: string;
}) {
  const [spareLedger] = await queryRows<Row>(
    "SELECT ledgerType FROM internalserviceledgers WHERE ledgerId=:ledgerId LIMIT 1",
    { ledgerId: input.ledgerId },
  );
  if (String(spareLedger?.ledgerType ?? "") === "spare") {
    throw new Error("备件管理费请在“备件管理费”页面修改，不能使用整机实例的区间调整");
  }
  if (await jcSourceLedgerId(input.ledgerId)) throw new Error("请在管理费调整单的JC历史差额调整入口登记该实例的历史金额或总额调整");
  const ledger = await getLedger(input.ledgerId);
  if (!ledger) throw new Error("月账单合同不存在");
  const startMonth = parseJcMonth(input.startMonth);
  const endMonth = parseJcMonth(input.endMonth);
  if (!startMonth || !endMonth || startMonth > endMonth || startMonth < ledger.startMonth || endMonth > addMonths(ledger.startMonth, 59)) throw new Error("调整月份应在原合同60个月内");
  if (
    input.monthlyAmount == null
    || String(input.monthlyAmount).trim() === ""
    || !Number.isFinite(Number(input.monthlyAmount))
  ) throw new Error("请填写有效的每月管理费");
  const [archived] = await queryRows<Row>('SELECT COUNT(*) AS count FROM monthlyinternalservicefees WHERE ledgerId=:ledgerId AND writeOffMonth BETWEEN :startMonth AND :endMonth AND archived=1', {ledgerId:input.ledgerId,startMonth,endMonth});
  if (Number(archived.count)>0) throw new Error('调整区间包含已对账月份，请选择开放月份');
  const adjustmentNo = `IFS-${Date.now()}`;
  await execute(
    `
      INSERT INTO internalservicefeeadjustments
        (adjustmentNo, ledgerId, countryCode, batchName, requestNo, poNo, deviceCode, supplierId,
         undertakingUnitId, customerId, startMonth, endMonth, monthlyAmount, reason, status, confirmedAt)
      VALUES
        (:adjustmentNo, :ledgerId, :countryCode, :batchName, :requestNo, :poNo, :deviceCode, :supplierId,
         :undertakingUnitId, :customerId, :startMonth, :endMonth, :monthlyAmount, :reason, '已确认', CURRENT_TIMESTAMP)
    `,
    { adjustmentNo, ...ledger, startMonth, endMonth, monthlyAmount: Number(input.monthlyAmount), reason: String(input.reason ?? "").trim() },
  );
  await regenerateInternalServiceLedger(input.ledgerId);
  return { adjustmentNo };
}

export async function deleteInternalServiceAdjustment(adjustmentNo: string) {
  return withInternalFeeTransaction(() => deleteInternalServiceAdjustmentLocked(adjustmentNo));
}

export async function changeInternalServiceAdjustmentStatus(adjustmentNo:string,input:{action:string;reason?:string;startMonth?:string;endMonth?:string;monthlyAmount?:unknown},actor:string) {
  return withInternalFeeTransaction(async()=>{
    const [row]=await queryRows<Row>("SELECT *,DATE_FORMAT(startMonth,'%Y-%m-%d') AS startMonth,DATE_FORMAT(endMonth,'%Y-%m-%d') AS endMonth FROM internalservicefeeadjustments WHERE adjustmentNo=:adjustmentNo",{adjustmentNo});
    if (!row) throw new Error('管理费区间调整单不存在');
    if (input.action!=='rollback' && input.action!=='confirm') throw new Error('不支持的调整操作');
    if (input.action==='rollback') {
      if (row.status!=='已确认') throw new Error('该调整单尚未确认或已经退回');
      if (!input.reason?.trim()) throw new Error('请填写退回原因');
      const [archived]=await queryRows<Row>('SELECT COUNT(*) AS count FROM monthlyinternalservicefees WHERE adjustmentNo=:adjustmentNo AND archived=1',{adjustmentNo});
      if(Number(archived.count)>0) throw new Error('该区间调整已包含对账月份，不能退回，请在后续开放月份新增调整');
      const note=`${String(row.reason??'')}\n[退回 ${new Date().toISOString()} ${actor}] ${input.reason.trim()}`.trim();
      await execute("UPDATE internalservicefeeadjustments SET status='草稿',confirmedAt=NULL,reason=:reason WHERE adjustmentNo=:adjustmentNo",{adjustmentNo,reason:note});
    } else {
      if(row.status==='已确认')throw new Error('该调整单已确认，请先退回再修改');
      const ledger=await getLedger(String(row.ledgerId));
      if(!ledger)throw new Error('月账单合同不存在');
      const startMonth=parseJcMonth(input.startMonth??row.startMonth);
      const endMonth=parseJcMonth(input.endMonth??row.endMonth);
      if(!/^\d{4}-\d{2}-01$/.test(startMonth)||!/^\d{4}-\d{2}-01$/.test(endMonth)||startMonth>endMonth||startMonth<ledger.startMonth||endMonth>addMonths(ledger.startMonth,59))throw new Error('调整月份应在原合同60个月内');
      if(input.monthlyAmount==null||String(input.monthlyAmount).trim()===''||!Number.isFinite(Number(input.monthlyAmount)))throw new Error('请填写有效的每月管理费');
      const [archived]=await queryRows<Row>('SELECT COUNT(*) AS count FROM monthlyinternalservicefees WHERE ledgerId=:ledgerId AND writeOffMonth BETWEEN :startMonth AND :endMonth AND archived=1',{ledgerId:row.ledgerId,startMonth,endMonth});
      if(Number(archived.count)>0)throw new Error('调整区间包含已对账月份，请选择开放月份');
      await execute("UPDATE internalservicefeeadjustments SET status='已确认',confirmedAt=CURRENT_TIMESTAMP,startMonth=:startMonth,endMonth=:endMonth,monthlyAmount=:monthlyAmount,reason=:reason WHERE adjustmentNo=:adjustmentNo",{adjustmentNo,startMonth,endMonth,monthlyAmount:Number(input.monthlyAmount),reason:input.reason?.trim()||String(row.reason??'')});
    }
    await regenerateInternalServiceLedger(String(row.ledgerId));
    return {adjustmentNo,status:input.action==='rollback'?'草稿':'已确认'};
  });
}

async function deleteInternalServiceAdjustmentLocked(adjustmentNo: string) {
  const rows = await queryRows<Row>(
    "SELECT ledgerId FROM internalservicefeeadjustments WHERE adjustmentNo = :adjustmentNo LIMIT 1",
    { adjustmentNo },
  );
  const ledgerId = String(rows[0]?.ledgerId ?? "");
  if (!ledgerId) throw new Error("管理费调整单不存在");
  const archivedRows = await queryRows<Row>(
    "SELECT COUNT(*) AS count FROM monthlyinternalservicefees WHERE adjustmentNo = :adjustmentNo AND archived = 1",
    { adjustmentNo },
  );
  if (Number(archivedRows[0]?.count ?? 0) > 0) throw new Error("该调整已包含对账月份，不能撤销");
  await execute("DELETE FROM internalservicefeeadjustments WHERE adjustmentNo = :adjustmentNo", { adjustmentNo });
  await regenerateInternalServiceLedger(ledgerId);
  return { adjustmentNo, ledgerId };
}

export type InternalServiceArchiveRateRequirement = {
  key: string;
  countryCode: string;
  sourceCurrency: string;
  targetCurrency: string;
  procurementCurrency: string;
  startMonth: string;
  ledgerCount: number;
  rowCount: number;
};

export type InternalServiceArchiveRateInput = {
  countryCode: string;
  sourceCurrency: string;
  targetCurrency: string;
  procurementCurrency: string;
  startMonth: string;
  rate: unknown;
};

export async function getInternalServiceArchivePreview(input: { countryCode?: string; archiveMonth: string }) {
  const archiveMonth = firstDayOfMonth(input.archiveMonth);
  if (!archiveMonth) throw new Error("对账月份不正确");
  const countryCode = input.countryCode?.trim() ?? "";
  const [{ itemCount }] = await queryRows<Row>(`
    SELECT COUNT(*) AS itemCount
    FROM monthlyinternalservicefees fee
    WHERE fee.writeOffMonth=:archiveMonth ${countryCode ? "AND fee.countryCode=:countryCode" : ""} AND fee.archived=0
      AND NOT EXISTS (SELECT 1 FROM internalserviceledgers voided WHERE voided.ledgerId = fee.ledgerId AND voided.voidedAt IS NOT NULL)
  `, { archiveMonth, countryCode });
  const requirements = await listArchiveRateRequirements({ countryCode, archiveMonth });
  return { archiveMonth, countryCode, itemCount: Number(itemCount ?? 0), requirements };
}

export async function archiveInternalServiceFees(input: {
  countryCode?: string;
  archiveMonth: string;
  exchangeRates?: InternalServiceArchiveRateInput[];
}) {
  return withInternalFeeTransaction(async () => {
    const selectedCountry = input.countryCode?.trim().toUpperCase() ?? "";
    const countries = selectedCountry ? [selectedCountry] : ["BR", "CL", "MX"];
    const snapshots = [];
    for (const countryCode of countries) {
      snapshots.push(await archiveInternalServiceFeesLocked({
        ...input,
        countryCode,
        exchangeRates: input.exchangeRates?.filter((rate) => String(rate.countryCode ?? "").trim().toUpperCase() === countryCode),
      }));
    }
    return {
      snapshots,
      snapshotNo: snapshots.map((snapshot) => snapshot.snapshotNo).join(","),
      itemCount: snapshots.reduce((total, snapshot) => total + snapshot.itemCount, 0),
    };
  });
}

async function archiveInternalServiceFeesLocked(input: {
  countryCode?: string;
  archiveMonth: string;
  exchangeRates?: InternalServiceArchiveRateInput[];
}) {
  const archiveMonth = firstDayOfMonth(input.archiveMonth);
  if (!archiveMonth) throw new Error("对账月份不正确");
  const countryCode = input.countryCode?.trim().toUpperCase() ?? "";
  if (!countryCode) throw new Error("请指定国家后再生成管理费对账单");
  if (input.exchangeRates?.length) {
    await applyArchiveExchangeRatesLocked({ countryCode, archiveMonth, rates: input.exchangeRates });
  }
  const remainingRequirements = await listArchiveRateRequirements({ countryCode, archiveMonth });
  if (remainingRequirements.length) {
    throw new Error(`仍有 ${remainingRequirements.length} 组合同缺少折算汇率，请填写后再生成对账单`);
  }
  const rows = await queryRows<Row>(
    `
      SELECT fee.* FROM monthlyinternalservicefees fee
      WHERE fee.writeOffMonth = :archiveMonth
      AND fee.countryCode = :countryCode
      AND fee.archived = 0
      AND NOT EXISTS (SELECT 1 FROM internalserviceledgers voided WHERE voided.ledgerId = fee.ledgerId AND voided.voidedAt IS NOT NULL)
    `,
    { archiveMonth, countryCode },
  );
  if (!rows.length) throw new Error("该月份没有可生成对账单的管理费明细");
  await assertJcReadyToArchive(countryCode, new Set(rows.map((row) => String(row.ledgerId))));
  const snapshotNo = `GLF${countryCode}-${archiveMonth.slice(0, 7).replace("-", "")}`;
  const totalAmount = rows.reduce((total, row) => total + Number(row.internalServiceFeeAmount ?? 0), 0);
  const totalReportingAmount = rows.reduce((total, row) => total + Number(row.internalServiceFeeReportingAmount ?? 0), 0);
  const reportingCurrencies = new Set(rows.map((row) => String(row.reportingCurrency ?? "")).filter(Boolean));
  const snapshotReportingCurrency = reportingCurrencies.size === 1 ? Array.from(reportingCurrencies)[0] : "MIXED";
  await execute(
    `INSERT INTO internalservicefeesnapshots
       (snapshotNo, archiveMonth, countryCode, itemCount, totalAmount, reportingCurrency, totalReportingAmount, confirmedAt)
     VALUES
       (:snapshotNo, :archiveMonth, :countryCode, :itemCount, :totalAmount, :reportingCurrency, :totalReportingAmount, CURRENT_TIMESTAMP)`,
    { snapshotNo, archiveMonth, countryCode, itemCount: rows.length, totalAmount, reportingCurrency: snapshotReportingCurrency, totalReportingAmount },
  );
  for (const [index, row] of rows.entries()) {
    await execute(
      `INSERT INTO internalservicefeesnapshotitems
        (id, snapshotNo, monthlyFeeId, ledgerId, writeOffMonth, countryCode, batchName, requestNo, poNo,
         deviceCode, supplierId, undertakingUnitId, customerId, currency, internalServiceFeeAmount,
         reportingCurrency, exchangeRate, internalServiceFeeReportingAmount, sourceType, adjustmentNo)
       VALUES
        (:id, :snapshotNo, :monthlyFeeId, :ledgerId, :writeOffMonth, :countryCode, :batchName, :requestNo, :poNo,
         :deviceCode, :supplierId, :undertakingUnitId, :customerId, :currency, :internalServiceFeeAmount,
         :reportingCurrency, :exchangeRate, :internalServiceFeeReportingAmount, :sourceType, :adjustmentNo)`,
      { ...row, snapshotNo, monthlyFeeId: row.id, id: `${snapshotNo}-${String(index + 1).padStart(4, "0")}` },
    );
  }
  await execute(
    `UPDATE monthlyinternalservicefees fee SET archived = 1, archivedAt = CURRENT_TIMESTAMP, archiveSnapshotNo = :snapshotNo
     WHERE fee.writeOffMonth = :archiveMonth AND fee.archived = 0 AND fee.countryCode = :countryCode
       AND NOT EXISTS (SELECT 1 FROM internalserviceledgers voided WHERE voided.ledgerId = fee.ledgerId AND voided.voidedAt IS NOT NULL)`,
    { snapshotNo, archiveMonth, countryCode },
  );
  await freezeJcMonth(archiveMonth, countryCode, snapshotNo);
  const ledgerIds = new Set<string>();
  for (const row of rows) {
    if (row.sourceType === "spare") continue;
    ledgerIds.add(await jcSourceLedgerId(String(row.ledgerId)) ?? String(row.ledgerId));
  }
  for (const ledgerId of ledgerIds) await regenerateInternalServiceLedger(ledgerId);
  return { snapshotNo, itemCount: rows.length };
}

async function listArchiveRateRequirements(input: { countryCode: string; archiveMonth: string }) {
  const rows = await queryRows<Row>(`
    SELECT
      fee.ledgerId,
      fee.countryCode,
      UPPER(COALESCE(NULLIF(fee.currency,''),billing.contractCurrency,'')) AS sourceCurrency,
      UPPER(COALESCE(
        NULLIF(internal.reportingCurrency,''),
        CASE
          WHEN UPPER(COALESCE(NULLIF(internal.procurementCurrency,''),NULLIF(purchaseItem.currency,''),billing.contractCurrency))
               <> UPPER(COALESCE(billing.contractCurrency,''))
          THEN COALESCE(NULLIF(internal.procurementCurrency,''),NULLIF(purchaseItem.currency,''),billing.contractCurrency)
          ELSE billing.contractCurrency
        END
      )) AS targetCurrency,
      UPPER(COALESCE(NULLIF(internal.procurementCurrency,''),NULLIF(purchaseItem.currency,''),billing.contractCurrency,'')) AS procurementCurrency,
      DATE_FORMAT(billing.startMonth,'%Y-%m-%d') AS startMonth
    FROM monthlyinternalservicefees fee
    JOIN billinginstanceledgers billing ON billing.ledgerId=fee.ledgerId
    LEFT JOIN internalserviceledgers internal ON internal.ledgerId=fee.ledgerId
    LEFT JOIN purchaseorderitems purchaseItem ON purchaseItem.id=billing.purchaseOrderItemId
    WHERE fee.writeOffMonth=:archiveMonth
      ${input.countryCode ? "AND fee.countryCode=:countryCode" : ""}
      AND fee.archived=0
      AND internal.voidedAt IS NULL
      AND UPPER(COALESCE(NULLIF(fee.currency,''),billing.contractCurrency,''))
          <> UPPER(COALESCE(
            NULLIF(internal.reportingCurrency,''),
            CASE
              WHEN UPPER(COALESCE(NULLIF(internal.procurementCurrency,''),NULLIF(purchaseItem.currency,''),billing.contractCurrency))
                   <> UPPER(COALESCE(billing.contractCurrency,''))
              THEN COALESCE(NULLIF(internal.procurementCurrency,''),NULLIF(purchaseItem.currency,''),billing.contractCurrency)
              ELSE billing.contractCurrency
            END
          ))
      AND (internal.exchangeRate IS NULL OR internal.exchangeRate <= 0)
  `, { archiveMonth: input.archiveMonth, countryCode: input.countryCode });
  const grouped = new Map<string, InternalServiceArchiveRateRequirement>();
  for (const row of rows) {
    const key = archiveRateRequirementKey(row as Record<string, unknown>);
    const current = grouped.get(key);
    if (current) {
      current.rowCount += 1;
    } else {
      grouped.set(key, {
        key,
        countryCode: String(row.countryCode ?? ""),
        sourceCurrency: String(row.sourceCurrency ?? ""),
        targetCurrency: String(row.targetCurrency ?? ""),
        procurementCurrency: String(row.procurementCurrency ?? ""),
        startMonth: String(row.startMonth ?? ""),
        ledgerCount: 1,
        rowCount: 1,
      });
    }
  }
  return [...grouped.values()].sort((left, right) =>
    left.countryCode.localeCompare(right.countryCode)
    || left.startMonth.localeCompare(right.startMonth)
    || left.sourceCurrency.localeCompare(right.sourceCurrency)
    || left.targetCurrency.localeCompare(right.targetCurrency),
  );
}

async function applyArchiveExchangeRatesLocked(input: {
  countryCode: string;
  archiveMonth: string;
  rates: InternalServiceArchiveRateInput[];
}) {
  const requirements = await listArchiveRateRequirements({ countryCode: input.countryCode, archiveMonth: input.archiveMonth });
  const requirementByKey = new Map(requirements.map((item) => [item.key, item]));
  const ledgers = await queryRows<Row>(`
    SELECT
      fee.ledgerId,
      fee.countryCode,
      UPPER(COALESCE(NULLIF(fee.currency,''),billing.contractCurrency,'')) AS sourceCurrency,
      UPPER(COALESCE(
        NULLIF(internal.reportingCurrency,''),
        CASE
          WHEN UPPER(COALESCE(NULLIF(internal.procurementCurrency,''),NULLIF(purchaseItem.currency,''),billing.contractCurrency))
               <> UPPER(COALESCE(billing.contractCurrency,''))
          THEN COALESCE(NULLIF(internal.procurementCurrency,''),NULLIF(purchaseItem.currency,''),billing.contractCurrency)
          ELSE billing.contractCurrency
        END
      )) AS targetCurrency,
      UPPER(COALESCE(NULLIF(internal.procurementCurrency,''),NULLIF(purchaseItem.currency,''),billing.contractCurrency,'')) AS procurementCurrency,
      DATE_FORMAT(billing.startMonth,'%Y-%m-%d') AS startMonth
    FROM monthlyinternalservicefees fee
    JOIN billinginstanceledgers billing ON billing.ledgerId=fee.ledgerId
    LEFT JOIN internalserviceledgers internal ON internal.ledgerId=fee.ledgerId
    LEFT JOIN purchaseorderitems purchaseItem ON purchaseItem.id=billing.purchaseOrderItemId
    WHERE fee.writeOffMonth=:archiveMonth
      ${input.countryCode ? "AND fee.countryCode=:countryCode" : ""}
      AND fee.archived=0
      AND internal.voidedAt IS NULL
      AND (internal.exchangeRate IS NULL OR internal.exchangeRate <= 0)
    GROUP BY fee.ledgerId,fee.countryCode,sourceCurrency,targetCurrency,procurementCurrency,startMonth
  `, { archiveMonth: input.archiveMonth, countryCode: input.countryCode });
  const rateByKey = new Map<string, number>();
  for (const rate of input.rates) {
    const key = archiveRateRequirementKey(rate);
    if (!requirementByKey.has(key)) throw new Error("提交的汇率与当前对账月份不匹配，请刷新后重试");
    const value = Number(rate.rate);
    if (!Number.isFinite(value) || value <= 0) throw new Error(`汇率必须大于 0：${rate.targetCurrency} → ${rate.sourceCurrency}`);
    rateByKey.set(key, value);
  }
  const affectedLedgerIds = new Set<string>();
  for (const ledger of ledgers) {
    const key = archiveRateRequirementKey(ledger as Record<string, unknown>);
    const rate = rateByKey.get(key);
    if (!rate) continue;
    const targetCurrency = String(ledger.targetCurrency ?? "");
    const procurementCurrency = String(ledger.procurementCurrency ?? "");
    await execute(`
      UPDATE internalserviceledgers
      SET reportingCurrency=:targetCurrency,exchangeRate=:rate,
        procurementCurrency=:procurementCurrency,
        procurementToContractRate=CASE
          WHEN :procurementCurrency=:targetCurrency THEN :rate
          ELSE procurementToContractRate
        END
      WHERE ledgerId=:ledgerId
    `, {
      ledgerId: ledger.ledgerId,
      targetCurrency,
      procurementCurrency,
      rate,
    });
    affectedLedgerIds.add(String(ledger.ledgerId));
  }
  for (const ledgerId of affectedLedgerIds) await regenerateInternalServiceLedger(ledgerId);
}

function archiveRateRequirementKey(input: Record<string, unknown> | InternalServiceArchiveRateInput) {
  return [
    String(input["countryCode"] ?? "").trim().toUpperCase(),
    String(input["sourceCurrency"] ?? "").trim().toUpperCase(),
    String(input["targetCurrency"] ?? "").trim().toUpperCase(),
    String(input["procurementCurrency"] ?? "").trim().toUpperCase(),
    String(input["startMonth"] ?? "").slice(0, 10),
  ].join("|");
}

async function getLedger(ledgerId: string) {
  const rows = await queryRows<LedgerRow>(
    `
      SELECT billing.ledgerId, billing.countryCode, billing.batchName, billing.requestNo, billing.poNo, billing.deviceCode, billing.modelCode, billing.nameEn,
        COALESCE(NULLIF(billing.supplierId, ''), requestItem.supplierId, requestByBusinessKey.supplierId) AS supplierId,
        COALESCE(NULLIF(billing.undertakingUnitId, ''), requestItem.undertakingUnitId, requestByBusinessKey.undertakingUnitId) AS undertakingUnitId,
        COALESCE(NULLIF(billing.customerId, ''), requestItem.customerId, requestByBusinessKey.customerId) AS customerId,
        billing.quantity, billing.contractCurrency AS currency, COALESCE(country.vatRate, billing.vatRate, 0) AS vatRate, billing.first24MonthPrice, billing.next36MonthPrice,
        COALESCE(purchaseItem.taxExcludedUnitPrice, billing.taxExcludedUnitPrice, 0) AS procurementTaxExcludedUnitPrice,
        COALESCE(purchaseItem.taxSurcharge, billing.taxSurcharge, 0) AS procurementTaxSurcharge,
        UPPER(COALESCE(NULLIF(purchaseItem.currency, ''), billing.contractCurrency)) AS procurementCurrency,
        internal.reportingCurrency, internal.exchangeRate, internal.procurementToContractRate,
        DATE_FORMAT(billing.startMonth, '%Y-%m-%d') AS startMonth
      FROM billinginstanceledgers billing
      LEFT JOIN countries country ON country.code = billing.countryCode
      LEFT JOIN purchaseorderitems purchaseItem ON purchaseItem.id = billing.purchaseOrderItemId
      LEFT JOIN requestitems requestItem ON requestItem.id = purchaseItem.requestItemId
      LEFT JOIN requestitems requestByBusinessKey ON requestByBusinessKey.requestNo = billing.requestNo AND requestByBusinessKey.deviceCode = billing.deviceCode
      LEFT JOIN internalserviceledgers internal ON internal.ledgerId = billing.ledgerId
      WHERE billing.ledgerId = :ledgerId LIMIT 1
    `,
    { ledgerId },
  );
  const row = rows[0];
  if (!row) return null;
  const ledger = normalizeLedger(row);
  const reportingCurrency = normalizeCurrencyCode(row.reportingCurrency)
    || (ledger.procurementCurrency && ledger.procurementCurrency !== normalizeCurrencyCode(ledger.currency)
      ? ledger.procurementCurrency
      : normalizeCurrencyCode(ledger.currency));
  const sourceCurrency = normalizeCurrencyCode(ledger.currency);
  const exchangeRate = await resolveLedgerRate({
    startMonth: ledger.startMonth,
    existingRate: row.exchangeRate,
    sourceCurrency,
    targetCurrency: reportingCurrency,
  });
  const procurementToContractRate = await resolveLedgerRate({
    startMonth: ledger.startMonth,
    existingRate: row.procurementToContractRate,
    sourceCurrency: normalizeCurrencyCode(ledger.procurementCurrency) || sourceCurrency,
    targetCurrency: sourceCurrency,
  });
  return {
    ...ledger,
    currency: sourceCurrency,
    reportingCurrency,
    exchangeRate,
    procurementCurrency: normalizeCurrencyCode(ledger.procurementCurrency) || sourceCurrency,
    procurementToContractRate,
  };
}

async function resolveLedgerRate(input: {
  startMonth: string;
  existingRate: unknown;
  sourceCurrency: string;
  targetCurrency: string;
}) {
  if (!input.sourceCurrency || !input.targetCurrency || input.sourceCurrency === input.targetCurrency) return 1;
  const existing = Number(input.existingRate);
  if (Number.isFinite(existing) && existing > 0) return existing;
  const rate = await resolveExchangeRate(input.startMonth, input.sourceCurrency, input.targetCurrency);
  if (!rate) throw new Error(`缺少 ${input.sourceCurrency}→${input.targetCurrency} 汇率，无法生成管理费`);
  return rate;
}

async function listConfirmedAdjustments(ledgerId: string): Promise<InternalServiceAdjustment[]> {
  const rows = await queryRows<Row>(
    `SELECT adjustmentNo, DATE_FORMAT(startMonth, '%Y-%m-%d') AS startMonth, DATE_FORMAT(endMonth, '%Y-%m-%d') AS endMonth,
       monthlyAmount, confirmedAt
     FROM internalservicefeeadjustments WHERE ledgerId = :ledgerId AND status = '已确认'`,
    { ledgerId },
  );
  return rows.map((row) => ({
    adjustmentNo: String(row.adjustmentNo), startMonth: String(row.startMonth), endMonth: String(row.endMonth),
    monthlyAmount: Number(row.monthlyAmount ?? 0), confirmedAt: String(row.confirmedAt ?? ""),
  }));
}

async function listPricingAdjustments(ledger: LedgerRow): Promise<InternalServicePricingAdjustment[]> {
  const rows = await queryRows<Row>(
    `
      SELECT bai.adjustmentNo, DATE_FORMAT(bai.effectiveMonth, '%Y-%m-%d') AS effectiveMonth,
        bai.adjustedFirst24MonthPrice, bai.adjustedNext36MonthPrice, ba.confirmedAt
      FROM billingadjustments ba
      INNER JOIN billingadjustmentitems bai ON bai.adjustmentNo = ba.adjustmentNo
      WHERE bai.countryCode = :countryCode
        AND bai.batchName = :batchName
        AND (bai.requestNo = :requestNo OR bai.requestNo = '')
        AND bai.deviceCode = :deviceCode
        AND ba.confirmedAt IS NOT NULL
      ORDER BY bai.effectiveMonth ASC, ba.confirmedAt ASC, bai.adjustmentNo ASC
    `,
    { countryCode: ledger.countryCode, batchName: ledger.batchName, requestNo: ledger.requestNo, deviceCode: ledger.deviceCode },
  );

  const timeline = Array.from({ length: 60 }, (_, index) => {
    const month = addMonths(ledger.startMonth, index);
    const effective = rows.filter((row) => month >= String(row.effectiveMonth));
    if (!effective.length) return null;
    return effective.sort((left, right) => {
      const confirmedDiff = getTime(right.confirmedAt) - getTime(left.confirmedAt);
      return confirmedDiff || String(right.adjustmentNo).localeCompare(String(left.adjustmentNo));
    })[0];
  });

  const adjustments: InternalServicePricingAdjustment[] = [];
  let previousAdjustmentNo = "";
  timeline.forEach((row, index) => {
    const adjustmentNo = String(row?.adjustmentNo ?? "");
    if (!adjustmentNo || adjustmentNo === previousAdjustmentNo) {
      previousAdjustmentNo = adjustmentNo;
      return;
    }
    adjustments.push({
      adjustmentNo,
      effectiveMonth: addMonths(ledger.startMonth, index),
      first24MonthlyAmount: Number(row?.adjustedFirst24MonthPrice ?? 0) * Number(ledger.quantity ?? 0),
      next36MonthlyAmount: Number(row?.adjustedNext36MonthPrice ?? 0) * Number(ledger.quantity ?? 0),
    });
    previousAdjustmentNo = adjustmentNo;
  });
  return adjustments;
}

function normalizeLedger(row: LedgerRow): LedgerRow {
  return {
    ...row,
    supplierId: String(row.supplierId ?? ""), undertakingUnitId: String(row.undertakingUnitId ?? ""), customerId: String(row.customerId ?? ""),
    quantity: Number(row.quantity ?? 0), vatRate: Number(row.vatRate ?? 0),
    procurementTaxExcludedUnitPrice: Number(row.procurementTaxExcludedUnitPrice ?? 0),
    procurementTaxSurcharge: Number(row.procurementTaxSurcharge ?? 0),
    first24MonthPrice: Number(row.first24MonthPrice ?? 0), next36MonthPrice: Number(row.next36MonthPrice ?? 0),
    startMonth: String(row.startMonth), currency: String(row.currency ?? "").toUpperCase(),
    procurementCurrency: String(row.procurementCurrency ?? "").toUpperCase(),
    reportingCurrency: String(row.reportingCurrency ?? "").toUpperCase(),
    exchangeRate: row.exchangeRate == null ? undefined : Number(row.exchangeRate),
    procurementToContractRate: row.procurementToContractRate == null ? undefined : Number(row.procurementToContractRate),
  };
}

function addMonths(startMonth: string, offset: number) {
  const date = new Date(`${firstDayOfMonth(startMonth)}T00:00:00`);
  date.setMonth(date.getMonth() + offset);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-01`;
}

function getTime(value: unknown) {
  const time = new Date(String(value ?? "").replace(" ", "T")).getTime();
  return Number.isNaN(time) ? 0 : time;
}
