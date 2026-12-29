import { calculateSelfCalculatedUnitPrice } from "./billing-workflow";
import { updateBillingLedger } from "./billing-service";
import { executeInTransaction, queryRows, withTransaction, type Row } from "./db";
import { regenerateInternalServiceLedger } from "./internal-service-fee-service";

export type InstanceContractKey = {
  contractNo: string;
  countryCode: string;
  deviceCode: string;
};

type LedgerCostRow = Row & {
  ledgerId: string;
  purchaseOrderItemId: string;
  quantity: number;
  vatRate: number;
  first24MonthPrice: number;
  next36MonthPrice: number;
  actualCurrency: string;
  actualUnitPrice: number;
  taxExcludedUnitPrice: number;
  taxSurcharge: number;
};

function uniqueText(values: unknown[]) {
  return Array.from(new Set(values.map((value) => String(value ?? "").trim()).filter(Boolean)));
}

function round4(value: number) {
  return Math.round((value + Number.EPSILON) * 10_000) / 10_000;
}

function normalizeContractKey(key: InstanceContractKey): InstanceContractKey | null {
  const contractNo = String(key.contractNo ?? "").trim();
  const countryCode = String(key.countryCode ?? "").trim().toUpperCase();
  const deviceCode = String(key.deviceCode ?? "").trim();
  return contractNo && countryCode && deviceCode ? { contractNo, countryCode, deviceCode } : null;
}

async function columnExists(tableName: string, columnName: string) {
  const rows = await queryRows<{ present: number }>(
    `SELECT COUNT(*) AS present
       FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = :tableName AND COLUMN_NAME = :columnName`,
    { tableName, columnName },
  );
  return Number(rows[0]?.present ?? 0) > 0;
}

async function assertManagementFeeLedgersRecalculable(ledgerIds: string[]) {
  const ids = uniqueText(ledgerIds);
  if (!ids.length) return;
  const rows = await queryRows<{ ledgerId: string; total: number; archived: number }>(
    `SELECT ledgerId, COUNT(*) AS total, SUM(archived = 1) AS archived
       FROM monthlyinternalservicefees
      WHERE ledgerId IN (:ledgerIds)
      GROUP BY ledgerId`,
    { ledgerIds: ids },
  );
  const fullyArchived = rows.find((row) => (
    Number(row.total ?? 0) > 0 && Number(row.archived ?? 0) >= Number(row.total ?? 0)
  ));
  if (fullyArchived) {
    throw new Error(`关联管理费 ${fullyArchived.ledgerId} 已全部归档，不能自动重算，请使用调整单`);
  }
}

async function assertBillingContractSnapshotsUnlocked(contractNos: string[]) {
  const values = uniqueText(contractNos);
  if (!values.length) return;
  if (!(await columnExists("merge_power_billingstatementsnapshotitems", "instanceContractNo"))) return;
  const rows = await queryRows<{ count: number }>(
    `SELECT COUNT(*) AS count
       FROM billingstatementsnapshotitems
      WHERE instanceContractNo IN (:contractNos)`,
    { contractNos: values },
  );
  if (Number(rows[0]?.count ?? 0) > 0) {
    throw new Error("关联实例合同已进入月账单对账单，不能自动重算，请先退回对账单或使用调整单");
  }
}

async function purchaseOrderItemIdsForPurchaseOrder(purchaseOrderIdOrPoNo: string) {
  const id = String(purchaseOrderIdOrPoNo ?? "").trim();
  if (!id) return [];
  const rows = await queryRows<{ id: string }>(
    `SELECT id
       FROM purchaseorderitems
      WHERE purchaseOrderId = :id OR poNo = :id
      ORDER BY id`,
    { id },
  );
  return rows.map((row) => String(row.id ?? "")).filter(Boolean);
}

export async function assertPurchaseOrderItemManagementFeeRecalcAllowed(purchaseOrderItemId: string) {
  if (!String(purchaseOrderItemId ?? "").trim()) return;
  const rows = await queryRows<{ ledgerId: string }>(
    "SELECT ledgerId FROM billinginstanceledgers WHERE purchaseOrderItemId = :purchaseOrderItemId",
    { purchaseOrderItemId: String(purchaseOrderItemId) },
  );
  await assertManagementFeeLedgersRecalculable(rows.map((row) => String(row.ledgerId ?? "")));
}

