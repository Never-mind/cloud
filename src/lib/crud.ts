import { randomUUID } from "crypto";
import { execute, hasTableColumn, INTERNAL_ID_COLUMN, queryRows, type Row } from "./db";
import { customerDisplayName, customerDisplaySql } from "./customer-display";
import { attachPartyCodes } from "./party-display";
import { getPartyShortName } from "./party-reference";
import type { EntityConfig } from "./modules";
import { DEFAULT_PAGE_SIZE, getKnownTotal, normalizePageSize } from "./pagination";
import { requireRequestType } from "./request-type";
import { formatTableDateExpression, formatTableDateTimeExpression, getNaturalBatchSort, getTableFilterOptionsOrderBy } from "./table-query";
import { findProductByCode } from "./po-product-service";
import { normalizeDateOnlyValue } from "./date-only";
import { normalizePurchaseOrderItemCurrency } from "./purchase-order-form";
import { DEFAULT_INSTANCE_MODEL_TYPE, requireInstanceModelType } from "./instance-model-type";
import { WRITE_OFF_BALANCE_TOLERANCE } from "./prepayment-writeoff-balance";

function quoteIdentifier(identifier: string) {
  return `\`${identifier.replace(/`/g, "``")}\``;
}

function appendImplicitFormFieldFilters(
  config: EntityConfig,
  searchParams: URLSearchParams,
  whereParts: string[],
  params: Row,
  fieldReference: (field: string) => string,
) {
  const configuredFilterKeys = new Set(config.filters.map((filter) => filter.key));
  for (const field of config.formFields) {
    if (configuredFilterKeys.has(field.key)) continue;
    const value = searchParams.get(field.key)?.trim();
    if (!value) continue;
    const parameterName = `fixed_${field.key.replace(/[^a-zA-Z0-9_]/g, "_")}`;
    whereParts.push(`${fieldReference(field.key)} = :${parameterName}`);
    params[parameterName] = value;
  }
}

function getWritableFields(config: EntityConfig) {
  return config.formFields.map((field) => field.key);
}

function getInsertFields(config: EntityConfig) {
  return Array.from(new Set([getPublicKey(config), ...getWritableFields(config)]));
}

function getPublicKey(config: EntityConfig) {
  return config.primaryKey;
}

function getStorageKey(config: EntityConfig) {
  return config.storagePrimaryKey ?? INTERNAL_ID_COLUMN;
}

type EntityLocator = {
  field: string;
  value: string;
};

async function resolveEntityLocator(config: EntityConfig, id: string): Promise<EntityLocator> {
  const storageKey = getStorageKey(config);
  if (!(await hasTableColumn(config.table, storageKey))) {
    return { field: getPublicKey(config), value: id };
  }

  const publicKey = getPublicKey(config);
  const publicRows = await queryRows<Row>(
    `SELECT ${quoteIdentifier(storageKey)} AS storageKey
       FROM ${quoteIdentifier(config.table)}
      WHERE ${quoteIdentifier(publicKey)} = :publicKey
      LIMIT 1`,
    { publicKey: id },
  );
  if (publicRows[0]?.storageKey !== null && publicRows[0]?.storageKey !== undefined) {
    return { field: storageKey, value: String(publicRows[0].storageKey) };
  }

  if (/^[1-9]\d*$/.test(id)) {
    const internalRows = await queryRows<Row>(
      `SELECT ${quoteIdentifier(storageKey)} AS storageKey
         FROM ${quoteIdentifier(config.table)}
        WHERE ${quoteIdentifier(storageKey)} = :storageKey
        LIMIT 1`,
      { storageKey: Number(id) },
    );
    if (internalRows[0]?.storageKey !== null && internalRows[0]?.storageKey !== undefined) {
      return { field: storageKey, value: String(internalRows[0].storageKey) };
    }
  }

  return { field: publicKey, value: id };
}

const shipmentDisplayFields = new Set([
  "quantity",
  "countryCode",
  "destinationAddress",
  "recipientName",
  "supplierName",
  "undertakingUnitName",
  "customerName",
  // 需求单号是派生列（物流表没有该字段，靠采购明细回查）
  "requestNo",
  // 是否签收按「派送时间有没有值」派生：物流表里的 isReceived 列历史数据全是 0，
  // 直接用会导致列表筛选、排序、候选值和列上显示的"是/否"完全对不上。
  "isReceived",
]);
const partyCodeDisplayFields = new Set(["supplierCode", "undertakingUnitCode", "customerCode"]);
const partyNameDisplayFields = new Set(["supplierName", "undertakingUnitName", "customerName"]);
const partyDisplayFields = new Set([...partyCodeDisplayFields, ...partyNameDisplayFields]);
const derivedRequestTypeEntityKeys = new Set(["monthly-billing-writeoffs", "service-fee-snapshot-items"]);

function isShipmentDelivered(value: unknown) {
  return value !== null && value !== undefined && String(value).trim() !== "";
}

function withShipmentReceiptStatus(config: EntityConfig, body: Row) {
  if (config.key !== "shipments") return body;
  return { ...body, isReceived: isShipmentDelivered(body.deliveredAt) };
}

/**
 * 往来方名称列要"按 ID 回查档案当前名称"，前提是这张表真的有对应的 ID 列。
 *
 * 有些实体只有名称文本列（例如 purchaseorderplanitems），没有 supplierId；
 * 不加判断就去关联档案会直接报 "Unknown column"。这里按表缓存一次列是否存在：
 * 已预热时缺列就退回旧口径（按存的文本），未预热时保持老行为，避免影响其它调用方。
 */
const partyIdColumnCache = new Map<string, Set<string>>();
const PARTY_ID_COLUMNS = ["supplierId", "undertakingUnitId", "customerId", "contractingUnitId"] as const;

export async function ensurePartyIdColumns(config: EntityConfig) {
  const cached = partyIdColumnCache.get(config.key);
  if (cached) return cached;
  const available = new Set<string>();
  await Promise.all(PARTY_ID_COLUMNS.map(async (column) => {
    if (await hasTableColumn(config.table, column)) available.add(column);
  }));
  partyIdColumnCache.set(config.key, available);
  return available;
}

function partyIdColumnAvailable(config: EntityConfig, column: string) {
  const available = partyIdColumnCache.get(config.key);
  return available ? available.has(column) : true;
}

async function normalizeEntityBody(config: EntityConfig, body: Row) {
  const nextBody = normalizeInstanceModelBody(config, withQuotationPartyAliases(config, withShipmentReceiptStatus(config, body)));
  const normalizedPoBody = normalizeCustomerPoBody(config, nextBody);
  const normalizedAliasBody = await normalizeCustomerProductAliasBody(config, normalizedPoBody);
  const normalizedProductBody = await normalizeProductMasterCategory(config, normalizedAliasBody);
  const normalizedQuotationBody = await normalizeQuotationItemProduct(config, normalizedProductBody);
  if (["requests", "request-items", "purchase-order-items"].includes(config.key)) {
    return await normalizePurchasePrices(config, {
      ...normalizedQuotationBody,
      requestType: requireRequestType(nextBody.requestType ?? "整机"),
    });
  }
  return await normalizePurchasePrices(config, normalizedQuotationBody);
}

function normalizeInstanceModelBody(config: EntityConfig, body: Row) {
  if (config.key !== "instance-models") return body;
  return {
    ...body,
    instanceType: requireInstanceModelType(body.instanceType, DEFAULT_INSTANCE_MODEL_TYPE),
  };
}

async function normalizeCustomerProductAliasBody(config: EntityConfig, body: Row) {
  if (config.key !== "customer-product-aliases") return body;
  const customerReference = String(body.customerId ?? "").trim();
  if (!customerReference) return body;

  const customer = (await queryRows<Row>(
    `SELECT customerId, customerCode, shortName, nameCn, name
       FROM merge_common_customers
      WHERE customerId = :customerReference OR customerCode = :customerReference
      LIMIT 1`,
    { customerReference },
  ))[0];
  if (!customer) {
    return { ...body, customerName: String(body.customerName ?? "").trim() || customerReference };
  }

  return {
    ...body,
    customerId: customer.customerId,
    customerName: customerDisplayName(customer, getPartyShortName(customer, ["customerCode", "customerId"])),
  };
}

function normalizeCustomerPoBody(config: EntityConfig, body: Row) {
  if (config.key === "customer-pos") {
    return {
      ...body,
      poDate: normalizeDateOnlyValue(body.poDate),
      deliveryDate: normalizeDateOnlyValue(body.deliveryDate),
    };
  }

  if (config.key === "customer-po-items") {
    return {
      ...body,
      targetUnitPrice: body.targetUnitPrice === null || body.targetUnitPrice === undefined || String(body.targetUnitPrice).trim() === ""
        ? 0
        : Number(body.targetUnitPrice),
      currency: String(body.currency ?? "").trim() || "USD",
      matchStatus: String(body.matchStatus ?? "").trim() || "unmatched",
    };
  }

  return body;
}

async function normalizeQuotationItemProduct(config: EntityConfig, body: Row) {
  if (config.key !== "quotation-items") return body;

  const productCode = String(body.productCode ?? "").trim();
  if (!productCode) return body;
  const product = await findProductByCode(productCode);
  if (!product) return body;

  return {
    ...body,
    productCode: product.productCode,
    productName: product.productName,
    brand: product.brand ?? null,
    productMasterId: product.productMasterId ?? null,
    productModelId: product.productModelId ?? null,
    productSpecId: product.productSpecId ?? null,
    tariffRate: product.tariffRate ?? 0,
    enableNom: body.enableNom ?? product.needNom ?? false,
  };
}

async function normalizeProductMasterCategory(config: EntityConfig, body: Row) {
  if (config.key !== "product-masters") return body;

  const category = String(body.category ?? "").trim();
  if (!category) return { ...body, hsCodeMx: null, tariffRate: 0, needNom: false };

  const rows = await queryRows<{ hsCode: string | null; taxRate: number | null; needNom: number | boolean | null }>(
    `SELECT hsCode, taxRate, needNom
       FROM merge_po_tariff_rates
      WHERE deviceType = :category
      ORDER BY updatedAt DESC, id ASC
      LIMIT 1`,
    { category },
  );
  const matched = rows[0];
  return {
    ...body,
    hsCodeMx: matched?.hsCode ?? null,
    tariffRate: Number(matched?.taxRate ?? 0),
    needNom: Number(matched?.needNom ?? 0) === 1,
  };
}

function withQuotationPartyAliases(config: EntityConfig, body: Row) {
  if (config.key !== "undertaking-units") return body;

  const code = firstNonBlank(body.entityCode, body.undertakingUnitCode);
  const name = firstNonBlank(body.entityName, body.name);
  return {
    ...body,
    entityCode: code,
    undertakingUnitCode: code,
    entityName: name,
    name,
  };
}

function firstNonBlank(...values: unknown[]) {
  return values.find((value) => value !== null && value !== undefined && String(value).trim() !== "") ?? null;
}

