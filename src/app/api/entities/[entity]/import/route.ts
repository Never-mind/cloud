import { NextRequest, NextResponse } from "next/server";
import * as XLSX from "xlsx";
import { upsertEntityRow } from "@/lib/crud";
import { queryRows, type Row } from "@/lib/db";
import { importRowsWithReport, isEntityTemplateNoteRow, mapEntityImportRow, normalizeEntityImportRow } from "@/lib/entity-import";
import { getEntityConfig } from "@/lib/modules";
import { normalizePartyReferenceRow, type PartyReferenceCollections } from "@/lib/party-reference";
import { isBlankImportValue, mergeShipmentImportRow, normalizeText } from "@/lib/shipment-import";
import { resolveDemandPlanImportRow } from "@/lib/purchase-order-demand-plan";
import { autofillInstanceContractImportRow } from "@/lib/instance-contract-import";
import { getOperationActorForLog, getOperationRequestId, recordOperationLog } from "@/lib/operation-log";
import { getPermissionDomainKey } from "@/lib/permission-definitions";
import { prepareExchangeRateWrite } from "@/lib/exchange-rate-service";
import {
  assertInstanceContractManagementFeeRecalcAllowed,
  assertPurchaseOrderItemManagementFeeRecalcAllowed,
  assertPurchaseOrderManagementFeeRecalcAllowed,
  syncManagementFeesForInstanceContracts,
  syncManagementFeesForPurchaseOrder,
  syncManagementFeesForPurchaseOrderItems,
} from "@/lib/management-fee-sync-service";

export async function POST(request: NextRequest, context: { params: Promise<{ entity: string }> }) {
  const { entity } = await context.params;
  const config = getEntityConfig(entity);

  if (!config) {
    return NextResponse.json({ error: "Unknown entity" }, { status: 404 });
  }

  const formData = await request.formData();
  const file = formData.get("file");
  const fixedValues = getDemandPlanFixedValues(config.key, formData.get("fixedValues"));

  if (!(file instanceof File)) {
    return NextResponse.json({ error: "Missing file" }, { status: 400 });
  }
  if (!/\.xlsx?$/i.test(file.name)) {
    return NextResponse.json({ error: "仅支持xlsx或xls文件" }, { status: 400 });
  }

  const buffer = Buffer.from(await file.arrayBuffer());
  const workbook = XLSX.read(buffer);
  const worksheet = workbook.Sheets[workbook.SheetNames[0]];
  if (!worksheet) {
    return NextResponse.json({ error: "工作簿没有可导入的工作表" }, { status: 400 });
  }
  const rows = XLSX.utils
    .sheet_to_json<Record<string, unknown>>(worksheet, { defval: "", raw: false })
    .filter((row) => !isEntityTemplateNoteRow(config, row));
  const mappedRows = rows.map((row) => ({ ...mapEntityImportRow(config, row), ...fixedValues }));

  const normalizedRows = mappedRows.map((row) => {
    const normalized = normalizeEntityImportRow(config, row);
    if (config.key === "shipments") {
      for (const field of config.formFields) {
        if (field.type === "boolean" && isBlankImportValue(row[field.key])) {
          normalized[field.key] = null;
        }
      }
    }
    return normalized;
  });
  const partyReferences = await loadPartyReferences(config.formFields.some((field) =>
    ["supplierId", "undertakingUnitId", "customerId"].includes(field.key),
  ));
  for (const row of normalizedRows) {
    const error = normalizePartyReferenceRow(row, partyReferences);
    if (error) row.__partyReferenceImportError = error;
  }
  if (config.key === "shipments") {
    await enrichShipmentImportRows(normalizedRows);
  }
  if (config.key === "instance-contracts") {
    await enrichInstanceContractImportRows(normalizedRows);
  }
  if (config.key === "purchase-order-sn-items" || config.key === "purchase-order-plan-items") {
    await enrichDemandPlanImportRows(normalizedRows);
  }
  if (config.key === "purchase-order-items") {
    for (const row of normalizedRows) {
      await assertPurchaseOrderItemManagementFeeRecalcAllowed(String(row.id ?? row.purchaseOrderItemId ?? ""));
    }
  } else if (config.key === "purchase-orders") {
    for (const row of normalizedRows) {
      await assertPurchaseOrderManagementFeeRecalcAllowed(String(row.purchaseOrderId ?? row.poNo ?? ""));
    }
  } else if (config.key === "instance-contracts") {
    for (const row of normalizedRows) {
      await assertInstanceContractManagementFeeRecalcAllowed({
        contractNo: String(row.contractNo ?? ""),
        countryCode: String(row.countryCode ?? ""),
        deviceCode: String(row.deviceCode ?? ""),
      });
    }
  }
  const report = await importRowsWithReport(config, normalizedRows, async (row) => {
    if (row.__partyReferenceImportError) {
      throw new Error(String(row.__partyReferenceImportError));
    }
    if (config.key === "instance-contracts" && row.__instanceContractImportError) {
      throw new Error(String(row.__instanceContractImportError));
    }
    if ((config.key === "purchase-order-sn-items" || config.key === "purchase-order-plan-items") && !normalizeText(row.purchaseOrderId)) {
      throw new Error("未找到对应的PO订单号，请检查PO订单号是否存在");
    }
    // 汇率的「账期 + 币种对」是唯一键：按同一天然键生成主键，重复导入即更新。
    await upsertEntityRow(config, config.key === "exchange-rates" ? prepareExchangeRateWrite(row) : row);
  });
  if (Number(report.success ?? 0) > 0) {
    if (config.key === "purchase-order-items") {
      await syncManagementFeesForPurchaseOrderItems(
        normalizedRows.map((row) => String(row.id ?? row.purchaseOrderItemId ?? "")),
      );
    } else if (config.key === "purchase-orders") {
      for (const purchaseOrderId of Array.from(new Set(
        normalizedRows.map((row) => String(row.purchaseOrderId ?? row.poNo ?? "")).filter(Boolean),
      ))) {
        await syncManagementFeesForPurchaseOrder(purchaseOrderId);
      }
    } else if (config.key === "instance-contracts") {
      await syncManagementFeesForInstanceContracts(
        normalizedRows.map((row) => ({
          contractNo: String(row.contractNo ?? ""),
          countryCode: String(row.countryCode ?? ""),
          deviceCode: String(row.deviceCode ?? ""),
        })),
      );
    }
  }
  await recordOperationLog({
    actor: await getOperationActorForLog(request),
    domainKey: getPermissionDomainKey(entity),
    moduleKey: entity,
    action: "import",
    entityType: config.key,
    requestId: getOperationRequestId(request),
    detail: { result: "success", fileName: file.name, total: report.total, success: report.success, failed: report.failed?.length ?? 0 },
  });
  return NextResponse.json(report);
}