export async function assertPurchaseOrderManagementFeeRecalcAllowed(purchaseOrderIdOrPoNo: string) {
  const itemIds = await purchaseOrderItemIdsForPurchaseOrder(purchaseOrderIdOrPoNo);
  if (!itemIds.length) return;
  const rows = await queryRows<{ ledgerId: string }>(
    "SELECT ledgerId FROM billinginstanceledgers WHERE purchaseOrderItemId IN (:itemIds)",
    { itemIds },
  );
  await assertManagementFeeLedgersRecalculable(rows.map((row) => String(row.ledgerId ?? "")));
}

export async function assertInstanceContractManagementFeeRecalcAllowed(key: InstanceContractKey) {
  const normalized = normalizeContractKey(key);
  if (!normalized) return;
  const rows = await queryRows<{ ledgerId: string }>(
    `SELECT ledgerId
       FROM billinginstanceledgers
      WHERE instanceContractNo = :contractNo
        AND countryCode = :countryCode
        AND deviceCode = :deviceCode`,
    normalized,
  );
  const ids = rows.map((row) => String(row.ledgerId ?? ""));
  await Promise.all([
    assertManagementFeeLedgersRecalculable(ids),
    assertBillingContractSnapshotsUnlocked([normalized.contractNo]),
  ]);
}

export async function assertInstanceContractKeyMutable(before: InstanceContractKey, after: InstanceContractKey) {
  const previous = normalizeContractKey(before);
  const next = normalizeContractKey(after);
  if (!previous || !next) return;
  if (
    previous.contractNo === next.contractNo
    && previous.countryCode === next.countryCode
    && previous.deviceCode === next.deviceCode
  ) return;
  const rows = await queryRows<{ count: number }>(
    `SELECT COUNT(*) AS count
       FROM billinginstanceledgers
      WHERE instanceContractNo = :contractNo
        AND countryCode = :countryCode
        AND deviceCode = :deviceCode`,
    previous,
  );
  if (Number(rows[0]?.count ?? 0) > 0) {
    throw new Error("该实例合同已被月账单合同引用，不能修改合同号、国家或实例编码；如仅调整价格请保持合同标识不变");
  }
}