async function normalizePurchasePrices(config: EntityConfig, nextBody: Row) {
  if (config.key !== "purchase-order-items") return nextBody;

  const taxExcludedUnitPrice = Number(nextBody.taxExcludedUnitPrice ?? nextBody.unitPrice ?? 0);
  const taxSurcharge = Number(nextBody.taxSurcharge ?? 0);
  let fallbackCurrency = "USD";
  const purchaseOrderId = String(nextBody.purchaseOrderId ?? "").trim();
  const poNo = String(nextBody.poNo ?? "").trim();
  if (purchaseOrderId || poNo) {
    const order = (await queryRows<Row>(
      `SELECT currency FROM purchaseorders
        WHERE purchaseOrderId = :purchaseOrderId OR poNo = :poNo
        ORDER BY CASE WHEN purchaseOrderId = :purchaseOrderId THEN 0 ELSE 1 END
        LIMIT 1`,
      { purchaseOrderId: purchaseOrderId || "__none__", poNo: poNo || "__none__" },
    ))[0];
    fallbackCurrency = String(order?.currency ?? "USD");
  }
  return {
    ...nextBody,
    taxExcludedUnitPrice,
    taxSurcharge,
    unitPrice: taxExcludedUnitPrice + taxSurcharge,
    currency: normalizePurchaseOrderItemCurrency(nextBody.currency, normalizePurchaseOrderItemCurrency(fallbackCurrency)),
  };
}

function withPrimaryKey(config: EntityConfig, body: Row) {
  if (body[config.primaryKey]) return body;
  return {
    ...body,
    // Product master, model, and specification IDs are CHAR(36); keep generated
    // IDs UUID-sized so generic create/import works for every entity family.
    [config.primaryKey]: randomUUID(),
  };
}

export async function listEntityRows(config: EntityConfig, searchParams: URLSearchParams) {
  // 预热"这张表有哪些往来方 ID 列"，供关键字搜索与筛选决定能否按 ID 回查档案
  await ensurePartyIdColumns(config);
  const requestedPage = Math.max(1, Math.floor(Number(searchParams.get("page") ?? 1) || 1));
  const pageSize = normalizePageSize(Number(searchParams.get("pageSize") ?? DEFAULT_PAGE_SIZE));
  const keyword = searchParams.get("keyword")?.trim();
  const table = quoteIdentifier(config.table);
  const shipmentAlias = config.key === "shipments" ? "shipment" : "";
  const tableSource = shipmentAlias ? `${table} AS ${shipmentAlias}` : table;
  const fieldReference = (field: string) => shipmentAlias ? `${shipmentAlias}.${quoteIdentifier(field)}` : quoteIdentifier(field);
  const fields = Array.from(new Set([
    ...[...config.listFields, ...config.formFields].map((field) => field.key),
    ...(financePartyEntityKeys.has(config.key) ? ["supplierId", "undertakingUnitId", "customerId"] : []),
  ]));
  const displayOnlyFields = config.key === "customer-pos"
    ? new Set(["undertakingUnitName", "customerName", "opportunityName"])
    : config.key === "quotations"
      ? new Set(["contractingUnitName", "customerName", "opportunityName", "settlementProjectNo", "settlementProjectId"])
      : config.key === "settlement-projects"
        ? new Set(["opportunityName"])
        : config.key === "customers"
          ? new Set(["cooperationCount"])
      : config.key === "history-quotations"
        ? new Set(["customerId"])
        : config.key === "customer-product-aliases"
          ? new Set(["customerName"])
    : config.key === "request-items"
    ? partyDisplayFields
    : config.key === "purchase-orders"
      ? new Set(["requestType", "countryCode"])
      : config.key === "prepayment-contracts"
        ? new Set(["countryCode"])
      : config.key === "service-fee-snapshots"
        ? new Set(["receivingUnitCode", "payerCustomerCode", "undertakingUnitName", "customerName"])
        : derivedRequestTypeEntityKeys.has(config.key)
          ? new Set(["requestType", ...partyDisplayFields])
          : config.key === "shipments"
            ? new Set([...shipmentDisplayFields, "requestType"])
            : financePartyEntityKeys.has(config.key)
              ? partyDisplayFields
              : new Set<string>();
  const storageFields = fields.filter((field) => !displayOnlyFields.has(field));
  const fieldTypes = new Map(
    [...config.listFields, ...config.formFields].map((field) => [field.key, field.type]),
  );
  const selectedFields = storageFields
    .map((field) => {
      const reference = fieldReference(field);
      const type = fieldTypes.get(field);
      const displayReference = config.key === "quotation-items" && field === "brand"
        ? `(SELECT COALESCE(NULLIF(quotationItem.brand, ''), master.brand, '') FROM merge_po_quotation_items quotationItem LEFT JOIN merge_po_product_masters master ON master.id = quotationItem.productMasterId WHERE quotationItem.id = ${quoteIdentifier(config.table)}.${quoteIdentifier(config.primaryKey)} LIMIT 1)`
        : getPartyPrimaryContactExpression(config, field, reference) ?? reference;
      const selectedReference = type === "date"
        ? formatTableDateExpression(reference)
        : type === "datetime"
          ? formatTableDateTimeExpression(reference)
        : field === "countryCode"
          ? normalizeCountryExpression(reference)
          : displayReference;
      return `${selectedReference} AS ${quoteIdentifier(field)}`;
    })
    .concat(
      config.listFields
       .filter((field) =>
         (derivedRequestTypeEntityKeys.has(config.key) && field.key === "requestType")
         || (config.key === "purchase-orders" && field.key === "countryCode")
         || (config.key === "prepayment-contracts" && field.key === "countryCode")
         || (config.key === "shipments" && ["requestNo", "quantity"].includes(field.key)),
       )
        .map((field) => `${getEntityDisplayFieldExpression(config, field.key)} AS ${quoteIdentifier(field.key)}`),
    )
    .concat(config.key === "customer-pos"
      ? config.listFields
        .filter((field) => ["undertakingUnitName", "customerName", "opportunityName"].includes(field.key))
        .map((field) => `${getEntityDisplayFieldExpression(config, field.key)} AS ${quoteIdentifier(field.key)}`)
      : [])
    .concat(config.key === "quotations"
      ? config.listFields
        .filter((field) => ["contractingUnitName", "customerName", "opportunityName"].includes(field.key))
        .map((field) => `${getEntityDisplayFieldExpression(config, field.key)} AS ${quoteIdentifier(field.key)}`)
      : [])
    .concat(config.key === "settlement-projects"
      ? config.listFields
        .filter((field) => field.key === "opportunityName")
        .map((field) => `${getEntityDisplayFieldExpression(config, field.key)} AS ${quoteIdentifier(field.key)}`)
      : [])
    .concat(config.key === "customers"
      ? config.listFields
        .filter((field) => field.key === "cooperationCount")
        .map((field) => `${getEntityDisplayFieldExpression(config, field.key)} AS ${quoteIdentifier(field.key)}`)
      : [])
    /**
     * 报价单的「项目结算」是派生值：改版后确认报价单不再自动建项目，
     * 所以要能看出这张报价单立没立项、对应哪个项目单号。
     */
    .concat(config.key === "quotations" ? [
      `(SELECT sp.projectNo FROM merge_po_settlement_projects sp WHERE sp.quotationId = ${table}.id LIMIT 1) AS ${quoteIdentifier("settlementProjectNo")}`,
      `(SELECT sp.id FROM merge_po_settlement_projects sp WHERE sp.quotationId = ${table}.id LIMIT 1) AS ${quoteIdentifier("settlementProjectId")}`,
    ] : [])
    .concat(config.key === "history-quotations"
      ? config.listFields
        .filter((field) => field.key === "customerId")
        .map((field) => `${getEntityDisplayFieldExpression(config, field.key)} AS ${quoteIdentifier(field.key)}`)
      : [])
    .concat(config.key === "customer-product-aliases"
      ? config.listFields
        .filter((field) => field.key === "customerName")
        .map((field) => `${getEntityDisplayFieldExpression(config, field.key)} AS ${quoteIdentifier(field.key)}`)
      : [])
    .concat(config.key === "purchase-orders"
      ? [`
          COALESCE((
            SELECT GROUP_CONCAT(DISTINCT COALESCE(NULLIF(poi.requestType, ''), NULLIF(ri.requestType, ''), NULLIF(req.requestType, ''), '整机') ORDER BY COALESCE(NULLIF(poi.requestType, ''), NULLIF(ri.requestType, ''), NULLIF(req.requestType, ''), '整机') SEPARATOR ' / ')
            FROM purchaseorderitems AS poi
            LEFT JOIN requestitems AS ri ON ri.id = poi.requestItemId
            LEFT JOIN requests AS req ON req.requestNo = COALESCE(poi.requestNo, ri.requestNo)
            WHERE poi.purchaseOrderId = purchaseorders.purchaseOrderId
          ), '整机') AS \`requestType\`
        `]
      : [])
    .join(", ");
  const internalIdField = await hasTableColumn(config.table, getStorageKey(config))
    ? `${fieldReference(getStorageKey(config))} AS ${quoteIdentifier(getStorageKey(config))}`
    : "";
  const whereParts: string[] = [];
  const params: Row = {};

  if (keyword) {
    const keywordFields = config.key === "product-masters"
      ? ["masterCode", "name", "nameEn", "specification", "brand", "category"]
      : config.key === "quotations"
        ? ["quotationNo", "projectName", "customerId", "contractingUnitId", "sourcePoNo", "remark"]
        : storageFields.slice(0, 5);
    const keywordExpressions = keywordFields.map((field) => `${fieldReference(field)} LIKE :keyword`);
    /**
     * 往来方名称列按 ID 回查档案当前名称后再匹配。
     *
     * 这些列在表里存的是"保存当时"的文本，档案改名后列表已经显示新简称，
     * 但关键词搜索还按旧文本 → 搜新简称搜不出来（华为云台账之前就是这个毛病）。
     * 这里把所有往来方名称列都补上按 ID 解析的口径，与列表/筛选保持一致。
     */
    for (const field of config.listFields) {
      if (!partyDisplayFields.has(field.key) && field.key !== "contractingUnitName") continue;
      const displayExpression = getEntityDisplayFieldExpression(config, field.key);
      if (displayExpression) keywordExpressions.push(`${displayExpression} LIKE :keyword`);
    }
    if (config.key === "quotations") {
      keywordExpressions.push(
        `${getEntityDisplayFieldExpression(config, "customerName")} LIKE :keyword`,
        `${getEntityDisplayFieldExpression(config, "contractingUnitName")} LIKE :keyword`,
      );
    }
    if (config.key === "customer-product-aliases") {
      keywordExpressions.push(`${getEntityDisplayFieldExpression(config, "customerName")} LIKE :keyword`);
    }
    whereParts.push(`(${keywordExpressions.join(" OR ")})`);
    params.keyword = `%${keyword}%`;
  }

  for (const filter of config.filters) {
    if (filter.key === "keyword") continue;
    const value = searchParams.get(filter.key)?.trim();
    if (value) {
      /**
       * 预付款合同的核销状态是派生值（合同金额 vs 该合同已生效的月核销合计），没有对应字段，
       * 所以用子查询在库侧筛选，这样分页 total、翻页、导出跟列表口径完全一致。
       * 草稿合同不参与核销（没有月核销明细），一律不纳入已平 / 未平判断，避免出现"未平（少 X）"的误导。
       */
      if (config.key === "prepayment-contracts" && filter.key === "writeOffStatus") {
        const written = `COALESCE((SELECT SUM(writeOffSort.monthlyAmount) FROM monthlyprepaymentwriteoffs writeOffSort WHERE writeOffSort.contractNo = ${table}.contractNo), 0)`;
        const target = `COALESCE((SELECT SUM(writeOffItem.contractTotalAmount) FROM prepaymentcontractitems writeOffItem WHERE writeOffItem.contractNo = ${table}.contractNo), 0)`;
        const gap = `ABS(ROUND(${written}, 2) - ROUND(${target}, 2))`;
        whereParts.push(
          value === "已平"
            ? `${table}.status = '已确认' AND ${gap} <= ${WRITE_OFF_BALANCE_TOLERANCE}`
            : `${table}.status = '已确认' AND ${gap} > ${WRITE_OFF_BALANCE_TOLERANCE}`,
        );
        continue;
      }
      /**
       * 报价单的「项目结算」筛选：已立项 / 待立项。
       * 用 EXISTS 在库侧筛，分页 total、翻页、导出跟列表口径一致。
       */
      if (config.key === "quotations" && filter.key === "projectStatus") {
        const exists = `EXISTS (SELECT 1 FROM merge_po_settlement_projects sp WHERE sp.quotationId = ${table}.id)`;
        if (value === "created") whereParts.push(exists);
        // 「待立项」只针对已确认的报价单：草稿本来就没有项目，不该算进来
        else if (value === "pending") whereParts.push(`${table}.status = 'confirmed' AND NOT ${exists}`);
        continue;
      }
      if (config.key === "shipments" && filter.key === "receiptStatus") {
        if (value === "received") whereParts.push(`${fieldReference("deliveredAt")} IS NOT NULL`);
        if (value === "unreceived") whereParts.push(`${fieldReference("deliveredAt")} IS NULL`);
        continue;
      }
      if (config.key === "shipments" && filter.key === "countryCode") {
        whereParts.push(`
          EXISTS (
            SELECT 1
            FROM purchaseorderitems AS poi
            INNER JOIN requestitems AS ri ON ri.id = poi.requestItemId
            INNER JOIN requests AS req ON req.requestNo = ri.requestNo
            WHERE (
              poi.id = shipment.purchaseOrderItemId
              OR (
                NULLIF(shipment.poNo, '') IS NOT NULL
                AND NULLIF(shipment.deviceCode, '') IS NOT NULL
                AND poi.poNo = shipment.poNo
                AND ri.deviceCode = shipment.deviceCode
              )
            )
            AND UPPER(TRIM(SUBSTRING_INDEX(req.countryCode, '-', 1))) = UPPER(:countryCode)
          )
        `);
        params.countryCode = normalizeCountryCodeFilter(value);
        continue;
      }
      if (filter.key === "countryCode") {
        whereParts.push(`${getEntityFilterFieldExpression(config, filter.key, shipmentAlias)} = :${filter.key}`);
        params[filter.key] = normalizeCountryCodeFilter(value);
        continue;
      }
      if (filter.key === "requestType" && config.key === "purchase-orders") {
        whereParts.push(`
          EXISTS (
            SELECT 1
            FROM purchaseorderitems AS poi
            LEFT JOIN requestitems AS ri ON ri.id = poi.requestItemId
            LEFT JOIN requests AS req ON req.requestNo = COALESCE(poi.requestNo, ri.requestNo)
            WHERE poi.purchaseOrderId = purchaseorders.purchaseOrderId
              AND COALESCE(NULLIF(poi.requestType, ''), NULLIF(ri.requestType, ''), NULLIF(req.requestType, ''), '整机') = :requestType
          )
        `);
        params.requestType = value;
        continue;
      }
      if (filter.key === "requestType" && derivedRequestTypeEntityKeys.has(config.key)) {
        const requestTypeExpression = getEntityDisplayFieldExpression(config, "requestType");
        if (requestTypeExpression) {
          whereParts.push(`${requestTypeExpression} = :requestType`);
          params.requestType = value;
        }
        continue;
      }
      if (filter.key === "requestType" && config.key === "shipments") {
        whereParts.push(`
          EXISTS (
            SELECT 1
            FROM purchaseorderitems AS poi
            LEFT JOIN requestitems AS ri ON ri.id = poi.requestItemId
            LEFT JOIN requests AS req ON req.requestNo = COALESCE(poi.requestNo, ri.requestNo)
            WHERE (
              poi.id = shipment.purchaseOrderItemId
              OR (
                NULLIF(shipment.poNo, '') IS NOT NULL
                AND NULLIF(shipment.deviceCode, '') IS NOT NULL
                AND poi.poNo = shipment.poNo
                AND ri.deviceCode = shipment.deviceCode
              )
            )
            AND COALESCE(NULLIF(poi.requestType, ''), NULLIF(ri.requestType, ''), NULLIF(req.requestType, ''), '整机') = :requestType
          )
        `);
        params.requestType = value;
        continue;
      }
      whereParts.push(`${fieldReference(filter.key)} = :${filter.key}`);
      params[filter.key] = value;
    }
  }

  if (
    (config.key === "purchase-order-sn-items" || config.key === "purchase-order-plan-items") &&
    searchParams.get("purchaseOrderId")?.trim()
  ) {
    whereParts.push("`purchaseOrderId` = :purchaseOrderId");
    params.purchaseOrderId = searchParams.get("purchaseOrderId")!.trim();
  }

  appendImplicitFormFieldFilters(config, searchParams, whereParts, params, fieldReference);

  const filterableStorageFields = new Set(storageFields);
  for (const field of config.listFields) {
    const values = Array.from(new Set(searchParams.getAll(`filter.${field.key}`).map((value) => value.trim()).filter(Boolean)));
    if (!values.length) continue;
    /**
     * 预付款合同的国家挂在明细上，且主单列展示的是"多国用 / 连接"，直接 IN 匹配不上，
     * 所以用 EXISTS 命中明细里的任一国家，保证多国合同也能被单个国家筛出来。
     */
    if (config.key === "prepayment-contracts" && field.key === "countryCode") {
      whereParts.push(`
        EXISTS (
          SELECT 1
          FROM prepaymentcontractitems countryFilterItem
          WHERE countryFilterItem.contractNo = ${table}.contractNo
            AND UPPER(TRIM(SUBSTRING_INDEX(countryFilterItem.countryCode, '-', 1))) IN (:columnFilter_countryCode)
        )
      `);
      params.columnFilter_countryCode = values.map((value) => normalizeCountryCodeFilter(value));
      continue;
    }
    const parameterName = `columnFilter_${field.key.replace(/[^a-zA-Z0-9_]/g, "_")}`;
    const expression = filterableStorageFields.has(field.key)
      ? getEntityFilterFieldExpression(config, field.key, shipmentAlias)
      : getEntityDisplayFieldExpression(config, field.key, shipmentAlias);
    if (!expression) continue;
    whereParts.push(`${expression} IN (:${parameterName})`);
    params[parameterName] = values;
  }

  const where = whereParts.length ? `WHERE ${whereParts.join(" AND ")}` : "";
  const orderBy = getEntityOrderBy(config, shipmentAlias, searchParams);
  const knownTotal = getKnownTotal(searchParams);
  // 物流数量与列表共用筛选条件，汇总全部匹配行，不受分页或客户端缓存条数影响。
  const shipmentSummary = config.key === "shipments"
    ? (await queryRows<{ total: number; totalQuantity: number }>(
      `SELECT COUNT(*) AS total,
        COALESCE(SUM(${getEntityDisplayFieldExpression(config, "quantity", shipmentAlias)}), 0) AS totalQuantity
       FROM ${tableSource} ${where}`,
      params,
    ))[0]
    : undefined;
  const normalizedTotal = shipmentSummary ? Number(shipmentSummary.total ?? 0) : knownTotal ?? Number((await queryRows<{ total: number }>(
    `SELECT COUNT(*) AS total FROM ${tableSource} ${where}`,
    params,
  ))[0]?.total ?? 0);
  const totalPages = Math.max(1, Math.ceil(normalizedTotal / pageSize));
  const page = Math.min(requestedPage, totalPages);
  params.limit = pageSize;
  params.offset = (page - 1) * pageSize;
  const selectFields = [internalIdField, selectedFields].filter(Boolean).join(", ");
  const rows = await queryRows(
    `SELECT ${selectFields} FROM ${tableSource} ${where} ${orderBy} LIMIT :limit OFFSET :offset`,
    params,
  );

  const normalizedRows = rows.map((row) => normalizeQuotationPartyRow(config, row));
  const enrichedRows = config.key === "shipments"
    ? await enrichShipmentRows(normalizedRows)
    : config.key === "service-fee-snapshots"
      ? await enrichServiceFeeSnapshotParties(normalizedRows)
    : await enrichFinancialPartyRows(config.key, normalizedRows);
  const statusCounts = config.key === "quotations"
    ? Object.fromEntries(
      (await queryRows<{ status: string; count: number }>(
        `SELECT status, COUNT(*) AS count FROM ${table} GROUP BY status`,
      )).map((row) => [String(row.status ?? ""), Number(row.count ?? 0)]),
    )
    : undefined;
  return {
    rows: enrichedRows,
    total: normalizedTotal,
    page,
    pageSize,
    totalPages,
    ...(shipmentSummary ? { totalQuantity: Number(shipmentSummary.totalQuantity ?? 0) } : {}),
    ...(statusCounts ? { statusCounts } : {}),
  };
}