async function loadPartyReferences(enabled: boolean): Promise<PartyReferenceCollections | undefined> {
  if (!enabled) return undefined;
  const [suppliers, undertakingUnits, customers] = await Promise.all([
    queryRows("SELECT supplierId, supplierCode, shortName, nameCn FROM merge_common_suppliers"),
    queryRows("SELECT undertakingUnitId, undertakingUnitCode, entityCode, shortName, entityName, name FROM merge_common_undertaking_units"),
    queryRows("SELECT customerId, customerCode, shortName, nameCn, name FROM merge_common_customers"),
  ]);
  return { suppliers, undertakingUnits, customers };
}

function getDemandPlanFixedValues(entityKey: string, value: FormDataEntryValue | null): Row {
  if (entityKey !== "purchase-order-sn-items" && entityKey !== "purchase-order-plan-items") return {};
  if (typeof value !== "string" || !value.trim()) return {};
  try {
    const parsed = JSON.parse(value) as Row;
    return {
      purchaseOrderId: normalizeText(parsed.purchaseOrderId),
      poNo: normalizeText(parsed.poNo),
    };
  } catch {
    return {};
  }
}

async function enrichInstanceContractImportRows(rows: Row[]) {
  const deviceCodes = Array.from(new Set(rows.map((row) => normalizeText(row.deviceCode)).filter(Boolean)));
  const instanceModels = deviceCodes.length
    ? await queryRows<Row>(
        "SELECT deviceCode, modelCode, nameEn FROM instancemodels WHERE deviceCode IN (:deviceCodes)",
        { deviceCodes },
      )
    : [];

  for (const [index, row] of rows.entries()) {
    try {
      rows[index] = autofillInstanceContractImportRow(row, instanceModels);
    } catch (error) {
      // Keep the row in the report so one bad device does not abort the whole workbook.
      rows[index] = {
        ...row,
        __instanceContractImportError: error instanceof Error ? error.message : String(error),
      };
    }
  }
}