export async function syncManagementFeesForPurchaseOrderItems(purchaseOrderItemIds: string[]) {
  const itemIds = uniqueText(purchaseOrderItemIds);
  if (!itemIds.length) return { ledgerIds: [] as string[] };
  const rows = await queryRows<LedgerCostRow>(
    `
      SELECT
        billing.ledgerId,
        billing.purchaseOrderItemId,
        billing.quantity,
        COALESCE(country.vatRate, billing.vatRate, 0) AS vatRate,
        billing.first24MonthPrice,
        billing.next36MonthPrice,
        COALESCE(NULLIF(purchaseItem.currency, ''), po.currency, billing.actualCurrency, billing.contractCurrency, 'USD') AS actualCurrency,
        COALESCE(purchaseItem.unitPrice, billing.actualUnitPrice, 0) AS actualUnitPrice,
        COALESCE(purchaseItem.taxExcludedUnitPrice, billing.taxExcludedUnitPrice, 0) AS taxExcludedUnitPrice,
        COALESCE(purchaseItem.taxSurcharge, billing.taxSurcharge, 0) AS taxSurcharge
      FROM billinginstanceledgers billing
      LEFT JOIN purchaseorderitems purchaseItem ON purchaseItem.id = billing.purchaseOrderItemId
      LEFT JOIN purchaseorders po
        ON po.purchaseOrderId = purchaseItem.purchaseOrderId
        OR (purchaseItem.purchaseOrderId IS NULL AND po.poNo = purchaseItem.poNo)
      LEFT JOIN countries country ON country.code = billing.countryCode
      WHERE billing.purchaseOrderItemId IN (:itemIds)
      ORDER BY billing.ledgerId
    `,
    { itemIds },
  );
  if (!rows.length) return { ledgerIds: [] as string[] };

  await assertManagementFeeLedgersRecalculable(rows.map((row) => String(row.ledgerId)));

  const normalized = rows.map((row) => {
    const taxExcludedUnitPrice = Number(row.taxExcludedUnitPrice ?? 0);
    const taxSurcharge = Number(row.taxSurcharge ?? 0);
    const vatRate = Number(row.vatRate ?? 0);
    const first24MonthPrice = Number(row.first24MonthPrice ?? 0);
    const quantity = Number(row.quantity ?? 0);
    const selfCalculatedUnitPrice = calculateSelfCalculatedUnitPrice({
      taxExcludedUnitPrice,
      taxSurcharge,
      vatRate,
    });
    const differenceUnitPrice = round4(first24MonthPrice - selfCalculatedUnitPrice);
    const differenceTotalPrice = round4(quantity * (first24MonthPrice - selfCalculatedUnitPrice));
    return {
      ledgerId: String(row.ledgerId),
      purchaseOrderItemId: String(row.purchaseOrderItemId),
      actualCurrency: String(row.actualCurrency ?? "").toUpperCase(),
      actualUnitPrice: Number(row.actualUnitPrice ?? 0),
      taxExcludedUnitPrice,
      taxSurcharge,
      vatRate,
      selfCalculatedUnitPrice,
      differenceUnitPrice,
      differenceTotalPrice,
    };
  });

  await withTransaction(async (connection) => {
    for (const row of normalized) {
      await executeInTransaction(
        connection,
        `UPDATE billinginstanceledgers
            SET actualCurrency=:actualCurrency,actualUnitPrice=:actualUnitPrice,
                taxExcludedUnitPrice=:taxExcludedUnitPrice,taxSurcharge=:taxSurcharge,vatRate=:vatRate,
                selfCalculatedUnitPrice=:selfCalculatedUnitPrice,
                differenceUnitPrice=:differenceUnitPrice,differenceTotalPrice=:differenceTotalPrice
          WHERE ledgerId=:ledgerId`,
        row,
      );
      await executeInTransaction(
        connection,
        `UPDATE monthlybillingwriteoffs
            SET selfCalculatedUnitPrice=:selfCalculatedUnitPrice,
                differenceUnitPrice=:differenceUnitPrice,differenceTotalPrice=:differenceTotalPrice
          WHERE ledgerId=:ledgerId`,
        row,
      );
    }
  });

  const ledgerIds = normalized.map((row) => row.ledgerId);
  for (const ledgerId of ledgerIds) await regenerateInternalServiceLedger(ledgerId);
  return { ledgerIds };
}

export async function syncManagementFeesForPurchaseOrder(purchaseOrderIdOrPoNo: string) {
  const itemIds = await purchaseOrderItemIdsForPurchaseOrder(purchaseOrderIdOrPoNo);
  return syncManagementFeesForPurchaseOrderItems(itemIds);
}

export async function syncManagementFeesForInstanceContracts(keys: InstanceContractKey[]) {
  const normalizedKeys = Array.from(
    new Map(
      keys
        .map(normalizeContractKey)
        .filter((key): key is InstanceContractKey => Boolean(key))
        .map((key) => [`${key.contractNo}|${key.countryCode}|${key.deviceCode}`, key]),
    ).values(),
  );
  if (!normalizedKeys.length) return { ledgerIds: [] as string[] };

  await assertBillingContractSnapshotsUnlocked(normalizedKeys.map((key) => key.contractNo));
  const ledgerRows: Array<{ ledgerId: string; key: InstanceContractKey }> = [];
  for (const key of normalizedKeys) {
    const rows = await queryRows<{ ledgerId: string }>(
      `SELECT ledgerId
         FROM billinginstanceledgers
        WHERE instanceContractNo = :contractNo
          AND countryCode = :countryCode
          AND deviceCode = :deviceCode`,
      key,
    );
    for (const row of rows) {
      ledgerRows.push({ ledgerId: String(row.ledgerId), key });
    }
  }
  await assertManagementFeeLedgersRecalculable(ledgerRows.map((row) => row.ledgerId));

  for (const row of ledgerRows) {
    await updateBillingLedger(row.ledgerId, { instanceContractNo: row.key.contractNo });
  }
  return { ledgerIds: ledgerRows.map((row) => row.ledgerId) };
}