function normalizeQuotationPartyRow(config: EntityConfig, row: Row) {
  if (config.key !== "undertaking-units") return row;
  return {
    ...row,
    entityCode: firstNonBlank(row.entityCode, row.undertakingUnitCode),
    entityName: firstNonBlank(row.entityName, row.name),
  };
}

function getPartyPrimaryContactExpression(config: EntityConfig, field: string, fallback: string) {
  const relation = config.key === "suppliers"
    ? { table: "merge_common_supplier_contacts", ownerColumn: "supplierId", ownerReference: `${quoteIdentifier(config.table)}.supplierId` }
    : config.key === "customers"
      ? { table: "merge_common_customer_contacts", ownerColumn: "customerId", ownerReference: `${quoteIdentifier(config.table)}.customerId` }
      : config.key === "undertaking-units"
        ? { table: "merge_common_undertaking_unit_contacts", ownerColumn: "undertakingUnitId", ownerReference: `${quoteIdentifier(config.table)}.undertakingUnitId` }
        : null;
  const contactColumn = field === "contactName" ? "name" : field === "contactPhone" ? "phone" : field === "contactEmail" ? "email" : "";
  if (!relation || !contactColumn) return null;
  return `COALESCE((SELECT primaryContact.${quoteIdentifier(contactColumn)}
    FROM ${quoteIdentifier(relation.table)} AS primaryContact
    WHERE primaryContact.${quoteIdentifier(relation.ownerColumn)} = ${relation.ownerReference}
      AND primaryContact.isPrimary = 1
    ORDER BY primaryContact.updatedAt DESC
    LIMIT 1), ${fallback})`;
}

function normalizeCountryCodeFilter(value: string) {
  return value.split(/\s*-\s*/, 1)[0].trim();
}