async function enrichDemandPlanImportRows(rows: Row[]) {
  const poNos = Array.from(
    new Set(rows.map((row) => normalizeText(row.poNo ?? row.purchaseOrderNo)).filter(Boolean)),
  );
  const requestNos = Array.from(new Set(rows.map((row) => normalizeText(row.requestNo)).filter(Boolean)));
  const requestMatchedItems = requestNos.length
    ? await queryRows<{ id: string; purchaseOrderId: string; requestNo: string | null }>(
        "SELECT id, purchaseOrderId, requestNo FROM purchaseorderitems WHERE requestNo IN (:requestNos)",
        { requestNos },
      )
    : [];
  const purchaseOrderIdsFromRequest = Array.from(new Set(requestMatchedItems.map((row) => row.purchaseOrderId)));
  const purchaseOrders = poNos.length || purchaseOrderIdsFromRequest.length
    ? await queryRows<{ purchaseOrderId: string; poNo: string }>(
        "SELECT purchaseOrderId, poNo FROM purchaseorders WHERE poNo IN (:poNos) OR purchaseOrderId IN (:purchaseOrderIds)",
        {
          poNos: poNos.length ? poNos : ["__none__"],
          purchaseOrderIds: purchaseOrderIdsFromRequest.length ? purchaseOrderIdsFromRequest : ["__none__"],
        },
      )
    : [];
  const purchaseOrderIds = purchaseOrders.map((row) => row.purchaseOrderId);
  const purchaseOrderItems = purchaseOrderIds.length
    ? await queryRows<{ id: string; purchaseOrderId: string; requestNo: string | null }>(
        "SELECT id, purchaseOrderId, requestNo FROM purchaseorderitems WHERE purchaseOrderId IN (:purchaseOrderIds)",
        { purchaseOrderIds },
      )
    : requestMatchedItems;

  for (const [index, row] of rows.entries()) {
    rows[index] = resolveDemandPlanImportRow(row, purchaseOrders, purchaseOrderItems) as Row;
  }
}

async function enrichShipmentImportRows(rows: Row[]) {
  const shipmentIds = Array.from(new Set(rows.map((row) => normalizeText(row.shipmentId)).filter(Boolean)));
  const locationIds = Array.from(
    new Set(rows.map((row) => normalizeText(row.destinationLocationId)).filter(Boolean)),
  );
  const contactIds = Array.from(
    new Set(rows.map((row) => normalizeText(row.recipientContactId)).filter(Boolean)),
  );
  const dcCodes = Array.from(
    new Set(rows.map((row) => normalizeText(row.dcCode)).filter(Boolean)),
  );
  const poNos = Array.from(
    new Set(rows.map((row) => normalizeText(row.poNo)).filter(Boolean)),
  );
  const purchaseOrderItemIds = Array.from(
    new Set(rows.map((row) => normalizeText(row.purchaseOrderItemId)).filter(Boolean)),
  );

  const existingRows = shipmentIds.length
    ? await queryRows<Row>("SELECT * FROM shipments WHERE shipmentId IN (:shipmentIds)", { shipmentIds })
    : [];
  const locations = locationIds.length
    ? await queryRows<{ locationId: string; nameZh: string | null; nameEn: string | null; fullAddress: string | null }>(
        `
          SELECT locationId, nameZh, nameEn, fullAddress
          FROM deliverylocations
          WHERE locationId IN (:locationIds)
             OR nameZh IN (:locationIds)
             OR nameEn IN (:locationIds)
             OR fullAddress IN (:locationIds)
        `,
        { locationIds },
      )
    : [];
  const contacts = locationIds.length || contactIds.length
    ? await queryRows<{ contactId: string; locationId: string; name: string | null; phone: string | null; email: string | null }>(
        `
          SELECT contactId, locationId, name, phone, email
          FROM deliverycontacts
          WHERE locationId IN (:locationIds)
             OR contactId IN (:contactIds)
             OR name IN (:contactIds)
             OR phone IN (:contactIds)
             OR email IN (:contactIds)
        `,
        {
          locationIds: locationIds.length ? locationIds : ["__none__"],
          contactIds: contactIds.length ? contactIds : ["__none__"],
        },
      )
    : [];
  const datacenters = dcCodes.length
    ? await queryRows<{ dcCode: string; nameZh: string | null; nameEn: string | null }>(
        `
          SELECT dcCode, nameZh, nameEn
          FROM datacenters
          WHERE dcCode IN (:dcCodes) OR nameZh IN (:dcCodes) OR nameEn IN (:dcCodes)
        `,
        { dcCodes },
      )
    : [];
  const purchaseLines = poNos.length || purchaseOrderItemIds.length
    ? await queryRows<{
        poNo: string;
        purchaseOrderItemId: string;
        batchName: string | null;
        deviceCode: string | null;
        nameEn: string | null;
      }>(
        `
          SELECT
            poi.poNo,
            poi.id AS purchaseOrderItemId,
            req.batchName,
            ri.deviceCode,
            im.nameEn
          FROM purchaseorderitems poi
          LEFT JOIN requestitems ri ON ri.id = poi.requestItemId
          LEFT JOIN requests req ON req.requestNo = ri.requestNo
          LEFT JOIN instancemodels im ON im.deviceCode = ri.deviceCode
          WHERE poi.poNo IN (:poNos) OR poi.id IN (:purchaseOrderItemIds)
        `,
        {
          poNos: poNos.length ? poNos : ["__none__"],
          purchaseOrderItemIds: purchaseOrderItemIds.length ? purchaseOrderItemIds : ["__none__"],
        },
      )
    : [];

  const existingById = new Map(existingRows.map((row) => [String(row.shipmentId), row]));
  const locationById = new Map(locations.map((location) => [String(location.locationId), location]));
  const contactById = new Map(contacts.map((contact) => [String(contact.contactId), contact]));
  const datacenterByCode = new Map(datacenters.map((datacenter) => [String(datacenter.dcCode), datacenter]));
  const locationByReference = buildUniqueLookupMap(locations, ["locationId", "nameZh", "nameEn", "fullAddress"]);
  const contactByReference = buildUniqueLookupMap(contacts, ["contactId", "name", "phone", "email"]);
  const datacenterByReference = buildUniqueLookupMap(datacenters, ["dcCode", "nameZh", "nameEn"]);
  const purchaseLineById = new Map(purchaseLines.map((line) => [String(line.purchaseOrderItemId), line]));
  const purchaseLinesByPoNo = new Map<string, typeof purchaseLines>();
  for (const line of purchaseLines) {
    const key = String(line.poNo);
    purchaseLinesByPoNo.set(key, [...(purchaseLinesByPoNo.get(key) ?? []), line]);
  }
  const contactsByLocation = new Map<string, typeof contacts>();
  for (const contact of contacts) {
    const key = String(contact.locationId);
    contactsByLocation.set(key, [...(contactsByLocation.get(key) ?? []), contact]);
  }

  for (const [index, row] of rows.entries()) {
    const locationReference = normalizeText(row.destinationLocationId);
    const resolvedLocation = resolveUniqueLookup(locationByReference, locationReference);
    if (resolvedLocation) row.destinationLocationId = resolvedLocation.locationId;
    const locationId = normalizeText(row.destinationLocationId);
    const location = locationById.get(locationId);

    const contactReference = normalizeText(row.recipientContactId);
    const resolvedContact = resolveUniqueLookup(contactByReference, contactReference);
    if (resolvedContact) row.recipientContactId = resolvedContact.contactId;
    let contact = row.recipientContactId ? contactById.get(normalizeText(row.recipientContactId)) : undefined;
    if (!contact) {
      const locationContacts = contactsByLocation.get(locationId) ?? [];
      if (locationContacts.length === 1) {
        contact = locationContacts[0];
      }
    }

    const purchaseOrderItemId = normalizeText(row.purchaseOrderItemId);
    const poLines = purchaseLinesByPoNo.get(normalizeText(row.poNo)) ?? [];
    const purchaseLine =
      purchaseLineById.get(purchaseOrderItemId) ??
      poLines.find((line) => normalizeText(line.deviceCode) === normalizeText(row.deviceCode)) ??
      (poLines.length === 1 ? poLines[0] : undefined);

    rows[index] = mergeShipmentImportRow({
      imported: row,
      existing: existingById.get(normalizeText(row.shipmentId)),
      location,
      contact,
      datacenter: resolveUniqueLookup(datacenterByReference, normalizeText(row.dcCode)) ?? datacenterByCode.get(normalizeText(row.dcCode)),
      purchaseLine,
    });
  }
}

function buildUniqueLookupMap<T extends Row>(rows: T[], fields: string[]) {
  const map = new Map<string, T[]>();
  for (const row of rows) {
    for (const field of fields) {
      const key = normalizeLookupReference(row[field]);
      if (!key) continue;
      const matches = map.get(key) ?? [];
      if (!matches.includes(row)) matches.push(row);
      map.set(key, matches);
    }
  }
  return map;
}

function resolveUniqueLookup<T>(map: Map<string, T[]>, value: unknown) {
  const matches = map.get(normalizeLookupReference(value)) ?? [];
  return matches.length === 1 ? matches[0] : undefined;
}

function normalizeLookupReference(value: unknown) {
  return String(value ?? "").trim().toLowerCase();
}