export function getEntityOrderBy(config: EntityConfig, shipmentAlias = "shipment", searchParams?: URLSearchParams) {
  const requestedSortField = searchParams?.get("sortField")?.trim() ?? "";
  const requestedSortOrder = searchParams?.get("sortOrder") === "asc" ? "ASC" : searchParams?.get("sortOrder") === "desc" ? "DESC" : "";
  const sortableFields = new Set(config.listFields.map((field) => field.key));
  const fields = new Set([
    ...config.listFields.map((field) => field.key),
    ...config.formFields.map((field) => field.key),
  ]);
  if (requestedSortField && requestedSortOrder && sortableFields.has(requestedSortField) && fields.has(requestedSortField)) {
    const sortReference = getEntitySortReference(config, requestedSortField, shipmentAlias);
    if (sortReference) {
      const tieBreaker = config.primaryKey === requestedSortField ? "" : `${fieldReferenceForSort(config, config.primaryKey, shipmentAlias)} ASC`;
      return `ORDER BY ${requestedSortField === "batchName"
        ? getNaturalBatchSort(sortReference, requestedSortOrder, tieBreaker)
        : `${sortReference} ${requestedSortOrder}${tieBreaker ? `, ${tieBreaker}` : ""}`}`;
    }
  }
  if (config.key === "shipments") {
    const prefix = shipmentAlias ? `${shipmentAlias}.` : "";
    return `
      ORDER BY
        CASE WHEN TRIM(COALESCE(${prefix}\`batchName\`, '')) REGEXP '^[A-Za-z]+-[0-9]+$' THEN 0 ELSE 1 END,
        CAST(SUBSTRING_INDEX(TRIM(${prefix}\`batchName\`), '-', -1) AS UNSIGNED) DESC,
        UPPER(SUBSTRING_INDEX(TRIM(${prefix}\`batchName\`), '-', 1)) ASC,
        ${prefix}\`createdAt\` DESC
    `;
  }
  if (config.key === "request-items") {
    const batchName = `(
      SELECT requestSort.batchName
      FROM requests AS requestSort
      WHERE requestSort.requestNo = requestitems.requestNo
      LIMIT 1
    )`;
    return getBatchOrderBy(batchName, "requestitems.requestNo ASC, requestitems.id ASC");
  }
  if (config.key === "purchase-order-items") {
    const batchName = `(
      SELECT requestSort.batchName
      FROM requestitems AS requestItemSort
      LEFT JOIN requests AS requestSort ON requestSort.requestNo = requestItemSort.requestNo
      WHERE requestItemSort.id = purchaseorderitems.requestItemId
        OR (
          NULLIF(purchaseorderitems.requestNo, '') IS NOT NULL
          AND requestItemSort.requestNo = purchaseorderitems.requestNo
        )
      LIMIT 1
    )`;
    return getBatchOrderBy(batchName, "purchaseorderitems.poNo ASC, purchaseorderitems.id ASC");
  }
  if (config.key === "billing-ledgers") {
    return getBatchOrderBy(
      "billinginstanceledgers.`batchName`",
      "billinginstanceledgers.`countryCode` ASC, billinginstanceledgers.`requestNo` ASC, billinginstanceledgers.`ledgerId` ASC",
    );
  }
  return config.defaultSort ? `ORDER BY ${config.defaultSort}` : "";
}

function fieldReferenceForSort(config: EntityConfig, field: string, shipmentAlias: string) {
  return shipmentAlias && config.key === "shipments"
    ? `${shipmentAlias}.${quoteIdentifier(field)}`
    : quoteIdentifier(field);
}

function getEntitySortReference(config: EntityConfig, field: string, shipmentAlias: string) {
  const displayOnlyFields = config.key === "customer-pos"
    ? new Set(["undertakingUnitName", "customerName"])
    : config.key === "quotations"
      ? new Set(["contractingUnitName", "customerName"])
      : config.key === "history-quotations"
        ? new Set(["customerId"])
        : config.key === "customer-product-aliases"
          ? new Set(["customerName"])
    : config.key === "prepayment-contracts"
    ? new Set(["countryCode"])
    : config.key === "shipments"
    ? shipmentDisplayFields
    : config.key === "service-fee-snapshots"
      ? new Set(["receivingUnitCode", "payerCustomerCode", "undertakingUnitName", "customerName"])
      : derivedRequestTypeEntityKeys.has(config.key)
        ? new Set(["requestType", ...partyDisplayFields])
      : config.key === "purchase-orders"
        ? new Set(["requestType", "countryCode"])
        : config.key === "prepayment-contracts"
          ? new Set(["countryCode"])
        : financePartyEntityKeys.has(config.key)
          ? partyDisplayFields
          : new Set<string>();
  if (displayOnlyFields.has(field)) {
    const displayExpression = getEntityDisplayFieldExpression(config, field, shipmentAlias);
    if (displayExpression) return displayExpression;
    if (config.key === "purchase-orders" && field === "requestType") {
      return `(SELECT GROUP_CONCAT(DISTINCT COALESCE(NULLIF(typeItem.requestType, ''), NULLIF(typeRequestItem.requestType, ''), NULLIF(typeRequest.requestType, ''), '整机') ORDER BY COALESCE(NULLIF(typeItem.requestType, ''), NULLIF(typeRequestItem.requestType, ''), NULLIF(typeRequest.requestType, ''), '整机') SEPARATOR ' / ') FROM purchaseorderitems typeItem LEFT JOIN requestitems typeRequestItem ON typeRequestItem.id = typeItem.requestItemId LEFT JOIN requests typeRequest ON typeRequest.requestNo = COALESCE(typeItem.requestNo, typeRequestItem.requestNo) WHERE typeItem.purchaseOrderId = purchaseorders.purchaseOrderId)`;
    }
    return null;
  }
  if (field === "countryCode") return getEntityFilterFieldExpression(config, field, shipmentAlias);
  return fieldReferenceForSort(config, field, shipmentAlias);
}

export async function listEntityFilterOptions(
  config: EntityConfig,
  searchParams: URLSearchParams,
) {
  await ensurePartyIdColumns(config);
  const field = searchParams.get("field")?.trim() ?? "";
  const keyword = searchParams.get("keyword")?.trim() ?? "";
  const fieldConfig = config.listFields.find((item) => item.key === field);
  if (!fieldConfig) return { options: [] as Array<{ value: string; count: number }> };

  if (config.key === "purchase-orders" && field === "requestType") {
    const params: Row = {};
    const keywordClause = keyword ? "AND COALESCE(NULLIF(typeItem.requestType, ''), NULLIF(typeRequestItem.requestType, ''), NULLIF(typeRequest.requestType, ''), '整机') LIKE :optionKeyword" : "";
    if (keyword) params.optionKeyword = `%${keyword}%`;
    const rows = await queryRows<{ value: string; count: number }>(
      `
        SELECT value, COUNT(*) AS count
        FROM (
          SELECT purchase.purchaseOrderId,
            COALESCE(NULLIF(typeItem.requestType, ''), NULLIF(typeRequestItem.requestType, ''), NULLIF(typeRequest.requestType, ''), '整机') AS value
          FROM purchaseorders purchase
          LEFT JOIN purchaseorderitems typeItem ON typeItem.purchaseOrderId = purchase.purchaseOrderId
          LEFT JOIN requestitems typeRequestItem ON typeRequestItem.id = typeItem.requestItemId
          LEFT JOIN requests typeRequest ON typeRequest.requestNo = COALESCE(typeItem.requestNo, typeRequestItem.requestNo)
          WHERE 1 = 1 ${keywordClause}
          GROUP BY purchase.purchaseOrderId, value
        ) valuesList
        GROUP BY value
        ORDER BY value
        LIMIT 500
      `,
      params,
    );
    return { options: rows.map((row) => ({ value: String(row.value ?? ""), label: getFilterOptionLabel(String(row.value ?? ""), fieldConfig), count: Number(row.count ?? 0) })) };
  }

  /**
   * 预付款合同主单没有国家字段，国家来自明细。列上展示的是去重后的"多国用 / 连接"，
   * 但筛选候选值必须是**单个国家**（否则选中 "MX / BR" 无法与明细匹配），
   * 所以这里单独按明细去重取值，配合列表侧的 EXISTS 筛选。
   */
  if (config.key === "prepayment-contracts" && field === "countryCode") {
    const params: Row = {};
    const whereParts = [`TRIM(COALESCE(optionItem.countryCode, '')) <> ''`];
    const status = searchParams.get("status")?.trim();
    if (status) {
      whereParts.push(`optionContract.status = :optionStatus`);
      params.optionStatus = status;
    }
    if (keyword) {
      whereParts.push(`UPPER(TRIM(SUBSTRING_INDEX(optionItem.countryCode, '-', 1))) LIKE :optionKeyword`);
      params.optionKeyword = `%${keyword.toUpperCase()}%`;
    }
    const rows = await queryRows<{ value: string; count: number }>(
      `SELECT optionValues.value, COUNT(*) AS count
         FROM (
           SELECT DISTINCT optionContract.contractNo,
                  UPPER(TRIM(SUBSTRING_INDEX(optionItem.countryCode, '-', 1))) AS value
             FROM prepaymentcontracts optionContract
             INNER JOIN prepaymentcontractitems optionItem ON optionItem.contractNo = optionContract.contractNo
            WHERE ${whereParts.join(" AND ")}
         ) optionValues
        GROUP BY optionValues.value
        ORDER BY optionValues.value
        LIMIT 500`,
      params,
    );
    return { options: rows.map((row) => ({ value: String(row.value ?? ""), label: getFilterOptionLabel(String(row.value ?? ""), fieldConfig), count: Number(row.count ?? 0) })) };
  }

  const displayOnlyFields = config.key === "customer-pos"
    ? new Set(["undertakingUnitName", "customerName"])
    : config.key === "quotations"
      ? new Set(["contractingUnitName", "customerName"])
      : config.key === "history-quotations"
        ? new Set(["customerId"])
        : config.key === "customer-product-aliases"
          ? new Set(["customerName"])
    : config.key === "shipments"
    ? shipmentDisplayFields
    : config.key === "service-fee-snapshots"
      ? new Set(["receivingUnitCode", "payerCustomerCode", "undertakingUnitName", "customerName"])
      : derivedRequestTypeEntityKeys.has(config.key)
        ? new Set(["requestType", ...partyDisplayFields])
      : financePartyEntityKeys.has(config.key)
        ? partyDisplayFields
        : new Set<string>();
  const shipmentAlias = config.key === "shipments" ? "shipment" : "";
  const table = quoteIdentifier(config.table);
  const tableSource = shipmentAlias ? `${table} AS ${shipmentAlias}` : table;
  const reference = displayOnlyFields.has(field)
    ? getEntityDisplayFieldExpression(config, field, shipmentAlias)
    : getEntityFilterFieldExpression(config, field, shipmentAlias);
  if (!reference) return { options: [] as Array<{ value: string; count: number }> };
  const params: Row = {};
  const whereParts = [`${reference} IS NOT NULL`, `TRIM(${reference}) <> ''`];
  if (keyword) {
    whereParts.push(`${reference} LIKE :optionKeyword`);
    params.optionKeyword = `%${keyword}%`;
  }
  for (const filter of config.filters) {
    if (filter.key === "keyword" || filter.key === field) continue;
    const value = searchParams.get(filter.key)?.trim();
    if (!value) continue;
    if (config.key === "shipments" && filter.key === "countryCode") {
      const countryExpression = getEntityDisplayFieldExpression(config, "countryCode", shipmentAlias);
      if (countryExpression) {
        whereParts.push(`${countryExpression} = UPPER(TRIM(SUBSTRING_INDEX(:option_countryCode, '-', 1)))`);
        params.option_countryCode = value;
      }
      continue;
    }
    if (config.key === "shipments" && filter.key === "receiptStatus") {
      whereParts.push(value === "received" ? `${shipmentAlias}.deliveredAt IS NOT NULL` : `${shipmentAlias}.deliveredAt IS NULL`);
      continue;
    }
    if (filter.key === "countryCode") {
      whereParts.push(`${getEntityFilterFieldExpression(config, filter.key, shipmentAlias)} = :option_${filter.key}`);
      params[`option_${filter.key}`] = normalizeCountryCodeFilter(value);
      continue;
    }
    if (!config.formFields.some((item) => item.key === filter.key)) continue;
    whereParts.push(`${shipmentAlias ? `${shipmentAlias}.` : ""}${quoteIdentifier(filter.key)} = :option_${filter.key}`);
    params[`option_${filter.key}`] = value;
  }
  appendImplicitFormFieldFilters(
    config,
    searchParams,
    whereParts,
    params,
    (candidate) => filterableFieldReference(config, candidate, shipmentAlias),
  );
  for (const candidate of config.listFields) {
    if (candidate.key === field) continue;
    const values = Array.from(new Set(searchParams.getAll(`filter.${candidate.key}`).map((value) => value.trim()).filter(Boolean)));
    if (!values.length) continue;
    const candidateReference = displayOnlyFields.has(candidate.key)
      ? getEntityDisplayFieldExpression(config, candidate.key, shipmentAlias)
      : getEntityFilterFieldExpression(config, candidate.key, shipmentAlias);
    if (!candidateReference) continue;
    const parameterName = `candidate_${candidate.key.replace(/[^a-zA-Z0-9_]/g, "_")}`;
    whereParts.push(`${candidateReference} IN (:${parameterName})`);
    params[parameterName] = values;
  }
  const selectedValues = searchParams.getAll("selected").map((value) => value.trim()).filter(Boolean);
  if (selectedValues.length) {
    whereParts.push(`${reference} IN (:selectedValues)`);
    params.selectedValues = selectedValues;
  }
  const rows = await queryRows<{ value: string; count: number }>(
    `SELECT optionValues.value, COUNT(*) AS count
       FROM (SELECT ${reference} AS value FROM ${tableSource} WHERE ${whereParts.join(" AND ")}) AS optionValues
      GROUP BY optionValues.value
      ORDER BY ${getTableFilterOptionsOrderBy(field, "optionValues.value")}
      LIMIT 500`,
    params,
  );
  return { options: rows.map((row) => ({ value: String(row.value ?? ""), label: getFilterOptionLabel(String(row.value ?? ""), fieldConfig), count: Number(row.count ?? 0) })) };
}

function getFilterOptionLabel(value: string, field: EntityConfig["listFields"][number]) {
  return field.options?.find((option) => option.value === value)?.label;
}

function getEntityDisplayFieldExpression(config: EntityConfig, field: string, shipmentAlias = "") {
  const source = shipmentAlias ? `${shipmentAlias}.` : `${quoteIdentifier(config.table)}.`;
  const derivedRequestType = field === "requestType" ? getDerivedRequestTypeExpression(config, source) : "";
  if (derivedRequestType) return derivedRequestType;
  // 物流列表的「是否签收」是派生列：有派送时间算已签收，否则未签收（与列上的显示口径一致）。
  if (config.key === "shipments" && field === "isReceived") {
    return `CASE WHEN ${source}deliveredAt IS NULL THEN '否' ELSE '是' END`;
  }
  // 采购订单主表没有国家字段，国家挂在来源需求单上，这里按明细回查，避免直接引用不存在的列。
  if (config.key === "purchase-orders" && field === "countryCode") {
    return `(SELECT UPPER(TRIM(SUBSTRING_INDEX(countryRequest.countryCode, '-', 1)))
       FROM purchaseorderitems countryItem
       LEFT JOIN requestitems countryRequestItem ON countryRequestItem.id = countryItem.requestItemId
       LEFT JOIN requests countryRequest ON countryRequest.requestNo = COALESCE(NULLIF(countryItem.requestNo, ''), countryRequestItem.requestNo)
      WHERE countryItem.purchaseOrderId = ${source}purchaseOrderId
        AND COALESCE(countryRequest.countryCode, '') <> ''
      ORDER BY countryRequest.countryCode LIMIT 1)`;
  }
  // 预付款合同主单同样没有国家字段：按明细去重汇总，多国用 " / " 连接（与采购订单的类型列同一展示口径）。
  if (config.key === "prepayment-contracts" && field === "countryCode") {
    const country = `UPPER(TRIM(SUBSTRING_INDEX(prepaymentCountryItem.countryCode, '-', 1)))`;
    return `(SELECT GROUP_CONCAT(DISTINCT ${country} ORDER BY ${country} SEPARATOR ' / ')
       FROM prepaymentcontractitems prepaymentCountryItem
      WHERE prepaymentCountryItem.contractNo = ${source}contractNo
        AND COALESCE(TRIM(prepaymentCountryItem.countryCode), '') <> '')`;
  }
  if (config.key === "customer-pos") {
    if (field === "undertakingUnitName") {
      return `(SELECT COALESCE(NULLIF(unit.shortName, ''), NULLIF(unit.entityName, ''), NULLIF(unit.name, ''), NULLIF(unit.undertakingUnitCode, ''), ${source}undertakingUnitId) FROM merge_common_undertaking_units unit WHERE unit.undertakingUnitId = ${source}undertakingUnitId OR unit.undertakingUnitCode = ${source}undertakingUnitId OR unit.entityCode = ${source}undertakingUnitId LIMIT 1)`;
    }
    if (field === "customerName") {
      return `COALESCE(
        (SELECT COALESCE(NULLIF(customer.shortName, ''), NULLIF(customer.nameCn, ''), NULLIF(customer.name, ''), NULLIF(customer.customerCode, '')) FROM merge_common_customers customer WHERE customer.customerId = ${source}customerId OR customer.customerCode = ${source}customerId LIMIT 1),
        (SELECT COALESCE(NULLIF(prospect.shortName, ''), NULLIF(prospect.name, ''), NULLIF(prospect.id, '')) FROM merge_common_prospects prospect WHERE prospect.id = ${source}prospectId LIMIT 1),
        NULLIF(${source}customerId, ''),
        ''
      )`;
    }
    if (field === "opportunityName") {
      return `(SELECT opportunity.name FROM merge_common_crm_opportunities opportunity WHERE opportunity.id = ${source}opportunityId LIMIT 1)`;
    }
  }
  if (config.key === "customer-product-aliases" && field === "customerName") {
    const display = customerDisplaySql("customer", `${source}customerId`, `${source}customerName`);
    return `COALESCE((SELECT ${display}
       FROM merge_common_customers customer
      WHERE customer.customerId = ${source}customerId OR customer.customerCode = ${source}customerId
      LIMIT 1), NULLIF(${source}customerName, ''), NULLIF(${source}customerId, ''), '')`;
  }
  if (config.key === "quotations") {
    if (field === "contractingUnitName") {
      return `(SELECT COALESCE(NULLIF(unit.shortName, ''), NULLIF(unit.entityName, ''), NULLIF(unit.name, ''), NULLIF(unit.undertakingUnitCode, ''), ${source}contractingUnitId) FROM merge_common_undertaking_units unit WHERE unit.undertakingUnitId = ${source}contractingUnitId OR unit.undertakingUnitCode = ${source}contractingUnitId OR unit.entityCode = ${source}contractingUnitId LIMIT 1)`;
    }
    if (field === "customerName") {
      return `COALESCE(
        (SELECT COALESCE(NULLIF(customer.shortName, ''), NULLIF(customer.nameCn, ''), NULLIF(customer.name, ''), NULLIF(customer.customerCode, '')) FROM merge_common_customers customer WHERE customer.customerId = ${source}customerId OR customer.customerCode = ${source}customerId LIMIT 1),
        (SELECT COALESCE(NULLIF(prospect.shortName, ''), NULLIF(prospect.name, ''), NULLIF(prospect.id, '')) FROM merge_common_prospects prospect WHERE prospect.id = ${source}prospectId LIMIT 1),
        NULLIF(${source}customerId, ''),
        ''
      )`;
    }
    if (field === "opportunityName") {
      return `(SELECT opportunity.name FROM merge_common_crm_opportunities opportunity WHERE opportunity.id = ${source}opportunityId LIMIT 1)`;
    }
  }
  /**
   * 项目结算等实体也有"承接单位"列（字段名 contractingUnitName，关联 contractingUnitId），
   * 同样按 ID 回查档案当前简称。
   */
  if (field === "contractingUnitName" && config.listFields.some((item) => item.key === "contractingUnitId")) {
    return `(SELECT COALESCE(NULLIF(unit.shortName, ''), NULLIF(unit.entityName, ''), NULLIF(unit.name, ''), NULLIF(unit.undertakingUnitCode, ''), ${source}contractingUnitId) FROM merge_common_undertaking_units unit WHERE unit.undertakingUnitId = ${source}contractingUnitId OR unit.undertakingUnitCode = ${source}contractingUnitId OR unit.entityCode = ${source}contractingUnitId LIMIT 1)`;
  }
  if (config.key === "history-quotations" && field === "customerId") {
    return `(SELECT COALESCE(NULLIF(customer.shortName, ''), NULLIF(customer.nameCn, ''), NULLIF(customer.name, ''), NULLIF(customer.customerCode, ''), ${source}customerId) FROM merge_common_customers customer WHERE customer.customerId = ${source}customerId OR customer.customerCode = ${source}customerId LIMIT 1)`;
  }
  if (config.key === "settlement-projects" && field === "opportunityName") {
    return `(SELECT opportunity.name FROM merge_common_crm_opportunities opportunity WHERE opportunity.id = ${source}opportunityId LIMIT 1)`;
  }
  if (config.key === "customers" && field === "cooperationCount") {
    return `(SELECT COUNT(*) FROM merge_po_settlement_projects project WHERE project.customerId = ${source}customerId)`;
  }
  if (config.key === "service-fee-snapshots") {
    if (field === "undertakingUnitName") {
      return `(SELECT GROUP_CONCAT(DISTINCT COALESCE(NULLIF(unit.shortName, ''), NULLIF(unit.entityName, ''), NULLIF(unit.name, ''), NULLIF(unit.undertakingUnitCode, ''), NULLIF(snapshotItem.undertakingUnitId, '')) SEPARATOR ', ') FROM servicefeesnapshotitems snapshotItem LEFT JOIN merge_common_undertaking_units unit ON unit.undertakingUnitId = snapshotItem.undertakingUnitId OR unit.undertakingUnitCode = snapshotItem.undertakingUnitId OR unit.entityCode = snapshotItem.undertakingUnitId WHERE snapshotItem.snapshotNo = ${source}snapshotNo)`;
    }
    if (field === "customerName") {
      return `(SELECT GROUP_CONCAT(DISTINCT COALESCE(NULLIF(customer.shortName, ''), NULLIF(customer.nameCn, ''), NULLIF(customer.name, ''), NULLIF(customer.customerCode, ''), NULLIF(snapshotItem.customerId, '')) SEPARATOR ', ') FROM servicefeesnapshotitems snapshotItem LEFT JOIN merge_common_customers customer ON customer.customerId = snapshotItem.customerId OR customer.customerCode = snapshotItem.customerId WHERE snapshotItem.snapshotNo = ${source}snapshotNo)`;
    }
    if (field === "receivingUnitCode") {
      return `(SELECT COALESCE(NULLIF(unit.shortName, ''), NULLIF(unit.entityName, ''), NULLIF(unit.name, ''), unit.undertakingUnitCode) FROM merge_common_undertaking_units unit WHERE unit.undertakingUnitId = ${source}receivingUnitId OR unit.undertakingUnitCode = ${source}receivingUnitId OR unit.entityCode = ${source}receivingUnitId LIMIT 1)`;
    }
    if (field === "payerCustomerCode") {
      return `(SELECT COALESCE(NULLIF(customer.shortName, ''), NULLIF(customer.nameCn, ''), NULLIF(customer.name, ''), customer.customerCode) FROM merge_common_customers customer WHERE customer.customerId = ${source}payerCustomerId OR customer.customerCode = ${source}payerCustomerId LIMIT 1)`;
    }
  }
  if (config.key === "shipments") {
    if (field === "countryCode") {
      const linkedCountry = `(SELECT req.countryCode
        FROM purchaseorderitems poi
        LEFT JOIN requestitems ri ON ri.id = poi.requestItemId
        LEFT JOIN requests req ON req.requestNo = COALESCE(NULLIF(poi.requestNo, ''), ri.requestNo)
        WHERE (
          poi.id = shipment.purchaseOrderItemId
          OR (
            NULLIF(shipment.poNo, '') IS NOT NULL
            AND NULLIF(shipment.deviceCode, '') IS NOT NULL
            AND poi.poNo = shipment.poNo
            AND ri.deviceCode = shipment.deviceCode
          )
        )
        ORDER BY (poi.id = shipment.purchaseOrderItemId) DESC, poi.id DESC
        LIMIT 1)`;
      return `UPPER(TRIM(SUBSTRING_INDEX(${linkedCountry}, '-', 1)))`;
    }
    if (field === "dcNameZh") return `COALESCE(NULLIF(shipment.dcNameZh, ''), NULLIF(shipment.dcCode, ''))`;
    /**
     * 需求单号是派生列：物流表本身没有这一列，靠采购明细回查。
     * 关联条件与"批量刷新物流"一致 —— 物流行存的 id 可能带 PO 号前缀
     * （`POI-<poNo><purchaseOrderId>-<序号>`），只按 id 相等会漏掉 277/283 行，
     * 所以补一条"物流 id 以明细 id 去掉 POI- 前缀后的内容结尾"的兜底；
     * 再补一条"PO 号 + 实例编码"业务键兜底，覆盖物流 id 与本地明细 id 格式
     * 完全对不上（连后缀都不同）的历史行 —— 这类行以前需求单号会显示为空。
     */
    if (field === "requestNo" || field === "quantity") {
      // 数量沿用需求单号的关联规则，兼容历史物流明细 ID 和 PO + 实例编码。
      const value = field === "quantity" ? "ri.quantity" : "COALESCE(NULLIF(ri.requestNo, ''), NULLIF(poi.requestNo, ''))";
      const lookup = `(SELECT ${value}
                 FROM purchaseorderitems poi
                 LEFT JOIN requestitems ri ON ri.id = poi.requestItemId
                WHERE poi.id = shipment.purchaseOrderItemId
                   OR shipment.purchaseOrderItemId LIKE CONCAT('%', SUBSTRING(poi.id, 5))
                   OR (
                     NULLIF(shipment.poNo, '') IS NOT NULL
                     AND NULLIF(shipment.deviceCode, '') IS NOT NULL
                     AND poi.poNo = shipment.poNo
                     AND ri.deviceCode = shipment.deviceCode
                   )
                ORDER BY (poi.id = shipment.purchaseOrderItemId) DESC,
                         (shipment.purchaseOrderItemId LIKE CONCAT('%', SUBSTRING(poi.id, 5))) DESC, poi.id DESC
                LIMIT 1)`;
      return field === "quantity" ? `COALESCE(${lookup}, 0)` : lookup;
    }
    if (field === "destinationAddress") return `COALESCE(NULLIF(shipment.snapshotDestinationAddress, ''), NULLIF(shipment.destinationLocationId, ''))`;
    if (field === "recipientName") return `COALESCE(NULLIF(shipment.snapshotRecipientName, ''), NULLIF(shipment.recipientContactId, ''))`;
    if (["supplierName", "undertakingUnitName", "customerName"].includes(field)) {
      const isSupplier = field === "supplierName";
      const isUndertakingUnit = field === "undertakingUnitName";
      const idField = isSupplier ? "supplierId" : isUndertakingUnit ? "undertakingUnitId" : "customerId";
      const tableName = isSupplier ? "merge_common_suppliers" : isUndertakingUnit ? "merge_common_undertaking_units" : "merge_common_customers";
      const idColumn = isSupplier ? "supplierId" : isUndertakingUnit ? "undertakingUnitId" : "customerId";
      const nameExpression = isSupplier
        ? "COALESCE(NULLIF(party.shortName, ''), NULLIF(party.nameCn, ''), party.supplierCode)"
        : isUndertakingUnit
          ? "COALESCE(NULLIF(party.shortName, ''), NULLIF(party.entityName, ''), NULLIF(party.name, ''), party.undertakingUnitCode)"
          : "COALESCE(NULLIF(party.shortName, ''), NULLIF(party.nameCn, ''), NULLIF(party.name, ''), party.customerCode)";
      const referenceExpression = isSupplier
        ? `party.${idColumn} = ri.${idField} OR party.supplierCode = ri.${idField}`
        : isUndertakingUnit
          ? `party.${idColumn} = ri.${idField} OR party.undertakingUnitCode = ri.${idField} OR party.entityCode = ri.${idField}`
          : `party.${idColumn} = ri.${idField} OR party.customerCode = ri.${idField}`;
      return `(SELECT ${nameExpression} FROM ${tableName} party INNER JOIN purchaseorderitems poi ON poi.poNo = shipment.poNo LEFT JOIN requestitems ri ON ri.id = poi.requestItemId WHERE (poi.id = shipment.purchaseOrderItemId OR (NULLIF(shipment.deviceCode, '') IS NOT NULL AND ri.deviceCode = shipment.deviceCode)) AND (${referenceExpression}) ORDER BY (poi.id = shipment.purchaseOrderItemId) DESC LIMIT 1)`;
    }
  }
  if (partyDisplayFields.has(field)) {
    const isSupplier = field === "supplierCode" || field === "supplierName";
    const isUndertakingUnit = field === "undertakingUnitCode" || field === "undertakingUnitName";
    const idField = isSupplier ? "supplierId" : isUndertakingUnit ? "undertakingUnitId" : "customerId";
    // 表里没有对应 ID 列时不能按 ID 回查，退回原来的"按存的文本"口径
    if (!partyIdColumnAvailable(config, idField)) return "";
    const tableName = isSupplier ? "merge_common_suppliers" : isUndertakingUnit ? "merge_common_undertaking_units" : "merge_common_customers";
    const nameExpression = isSupplier
      ? "COALESCE(NULLIF(party.shortName, ''), NULLIF(party.nameCn, ''), party.supplierCode)"
      : isUndertakingUnit
        ? "COALESCE(NULLIF(party.shortName, ''), NULLIF(party.entityName, ''), NULLIF(party.name, ''), party.undertakingUnitCode)"
        : "COALESCE(NULLIF(party.shortName, ''), NULLIF(party.nameCn, ''), NULLIF(party.name, ''), party.customerCode)";
    const referenceExpression = isSupplier
      ? `party.supplierId = ${source}${idField} OR party.supplierCode = ${source}${idField}`
      : isUndertakingUnit
        ? `party.undertakingUnitId = ${source}${idField} OR party.undertakingUnitCode = ${source}${idField} OR party.entityCode = ${source}${idField}`
        : `party.customerId = ${source}${idField} OR party.customerCode = ${source}${idField}`;
    return `(SELECT ${nameExpression} FROM ${tableName} party WHERE ${referenceExpression} LIMIT 1)`;
  }
  return "";
}

function getDerivedRequestTypeExpression(config: EntityConfig, source: string) {
  if (!derivedRequestTypeEntityKeys.has(config.key)) return "";

  if (config.key === "monthly-billing-writeoffs") {
    return `COALESCE(
      NULLIF((
        SELECT COALESCE(NULLIF(purchaseItem.requestType, ''), NULLIF(ledger.requestType, ''), NULLIF(requestItem.requestType, ''), NULLIF(requestMaster.requestType, ''), '')
        FROM billinginstanceledgers AS ledger
        LEFT JOIN purchaseorderitems AS purchaseItem ON purchaseItem.id = ledger.purchaseOrderItemId
        LEFT JOIN requestitems AS requestItem ON requestItem.id = purchaseItem.requestItemId
        LEFT JOIN requests AS requestMaster ON requestMaster.requestNo = COALESCE(NULLIF(purchaseItem.requestNo, ''), NULLIF(requestItem.requestNo, ''), ${source}requestNo)
        WHERE ledger.ledgerId = ${source}ledgerId
        LIMIT 1
      ), ''),
      NULLIF((
        SELECT fallback.requestType
        FROM requestitems AS fallback
        WHERE fallback.requestNo = ${source}requestNo
          AND fallback.deviceCode = ${source}deviceCode
        LIMIT 1
      ), ''),
      '整机'
    )`;
  }

  return `COALESCE(
    NULLIF((
      SELECT COALESCE(NULLIF(purchaseItem.requestType, ''), NULLIF(ledger.requestType, ''), NULLIF(requestItem.requestType, ''), NULLIF(requestMaster.requestType, ''), '')
      FROM monthlybillingwriteoffs AS monthlyBilling
      LEFT JOIN billinginstanceledgers AS ledger ON ledger.ledgerId = monthlyBilling.ledgerId
      LEFT JOIN purchaseorderitems AS purchaseItem ON purchaseItem.id = ledger.purchaseOrderItemId
      LEFT JOIN requestitems AS requestItem ON requestItem.id = purchaseItem.requestItemId
      LEFT JOIN requests AS requestMaster ON requestMaster.requestNo = COALESCE(NULLIF(purchaseItem.requestNo, ''), NULLIF(requestItem.requestNo, ''), monthlyBilling.requestNo)
      WHERE FIND_IN_SET(monthlyBilling.id, ${source}billingSourceIds) > 0
      LIMIT 1
    ), ''),
    NULLIF((
      SELECT COALESCE(NULLIF(monthlyPrepayment.requestType, ''), NULLIF(contractItem.requestType, ''), NULLIF(requestItem.requestType, ''), NULLIF(requestMaster.requestType, ''), '')
      FROM monthlyprepaymentwriteoffs AS monthlyPrepayment
      LEFT JOIN prepaymentcontractitems AS contractItem ON contractItem.id = monthlyPrepayment.contractLineId
      LEFT JOIN requestitems AS requestItem ON requestItem.id = contractItem.requestItemId
      LEFT JOIN requests AS requestMaster ON requestMaster.requestNo = COALESCE(NULLIF(monthlyPrepayment.requestNo, ''), NULLIF(requestItem.requestNo, ''))
      WHERE FIND_IN_SET(monthlyPrepayment.id, ${source}prepaymentSourceIds) > 0
      LIMIT 1
    ), ''),
    CASE WHEN ${source}lineType = 'fee' THEN '费用' ELSE '整机' END
  )`;
}

function filterableFieldReference(config: EntityConfig, field: string, shipmentAlias = "") {
  return shipmentAlias ? `${shipmentAlias}.${quoteIdentifier(field)}` : `${quoteIdentifier(config.table)}.${quoteIdentifier(field)}`;
}

function getEntityFilterFieldExpression(config: EntityConfig, field: string, shipmentAlias = "") {
  const reference = filterableFieldReference(config, field, shipmentAlias);
  const fieldConfig = config.listFields.find((item) => item.key === field);
  /**
   * 往来方名称列的筛选（候选值与条件）统一按 ID 回查档案当前名称，
   * 与列表展示口径一致；否则档案改名后按新简称筛不出来、候选值里还是旧名。
   */
  if (partyDisplayFields.has(field) || field === "contractingUnitName") {
    const idField = field === "supplierName" || field === "supplierCode"
      ? "supplierId"
      : field === "undertakingUnitName" || field === "undertakingUnitCode" || field === "contractingUnitName"
        ? "undertakingUnitId"
        : "customerId";
    // 只在这张表确实有对应 ID 列时才改成"按 ID 回查"，否则保持原来的文本列筛选
    const hasIdColumn = field === "contractingUnitName"
      ? partyIdColumnAvailable(config, "contractingUnitId")
      : partyIdColumnAvailable(config, idField);
    if (!hasIdColumn) return reference;
    const displayExpression = getEntityDisplayFieldExpression(config, field, shipmentAlias);
    if (displayExpression) return displayExpression;
  }
  // 采购订单的国家来自来源需求单，取同一份派生表达式，保证筛选与列表口径一致。
  if (config.key === "purchase-orders" && field === "countryCode") {
    return getEntityDisplayFieldExpression(config, field, shipmentAlias);
  }
  if (config.key === "prepayment-contracts" && field === "countryCode") {
    return getEntityDisplayFieldExpression(config, field, shipmentAlias);
  }
  if (field === "countryCode") return normalizeCountryExpression(reference);
  return fieldConfig?.type === "date" || fieldConfig?.type === "datetime"
    ? formatTableDateExpression(reference)
    : reference;
}

function normalizeCountryExpression(reference: string) {
  return `UPPER(TRIM(SUBSTRING_INDEX(${reference}, '-', 1)))`;
}

function getBatchOrderBy(batchName: string, tieBreakers: string) {
  return `
    ORDER BY
      CASE WHEN TRIM(COALESCE(${batchName}, '')) REGEXP '^[A-Za-z]+-[0-9]+$' THEN 0 ELSE 1 END,
      CAST(SUBSTRING_INDEX(TRIM(COALESCE(${batchName}, '')), '-', -1) AS UNSIGNED) DESC,
      UPPER(SUBSTRING_INDEX(TRIM(COALESCE(${batchName}, '')), '-', 1)) ASC,
      ${tieBreakers}
  `;
}

// 这些实体的承接单位/供应商/客户是"编码或 ID"列，展示值要按简称口径回填；
// 漏掉的实体（如服务费核算）会直接查询明细表里不存在的列，导致列表 500。
const financePartyEntityKeys = new Set([
  "request-items",
  "billing-ledgers",
  "prepayment-contract-items",
  "monthly-billing-writeoffs",
  "monthly-prepayment-writeoffs",
  "service-fee-snapshot-items",
  "service-fees",
  "internal-service-fees",
]);

async function enrichFinancialPartyRows(entityKey: string, rows: Row[]) {
  if (!financePartyEntityKeys.has(entityKey) || !rows.length) return rows;
  const requestNos = uniqueValues(rows, "requestNo");
  const requestItems = requestNos.length
    ? await queryRows<Row>(
      "SELECT requestNo, deviceCode, supplierId, undertakingUnitId, customerId FROM requestitems WHERE requestNo IN (:requestNos)",
      { requestNos },
    )
    : [];
  const partyByRequestDevice = new Map(
    requestItems.map((item) => [`${String(item.requestNo ?? "")}::${String(item.deviceCode ?? "")}`, item]),
  );
  const enrichedRows: Row[] = rows.map((row) => {
    const party = partyByRequestDevice.get(`${String(row.requestNo ?? "")}::${String(row.deviceCode ?? "")}`);
    return {
      ...row,
      supplierId: row.supplierId || party?.supplierId || "",
      undertakingUnitId: row.undertakingUnitId || party?.undertakingUnitId || "",
      customerId: row.customerId || party?.customerId || "",
    };
  });
  const attachedRows = await attachPartyCodes(enrichedRows);
  return attachedRows.map((row) => ({
    ...row,
    // Financial list columns are named after the stored code fields, but the
    // visible value should be the current short name. The original IDs remain
    // available on the row for links and downstream actions.
    supplierCode: row.supplierName ?? row.supplierCode,
    undertakingUnitCode: row.undertakingUnitName ?? row.undertakingUnitCode,
    customerCode: row.customerName ?? row.customerCode,
  }));
}

async function enrichServiceFeeSnapshotParties(rows: Row[]) {
  if (!rows.length) return rows;
  const receivingUnitIds = uniqueValues(rows, "receivingUnitId");
  const payerCustomerIds = uniqueValues(rows, "payerCustomerId");
  const [units, customers] = await Promise.all([
    receivingUnitIds.length
      ? queryRows("SELECT undertakingUnitId, undertakingUnitCode, shortName, entityName, name FROM merge_common_undertaking_units WHERE undertakingUnitId IN (:receivingUnitIds) OR undertakingUnitCode IN (:receivingUnitIds) OR entityCode IN (:receivingUnitIds)", { receivingUnitIds })
      : [],
    payerCustomerIds.length
      ? queryRows("SELECT customerId, customerCode, shortName, nameCn, name FROM merge_common_customers WHERE customerId IN (:payerCustomerIds) OR customerCode IN (:payerCustomerIds)", { payerCustomerIds })
      : [],
  ]);
  const unitCodeById = new Map<string, string>();
  for (const row of units) {
    const label = String(row.shortName ?? row.entityName ?? row.name ?? row.undertakingUnitCode ?? row.undertakingUnitId ?? "");
    for (const key of [row.undertakingUnitId, row.undertakingUnitCode, row.entityCode]) if (key) unitCodeById.set(String(key), label);
  }
  const customerCodeById = new Map<string, string>();
  for (const row of customers) {
    const label = String(row.shortName ?? row.nameCn ?? row.name ?? row.customerCode ?? row.customerId ?? "");
    for (const key of [row.customerId, row.customerCode]) if (key) customerCodeById.set(String(key), label);
  }
  return rows.map((row) => ({
    ...row,
    receivingUnitCode: unitCodeById.get(String(row.receivingUnitId ?? "")) ?? String(row.receivingUnitId ?? ""),
    payerCustomerCode: customerCodeById.get(String(row.payerCustomerId ?? "")) ?? String(row.payerCustomerId ?? ""),
  }));
}

export async function getEntityRow(config: EntityConfig, id: string) {
  const table = quoteIdentifier(config.table);
  const locator = await resolveEntityLocator(config, id);
  const locatorField = quoteIdentifier(locator.field);
  const derivedRequestType = getEntityDisplayFieldExpression(config, "requestType");
  const detailDisplayFields = config.key === "customers"
    ? ["cooperationCount"]
    : config.key === "customer-pos"
      ? ["undertakingUnitName", "customerName", "opportunityName"]
    : config.key === "quotations"
    ? ["contractingUnitName", "customerName", "opportunityName"]
      : config.key === "settlement-projects"
        ? ["opportunityName"]
    : config.key === "history-quotations"
      ? ["customerId"]
      : config.key === "customer-product-aliases"
        ? ["customerName"]
      : [];
  const detailDisplayExpressions = detailDisplayFields
    .map((field) => getEntityDisplayFieldExpression(config, field))
    .filter(Boolean)
    .map((expression, index) => `${expression} AS ${quoteIdentifier(detailDisplayFields[index])}`)
    .join(", ");
  const extraFields = [derivedRequestType ? `${derivedRequestType} AS ${quoteIdentifier("requestType")}` : "", detailDisplayExpressions].filter(Boolean).join(", ");
  const rows = await queryRows(
    `SELECT *${extraFields ? `, ${extraFields}` : ""} FROM ${table} WHERE ${locatorField} = :id LIMIT 1`,
    { id: locator.value },
  );
  return rows[0] ? normalizeQuotationPartyRow(config, rows[0]) : null;
}

/**
 * 物流列表这几列是 NOT NULL 且数据库没有默认值，导入时留空会直接抛
 * "Column 'x' cannot be null" 这种英文数据库错误。按「待补充」兜底，
 * 与采购确认生成物流单（buildBaseShipmentDraft）的口径保持一致。
 */
const SHIPMENT_BLANK_FALLBACK_COLUMNS = [
  "destinationLocationId",
  "recipientContactId",
  "snapshotDestinationAddress",
  "snapshotRecipientName",
  "snapshotRecipientPhone",
] as const;

export async function createEntityRow(config: EntityConfig, body: Row) {
  const normalizedBody = await normalizeEntityBody(config, withPrimaryKey(config, body));
  const nextBody = await assignCustomerPoItemLineNo(config, normalizedBody);
  validateRequiredFields(config, nextBody);
  /**
   * 只插入**有值**的列。
   *
   * 之前是把配置里的字段全列进 INSERT、没值的写 null，结果显式 null 会把数据库的
   * NOT NULL DEFAULT 覆盖掉（例如 remoteLogisticsSourceStatus 的默认值 'legacy'），
   * 导入物流时逐列报 "cannot be null"。不写这些列，数据库默认值才能生效。
   */
  const fields = getInsertFields(config)
    .filter((field) => field !== getStorageKey(config))
    .filter((field) => {
      const value = getPersistenceValue(config, field, nextBody[field]);
      return value !== undefined && value !== null;
    });
  const table = quoteIdentifier(config.table);
  const params = Object.fromEntries(fields.map((field) => [field, getPersistenceValue(config, field, nextBody[field])]));
  /**
   * 物流的机房 / 地址 / 收件人这几列是引用型字段：`getPersistenceValue` 会拿值去解析档案，
   * 解析不到就返回 null，而这几列又是 NOT NULL 且没有数据库默认值，于是导入直接报
   * "Field 'x' doesn't have a default value"。所以兜底必须放在**引用解析之后**：
   * 解析结果为空就按业务口径写「待补充」，与采购确认生成物流单保持一致。
   */
  if (config.key === "shipments") {
    for (const field of SHIPMENT_BLANK_FALLBACK_COLUMNS) {
      if (params[field] === undefined || params[field] === null || String(params[field]).trim() === "") {
        params[field] = "待补充";
        fields.push(field);
      }
    }
  }
  const finalColumns = fields.map(quoteIdentifier).join(", ");
  const finalValues = fields.map((field) => `:${field}`).join(", ");
  await clearOtherDefaultRelationRows(config, nextBody, String(nextBody[getPublicKey(config)] ?? ""));
  await execute(`INSERT INTO ${table} (${finalColumns}) VALUES (${finalValues})`, params);
  await syncPrimaryContact(config, nextBody);
  return getEntityRow(config, String(nextBody[getPublicKey(config)]));
}

export async function updateEntityRow(config: EntityConfig, id: string, body: Row) {
  const fields = getWritableFields(config).filter((field) => field !== getPublicKey(config) && field !== getStorageKey(config));
  const table = quoteIdentifier(config.table);
  const locator = await resolveEntityLocator(config, id);
  const locatorField = quoteIdentifier(locator.field);
  const assignments = fields.map((field) => `${quoteIdentifier(field)} = :${field}`).join(", ");
  const previousRow = config.key === "customer-po-items" ? await getEntityRow(config, id) : null;
  const previousInstanceModel = config.key === "instance-models" ? await getEntityRow(config, id) : null;
  const bodyWithInstanceType = config.key === "instance-models" && String(body.instanceType ?? "").trim() === ""
    ? { ...body, instanceType: previousInstanceModel?.instanceType ?? DEFAULT_INSTANCE_MODEL_TYPE }
    : body;
  const nextBody = await normalizeEntityBody(config, bodyWithInstanceType);
  if (previousRow && config.key === "customer-po-items") {
    nextBody.lineNo = previousRow.lineNo;
  }
  validateRequiredFields(config, nextBody);
  const previousBody = config.key.endsWith("-contacts") ? await getEntityRow(config, id) : null;
  if (config.key === "requests") await assertRequestTypeCanChange(id, String(nextBody.requestType));
  const params = Object.fromEntries(fields.map((field) => [field, getPersistenceValue(config, field, nextBody[field])]));

  await clearOtherDefaultRelationRows(config, nextBody, id);
  await execute(`UPDATE ${table} SET ${assignments} WHERE ${locatorField} = :id`, {
    ...params,
    id: locator.value,
  });
  await syncPrimaryContact(config, nextBody);
  if (previousBody) await syncPrimaryContact(config, previousBody);
  return getEntityRow(config, id);
}

async function assignCustomerPoItemLineNo(config: EntityConfig, body: Row) {
  if (config.key !== "customer-po-items") return body;

  const poId = String(body.poId ?? "").trim();
  if (!poId) return body;
  const rows = await queryRows<{ maxLineNo: number | null }>(
    "SELECT COALESCE(MAX(lineNo), 0) AS maxLineNo FROM merge_po_customer_po_items WHERE poId = :poId",
    { poId },
  );
  return { ...body, lineNo: Number(rows[0]?.maxLineNo ?? 0) + 1 };
}

function validateRequiredFields(config: EntityConfig, body: Row) {
  const missing = config.formFields.find((field) => field.required && String(body[field.key] ?? "").trim() === "");
  if (missing) throw new Error(`请填写${missing.label}`);
  if (config.key === "customers" && String(body.paymentTermDays ?? "").trim() !== "") {
    const days = Number(body.paymentTermDays);
    if (!Number.isInteger(days) || days < 0 || days > 3650) throw new Error("默认开票账期须为0至3650天的整数");
  }
  // 实例型号：Equipment 仍必须有中文名称；Component / Material 由远端同步建档，
  // 远端本身不维护中文名，因此这两类允许为空。
  if (config.key === "instance-models") {
    const instanceType = String(body.instanceType ?? "").trim() || DEFAULT_INSTANCE_MODEL_TYPE;
    if (instanceType === "Equipment" && String(body.nameZh ?? "").trim() === "") {
      throw new Error("请填写中文名称");
    }
  }
}

function getPersistenceValue(config: EntityConfig, field: string, value: unknown) {
  if (config.key === "customers" && field === "paymentTermDays") {
    return String(value ?? "").trim() === "" ? null : Number(value);
  }
  if (config.key === "customer-po-items") {
    if (field === "targetUnitPrice") return value === null || value === undefined || String(value).trim() === "" ? 0 : Number(value);
    if (field === "currency") return String(value ?? "").trim() || "USD";
    if (field === "matchStatus") return String(value ?? "").trim() || "unmatched";
  }
  return value ?? null;
}

function getContactRelation(config: EntityConfig) {
  if (config.key === "supplier-contacts") return { relationTable: "merge_common_supplier_contacts", ownerField: "supplierId", ownerTable: "merge_common_suppliers", ownerIdField: "supplierId" };
  if (config.key === "customer-contacts") return { relationTable: "merge_common_customer_contacts", ownerField: "customerId", ownerTable: "merge_common_customers", ownerIdField: "customerId" };
  if (config.key === "undertaking-unit-contacts") return { relationTable: "merge_common_undertaking_unit_contacts", ownerField: "undertakingUnitId", ownerTable: "merge_common_undertaking_units", ownerIdField: "undertakingUnitId" };
  return null;
}

async function syncPrimaryContact(config: EntityConfig, body: Row) {
  const relation = getContactRelation(config);
  if (!relation) return;
  const ownerId = body[relation.ownerField];
  if (!ownerId) return;
  const contacts = await queryRows<Row>(
    `SELECT name, phone, email
       FROM ${quoteIdentifier(relation.relationTable)}
      WHERE ${quoteIdentifier(relation.ownerField)} = :ownerId
        AND isPrimary = 1
      ORDER BY updatedAt DESC
      LIMIT 1`,
    { ownerId },
  );
  const contact = contacts[0];
  await execute(
    `UPDATE ${quoteIdentifier(relation.ownerTable)}
        SET contactName = :contactName,
            contactPhone = :contactPhone,
            contactEmail = :contactEmail
      WHERE ${quoteIdentifier(relation.ownerIdField)} = :ownerId`,
    {
      ownerId,
      contactName: contact?.name ?? null,
      contactPhone: contact?.phone ?? null,
      contactEmail: contact?.email ?? null,
    },
  );
}

async function clearOtherDefaultRelationRows(config: EntityConfig, body: Row, currentId: string) {
  const defaultField = config.key.endsWith("-bank-accounts") ? "isDefault" : config.key.endsWith("-contacts") ? "isPrimary" : "";
  const ownerField = config.formFields.find((field) => field.key.endsWith("Id") && field.key !== config.primaryKey)?.key ?? "";
  if (!defaultField || !ownerField || !body[ownerField] || !body[defaultField]) return;

  const locator = await resolveEntityLocator(config, currentId);

  await execute(
    `UPDATE ${quoteIdentifier(config.table)} SET ${quoteIdentifier(defaultField)} = 0 WHERE ${quoteIdentifier(ownerField)} = :ownerId AND ${quoteIdentifier(locator.field)} <> :currentId`,
    { ownerId: body[ownerField], currentId: locator.value },
  );
}

async function assertRequestTypeCanChange(requestNo: string, nextRequestType: string) {
  const current = await getEntityRow(getRequestConfig(), requestNo);
  if (!current || String(current.requestType ?? "整机") === nextRequestType) return;

  const rows = await queryRows<{ count: number }>(
    `
      SELECT COUNT(*) AS count
      FROM purchaseorderitems poi
      LEFT JOIN requestitems ri ON ri.id = poi.requestItemId
      WHERE COALESCE(NULLIF(poi.requestNo, ''), ri.requestNo) = :requestNo
    `,
    { requestNo },
  );
  if (Number(rows[0]?.count ?? 0) > 0) {
    throw new Error("该需求单已产生采购数据，不能直接修改整机/备件类型");
  }
}

function getRequestConfig(): EntityConfig {
  return {
    key: "requests",
    title: "需求单",
    table: "requests",
    primaryKey: "requestNo",
    navGroup: "客户需求",
    route: "/requests/orders",
    description: "",
    filters: [],
    listFields: [],
    formFields: [],
  };
}

export async function deleteEntityRow(config: EntityConfig, id: string) {
  const table = quoteIdentifier(config.table);
  const locator = await resolveEntityLocator(config, id);
  const locatorField = quoteIdentifier(locator.field);
  const previousBody = config.key.endsWith("-contacts") ? await getEntityRow(config, id) : null;
  await execute(`DELETE FROM ${table} WHERE ${locatorField} = :id`, { id: locator.value });
  if (previousBody) await syncPrimaryContact(config, previousBody);
}


export async function upsertEntityRow(config: EntityConfig, row: Row) {
  const identity = getRowIdentity(config, row);
  if (!identity) {
    await createEntityRow(config, row);
    return;
  }

  const existing = await getEntityRow(config, identity);
  if (existing) {
    await updateEntityRow(config, identity, row);
  } else {
    await createEntityRow(config, row);
  }
}

function getRowIdentity(config: EntityConfig, row: Row) {
  const publicValue = String(row[getPublicKey(config)] ?? "").trim();
  if (publicValue) return publicValue;
  const storageValue = String(row[getStorageKey(config)] ?? "").trim();
  return storageValue;
}

async function enrichShipmentRows(rows: Row[]): Promise<Row[]> {
  const poNos = uniqueValues(rows, "poNo");
  const deviceCodes = uniqueValues(rows, "deviceCode");
  const [purchaseOrders, purchaseLines, instanceModels] = await Promise.all([
    poNos.length ? queryRows("SELECT purchaseOrderId, poNo FROM purchaseorders WHERE poNo IN (:poNos)", { poNos }) : [],
    poNos.length
      ? queryRows("SELECT poi.id AS purchaseOrderItemId, poi.poNo, COALESCE(NULLIF(poi.requestType, ''), NULLIF(ri.requestType, ''), NULLIF(req.requestType, ''), '整机') AS requestType, ri.deviceCode, ri.supplierId, ri.undertakingUnitId, ri.customerId, req.countryCode, req.batchName FROM purchaseorderitems poi LEFT JOIN requestitems ri ON ri.id = poi.requestItemId LEFT JOIN requests req ON req.requestNo = ri.requestNo WHERE poi.poNo IN (:poNos)", { poNos })
      : [],
    deviceCodes.length
      ? queryRows("SELECT deviceCode, nameEn FROM instancemodels WHERE deviceCode IN (:deviceCodes)", { deviceCodes })
      : [],
  ]);
  const purchaseOrderByPoNo = new Map(purchaseOrders.map((row) => [String(row.poNo), row]));
  const instanceModelByDeviceCode = new Map(instanceModels.map((row) => [String(row.deviceCode), row]));
  const purchaseLineById = new Map(purchaseLines.map((row) => [String(row.purchaseOrderItemId), row]));
  const purchaseLineByPoDevice = new Map(purchaseLines.map((row) => [`${String(row.poNo)}::${String(row.deviceCode ?? "")}`, row]));
  const purchaseLinesByPoNo = new Map<string, Row[]>();
  for (const line of purchaseLines) {
    const poNo = String(line.poNo ?? "");
    purchaseLinesByPoNo.set(poNo, [...(purchaseLinesByPoNo.get(poNo) ?? []), line]);
  }

  const enriched = rows.map((row): Row => {
    const poNo = String(row.poNo ?? "");
    const matchingPoLines = purchaseLinesByPoNo.get(poNo) ?? [];
    const purchaseLine = purchaseLineById.get(String(row.purchaseOrderItemId ?? ""))
      ?? purchaseLineByPoDevice.get(`${poNo}::${String(row.deviceCode ?? "")}`)
      ?? (matchingPoLines.length === 1 ? matchingPoLines[0] : undefined);
    const instanceModel = instanceModelByDeviceCode.get(String(row.deviceCode ?? ""));
    return {
      ...row,
      // The logistics record keeps its original value, while the list and export always show the current model name.
      nameEn: instanceModel?.nameEn ?? row.nameEn,
      countryCode: purchaseLine?.countryCode ?? row.countryCode ?? "",
      batchName: purchaseLine?.batchName ?? row.batchName ?? "",
      requestType: purchaseLine?.requestType ?? row.requestType ?? "整机",
      dcNameZh: row.dcNameZh ?? row.dcCode,
      destinationAddress: row.snapshotDestinationAddress ?? row.destinationLocationId,
      recipientName: row.snapshotRecipientName ?? row.recipientContactId,
      purchaseOrderId: purchaseOrderByPoNo.get(String(row.poNo ?? ""))?.purchaseOrderId ?? null,
      supplierId: purchaseLine?.supplierId ?? row.supplierId ?? "",
      undertakingUnitId: purchaseLine?.undertakingUnitId ?? row.undertakingUnitId ?? "",
      customerId: purchaseLine?.customerId ?? row.customerId ?? "",
      isReceived: isShipmentDelivered(row.deliveredAt),
    };
  });
  return attachPartyCodes(enriched);
}

function uniqueValues(rows: Row[], key: string) {
  return Array.from(new Set(rows.map((row) => String(row[key] ?? "").trim()).filter(Boolean)));
}
