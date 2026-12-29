import { loadEnvConfig } from "@next/env";
import ExcelJS from "exceljs";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { closeDb, execute as dbExecute, queryRows as dbQuery, type Row } from "../src/lib/db";
import { currentPeriodMonth, resolveExchangeRate } from "../src/lib/exchange-rate-service";
import { feeBulkMutation, feeExecute, feeQuery, withInternalFeeTransaction } from "../src/lib/internal-service-fee-db";
import { internalServiceSpareBusinessKey } from "../src/lib/internal-service-fee-spare";
import { buildManagementFeeMatches, type ManagementFeeAttachmentRow } from "../src/lib/management-fee-match";
import { buildInternalServiceFeeSchedule, type InternalServiceLedgerInput } from "../src/lib/internal-service-fee-workflow";
import { calculateJcTotals, contractMonth, jcComponentId, projectJcMonths } from "../src/lib/internal-service-fee-jc-workflow";

loadEnvConfig(process.cwd());

const defaultWorkbook = "C:/Users/wgx/Desktop/管理费/管理服务费.xlsx";
const defaultSheet = "设备台账";
const systemActor = "system@management-fee-reinit";

type Ledger = Row & {
  ledgerId: string;
  countryCode: string;
  batchName: string;
  deviceCode: string;
  modelCode: string;
  quantity: number;
  contractCurrency: string;
  purchaseCurrency: string;
  first24MonthPrice: number;
  next36MonthPrice: number;
  selfCalculatedUnitPrice: number;
  taxExcludedUnitPrice: number;
  taxSurcharge: number;
  startMonth: string;
};

type WorkbookContract = {
  rowNumber: number;
  batchName: string;
  deviceCode: string;
  modelCode: string;
  quantity: number;
  first24Price: number;
  next36Price: number;
  totalReporting: number;
  startMonth: string;
};

type WorkbookSpare = {
  rowNumber: number;
  sequence: string;
  countryCode: string;
  quantity: number;
  startMonth: string;
  totalReporting: number;
  procurementTotalReporting: number | null;
  contractExcludingTaxReporting: number | null;
  first24Monthly: number;
  next36Monthly: number;
};

type AdjustmentItem = Row & {
  id: string;
  adjustmentNo: string;
  ledgerId: string;
  batchName: string;
  deviceCode: string;
  modelCode: string;
  quantity: number;
  originalPrice: number;
  adjustedPrice: number;
  adjustmentQuantity: number;
  adjustmentCurrency: string;
  effectiveMonth: string;
  ledgerCurrency: string;
  ledgerStartMonth: string;
  vatRate: number;
};

type WorkbookPricing = {
  rates: Map<string, number>;
  contracts: Map<string, WorkbookContract>;
  contractsByShape: Map<string, WorkbookContract>;
  contractsByDeviceStart: Map<string, WorkbookContract>;
  duplicateContractKeys: Set<string>;
  duplicateContractShapeKeys: Set<string>;
  duplicateContractDeviceStartKeys: Set<string>;
  spares: WorkbookSpare[];
  approvedReporting: Map<string, number>;
  approvedReportingByShape: Map<string, number>;
  approvedReportingByBatchDevice: Map<string, number>;
  approvalShapes: Array<{
    batchName: string;
    deviceCode: string;
    quantity: number;
    originalPrice: number;
    adjustedPrice: number;
    approvedReporting: number;
  }>;
  duplicateRateKeys: Set<string>;
  duplicateApprovalKeys: Set<string>;
  duplicateApprovalShapeKeys: Set<string>;
  duplicateApprovalBatchDeviceKeys: Set<string>;
  contractRows: ManagementFeeAttachmentRow[];
  jcRows: ManagementFeeAttachmentRow[];
  historyTargets: Map<string, number>;
  historyByRow: Map<number, Map<string, number>>;
  ledgerAttachmentRows: Map<string, number>;
  attachmentOnlyRows: ManagementFeeAttachmentRow[];
  skippedByInitializationCutoff: number;
  selectedAuBatches: Set<string>;
};

type DraftCategory = "实例" | "备件" | "JC";

type DraftGeneratedRow = {
  sourceRow: number;
  sequence: string;
  category: DraftCategory;
  countryCode: string;
  deviceCode: string;
  modelCode: string;
  quantity: number;
  targetTotal: number;
  monthlyValues: Record<string, number>;
};

type ManagementFeeDraft = {
  historyCutoff: string;
  generated: DraftGeneratedRow[];
  pending: Array<Record<string, unknown>>;
};

function argValue(name: string) {
  const prefix = `--${name}=`;
  return process.argv.find((argument) => argument.startsWith(prefix))?.slice(prefix.length) ?? "";
}

function exactKey(batchName: unknown, deviceCode: unknown, modelCode?: unknown) {
  return [batchName, deviceCode, modelCode].map((value) => String(value ?? "").trim()).join("|");
}

function baseBatchName(sequence: unknown) {
  const value = String(sequence ?? "").trim();
  const jcIndex = value.indexOf("JC");
  return jcIndex >= 0 ? value.slice(0, jcIndex).replace(/[-_]+$/, "") : value;
}

function batchDeviceKey(batchName: unknown, deviceCode: unknown) {
  return `${String(batchName ?? "").trim()}|${String(deviceCode ?? "").trim()}`;
}

function deviceShapeKey(deviceCode: unknown, modelCode: unknown, quantity: unknown) {
  return `${String(deviceCode ?? "").trim()}|${String(modelCode ?? "").trim()}|${Number(quantity ?? 0)}`;
}

function deviceStartKey(deviceCode: unknown, quantity: unknown, startMonth: unknown) {
  return `${String(deviceCode ?? "").trim()}|${Number(quantity ?? 0)}|${String(startMonth ?? "").slice(0, 7)}`;
}

function approvalShapeKey(batchName: unknown, deviceCode: unknown, quantity: unknown, originalPrice: unknown, adjustedPrice: unknown) {
  const priceKey = (value: unknown) => Number(value ?? 0).toFixed(2);
  return `${String(batchName ?? "").trim()}|${String(deviceCode ?? "").trim()}|${Number(quantity ?? 0)}|${priceKey(originalPrice)}|${priceKey(adjustedPrice)}`;
}

function workbookText(row: ExcelJS.Row, column: number) {
  const value = row.getCell(column).value;
  if (value && typeof value === "object" && "result" in value) return String(value.result ?? "").trim();
  if (value && typeof value === "object" && "text" in value) return String(value.text ?? "").trim();
  if (value && typeof value === "object" && "richText" in value && Array.isArray(value.richText)) {
    return value.richText.map((part) => String(part.text ?? "")).join("").trim();
  }
  return String(value ?? "").trim();
}

function workbookHasValue(row: ExcelJS.Row, column: number) {
  const value = row.getCell(column).value;
  const resolved = value && typeof value === "object" && "result" in value ? value.result : value;
  return resolved !== null && resolved !== undefined && String(resolved).trim() !== "";
}

function workbookNumber(row: ExcelJS.Row, column: number) {
  const value = row.getCell(column).value;
  const resolved = value && typeof value === "object" && "result" in value ? value.result : value;
  const number = Number(resolved);
  return Number.isFinite(number) ? number : null;
}

function workbookMonth(row: ExcelJS.Row, column: number) {
  const cell = row.getCell(column).value;
  const value = cell && typeof cell === "object" && "result" in cell ? cell.result : cell;
  if (value instanceof Date && !Number.isNaN(value.getTime())) {
    return `${value.getUTCFullYear()}-${String(value.getUTCMonth() + 1).padStart(2, "0")}-01`;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    const date = new Date(Date.UTC(1899, 11, 30) + Math.round(value) * 86_400_000);
    return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}-01`;
  }
  const match = /^(\d{4})[-/.](\d{1,2})/.exec(String(value ?? "").trim());
  if (!match) return "";
  const month = Number(match[2]);
  return month >= 1 && month <= 12 ? `${match[1]}-${String(month).padStart(2, "0")}-01` : "";
}

function headerMonth(value: unknown) {
  const text = String(value ?? "").trim();
  const match = /^([A-Za-z]{3})-(\d{2})$/.exec(text);
  if (!match) return "";
  const monthIndex = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]
    .findIndex((month) => month.toLowerCase() === match[1].toLowerCase());
  return monthIndex >= 0 ? `20${match[2]}-${String(monthIndex + 1).padStart(2, "0")}-01` : "";
}

function roundPrice(value: number) {
  return Math.round((value + Number.EPSILON) * 10_000) / 10_000;
}

function addMonths(startMonth: string, offset: number) {
  const [year, month] = startMonth.split("-").map(Number);
  const index = year * 12 + month - 1 + offset;
  return `${Math.floor(index / 12)}-${String(index % 12 + 1).padStart(2, "0")}-01`;
}

function roundMoney(value: number) {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}

async function readManagementFeeDraft(path: string): Promise<ManagementFeeDraft> {
  const parsed = JSON.parse(await readFile(path, "utf8")) as ManagementFeeDraft;
  if (parsed.historyCutoff !== "2026-10") throw new Error(`初始化草稿历史截止月不正确：${parsed.historyCutoff}`);
  if (!Array.isArray(parsed.generated) || !parsed.generated.length) throw new Error("初始化草稿没有 generated 明细");
  const sourceRows = new Set<number>();
  for (const row of parsed.generated) {
    if (!Number.isInteger(row.sourceRow) || row.sourceRow <= 0) throw new Error(`初始化草稿来源行不正确：${row.sourceRow}`);
    if (sourceRows.has(row.sourceRow)) throw new Error(`初始化草稿来源行重复：${row.sourceRow}`);
    sourceRows.add(row.sourceRow);
    const months = Object.entries(row.monthlyValues ?? {});
    if (!months.length) throw new Error(`初始化草稿 ${row.sequence} 没有月度金额`);
    const invalidMonth = months.find(([month, amount]) => !/^\d{4}-\d{2}$/.test(month) || !Number.isFinite(Number(amount)));
    if (invalidMonth) throw new Error(`初始化草稿 ${row.sequence} 存在无效月份或金额：${invalidMonth[0]}`);
    const planned = roundMoney(months.reduce((total, [, amount]) => total + Number(amount), 0));
    if (Math.abs(planned - roundMoney(Number(row.targetTotal))) > 0.02) {
      throw new Error(`初始化草稿 ${row.sequence} 月度合计 ${planned} 与目标 ${row.targetTotal} 不一致`);
    }
  }
  const categoryCounts = parsed.generated.reduce<Record<string, number>>((result, row) => {
    result[row.category] = (result[row.category] ?? 0) + 1;
    return result;
  }, {});
  if (categoryCounts["实例"] !== 328 || categoryCounts["备件"] !== 21 || categoryCounts["JC"] !== 34) {
    throw new Error(`初始化草稿分类条数异常：${JSON.stringify(categoryCounts)}`);
  }
  return parsed;
}

function monthValue(value: unknown) {
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString().slice(0, 10);
  return String(value ?? "").slice(0, 10);
}

async function readWorkbookPricing(
  path: string,
  ledgers: Ledger[],
  initializeBefore: string,
  auOnly: boolean,
  sheetName: string,
  draftSourceRows: Set<number>,
): Promise<WorkbookPricing> {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(path);
  const sheet = workbook.getWorksheet(sheetName);
  if (!sheet) throw new Error(`附件中未找到工作表“${sheetName}”`);
  const selectedAuBatches = new Set<string>();
  if (auOnly) {
    for (let rowNumber = 5; rowNumber <= sheet.rowCount; rowNumber += 1) {
      const row = sheet.getRow(rowNumber);
      const sequence = workbookText(row, 3);
      if (sequence && workbookHasValue(row, 47)) selectedAuBatches.add(baseBatchName(sequence));
    }
  }

  const systemTotals = new Map<string, { total: number; quantity: number }>();
  const systemTotalsByShape = new Map<string, { total: number; quantity: number; matchCount: number }>();
  for (const ledger of ledgers) {
    if (String(ledger.contractCurrency).toUpperCase() !== "CNY" || String(ledger.purchaseCurrency).toUpperCase() !== "USD") continue;
    systemTotals.set(batchDeviceKey(ledger.batchName, ledger.deviceCode), {
      total: Number(ledger.quantity) * (Number(ledger.first24MonthPrice) * 24 + Number(ledger.next36MonthPrice) * 36),
      quantity: Number(ledger.quantity),
    });
    const shapeKey = deviceShapeKey(ledger.deviceCode, ledger.modelCode, ledger.quantity);
    const existing = systemTotalsByShape.get(shapeKey);
    systemTotalsByShape.set(shapeKey, {
      total: existing?.total ?? Number(ledger.quantity) * (Number(ledger.first24MonthPrice) * 24 + Number(ledger.next36MonthPrice) * 36),
      quantity: Number(ledger.quantity),
      matchCount: (existing?.matchCount ?? 0) + 1,
    });
  }

  const rates = new Map<string, number>();
  const duplicateRateKeys = new Set<string>();
  const contracts = new Map<string, WorkbookContract>();
  const contractsByShape = new Map<string, WorkbookContract>();
  const contractsByDeviceStart = new Map<string, WorkbookContract>();
  const duplicateContractKeys = new Set<string>();
  const duplicateContractShapeKeys = new Set<string>();
  const duplicateContractDeviceStartKeys = new Set<string>();
  const spares: WorkbookSpare[] = [];
  const approvals = new Map<string, number>();
  const approvalsByShape = new Map<string, number>();
  const approvalsByBatchDevice = new Map<string, number>();
  const approvalShapes: WorkbookPricing["approvalShapes"] = [];
  const duplicateApprovalKeys = new Set<string>();
  const duplicateApprovalShapeKeys = new Set<string>();
  const duplicateApprovalBatchDeviceKeys = new Set<string>();
  const contractRows: ManagementFeeAttachmentRow[] = [];
  const jcRows: ManagementFeeAttachmentRow[] = [];
  const historyTargets = new Map<string, number>();
  const historyByRow = new Map<number, Map<string, number>>();
  let skippedByInitializationCutoff = 0;
  const historyColumns = Array.from({ length: 80 - 47 + 1 }, (_, index) => ({
    column: 47 + index,
    month: headerMonth(workbookText(sheet.getRow(4), 47 + index)),
  })).filter((item) => item.month);

  for (let rowNumber = 5; rowNumber <= sheet.rowCount; rowNumber += 1) {
    const row = sheet.getRow(rowNumber);
    const sequence = workbookText(row, 3);
    if (!sequence) continue;
    if (auOnly && !selectedAuBatches.has(baseBatchName(sequence))) continue;
    const startMonth = workbookMonth(row, 45);
    if (startMonth && startMonth >= initializeBefore && !draftSourceRows.has(rowNumber)) {
      skippedByInitializationCutoff += 1;
      continue;
    }
    const deviceCode = workbookText(row, 9);
    const modelCode = workbookText(row, 10);
    const countryCell = workbookText(row, 5).toUpperCase();
    const countryCode = /^[A-Z]{2}$/.test(countryCell) ? countryCell : sequence.slice(0, 2).toUpperCase();
    for (const historyColumn of historyColumns) {
      const amount = workbookNumber(row, historyColumn.column);
      if (amount == null || Math.abs(amount) < 0.000001) continue;
      const key = `${countryCode}|${historyColumn.month}`;
      historyTargets.set(key, roundMoney((historyTargets.get(key) ?? 0) + amount));
      const rowHistory = historyByRow.get(rowNumber) ?? new Map<string, number>();
      rowHistory.set(historyColumn.month, roundMoney(amount));
      historyByRow.set(rowNumber, rowHistory);
    }

    if (sequence.includes("备件")) {
      const totalReporting = workbookNumber(row, 41);
      const procurementTotalReporting = workbookNumber(row, 15) == null
        ? null
        : Number(workbookNumber(row, 15)) * Number(workbookNumber(row, 11) ?? 1);
      const contractExcludingTaxReporting = workbookNumber(row, 40);
      const first24Monthly = workbookNumber(row, 42);
      const next36Monthly = workbookNumber(row, 43);
      if (startMonth && totalReporting != null && first24Monthly != null && next36Monthly != null) {
        spares.push({
          rowNumber,
          sequence,
          countryCode: sequence.slice(0, 2).toUpperCase(),
          quantity: Number(workbookNumber(row, 11) ?? 1),
          startMonth,
          totalReporting,
          procurementTotalReporting,
          contractExcludingTaxReporting,
          first24Monthly,
          next36Monthly,
        });
      }
      continue;
    }

    if (sequence.includes("JC")) {
      const originalBatch = sequence.slice(0, sequence.indexOf("JC")).replace(/[-_]+$/, "");
      const approved = workbookNumber(row, 41);
      if (approved == null) continue;
      const key = exactKey(originalBatch, deviceCode, modelCode);
      const batchDevice = batchDeviceKey(originalBatch, deviceCode);
      const shapeKey = approvalShapeKey(originalBatch, deviceCode, workbookNumber(row, 11), workbookNumber(row, 25), workbookNumber(row, 26));
      if (approvals.has(key) && approvals.get(key) !== approved) duplicateApprovalKeys.add(key);
      approvals.set(key, approved);
      if (approvalsByShape.has(shapeKey) && approvalsByShape.get(shapeKey) !== approved) duplicateApprovalShapeKeys.add(shapeKey);
      approvalsByShape.set(shapeKey, approved);
      if (approvalsByBatchDevice.has(batchDevice) && approvalsByBatchDevice.get(batchDevice) !== approved) duplicateApprovalBatchDeviceKeys.add(batchDevice);
      approvalsByBatchDevice.set(batchDevice, approved);
      approvalShapes.push({
        batchName: String(originalBatch).trim(),
        deviceCode,
        quantity: Number(workbookNumber(row, 11) ?? 0),
        originalPrice: Number(workbookNumber(row, 25) ?? 0),
        adjustedPrice: Number(workbookNumber(row, 26) ?? 0),
        approvedReporting: approved,
      });
      const first24Price = workbookNumber(row, 26);
      const next36Price = workbookNumber(row, 27);
      const quantity = workbookNumber(row, 11);
      if (quantity != null && startMonth) {
        jcRows.push({
          rowNumber,
          type: "jc",
          sequence: originalBatch,
          deviceCode,
          modelCode,
          quantity,
          startMonth,
          procurementTotalUsd: workbookNumber(row, 15) == null
            ? null
            : roundMoney(Number(workbookNumber(row, 15)) * quantity),
          first24UnitUsd: first24Price,
          next36UnitUsd: next36Price,
          contractIncludingTaxUsd: workbookNumber(row, 39),
          contractExcludingTaxUsd: workbookNumber(row, 40),
          managementFeeTotalUsd: approved,
        });
      }
      continue;
    }

    const key = batchDeviceKey(sequence, deviceCode);
    const quantity = workbookNumber(row, 11);
    const shapeKey = deviceShapeKey(deviceCode, modelCode, quantity);
    const first24Price = workbookNumber(row, 26);
    const next36Price = workbookNumber(row, 27);
    const totalReporting = workbookNumber(row, 39);
    if (first24Price != null && next36Price != null && totalReporting != null && quantity != null && startMonth) {
      const contract = { rowNumber, batchName: sequence, deviceCode, modelCode, quantity, first24Price, next36Price, totalReporting, startMonth };
      const existing = contracts.get(key);
      if (existing && JSON.stringify(existing) !== JSON.stringify(contract)) duplicateContractKeys.add(key);
      contracts.set(key, contract);
      const existingShape = contractsByShape.get(shapeKey);
      if (existingShape && JSON.stringify(existingShape) !== JSON.stringify(contract)) duplicateContractShapeKeys.add(shapeKey);
      contractsByShape.set(shapeKey, contract);
      const deviceStartKeyValue = deviceStartKey(deviceCode, quantity, startMonth);
      const existingDeviceStart = contractsByDeviceStart.get(deviceStartKeyValue);
      if (existingDeviceStart && JSON.stringify(existingDeviceStart) !== JSON.stringify(contract)) duplicateContractDeviceStartKeys.add(deviceStartKeyValue);
      contractsByDeviceStart.set(deviceStartKeyValue, contract);
      contractRows.push({
        rowNumber,
        type: "contract",
        sequence,
        deviceCode,
        modelCode,
        quantity,
        startMonth,
        procurementTotalUsd: workbookNumber(row, 15) == null
          ? null
          : roundMoney(Number(workbookNumber(row, 15)) * quantity),
        first24UnitUsd: first24Price,
        next36UnitUsd: next36Price,
        contractIncludingTaxUsd: totalReporting,
        contractExcludingTaxUsd: workbookNumber(row, 40),
        managementFeeTotalUsd: workbookNumber(row, 41),
        monthlyFirst24Usd: workbookNumber(row, 42),
        monthlyNext36Usd: workbookNumber(row, 43),
      });
    }
    const shapeSystem = systemTotalsByShape.get(shapeKey);
    const system = systemTotals.get(key)
      ?? (shapeSystem?.matchCount === 1 ? shapeSystem : undefined);
    const workbookTotalUsd = workbookNumber(row, 39);
    if (!system || workbookTotalUsd == null || workbookTotalUsd <= 0) continue;
    if (quantity != null && quantity !== system.quantity) continue;
    const rate = system.total / workbookTotalUsd;
    if (!Number.isFinite(rate) || rate <= 0) continue;
    if (rates.has(key)) duplicateRateKeys.add(key);
    rates.set(key, Math.round(rate * 10_000) / 10_000);
    rates.set(shapeKey, Math.round(rate * 10_000) / 10_000);
  }

  // Recompute currency rates from one-to-one attachments; duplicate batch/device rows
  // must not overwrite each other in insertion order.
  rates.clear();
  duplicateRateKeys.clear();
  const matching = buildManagementFeeMatches(
    ledgers.map((ledger) => ({
      ledgerId: ledger.ledgerId,
      batchName: ledger.batchName,
      deviceCode: ledger.deviceCode,
      modelCode: ledger.modelCode,
      quantity: Number(ledger.quantity ?? 0),
      startMonth: String(ledger.startMonth ?? ""),
      exchangeRate: 1,
      procurementCostUsd: 0,
      first24MonthPrice: Number(ledger.first24MonthPrice ?? 0),
      next36MonthPrice: Number(ledger.next36MonthPrice ?? 0),
      contractRevenueIncludingTaxUsd: 0,
      contractRevenueExcludingTaxUsd: 0,
      internalServiceFeeReportingTotal: 0,
    })),
    contractRows,
  );
  for (const ledger of ledgers) {
    const attachment = matching.matches.get(ledger.ledgerId)?.selectedRow;
    const workbookTotalUsd = Number(attachment?.contractIncludingTaxUsd ?? 0);
    if (!attachment || workbookTotalUsd <= 0) continue;
    const systemTotal = Number(ledger.quantity ?? 0)
      * (Number(ledger.first24MonthPrice ?? 0) * 24 + Number(ledger.next36MonthPrice ?? 0) * 36);
    const rate = systemTotal / workbookTotalUsd;
    if (!Number.isFinite(rate) || rate <= 0) continue;
    const normalizedRate = Math.round(rate * 1_000_000) / 1_000_000;
    rates.set(batchDeviceKey(ledger.batchName, ledger.deviceCode), normalizedRate);
    rates.set(deviceShapeKey(ledger.deviceCode, ledger.modelCode, ledger.quantity), normalizedRate);
  }

  return {
    rates,
    contracts,
    contractsByShape,
    contractsByDeviceStart,
    duplicateContractKeys,
    duplicateContractShapeKeys,
    duplicateContractDeviceStartKeys,
    spares,
    approvedReporting: approvals,
    approvedReportingByShape: approvalsByShape,
    approvedReportingByBatchDevice: approvalsByBatchDevice,
    approvalShapes,
    duplicateRateKeys,
    duplicateApprovalKeys,
    duplicateApprovalShapeKeys,
    duplicateApprovalBatchDeviceKeys,
    contractRows,
    jcRows,
    historyTargets,
    historyByRow,
    ledgerAttachmentRows: new Map(
      [...matching.matches].flatMap(([ledgerId, match]) => match.selectedRow
        ? [[ledgerId, match.selectedRow.rowNumber] as const]
        : []),
    ),
    attachmentOnlyRows: matching.unusedAttachmentRows,
    skippedByInitializationCutoff,
    selectedAuBatches,
  };
}

async function billingLedgers(initializeBefore: string) {
  return dbQuery<Ledger>(`
    SELECT b.ledgerId,b.countryCode,b.batchName,b.requestNo,b.poNo,b.deviceCode,b.modelCode,b.nameEn,
      COALESCE(NULLIF(b.supplierId,''),requestItem.supplierId,requestByBusinessKey.supplierId,'') AS supplierId,
      COALESCE(NULLIF(b.undertakingUnitId,''),requestItem.undertakingUnitId,requestByBusinessKey.undertakingUnitId,'') AS undertakingUnitId,
      COALESCE(NULLIF(b.customerId,''),requestItem.customerId,requestByBusinessKey.customerId,'') AS customerId,
      b.quantity,b.contractCurrency,COALESCE(country.vatRate,b.vatRate,0) AS vatRate,
      CASE WHEN b.batchName='MX-50' THEN 'CNY'
        ELSE UPPER(COALESCE(NULLIF(p.currency,''),b.contractCurrency))
      END AS purchaseCurrency,
      b.first24MonthPrice,b.next36MonthPrice,b.selfCalculatedUnitPrice,
      COALESCE(p.taxExcludedUnitPrice,b.taxExcludedUnitPrice,0) AS taxExcludedUnitPrice,
      COALESCE(p.taxSurcharge,b.taxSurcharge,0) AS taxSurcharge,
      DATE_FORMAT(b.startMonth,'%Y-%m-%d') AS startMonth
    FROM billinginstanceledgers b
    LEFT JOIN countries country ON country.code=b.countryCode
    LEFT JOIN purchaseorderitems p ON p.id=b.purchaseOrderItemId
    LEFT JOIN requestitems requestItem ON requestItem.id=p.requestItemId
    LEFT JOIN requestitems requestByBusinessKey ON requestByBusinessKey.requestNo=b.requestNo AND requestByBusinessKey.deviceCode=b.deviceCode
    WHERE b.startMonth < :initializeBefore
    ORDER BY b.batchName,b.deviceCode
  `, { initializeBefore });
}

async function initializeBaseLedgersBatch(
  ledgers: Ledger[],
  rates: Map<string, { reportingCurrency: string; exchangeRate: number; procurementCurrency: string; procurementToContractRate: number }>,
) {
  console.log("[base] loading billing monthly rows");
  const billingRows = await dbQuery<Row>(`
    SELECT ledgerId,monthIndex,monthlyTotalAmount
      FROM monthlybillingwriteoffs
     WHERE ledgerId IN (:ledgerIds)
     ORDER BY ledgerId,monthIndex
  `, { ledgerIds: ledgers.map((ledger) => ledger.ledgerId) });
  console.log(`[base] billing rows loaded: ${billingRows.length}`);
  const amountsByLedger = new Map<string, number[]>();
  for (const row of billingRows) {
    const ledgerId = String(row.ledgerId);
    const amounts = amountsByLedger.get(ledgerId) ?? [];
    amounts[Number(row.monthIndex) - 1] = Number(row.monthlyTotalAmount ?? 0);
    amountsByLedger.set(ledgerId, amounts);
  }
  const calculations = ledgers.map((ledger) => {
    const rate = rates.get(ledger.ledgerId);
    if (!rate) throw new Error(`${ledger.batchName}/${ledger.deviceCode} 缺少汇率`);
    const amounts = amountsByLedger.get(ledger.ledgerId) ?? [];
    if (amounts.filter((amount) => amount != null).length !== 60) {
      throw new Error(`${ledger.batchName}/${ledger.deviceCode} 月账单不是60个月`);
    }
    const input: InternalServiceLedgerInput = {
      ledgerId: ledger.ledgerId,
      countryCode: String(ledger.countryCode ?? ""),
      batchName: String(ledger.batchName ?? ""),
      requestNo: String(ledger.requestNo ?? ""),
      poNo: String(ledger.poNo ?? ""),
      deviceCode: String(ledger.deviceCode ?? ""),
      modelCode: String(ledger.modelCode ?? ""),
      nameEn: String(ledger.nameEn ?? ""),
      supplierId: String(ledger.supplierId ?? ""),
      undertakingUnitId: String(ledger.undertakingUnitId ?? ""),
      customerId: String(ledger.customerId ?? ""),
      quantity: Number(ledger.quantity ?? 0),
      currency: String(ledger.contractCurrency ?? ""),
      reportingCurrency: rate.reportingCurrency,
      exchangeRate: rate.exchangeRate,
      procurementCurrency: rate.procurementCurrency,
      procurementToContractRate: rate.procurementToContractRate,
      vatRate: Number(ledger.vatRate ?? 0),
      procurementTaxExcludedUnitPrice: Number(ledger.taxExcludedUnitPrice ?? 0),
      procurementTaxSurcharge: Number(ledger.taxSurcharge ?? 0),
      startMonth: String(ledger.startMonth ?? ""),
    };
    return buildInternalServiceFeeSchedule({
      ledger: input,
      billingMonthlyAmounts: amounts,
      existingRows: [],
      adjustments: [],
      pricingAdjustments: [],
    });
  });
  console.log(`[base] calculations complete: ${calculations.length}`);

  const ledgerFields = [
    "ledgerId", "countryCode", "batchName", "requestNo", "poNo", "deviceCode", "modelCode", "nameEn",
    "supplierId", "undertakingUnitId", "customerId", "quantity", "currency", "vatRate",
    "procurementTaxExcludedUnitPrice", "procurementTaxSurcharge", "contractRevenueIncludingTax",
    "contractRevenueExcludingTax", "procurementCost", "internalServiceFeeTotal",
    "internalServiceFeeReportingTotal", "reportingCurrency", "exchangeRate", "procurementCurrency",
    "procurementToContractRate", "archivedAmount", "manualAmount", "remainingAmount",
    "unallocatedAmount", "startMonth", "status",
  ];
  for (let offset = 0; offset < ledgers.length; offset += 100) {
    const chunkEnd = Math.min(offset + 100, ledgers.length);
    console.log(`[base] inserting ledgers ${offset + 1}-${chunkEnd}`);
    const params: Row = {};
    const values = ledgers.slice(offset, offset + 100).map((ledger, index) => {
      const calculation = calculations[offset + index];
      const rate = rates.get(ledger.ledgerId)!;
      const row: Row = {
        ...ledger,
        currency: String(ledger.contractCurrency ?? "").toUpperCase(),
        reportingCurrency: rate.reportingCurrency,
        exchangeRate: rate.exchangeRate,
        procurementCurrency: rate.procurementCurrency,
        procurementToContractRate: rate.procurementToContractRate,
        ...calculation,
        status: "已生成",
      };
      return `(${ledgerFields.map((field) => {
        const parameter = `r${index}_${field}`;
        params[parameter] = row[field] ?? null;
        return `:${parameter}`;
      }).join(",")})`;
    }).join(",");
    await feeQuery(`
      INSERT INTO internalserviceledgers (${ledgerFields.join(",")})
      VALUES ${values}
      ON DUPLICATE KEY UPDATE
        countryCode=VALUES(countryCode),batchName=VALUES(batchName),requestNo=VALUES(requestNo),poNo=VALUES(poNo),
        deviceCode=VALUES(deviceCode),modelCode=VALUES(modelCode),nameEn=VALUES(nameEn),
        supplierId=VALUES(supplierId),undertakingUnitId=VALUES(undertakingUnitId),customerId=VALUES(customerId),
        quantity=VALUES(quantity),currency=VALUES(currency),vatRate=VALUES(vatRate),
        procurementTaxExcludedUnitPrice=VALUES(procurementTaxExcludedUnitPrice),
        procurementTaxSurcharge=VALUES(procurementTaxSurcharge),
        contractRevenueIncludingTax=VALUES(contractRevenueIncludingTax),
        contractRevenueExcludingTax=VALUES(contractRevenueExcludingTax),
        procurementCost=VALUES(procurementCost),internalServiceFeeTotal=VALUES(internalServiceFeeTotal),
        internalServiceFeeReportingTotal=VALUES(internalServiceFeeReportingTotal),
        reportingCurrency=VALUES(reportingCurrency),exchangeRate=VALUES(exchangeRate),
        procurementCurrency=VALUES(procurementCurrency),procurementToContractRate=VALUES(procurementToContractRate),
        archivedAmount=VALUES(archivedAmount),manualAmount=VALUES(manualAmount),
        remainingAmount=VALUES(remainingAmount),unallocatedAmount=VALUES(unallocatedAmount),
        startMonth=VALUES(startMonth),status=VALUES(status)
    `, params);
    console.log(`[base] inserted ledgers ${offset + 1}-${chunkEnd}`);
  }

  const monthlyFields = [
    "id", "ledgerId", "writeOffMonth", "monthIndex", "countryCode", "batchName", "requestNo", "poNo",
    "deviceCode", "modelCode", "nameEn", "supplierId", "undertakingUnitId", "customerId", "quantity",
    "currency", "internalServiceFeeAmount", "reportingCurrency", "exchangeRate",
    "internalServiceFeeReportingAmount", "sourceType", "adjustmentNo", "archived",
  ];
  const monthlyRows = calculations.flatMap((calculation) => calculation.rows);
  console.log(`[base] inserting monthly rows: ${monthlyRows.length}`);
  const monthlyRowValues = monthlyRows.map((row) =>
    monthlyFields.map((field) => (row as Row)[field] ?? (field === "adjustmentNo" ? "" : null)),
  );
  for (let offset = 0; offset < monthlyRowValues.length; offset += 5000) {
    const chunk = monthlyRowValues.slice(offset, offset + 5000);
    console.log(`[base] monthly ${offset + 1}-${offset + chunk.length}`);
    await feeBulkMutation(`
      INSERT INTO monthlyinternalservicefees (${monthlyFields.join(",")})
      VALUES ?
      ON DUPLICATE KEY UPDATE
        internalServiceFeeAmount=VALUES(internalServiceFeeAmount),sourceType=VALUES(sourceType),
        reportingCurrency=VALUES(reportingCurrency),exchangeRate=VALUES(exchangeRate),
        internalServiceFeeReportingAmount=VALUES(internalServiceFeeReportingAmount),
        adjustmentNo=VALUES(adjustmentNo),archived=VALUES(archived)
    `, chunk);
  }
  console.log(`[base] monthly inserted ${monthlyRows.length}`);
  return { ledgerCount: ledgers.length, monthlyRowCount: monthlyRows.length };
}

async function initializeJcBatch(
  ledgerById: Map<string, Ledger>,
  items: AdjustmentItem[],
  approvals: Map<string, Record<string, number>>,
  rates: Map<string, { reportingCurrency: string; exchangeRate: number }>,
  actor: string,
) {
  const grouped = new Map<string, AdjustmentItem[]>();
  for (const item of items) grouped.set(item.ledgerId, [...(grouped.get(item.ledgerId) ?? []), item]);
  const components: Row[] = [];
  const componentsByMonth: Row[] = [];
  const feeRows: Row[] = [];
  for (const [sourceLedgerId, ledgerItems] of grouped) {
    const source = ledgerById.get(sourceLedgerId);
    const rate = rates.get(sourceLedgerId);
    if (!source || !rate) throw new Error(`JC来源台账不存在或缺少汇率：${sourceLedgerId}`);
    const totals = calculateJcTotals({
      startMonth: String(source.startMonth),
      quantity: Number(source.quantity),
      first24UnitPrice: Number(source.first24MonthPrice),
      vatRate: Number(source.vatRate),
      changes: ledgerItems.map((item) => ({
        itemId: String(item.id),
        adjustmentNo: String(item.adjustmentNo),
        effectiveMonth: String(item.effectiveMonth),
        quantity: Number(item.adjustmentQuantity),
        first24UnitPrice: Number(item.adjustedPrice),
      })),
    });
    for (const total of totals) {
      const item = ledgerItems.find((row) => String(row.id) === total.itemId);
      if (!item) throw new Error(`JC调整明细不存在：${total.itemId}`);
      const componentId = jcComponentId(sourceLedgerId, total.itemId);
      const approvedReporting = Number(
        approvals.get(sourceLedgerId)?.[total.itemId]
        ?? approvals.get(sourceLedgerId)?.[total.adjustmentNo]
        ?? total.ruleTotal / rate.exchangeRate,
      );
      const approvedTotal = roundMoney(approvedReporting * rate.exchangeRate);
      const fixedAdjustment = roundMoney(approvedTotal - total.ruleTotal);
      const ruleTotalReporting = roundMoney(total.ruleTotal / rate.exchangeRate);
      components.push({
        id: componentId,
        ledgerId: sourceLedgerId,
        itemId: total.itemId,
        adjustmentNo: total.adjustmentNo,
        countryCode: source.countryCode,
        batchName: source.batchName,
        deviceCode: source.deviceCode,
        currency: source.contractCurrency,
        reportingCurrency: rate.reportingCurrency,
        exchangeRate: rate.exchangeRate,
        effectiveMonth: total.effectiveMonth,
        endMonth: contractMonth(String(source.startMonth), 59),
        resumeMonth: total.effectiveMonth,
        postingMonth: null,
        ruleTotal: total.ruleTotal,
        ruleTotalReporting,
        baselineRuleTotal: total.ruleTotal,
        approvedTotal,
        approvedTotalReporting: approvedReporting,
        fixedAdjustment,
        fixedAdjustmentReporting: roundMoney(approvedReporting - ruleTotalReporting),
        reason: "系统按新规则重新初始化",
        version: 1,
        confirmedAt: new Date(),
        confirmedBy: actor,
      });
      const projection = projectJcMonths({
        lifetimeTotal: approvedTotal,
        effectiveMonth: total.effectiveMonth,
        endMonth: contractMonth(String(source.startMonth), 59),
        resumeMonth: total.effectiveMonth,
        postingMonth: null,
        lockedMonths: [],
        closedMonths: new Set(),
      });
      if (projection.unallocatedAmount !== 0) throw new Error(`JC ${total.adjustmentNo} 没有可分摊月份`);
      for (const month of projection.months) {
        const reportingAmount = roundMoney(month.amount / rate.exchangeRate);
        componentsByMonth.push({
          componentId,
          month: month.month,
          amount: month.amount,
          reportingAmount,
          source: "auto",
          registered: 0,
          archived: 0,
        });
        feeRows.push({
          id: `${componentId}-${String(month.month).slice(0, 7)}`,
          ledgerId: componentId,
          writeOffMonth: month.month,
          monthIndex: (Number(month.month.slice(0, 4)) - Number(source.startMonth.slice(0, 4))) * 12
            + Number(month.month.slice(5, 7)) - Number(source.startMonth.slice(5, 7)) + 1,
          countryCode: source.countryCode,
          batchName: `${source.batchName}JC`,
          requestNo: source.requestNo,
          poNo: source.poNo,
          deviceCode: source.deviceCode,
          modelCode: source.modelCode,
          nameEn: source.nameEn,
          supplierId: source.supplierId ?? "",
          undertakingUnitId: source.undertakingUnitId ?? "",
          customerId: source.customerId ?? "",
          quantity: source.quantity,
          currency: source.contractCurrency,
          internalServiceFeeAmount: month.amount,
          reportingCurrency: rate.reportingCurrency,
          exchangeRate: rate.exchangeRate,
          internalServiceFeeReportingAmount: reportingAmount,
          sourceType: "jc",
          adjustmentNo: total.adjustmentNo,
          archived: 0,
        });
      }
    }
  }

  const componentFields = [
    "id", "ledgerId", "itemId", "adjustmentNo", "countryCode", "batchName", "deviceCode", "currency",
    "reportingCurrency", "exchangeRate", "effectiveMonth", "endMonth", "resumeMonth", "postingMonth",
    "ruleTotal", "ruleTotalReporting", "baselineRuleTotal", "approvedTotal", "approvedTotalReporting",
    "fixedAdjustment", "fixedAdjustmentReporting", "reason", "version", "confirmedAt", "confirmedBy",
  ];
  await feeBulkMutation(`
    INSERT INTO merge_power_internalservicejccomponents (${componentFields.join(",")})
    VALUES ?
    ON DUPLICATE KEY UPDATE
      reportingCurrency=VALUES(reportingCurrency),exchangeRate=VALUES(exchangeRate),
      ruleTotal=VALUES(ruleTotal),ruleTotalReporting=VALUES(ruleTotalReporting),
      baselineRuleTotal=VALUES(baselineRuleTotal),approvedTotal=VALUES(approvedTotal),
      approvedTotalReporting=VALUES(approvedTotalReporting),fixedAdjustment=VALUES(fixedAdjustment),
      fixedAdjustmentReporting=VALUES(fixedAdjustmentReporting),resumeMonth=VALUES(resumeMonth),
      postingMonth=VALUES(postingMonth),reason=VALUES(reason),version=VALUES(version),
      confirmedAt=VALUES(confirmedAt),confirmedBy=VALUES(confirmedBy)
  `, components.map((row) => componentFields.map((field) => row[field] ?? null)));
  await feeBulkMutation(`
    INSERT INTO merge_power_internalservicejcmonths
      (componentId,month,amount,reportingAmount,source,registered,archived)
    VALUES ?
    ON DUPLICATE KEY UPDATE
      amount=VALUES(amount),reportingAmount=VALUES(reportingAmount),source=VALUES(source),
      registered=VALUES(registered),archived=VALUES(archived)
  `, componentsByMonth.map((row) => [
    row.componentId, row.month, row.amount, row.reportingAmount, row.source, row.registered, row.archived,
  ]));
  const monthlyFields = [
    "id", "ledgerId", "writeOffMonth", "monthIndex", "countryCode", "batchName", "requestNo", "poNo",
    "deviceCode", "modelCode", "nameEn", "supplierId", "undertakingUnitId", "customerId", "quantity",
    "currency", "internalServiceFeeAmount", "reportingCurrency", "exchangeRate",
    "internalServiceFeeReportingAmount", "sourceType", "adjustmentNo", "archived",
  ];
  await feeBulkMutation(`
    INSERT INTO monthlyinternalservicefees (${monthlyFields.join(",")})
    VALUES ?
    ON DUPLICATE KEY UPDATE
      internalServiceFeeAmount=VALUES(internalServiceFeeAmount),
      internalServiceFeeReportingAmount=VALUES(internalServiceFeeReportingAmount),
      sourceType=VALUES(sourceType),adjustmentNo=VALUES(adjustmentNo),archived=VALUES(archived)
  `, feeRows.map((row) => monthlyFields.map((field) => row[field] ?? null)));
  return { componentCount: components.length, monthCount: componentsByMonth.length };
}

async function adjustmentItems(initializeBefore: string) {
  return dbQuery<AdjustmentItem>(`
    SELECT i.id,i.adjustmentNo,b.ledgerId,i.batchName,i.deviceCode,i.modelCode,
      b.quantity,b.first24MonthPrice AS originalPrice,i.adjustedFirst24MonthPrice AS adjustedPrice,
      COALESCE(i.quantity,0) AS adjustmentQuantity,i.currency AS adjustmentCurrency,
      DATE_FORMAT(i.effectiveMonth,'%Y-%m-%d') AS effectiveMonth,
      b.contractCurrency AS ledgerCurrency,DATE_FORMAT(b.startMonth,'%Y-%m-%d') AS ledgerStartMonth,
      COALESCE(c.vatRate,b.vatRate,0) AS vatRate
    FROM billingadjustments a
    INNER JOIN billingadjustmentitems i ON i.adjustmentNo=a.adjustmentNo
    INNER JOIN billinginstanceledgers b
      ON b.countryCode=i.countryCode AND b.batchName=i.batchName AND b.deviceCode=i.deviceCode
      AND (b.requestNo=i.requestNo OR i.requestNo='')
    LEFT JOIN countries c ON c.code=b.countryCode
    WHERE a.confirmedAt IS NOT NULL AND b.startMonth < :initializeBefore
    ORDER BY b.ledgerId,a.confirmedAt,i.adjustmentNo,i.id
  `, { initializeBefore });
}

async function preflight(apply: boolean) {
  const [safety] = await dbQuery<Row>(`
    SELECT
      (SELECT COUNT(*) FROM internalservicefeesnapshots) AS snapshots,
      (SELECT COUNT(*) FROM monthlyinternalservicefees WHERE archived=1) AS archivedRows,
      (SELECT COUNT(*) FROM internalservicefeeadjustments WHERE status='已确认') AS manualAdjustments
  `);
  if (apply && Number(safety.snapshots) > 0) throw new Error("存在管理费对账快照，禁止整批重建");
  if (apply && Number(safety.archivedRows) > 0) throw new Error("存在已对账月度明细，禁止整批重建");
  if (apply && Number(safety.manualAdjustments) > 0) throw new Error("存在已确认管理费区间调整，请先核对后再重建");
  return {
    snapshots: Number(safety.snapshots),
    archivedRows: Number(safety.archivedRows),
    manualAdjustments: Number(safety.manualAdjustments),
  };
}

function backupSuffix() {
  const stamp = currentPeriodMonth().replace("-", "") + "_" + Date.now().toString(36);
  return `bak_${stamp}`;
}

async function createBackup() {
  const suffix = backupSuffix();
  const tables = [
    "internalserviceledgers",
    "monthlyinternalservicefees",
    "internalservicefeeadjustments",
    "internalservicefeesnapshots",
    "internalservicefeesnapshotitems",
    "merge_power_internalservicejccomponents",
    "merge_power_internalservicejcmonths",
    "merge_power_internalservicejcaudit",
  ];
  const names: string[] = [];
  for (const table of tables) {
    if (!/^[a-z0-9_]+$/.test(table)) throw new Error(`不安全的备份表名：${table}`);
    const backup = `${table}_${suffix}`;
    await dbExecute(`CREATE TABLE \`${backup}\` LIKE \`${table}\``);
    await dbExecute(`INSERT INTO \`${backup}\` SELECT * FROM \`${table}\``);
    names.push(backup);
  }
  return { suffix, names };
}

async function resolveRates(ledgers: Ledger[], pricing: WorkbookPricing) {
  const resolved = new Map<string, {
    reportingCurrency: string;
    exchangeRate: number;
    procurementCurrency: string;
    procurementToContractRate: number;
  }>();
  const missing: string[] = [];
  for (const ledger of ledgers) {
    const sourceCurrency = String(ledger.contractCurrency).toUpperCase();
    const isMx50 = ledger.batchName === "MX-50" && ledger.deviceCode === "06114833";
    const procurementCurrency = isMx50 ? "CNY" : String(ledger.purchaseCurrency || sourceCurrency).toUpperCase();
    const reportingCurrency = procurementCurrency !== sourceCurrency ? procurementCurrency : sourceCurrency;
    let exchangeRate = 1;
    if (sourceCurrency !== reportingCurrency) {
      exchangeRate = pricing.rates.get(batchDeviceKey(ledger.batchName, ledger.deviceCode))
        ?? pricing.rates.get(deviceShapeKey(ledger.deviceCode, ledger.modelCode, ledger.quantity))
        ?? await resolveExchangeRate(String(ledger.startMonth), reportingCurrency, sourceCurrency)
        ?? 0;
    }
    let procurementToContractRate = 1;
    if (isMx50) {
      procurementToContractRate = 1 / 6.75;
    } else if (procurementCurrency !== sourceCurrency) {
      procurementToContractRate = pricing.rates.get(batchDeviceKey(ledger.batchName, ledger.deviceCode))
        ?? pricing.rates.get(deviceShapeKey(ledger.deviceCode, ledger.modelCode, ledger.quantity))
        ?? await resolveExchangeRate(String(ledger.startMonth), procurementCurrency, sourceCurrency)
        ?? 0;
    }
    if (exchangeRate <= 0 || procurementToContractRate <= 0) {
      missing.push(`${ledger.batchName}/${ledger.deviceCode}: ${procurementCurrency}→${sourceCurrency}, ${sourceCurrency}→${reportingCurrency}`);
      continue;
    }
    resolved.set(ledger.ledgerId, {
      reportingCurrency,
      exchangeRate,
      procurementCurrency,
      procurementToContractRate,
    });
  }
  if (missing.length) throw new Error(`缺少合同汇率，未执行重建：\n${missing.join("\n")}`);
  return resolved;
}

function contractPriceTargets(
  ledgers: Ledger[],
  pricing: WorkbookPricing,
  rates: Map<string, { exchangeRate: number }>,
) {
  const targets = new Map<string, { first24Price: number; next36Price: number; source: string }>();
  const missing: string[] = [];
  let adjustments = 0;
  for (const ledger of ledgers) {
    const rate = rates.get(ledger.ledgerId);
    if (!rate) continue;
    const key = batchDeviceKey(ledger.batchName, ledger.deviceCode);
    const shapeKey = deviceShapeKey(ledger.deviceCode, ledger.modelCode, ledger.quantity);
    const startKey = deviceStartKey(ledger.deviceCode, ledger.quantity, ledger.startMonth);
    const contract = pricing.contracts.get(key)
      ?? (pricing.duplicateContractShapeKeys.has(shapeKey) ? undefined : pricing.contractsByShape.get(shapeKey))
      ?? (pricing.duplicateContractDeviceStartKeys.has(startKey) ? undefined : pricing.contractsByDeviceStart.get(startKey));
    if (!contract) {
      missing.push(key);
      continue;
    }
    const first24Price = roundPrice(contract.first24Price * rate.exchangeRate);
    const next36Price = roundPrice(contract.next36Price * rate.exchangeRate);
    const changed = Math.abs(first24Price - Number(ledger.first24MonthPrice)) >= 0.005
      || Math.abs(next36Price - Number(ledger.next36MonthPrice)) >= 0.005;
    if (changed) adjustments += 1;
    targets.set(ledger.ledgerId, { first24Price, next36Price, source: contract.first24Price + "|" + contract.next36Price });
  }
  return { targets, missing, adjustments };
}

async function rebuildSpareLedgers(spares: WorkbookSpare[]) {
  let ledgerCount = 0;
  for (const spare of spares) {
    const ledgerId = `ISF-SPARE-${spare.countryCode}-${String(spare.rowNumber).padStart(3, "0")}`;
    const spareCode = `SPARE-${spare.countryCode}-${spare.rowNumber}`;
    const businessKey = internalServiceSpareBusinessKey({
      countryCode: spare.countryCode,
      batchName: spare.sequence,
      spareName: spare.sequence,
      spareCode,
      startMonth: spare.startMonth,
    });
    await feeExecute("DELETE FROM monthlyinternalservicefees WHERE ledgerId=:ledgerId", { ledgerId });
    await feeExecute(`
      INSERT INTO internalserviceledgers
        (ledgerId,countryCode,batchName,requestNo,poNo,deviceCode,modelCode,nameEn,supplierId,undertakingUnitId,customerId,
         quantity,currency,reportingCurrency,exchangeRate,procurementCurrency,procurementToContractRate,vatRate,
         procurementTaxExcludedUnitPrice,procurementTaxSurcharge,contractRevenueIncludingTax,contractRevenueExcludingTax,
         procurementCost,internalServiceFeeTotal,internalServiceFeeReportingTotal,archivedAmount,manualAmount,remainingAmount,
         unallocatedAmount,startMonth,status,ledgerType,spareProcurementCost,spareContractExcludingTax,
         spareFirst24MonthlyAmount,spareNext36MonthlyAmount,spareBusinessKey,notes)
      VALUES
        (:ledgerId,:countryCode,:batchName,'','',:deviceCode,'',:nameEn,'','','',
         :quantity,'USD','USD',1,'USD',1,0,0,0,:total,:total,:procurement,:total,:total,0,0,:total,0,:startMonth,'启用',
         'spare',:procurement,:contractExcluding,:firstMonthly,:secondMonthly,:businessKey,'')
      ON DUPLICATE KEY UPDATE
        countryCode=VALUES(countryCode),batchName=VALUES(batchName),deviceCode=VALUES(deviceCode),nameEn=VALUES(nameEn),
        quantity=VALUES(quantity),currency='USD',reportingCurrency='USD',exchangeRate=1,procurementCurrency='USD',procurementToContractRate=1,
        contractRevenueIncludingTax=VALUES(contractRevenueIncludingTax),contractRevenueExcludingTax=VALUES(contractRevenueExcludingTax),
        internalServiceFeeTotal=VALUES(internalServiceFeeTotal),internalServiceFeeReportingTotal=VALUES(internalServiceFeeReportingTotal),
        remainingAmount=VALUES(remainingAmount),unallocatedAmount=0,startMonth=VALUES(startMonth),status='启用',
        ledgerType='spare',spareProcurementCost=VALUES(spareProcurementCost),
        spareContractExcludingTax=VALUES(spareContractExcludingTax),
        spareFirst24MonthlyAmount=VALUES(spareFirst24MonthlyAmount),
        spareNext36MonthlyAmount=VALUES(spareNext36MonthlyAmount),
        spareBusinessKey=VALUES(spareBusinessKey),notes=VALUES(notes)
    `, {
      ledgerId,
      countryCode: spare.countryCode,
      batchName: spare.sequence,
      deviceCode: spareCode,
      nameEn: spare.sequence,
      quantity: spare.quantity,
      total: spare.totalReporting,
      procurement: spare.procurementTotalReporting ?? 0,
      contractExcluding: spare.contractExcludingTaxReporting,
      firstMonthly: roundMoney(spare.first24Monthly),
      secondMonthly: roundMoney(spare.next36Monthly),
      businessKey,
      startMonth: spare.startMonth,
    });

    const firstMonthly = roundMoney(spare.first24Monthly);
    const secondMonthly = roundMoney(spare.next36Monthly);
    const calculatedTotal = roundMoney(firstMonthly * 24 + secondMonthly * 36);
    const residual = roundMoney(spare.totalReporting - calculatedTotal);
    const fields = [
      "id", "ledgerId", "writeOffMonth", "monthIndex", "countryCode", "batchName", "requestNo", "poNo",
      "deviceCode", "modelCode", "nameEn", "supplierId", "undertakingUnitId", "customerId", "quantity",
      "currency", "internalServiceFeeAmount", "reportingCurrency", "exchangeRate",
      "internalServiceFeeReportingAmount", "sourceType", "adjustmentNo", "archived",
    ];
    const params: Row = {};
    const values: string[] = [];
    for (let index = 0; index < 60; index += 1) {
      const firstStage = index < 24;
      const amount = index === 59
        ? roundMoney((firstStage ? firstMonthly : secondMonthly) + residual)
        : firstStage ? firstMonthly : secondMonthly;
      const valuesByField: Row = {
        id: `${ledgerId}-${String(index + 1).padStart(3, "0")}`,
        ledgerId,
        writeOffMonth: addMonths(spare.startMonth, index),
        monthIndex: index + 1,
        countryCode: spare.countryCode,
        batchName: spare.sequence,
        requestNo: "",
        poNo: "",
        deviceCode: `SPARE-${spare.countryCode}-${spare.rowNumber}`,
        modelCode: "",
        nameEn: spare.sequence,
        supplierId: "",
        undertakingUnitId: "",
        customerId: "",
        quantity: spare.quantity,
        currency: "USD",
        internalServiceFeeAmount: amount,
        reportingCurrency: "USD",
        exchangeRate: 1,
        internalServiceFeeReportingAmount: amount,
        sourceType: "spare",
        adjustmentNo: "",
        archived: 0,
      };
      values.push(`(${fields.map((field) => {
        const parameter = `r${index}_${field}`;
        params[parameter] = valuesByField[field];
        return `:${parameter}`;
      }).join(",")})`);
    }
    await feeExecute(`
      INSERT INTO monthlyinternalservicefees (${fields.join(",")})
      VALUES ${values.join(",")}
      ON DUPLICATE KEY UPDATE
        internalServiceFeeAmount=VALUES(internalServiceFeeAmount),
        internalServiceFeeReportingAmount=VALUES(internalServiceFeeReportingAmount),
        sourceType='spare',archived=0
    `, params);
    ledgerCount += 1;
  }
  return ledgerCount;
}

async function rebuildAttachmentOnlyLedgers(rows: ManagementFeeAttachmentRow[], kind: "instance" | "jc") {
  const mapping = new Map<string, number>();
  const monthlyFields = [
    "id", "ledgerId", "writeOffMonth", "monthIndex", "countryCode", "batchName", "requestNo", "poNo",
    "deviceCode", "modelCode", "nameEn", "supplierId", "undertakingUnitId", "customerId", "quantity",
    "currency", "internalServiceFeeAmount", "reportingCurrency", "exchangeRate",
    "internalServiceFeeReportingAmount", "sourceType", "adjustmentNo", "archived",
  ];
  for (const row of rows) {
    const countryCode = row.sequence.slice(0, 2).toUpperCase();
    const prefix = kind === "jc" ? "ISF-ATT-JC" : "ISF-ATT";
    const ledgerId = `${prefix}-${countryCode}-${String(row.rowNumber).padStart(3, "0")}`;
    const total = Number(row.managementFeeTotalUsd ?? 0);
    const firstMonthly = roundMoney(Number(row.monthlyFirst24Usd ?? (total / 2 / 24)));
    const secondMonthly = roundMoney(Number(row.monthlyNext36Usd ?? (total - firstMonthly * 24) / 36));
    const calculated = roundMoney(firstMonthly * 24 + secondMonthly * 36);
    const residual = roundMoney(total - calculated);
    await feeExecute(`
      INSERT INTO internalserviceledgers
        (ledgerId,countryCode,batchName,requestNo,poNo,deviceCode,modelCode,nameEn,supplierId,undertakingUnitId,customerId,
         quantity,currency,reportingCurrency,exchangeRate,procurementCurrency,procurementToContractRate,vatRate,
         procurementTaxExcludedUnitPrice,procurementTaxSurcharge,contractRevenueIncludingTax,contractRevenueExcludingTax,
         procurementCost,internalServiceFeeTotal,internalServiceFeeReportingTotal,archivedAmount,manualAmount,remainingAmount,
         unallocatedAmount,startMonth,status,ledgerType,notes)
      VALUES
        (:ledgerId,:countryCode,:batchName,'','',:deviceCode,:modelCode,:nameEn,'','','',
         :quantity,'USD','USD',1,'USD',1,0,0,0,:contract,:contract,:procurement,:total,:total,0,0,:total,0,:startMonth,'启用',
         :ledgerType,:notes)
      ON DUPLICATE KEY UPDATE
        countryCode=VALUES(countryCode),batchName=VALUES(batchName),deviceCode=VALUES(deviceCode),
        modelCode=VALUES(modelCode),nameEn=VALUES(nameEn),quantity=VALUES(quantity),
        contractRevenueIncludingTax=VALUES(contractRevenueIncludingTax),
        contractRevenueExcludingTax=VALUES(contractRevenueExcludingTax),
        procurementCost=VALUES(procurementCost),internalServiceFeeTotal=VALUES(internalServiceFeeTotal),
        internalServiceFeeReportingTotal=VALUES(internalServiceFeeReportingTotal),
        archivedAmount=0,remainingAmount=VALUES(remainingAmount),unallocatedAmount=0,
        startMonth=VALUES(startMonth),status='启用',ledgerType=VALUES(ledgerType),notes=VALUES(notes)
    `, {
      ledgerId,
      countryCode,
      batchName: row.sequence,
      deviceCode: row.deviceCode,
      modelCode: row.modelCode,
      nameEn: row.modelCode,
      quantity: row.quantity,
      contract: Number(row.contractIncludingTaxUsd ?? 0),
      procurement: Number(row.procurementTotalUsd ?? 0),
      total,
      startMonth: row.startMonth,
      ledgerType: kind === "jc" ? "attachment_jc" : "attachment_instance",
      notes: "仅附件中存在且截至2026-10已有历史金额",
    });
    const monthlyValues = [];
    for (let index = 0; index < 60; index += 1) {
      const amount = index === 59
        ? roundMoney((index < 24 ? firstMonthly : secondMonthly) + residual)
        : index < 24 ? firstMonthly : secondMonthly;
      monthlyValues.push([
        `${ledgerId}-${String(index + 1).padStart(3, "0")}`, ledgerId, addMonths(row.startMonth, index), index + 1,
        countryCode, row.sequence, "", "", row.deviceCode, row.modelCode, row.modelCode, "", "", "",
        row.quantity, "USD", amount, "USD", 1, amount, kind === "jc" ? "jc_attachment" : "attachment_instance", "", 0,
      ]);
    }
    await feeBulkMutation(`
      INSERT INTO monthlyinternalservicefees (${monthlyFields.join(",")})
      VALUES ?
      ON DUPLICATE KEY UPDATE
        internalServiceFeeAmount=VALUES(internalServiceFeeAmount),
        internalServiceFeeReportingAmount=VALUES(internalServiceFeeReportingAmount),
        sourceType=VALUES(sourceType),archived=VALUES(archived)
    `, monthlyValues);
    mapping.set(ledgerId, row.rowNumber);
  }
  return mapping;
}

async function applyCountryHistoryTargets(historyTargets: Map<string, number>, cutoffMonth: string) {
  const targets = [...historyTargets.entries()]
    .map(([key, amount]) => {
      const [countryCode, month] = key.split("|");
      return { countryCode, month, amount };
    })
    .filter((row) => row.countryCode && row.month && row.month <= `${cutoffMonth}-01`)
    .sort((left, right) => left.month.localeCompare(right.month) || left.countryCode.localeCompare(right.countryCode));
  const currentRows = await feeQuery<Row>(`
    SELECT countryCode,DATE_FORMAT(writeOffMonth,'%Y-%m-01') AS month,
           ROUND(SUM(internalServiceFeeReportingAmount),2) AS amount
      FROM monthlyinternalservicefees
     WHERE writeOffMonth<=:cutoffMonth
     GROUP BY countryCode,DATE_FORMAT(writeOffMonth,'%Y-%m-01')
  `, { cutoffMonth: `${cutoffMonth}-01` });
  const currentByKey = new Map(currentRows.map((row) => [`${row.countryCode}|${row.month}`, Number(row.amount ?? 0)]));
  const differences = new Map<string, number>();
  const historyAdjustments: Array<{ countryCode: string; month: string; amount: number; delta: number }> = [];

  for (const target of targets) {
    const key = `${target.countryCode}|${target.month}`;
    const current = currentByKey.get(key) ?? 0;
    const delta = roundMoney(target.amount - current);
    if (Math.abs(delta) <= 5) continue;
    const ledgerId = `ISF-GLF-ADJ-${target.countryCode}`;
    await feeExecute(`
      INSERT INTO internalserviceledgers
        (ledgerId,countryCode,batchName,requestNo,poNo,deviceCode,modelCode,nameEn,supplierId,undertakingUnitId,customerId,
         quantity,currency,reportingCurrency,exchangeRate,procurementCurrency,procurementToContractRate,vatRate,
         procurementTaxExcludedUnitPrice,procurementTaxSurcharge,contractRevenueIncludingTax,contractRevenueExcludingTax,
         procurementCost,internalServiceFeeTotal,internalServiceFeeReportingTotal,archivedAmount,manualAmount,remainingAmount,
         unallocatedAmount,startMonth,status,ledgerType,notes)
      VALUES
        (:ledgerId,:countryCode,'GLF历史调整','','',:deviceCode,'','GLF历史调整','','','',
         1,'USD','USD',1,'USD',1,0,0,0,0,0,0,0,0,0,0,0,0,'2024-01-01','启用','history_adjustment',
         '历史国家月合计与附件差额；未来月份负责反向摊平')
      ON DUPLICATE KEY UPDATE
        countryCode=VALUES(countryCode),internalServiceFeeTotal=0,internalServiceFeeReportingTotal=0,
        status='启用',ledgerType='history_adjustment',notes=VALUES(notes)
    `, { ledgerId, countryCode: target.countryCode, deviceCode: `GLF-${target.countryCode}` });
    const id = `GLF-ADJ-${target.countryCode}-${target.month.slice(0, 7).replace("-", "")}`;
    await feeExecute(`
      INSERT INTO monthlyinternalservicefees
        (id,ledgerId,writeOffMonth,monthIndex,countryCode,batchName,requestNo,poNo,deviceCode,modelCode,nameEn,
         supplierId,undertakingUnitId,customerId,quantity,currency,internalServiceFeeAmount,
         reportingCurrency,exchangeRate,internalServiceFeeReportingAmount,sourceType,adjustmentNo,archived)
      VALUES
        (:id,:ledgerId,:month,:monthIndex,:countryCode,'GLF历史调整','','',:deviceCode,'','GLF历史调整',
         '','','',1,'USD',:amount,'USD',1,:amount,'history_allocation','',0)
      ON DUPLICATE KEY UPDATE
        internalServiceFeeAmount=VALUES(internalServiceFeeAmount),
        internalServiceFeeReportingAmount=VALUES(internalServiceFeeReportingAmount),
        sourceType='history_allocation',archived=0
    `, {
      id,
      ledgerId,
      month: target.month,
      monthIndex: (Number(target.month.slice(0, 4)) - 2024) * 12 + Number(target.month.slice(5, 7)),
      countryCode: target.countryCode,
      deviceCode: `GLF-${target.countryCode}`,
      amount: delta,
    });
    historyAdjustments.push({ ...target, delta });
    differences.set(target.countryCode, roundMoney((differences.get(target.countryCode) ?? 0) + delta));
  }

  const futureAdjustments: Array<{ countryCode: string; month: string; amount: number }> = [];
  for (const [countryCode, historicalDelta] of differences) {
    if (Math.abs(historicalDelta) < 0.005) continue;
    const [maxMonthRow] = await feeQuery<Row>(`
      SELECT DATE_FORMAT(MAX(writeOffMonth),'%Y-%m-01') AS maxMonth
        FROM monthlyinternalservicefees
       WHERE countryCode=:countryCode AND ledgerId<>:adjustmentLedgerId
    `, { countryCode, adjustmentLedgerId: `ISF-GLF-ADJ-${countryCode}` });
    const maxMonth = String(maxMonthRow?.maxMonth ?? "");
    if (!maxMonth || maxMonth <= `${cutoffMonth}-01`) throw new Error(`${countryCode} 没有可用于历史残差摊平的后续月份`);
    const futureMonths: string[] = [];
    let month = addMonths(`${cutoffMonth}-01`, 1);
    while (month <= maxMonth) {
      futureMonths.push(month);
      month = addMonths(month, 1);
    }
    const totalReversal = roundMoney(-historicalDelta);
    const monthlyAmount = roundMoney(totalReversal / futureMonths.length);
    let allocated = 0;
    const ledgerId = `ISF-GLF-ADJ-${countryCode}`;
    for (let index = 0; index < futureMonths.length; index += 1) {
      const amount = index === futureMonths.length - 1
        ? roundMoney(totalReversal - allocated)
        : monthlyAmount;
      allocated = roundMoney(allocated + amount);
      const id = `GLF-FUT-${countryCode}-${futureMonths[index].slice(0, 7).replace("-", "")}`;
      await feeExecute(`
        INSERT INTO monthlyinternalservicefees
          (id,ledgerId,writeOffMonth,monthIndex,countryCode,batchName,requestNo,poNo,deviceCode,modelCode,nameEn,
           supplierId,undertakingUnitId,customerId,quantity,currency,internalServiceFeeAmount,
           reportingCurrency,exchangeRate,internalServiceFeeReportingAmount,sourceType,adjustmentNo,archived)
        VALUES
          (:id,:ledgerId,:month,:monthIndex,:countryCode,'GLF历史调整','','',:deviceCode,'','GLF历史调整',
           '','','',1,'USD',:amount,'USD',1,:amount,'future_allocation','',0)
        ON DUPLICATE KEY UPDATE
          internalServiceFeeAmount=VALUES(internalServiceFeeAmount),
          internalServiceFeeReportingAmount=VALUES(internalServiceFeeReportingAmount),
          sourceType='future_allocation',archived=0
      `, {
        id,
        ledgerId,
        month: futureMonths[index],
        monthIndex: (Number(futureMonths[index].slice(0, 4)) - 2024) * 12 + Number(futureMonths[index].slice(5, 7)),
        countryCode,
        deviceCode: `GLF-${countryCode}`,
        amount,
      });
      futureAdjustments.push({ countryCode, month: futureMonths[index], amount });
    }
  }
  return { historyAdjustments, futureAdjustments, differences: Object.fromEntries(differences) };
}

async function unusedJcAttachmentRows(pricing: WorkbookPricing) {
  const components = await feeQuery<Row>(`
    SELECT c.id,c.batchName,c.deviceCode,source.modelCode,source.quantity,
           DATE_FORMAT(source.startMonth,'%Y-%m-%d') AS startMonth,
           COALESCE(c.approvedTotalReporting,c.ruleTotalReporting) AS totalReporting
      FROM merge_power_internalservicejccomponents c
      INNER JOIN internalserviceledgers source ON source.ledgerId=c.ledgerId
  `);
  const matching = buildManagementFeeMatches(
    components.map((component) => ({
      ledgerId: String(component.id),
      batchName: String(component.batchName ?? ""),
      deviceCode: String(component.deviceCode ?? ""),
      modelCode: String(component.modelCode ?? ""),
      quantity: Number(component.quantity ?? 0),
      startMonth: String(component.startMonth ?? ""),
      exchangeRate: 1,
      procurementCostUsd: 0,
      first24MonthPrice: 0,
      next36MonthPrice: 0,
      contractRevenueIncludingTaxUsd: 0,
      contractRevenueExcludingTaxUsd: 0,
      internalServiceFeeReportingTotal: Number(component.totalReporting ?? 0),
    })),
    pricing.jcRows,
    "jc",
  );
  return matching.unusedAttachmentRows.filter((row) =>
    [...(pricing.historyByRow.get(row.rowNumber)?.keys() ?? [])].some((month) => month <= "2026-10-01"),
  );
}

async function applyInstanceHistoryAndRemainder(
  pricing: WorkbookPricing,
  cutoffMonth: string,
  attachmentOnlyLedgers: Map<string, number>,
) {
  const jcComponents = await feeQuery<Row>(`
    SELECT c.id,c.ledgerId,c.batchName,c.deviceCode,c.approvedTotalReporting,c.ruleTotalReporting,
           source.modelCode,source.quantity,DATE_FORMAT(source.startMonth,'%Y-%m-%d') AS startMonth
      FROM merge_power_internalservicejccomponents c
      INNER JOIN internalserviceledgers source ON source.ledgerId=c.ledgerId
  `);
  const jcMatching = buildManagementFeeMatches(
    jcComponents.map((component) => ({
      ledgerId: String(component.id),
      batchName: String(component.batchName ?? ""),
      deviceCode: String(component.deviceCode ?? ""),
      modelCode: String(component.modelCode ?? ""),
      quantity: Number(component.quantity ?? 0),
      startMonth: String(component.startMonth ?? ""),
      exchangeRate: 1,
      procurementCostUsd: 0,
      first24MonthPrice: 0,
      next36MonthPrice: 0,
      contractRevenueIncludingTaxUsd: 0,
      contractRevenueExcludingTaxUsd: 0,
      internalServiceFeeReportingTotal: Number(component.approvedTotalReporting ?? component.ruleTotalReporting ?? 0),
    })),
    pricing.jcRows,
    "jc",
  );
  const historyRowByLedger = new Map<string, number>(pricing.ledgerAttachmentRows);
  for (const [ledgerId, rowNumber] of attachmentOnlyLedgers) historyRowByLedger.set(ledgerId, rowNumber);
  for (const [componentId, match] of jcMatching.matches) {
    historyRowByLedger.set(componentId, match.selectedRow.rowNumber);
  }
  for (const spare of pricing.spares) {
    historyRowByLedger.set(`ISF-SPARE-${spare.countryCode}-${String(spare.rowNumber).padStart(3, "0")}`, spare.rowNumber);
  }
  const ledgerIds = [...historyRowByLedger.keys()];
  if (!ledgerIds.length) throw new Error("没有可应用历史附件金额的管理费实例");
  const [monthlyRows, ledgerTotals, jcTotals] = await Promise.all([
    feeQuery<Row>(`
      SELECT * FROM monthlyinternalservicefees
       WHERE ledgerId IN (:ledgerIds)
       ORDER BY ledgerId,monthIndex
    `, { ledgerIds }),
    feeQuery<Row>(`
      SELECT ledgerId,internalServiceFeeTotal,internalServiceFeeReportingTotal
        FROM internalserviceledgers WHERE ledgerId IN (:ledgerIds)
    `, { ledgerIds }),
    feeQuery<Row>(`
      SELECT id,CASE WHEN approvedTotalReporting IS NOT NULL THEN approvedTotalReporting ELSE ruleTotalReporting END AS reportingTotal
        FROM merge_power_internalservicejccomponents WHERE id IN (:ledgerIds)
    `, { ledgerIds }),
  ]);
  const totalByLedger = new Map<string, number>();
  const originalTotalByLedger = new Map<string, number>();
  for (const row of ledgerTotals) {
    totalByLedger.set(String(row.ledgerId), Number(row.internalServiceFeeReportingTotal ?? 0));
    originalTotalByLedger.set(String(row.ledgerId), Number(row.internalServiceFeeTotal ?? 0));
  }
  for (const row of jcTotals) totalByLedger.set(String(row.id), Number(row.reportingTotal ?? 0));
  const rowsByLedger = new Map<string, Row[]>();
  for (const row of monthlyRows) {
    const ledgerId = String(row.ledgerId);
    rowsByLedger.set(ledgerId, [...(rowsByLedger.get(ledgerId) ?? []), row]);
  }
  const updatedRows: Row[] = [];
  const ledgerUpdates: Array<{ ledgerId: string; archivedAmount: number; remainingAmount: number }> = [];
  const jcMonthUpdates: Row[] = [];
  const cutoff = `${cutoffMonth}-01`;
  for (const [ledgerId, rowNumber] of historyRowByLedger) {
    const existingRows = rowsByLedger.get(ledgerId) ?? [];
    const history = pricing.historyByRow.get(rowNumber) ?? new Map<string, number>();
    if (!existingRows.length) continue;
    const template = existingRows[0];
    const existingMonths = new Set(existingRows.map((row) => monthValue(row.writeOffMonth)));
    const extraHistoryRows = [...history.keys()]
      .filter((month) => month <= cutoff && !existingMonths.has(month))
      .map((month) => ({
        ...template,
        id: `${ledgerId}-HIST-${month.replaceAll("-", "")}`,
        writeOffMonth: month,
        monthIndex: Number(month.slice(5, 7)),
        internalServiceFeeAmount: 0,
        internalServiceFeeReportingAmount: 0,
        archived: 0,
      }));
    const rows: Row[] = [...existingRows, ...extraHistoryRows];
    const historicalRows = rows.filter((row) => monthValue(row.writeOffMonth) <= cutoff);
    const futureRows = rows.filter((row) => monthValue(row.writeOffMonth) > cutoff);
    let historicalReporting = 0;
    let historicalOriginal = 0;
    for (const row of historicalRows) {
      const month = monthValue(row.writeOffMonth);
      const reportingAmount = roundMoney(history.get(month) ?? 0);
      const exchangeRate = Number(row.exchangeRate ?? 1) || 1;
      const originalAmount = roundMoney(reportingAmount * exchangeRate);
      historicalReporting = roundMoney(historicalReporting + reportingAmount);
      historicalOriginal = roundMoney(historicalOriginal + originalAmount);
      updatedRows.push({
        ...row,
        internalServiceFeeAmount: originalAmount,
        internalServiceFeeReportingAmount: reportingAmount,
        sourceType: String(row.sourceType).startsWith("jc") ? "jc_history" : row.sourceType === "spare" ? "spare_history" : "history_registered",
      });
      if (String(row.sourceType).startsWith("jc")) {
        jcMonthUpdates.push({
          componentId: ledgerId,
          month,
          amount: originalAmount,
          reportingAmount,
          source: "history",
        });
      }
    }
    const targetReporting = totalByLedger.get(ledgerId) ?? historicalReporting + futureRows.reduce((sum, row) => sum + Number(row.internalServiceFeeReportingAmount ?? 0), 0);
    const remainingReporting = roundMoney(targetReporting - historicalReporting);
    const weights = futureRows.map((row) => Math.max(0, Number(row.internalServiceFeeReportingAmount ?? 0)));
    const weightTotal = weights.reduce((sum, value) => sum + value, 0);
    let allocatedReporting = 0;
    for (const [index, row] of futureRows.entries()) {
      const amount = index === futureRows.length - 1
        ? roundMoney(remainingReporting - allocatedReporting)
        : roundMoney(weightTotal > 0
          ? remainingReporting * weights[index] / weightTotal
          : remainingReporting / futureRows.length);
      allocatedReporting = roundMoney(allocatedReporting + amount);
      const exchangeRate = Number(row.exchangeRate ?? 1) || 1;
      const originalAmount = roundMoney(amount * exchangeRate);
      updatedRows.push({
        ...row,
        internalServiceFeeAmount: originalAmount,
        internalServiceFeeReportingAmount: amount,
      });
      if (String(row.sourceType).startsWith("jc")) {
        jcMonthUpdates.push({
          componentId: ledgerId,
          month: monthValue(row.writeOffMonth),
          amount: originalAmount,
          reportingAmount: amount,
          source: "auto",
        });
      }
    }
    if (ledgerTotals.some((row) => String(row.ledgerId) === ledgerId)) {
      ledgerUpdates.push({
        ledgerId,
        archivedAmount: historicalOriginal,
        remainingAmount: roundMoney((originalTotalByLedger.get(ledgerId) ?? 0) - historicalOriginal),
      });
    }
  }

  // Update monthly fees in bounded batches to stay below MySQL placeholder limits.
  const monthlyFields = [
    "id", "ledgerId", "writeOffMonth", "monthIndex", "countryCode", "batchName", "requestNo", "poNo",
    "deviceCode", "modelCode", "nameEn", "supplierId", "undertakingUnitId", "customerId", "quantity",
    "currency", "internalServiceFeeAmount", "reportingCurrency", "exchangeRate",
    "internalServiceFeeReportingAmount", "sourceType", "adjustmentNo", "archived",
  ];
  const updatedRowValues = updatedRows.map((row) =>
    monthlyFields.map((field) => row[field] ?? null),
  );
  for (let offset = 0; offset < updatedRowValues.length; offset += 5000) {
    await feeBulkMutation(`
      INSERT INTO monthlyinternalservicefees (${monthlyFields.join(",")})
      VALUES ?
      ON DUPLICATE KEY UPDATE
        internalServiceFeeAmount=VALUES(internalServiceFeeAmount),
        internalServiceFeeReportingAmount=VALUES(internalServiceFeeReportingAmount),
        sourceType=VALUES(sourceType),archived=VALUES(archived)
    `, updatedRowValues.slice(offset, offset + 5000));
  }
  for (const update of ledgerUpdates) {
    await feeQuery(`
      UPDATE internalserviceledgers
         SET archivedAmount=:archivedAmount,remainingAmount=:remainingAmount,unallocatedAmount=0
       WHERE ledgerId=:ledgerId
    `, update);
  }
  for (let offset = 0; offset < jcMonthUpdates.length; offset += 500) {
    const chunk = jcMonthUpdates.slice(offset, offset + 500);
    const params: Row = {};
    const values = chunk.map((row, index) => {
      const prefix = `r${index}`;
      params[`${prefix}_componentId`] = row.componentId;
      params[`${prefix}_month`] = row.month;
      params[`${prefix}_amount`] = row.amount;
      params[`${prefix}_reportingAmount`] = row.reportingAmount;
      params[`${prefix}_source`] = row.source;
      return `(:${prefix}_componentId,:${prefix}_month,:${prefix}_amount,:${prefix}_reportingAmount,:${prefix}_source,0,0)`;
    }).join(",");
    await feeQuery(`
      INSERT INTO merge_power_internalservicejcmonths
        (componentId,month,amount,reportingAmount,source,registered,archived)
      VALUES ${values}
      ON DUPLICATE KEY UPDATE
        amount=IF(archived,amount,VALUES(amount)),
        reportingAmount=IF(archived,reportingAmount,VALUES(reportingAmount)),
        source=IF(archived,source,VALUES(source)),registered=IF(archived,registered,VALUES(registered))
    `, params);
  }
  return {
    mappedLedgers: historyRowByLedger.size,
    ordinaryMapped: pricing.ledgerAttachmentRows.size,
    jcMapped: jcMatching.matches.size,
    sparesMapped: pricing.spares.length,
    updatedMonthlyRows: updatedRows.length,
  };
}

async function applyApprovedDraftSchedules(
  pricing: WorkbookPricing,
  cutoffMonth: string,
  attachmentOnlyLedgers: Map<string, number>,
  draft: ManagementFeeDraft,
) {
  const jcComponents = await feeQuery<Row>(`
    SELECT c.id,c.ledgerId,c.batchName,c.deviceCode,c.approvedTotalReporting,c.ruleTotalReporting,
           c.approvedTotal,c.ruleTotal,c.fixedAdjustment,c.fixedAdjustmentReporting,
           source.modelCode,source.quantity,DATE_FORMAT(source.startMonth,'%Y-%m-%d') AS startMonth
      FROM merge_power_internalservicejccomponents c
      INNER JOIN internalserviceledgers source ON source.ledgerId=c.ledgerId
  `);
  const jcMatching = buildManagementFeeMatches(
    jcComponents.map((component) => ({
      ledgerId: String(component.id),
      batchName: String(component.batchName ?? ""),
      deviceCode: String(component.deviceCode ?? ""),
      modelCode: String(component.modelCode ?? ""),
      quantity: Number(component.quantity ?? 0),
      startMonth: String(component.startMonth ?? ""),
      exchangeRate: 1,
      procurementCostUsd: 0,
      first24MonthPrice: 0,
      next36MonthPrice: 0,
      contractRevenueIncludingTaxUsd: 0,
      contractRevenueExcludingTaxUsd: 0,
      internalServiceFeeReportingTotal: Number(component.approvedTotalReporting ?? component.ruleTotalReporting ?? 0),
    })),
    pricing.jcRows,
    "jc",
  );

  const sourceRowTargets = new Map<number, { ledgerId: string; kind: "ledger" | "jc_component" }>();
  const addMapping = (sourceRow: number, ledgerId: string, kind: "ledger" | "jc_component") => {
    const existing = sourceRowTargets.get(sourceRow);
    if (existing && (existing.ledgerId !== ledgerId || existing.kind !== kind)) {
      throw new Error(`来源行 ${sourceRow} 匹配到了多个管理费目标：${existing.ledgerId} / ${ledgerId}`);
    }
    sourceRowTargets.set(sourceRow, { ledgerId, kind });
  };
  for (const [ledgerId, sourceRow] of pricing.ledgerAttachmentRows) addMapping(sourceRow, ledgerId, "ledger");
  for (const [ledgerId, sourceRow] of attachmentOnlyLedgers) addMapping(sourceRow, ledgerId, "ledger");
  for (const [componentId, match] of jcMatching.matches) addMapping(match.selectedRow.rowNumber, componentId, "jc_component");
  for (const spare of pricing.spares) {
    addMapping(spare.rowNumber, `ISF-SPARE-${spare.countryCode}-${String(spare.rowNumber).padStart(3, "0")}`, "ledger");
  }

  const draftBySourceRow = new Map(draft.generated.map((row) => [row.sourceRow, row]));
  const unmappedDraftRows = draft.generated.filter((row) => !sourceRowTargets.has(row.sourceRow));
  if (unmappedDraftRows.length) {
    throw new Error(`草稿中有 ${unmappedDraftRows.length} 条未匹配到系统台账：${unmappedDraftRows.slice(0, 20).map((row) => `${row.sourceRow}/${row.sequence}`).join("、")}`);
  }
  const extraMappings = [...sourceRowTargets.keys()].filter((sourceRow) => !draftBySourceRow.has(sourceRow));
  if (extraMappings.length) {
    throw new Error(`系统匹配中多出 ${extraMappings.length} 条草稿不存在的来源行：${extraMappings.slice(0, 20).join("、")}`);
  }
  if (sourceRowTargets.size !== draft.generated.length) {
    throw new Error(`来源行映射 ${sourceRowTargets.size} 条，与草稿 ${draft.generated.length} 条不一致`);
  }

  const mappedLedgerIds = [...new Set([...sourceRowTargets.values()].map((target) => target.ledgerId))];
  const [templates, ledgerRows, componentRows] = await Promise.all([
    feeQuery<Row>(`
      SELECT * FROM monthlyinternalservicefees
       WHERE ledgerId IN (:mappedLedgerIds)
       ORDER BY ledgerId,monthIndex
    `, { mappedLedgerIds }),
    feeQuery<Row>(`
      SELECT * FROM internalserviceledgers WHERE ledgerId IN (:mappedLedgerIds)
    `, { mappedLedgerIds }),
    feeQuery<Row>(`
      SELECT * FROM merge_power_internalservicejccomponents WHERE id IN (:mappedLedgerIds)
    `, { mappedLedgerIds }),
  ]);
  const templateByLedger = new Map<string, Row>();
  for (const row of templates) {
    const ledgerId = String(row.ledgerId);
    if (!templateByLedger.has(ledgerId)) templateByLedger.set(ledgerId, row);
  }
  const ledgerById = new Map(ledgerRows.map((row) => [String(row.ledgerId), row]));
  const componentById = new Map(componentRows.map((row) => [String(row.id), row]));
  const missingTemplates = mappedLedgerIds.filter((ledgerId) => !templateByLedger.has(ledgerId));
  if (missingTemplates.length) {
    throw new Error(`以下管理费目标缺少可复用的月度模板：${missingTemplates.slice(0, 20).join("、")}`);
  }

  const scheduleRows = draft.generated.flatMap((draftRow) => {
    const target = sourceRowTargets.get(draftRow.sourceRow)!;
    const template = templateByLedger.get(target.ledgerId)!;
    const months = Object.entries(draftRow.monthlyValues).sort(([left], [right]) => left.localeCompare(right));
    return months.map(([month, rawAmount], index) => ({
      sourceRow: draftRow.sourceRow,
      ledgerId: target.ledgerId,
      kind: target.kind,
      category: draftRow.category,
      sequence: draftRow.sequence,
      countryCode: draftRow.countryCode || String(template.countryCode ?? ""),
      deviceCode: draftRow.deviceCode || String(template.deviceCode ?? ""),
      modelCode: draftRow.modelCode || String(template.modelCode ?? ""),
      quantity: Number(draftRow.quantity || template.quantity || 0),
      month,
      monthIndex: index + 1,
      amount: roundMoney(Number(rawAmount)),
      template,
    }));
  });

  // Keep every item's 60-month total exact after database two-decimal rounding.
  for (const draftRow of draft.generated) {
    const target = sourceRowTargets.get(draftRow.sourceRow)!;
    const rows = scheduleRows.filter((row) => row.ledgerId === target.ledgerId && row.sourceRow === draftRow.sourceRow);
    const expected = roundMoney(Number(draftRow.targetTotal));
    const current = roundMoney(rows.reduce((total, row) => total + row.amount, 0));
    const difference = roundMoney(expected - current);
    if (difference) {
      const adjusted = rows.reduce((largest, row) => Math.abs(row.amount) > Math.abs(largest.amount) ? row : largest, rows[0]);
      adjusted.amount = roundMoney(adjusted.amount + difference);
    }
  }

  // Keep the historical country-month snapshot total exact to the approved source after row rounding.
  const cutoff = `${cutoffMonth}-01`;
  const historicalGroups = new Map<string, typeof scheduleRows>();
  for (const row of scheduleRows) {
    if (`${row.month}-01` > cutoff) continue;
    const key = `${row.countryCode}|${row.month}`;
    historicalGroups.set(key, [...(historicalGroups.get(key) ?? []), row]);
  }
  for (const [key, rows] of historicalGroups) {
    const [countryCode, month] = key.split("|");
    const expected = roundMoney(draft.generated
      .filter((row) => row.countryCode === countryCode)
      .reduce((total, row) => total + Number(row.monthlyValues[month] ?? 0), 0));
    const current = roundMoney(rows.reduce((total, row) => total + row.amount, 0));
    const difference = roundMoney(expected - current);
    if (difference) {
      const adjusted = rows.reduce((largest, row) => Math.abs(row.amount) > Math.abs(largest.amount) ? row : largest, rows[0]);
      adjusted.amount = roundMoney(adjusted.amount + difference);
    }
  }

  await feeExecute("DELETE FROM monthlyinternalservicefees");
  await feeExecute("DELETE FROM merge_power_internalservicejcmonths");

  const monthlyFields = [
    "id", "ledgerId", "writeOffMonth", "monthIndex", "countryCode", "batchName", "requestNo", "poNo",
    "deviceCode", "modelCode", "nameEn", "supplierId", "undertakingUnitId", "customerId", "quantity",
    "currency", "internalServiceFeeAmount", "reportingCurrency", "exchangeRate",
    "internalServiceFeeReportingAmount", "sourceType", "adjustmentNo", "archived",
  ];
  const monthlyValues = scheduleRows.map((row) => {
    const template = row.template;
    const exchangeRate = Number(template.exchangeRate ?? 1) || 1;
    const originalAmount = roundMoney(row.amount * exchangeRate);
    const historical = `${row.month}-01` <= cutoff;
    const sourceType = row.category === "JC"
      ? historical ? "jc_history" : "jc"
      : row.category === "备件"
        ? historical ? "spare_history" : "spare"
        : historical ? "history_registered" : "auto";
    return [
      `ISF-D${createHash("sha1").update(`${row.ledgerId}|${row.month}`).digest("hex").slice(0, 24)}`,
      row.ledgerId,
      `${row.month}-01`,
      row.monthIndex,
      row.countryCode,
      row.sequence,
      String(template.requestNo ?? ""),
      String(template.poNo ?? ""),
      row.deviceCode,
      row.modelCode,
      row.sequence,
      String(template.supplierId ?? ""),
      String(template.undertakingUnitId ?? ""),
      String(template.customerId ?? ""),
      row.quantity,
      String(template.currency ?? "USD"),
      originalAmount,
      "USD",
      exchangeRate,
      row.amount,
      sourceType,
      String(template.adjustmentNo ?? ""),
      0,
    ];
  });
  for (let offset = 0; offset < monthlyValues.length; offset += 5000) {
    await feeBulkMutation(`
      INSERT INTO monthlyinternalservicefees (${monthlyFields.join(",")})
      VALUES ?
    `, monthlyValues.slice(offset, offset + 5000));
  }

  const ledgerUpdates: Row[] = [];
  const componentUpdates: Row[] = [];
  for (const draftRow of draft.generated) {
    const target = sourceRowTargets.get(draftRow.sourceRow)!;
    const rows = scheduleRows.filter((row) => row.sourceRow === draftRow.sourceRow);
    const template = templateByLedger.get(target.ledgerId)!;
    const exchangeRate = Number(template.exchangeRate ?? 1) || 1;
    const historyReporting = roundMoney(rows.filter((row) => `${row.month}-01` <= cutoff).reduce((total, row) => total + row.amount, 0));
    const futureReporting = roundMoney(rows.filter((row) => `${row.month}-01` > cutoff).reduce((total, row) => total + row.amount, 0));
    const historyOriginal = roundMoney(historyReporting * exchangeRate);
    const totalOriginal = roundMoney(Number(draftRow.targetTotal) * exchangeRate);
    const update = {
      ledgerId: target.ledgerId,
      startMonth: `${rows[0].month}-01`,
      internalServiceFeeTotal: totalOriginal,
      internalServiceFeeReportingTotal: roundMoney(Number(draftRow.targetTotal)),
      archivedAmount: historyOriginal,
      remainingAmount: roundMoney(totalOriginal - historyOriginal),
      futureReporting,
      exchangeRate,
    };
    if (target.kind === "ledger") ledgerUpdates.push(update);
    else componentUpdates.push(update);
    if (target.kind === "jc_component") {
      const component = componentById.get(target.ledgerId);
      const ruleTotal = Number(component?.ruleTotal ?? 0);
      const ruleTotalReporting = Number(component?.ruleTotalReporting ?? 0);
      componentUpdates[componentUpdates.length - 1] = {
        ...update,
        approvedTotal: totalOriginal,
        approvedTotalReporting: roundMoney(Number(draftRow.targetTotal)),
        fixedAdjustment: roundMoney(totalOriginal - ruleTotal),
        fixedAdjustmentReporting: roundMoney(Number(draftRow.targetTotal) - ruleTotalReporting),
      };
    }
  }
  for (const update of ledgerUpdates) {
    await feeExecute(`
      UPDATE internalserviceledgers
         SET startMonth=:startMonth,internalServiceFeeTotal=:internalServiceFeeTotal,
             internalServiceFeeReportingTotal=:internalServiceFeeReportingTotal,
             archivedAmount=:archivedAmount,remainingAmount=:remainingAmount,
             unallocatedAmount=0
       WHERE ledgerId=:ledgerId
    `, update);
  }
  for (const update of componentUpdates) {
    await feeExecute(`
      UPDATE merge_power_internalservicejccomponents
         SET approvedTotal=:approvedTotal,approvedTotalReporting=:approvedTotalReporting,
             fixedAdjustment=:fixedAdjustment,fixedAdjustmentReporting=:fixedAdjustmentReporting
       WHERE id=:ledgerId
    `, update);
  }

  const jcSchedule = scheduleRows
    .filter((row) => row.kind === "jc_component")
    .map((row) => {
      const exchangeRate = Number(row.template.exchangeRate ?? 1) || 1;
      const historical = `${row.month}-01` <= cutoff;
      return [
        row.ledgerId,
        `${row.month}-01`,
        roundMoney(row.amount * exchangeRate),
        row.amount,
        historical ? "history" : "auto",
        0,
        0,
        null,
      ];
    });
  for (let offset = 0; offset < jcSchedule.length; offset += 1000) {
    await feeBulkMutation(`
      INSERT INTO merge_power_internalservicejcmonths
        (componentId,month,amount,reportingAmount,source,registered,archived,snapshotNo)
      VALUES ?
    `, jcSchedule.slice(offset, offset + 1000));
  }

  return {
    mappedRows: sourceRowTargets.size,
    monthlyRows: scheduleRows.length,
    historyRows: scheduleRows.filter((row) => `${row.month}-01` <= cutoff).length,
    futureRows: scheduleRows.filter((row) => `${row.month}-01` > cutoff).length,
    ledgers: ledgerUpdates.length,
    jcComponents: componentUpdates.length,
    jcMonths: jcSchedule.length,
  };
}

async function verifyApprovedDraftState(draft: ManagementFeeDraft, archiveThrough: string) {
  const [counts] = await feeQuery<Row>(`
    SELECT
      (SELECT COUNT(*) FROM internalserviceledgers) AS initializedLedgers,
      (SELECT COUNT(*) FROM internalserviceledgers WHERE ledgerType='spare') AS spareLedgers,
      (SELECT COUNT(*) FROM internalserviceledgers WHERE internalServiceFeeReportingTotal IS NULL) AS missingReportingTotals,
      (SELECT COUNT(*) FROM monthlyinternalservicefees) AS monthlyRows,
      (SELECT COUNT(*) FROM monthlyinternalservicefees WHERE archived=1) AS archivedRows,
      (SELECT COUNT(*) FROM monthlyinternalservicefees WHERE sourceType IN ('spare','spare_history')) AS spareRows,
      (SELECT COUNT(*) FROM internalservicefeesnapshots) AS snapshots,
      (SELECT COUNT(*) FROM monthlyinternalservicefees WHERE internalServiceFeeReportingAmount IS NULL) AS missingReportingRows,
      (SELECT COUNT(*) FROM merge_power_internalservicejccomponents) AS jcComponents,
      (SELECT COUNT(*) FROM merge_power_internalservicejccomponents WHERE confirmedAt IS NULL) AS pendingJcComponents,
      (SELECT COUNT(*) FROM merge_power_internalservicejccomponents WHERE approvedTotal IS NULL) AS missingJcApprovals
  `);
  const normalizedCounts = Object.fromEntries(Object.entries(counts ?? {}).map(([key, value]) => [key, Number(value ?? 0)]));
  const snapshots = await feeQuery<Row>(`
    SELECT snapshotNo,DATE_FORMAT(archiveMonth,'%Y-%m-01') AS month,countryCode,
           itemCount,totalReportingAmount
      FROM internalservicefeesnapshots
     WHERE archiveMonth BETWEEN '2024-01-01' AND :archiveEnd
     ORDER BY archiveMonth,countryCode
  `, { archiveEnd: `${archiveThrough}-01` });
  const snapshotByKey = new Map(snapshots.map((row) => [`${row.countryCode}|${row.month}`, row]));
  const draftHistoryTargets = new Map<string, { amount: number; itemCount: number }>();
  for (const draftRow of draft.generated) {
    for (const [month, amount] of Object.entries(draftRow.monthlyValues)) {
      if (`${month}-01` > `${archiveThrough}-01`) continue;
      const key = `${draftRow.countryCode}|${month}-01`;
      const current = draftHistoryTargets.get(key) ?? { amount: 0, itemCount: 0 };
      current.amount += Number(amount);
      current.itemCount += 1;
      draftHistoryTargets.set(key, current);
    }
  }
  const historyValidation = [...draftHistoryTargets.entries()].map(([key, target]) => {
    const row = snapshotByKey.get(key);
    const systemAmount = Number(row?.totalReportingAmount ?? 0);
    return {
      key,
      targetAmount: roundMoney(target.amount),
      targetItemCount: target.itemCount,
      systemAmount: roundMoney(systemAmount),
      systemItemCount: Number(row?.itemCount ?? 0),
      difference: roundMoney(systemAmount - target.amount),
    };
  });
  const failedHistoryChecks = historyValidation.filter((row) =>
    Math.abs(row.difference) > 0.01 || row.systemItemCount !== row.targetItemCount,
  );
  const maxAbsHistoryDifference = historyValidation.reduce((max, row) => Math.max(max, Math.abs(row.difference)), 0);
  const missingCountryMonths = historyValidation.filter((row) => !snapshotByKey.has(row.key)).map((row) => row.key);
  const inconsistentSnapshots = await feeQuery<Row>(`
    SELECT s.snapshotNo,s.itemCount,COUNT(i.id) AS actualItems
      FROM internalservicefeesnapshots s
      LEFT JOIN internalservicefeesnapshotitems i ON i.snapshotNo=s.snapshotNo
     WHERE s.archiveMonth BETWEEN '2024-01-01' AND :archiveEnd
     GROUP BY s.snapshotNo,s.itemCount
    HAVING s.itemCount<>COUNT(i.id)
  `, { archiveEnd: `${archiveThrough}-01` });
  const expectedMonthlyRows = draft.generated.reduce((total, row) => total + Object.keys(row.monthlyValues).length, 0);
  const expectedHistoryRows = [...draftHistoryTargets.values()].reduce((total, row) => total + row.itemCount, 0);
  const expectedSnapshots = new Set(
    Array.from({ length: 34 }, (_, index) => addMonths("2024-01-01", index))
      .filter((month) => month <= `${archiveThrough}-01`)
      .flatMap((month) => ["BR", "CL", "MX"].map((countryCode) => `${countryCode}|${month}`)),
  ).size;
  const passed = !failedHistoryChecks.length
    && !missingCountryMonths.length
    && !inconsistentSnapshots.length
    && normalizedCounts.monthlyRows === expectedMonthlyRows
    && normalizedCounts.archivedRows === expectedHistoryRows
    && normalizedCounts.snapshots === expectedSnapshots;
  return {
    passed,
    counts: normalizedCounts,
    expected: {
      monthlyRows: expectedMonthlyRows,
      historyRows: expectedHistoryRows,
      snapshots: expectedSnapshots,
      sourceRows: draft.generated.length,
      pendingRows: draft.pending.length,
    },
    historyValidation: {
      checked: historyValidation.length,
      failed: failedHistoryChecks,
      maxAbsHistoryDifference,
      missingCountryMonths,
      inconsistentSnapshots,
    },
  };
}

async function archiveManagementFeesThrough(cutoffMonth: string) {
  const months = Array.from({ length: 34 }, (_, index) => addMonths("2024-01-01", index))
    .filter((month) => month <= `${cutoffMonth}-01`);
  const countries = ["BR", "CL", "MX"];
  let snapshotCount = 0;
  let itemCount = 0;
  const monthTotals: Array<{ snapshotNo: string; countryCode: string; month: string; itemCount: number; totalReportingAmount: number }> = [];
  for (const archiveMonth of months) {
    for (const countryCode of countries) {
      const rows = await feeQuery<Row>(`
        SELECT * FROM monthlyinternalservicefees
        WHERE writeOffMonth=:archiveMonth AND countryCode=:countryCode AND archived=0
        ORDER BY id
      `, { archiveMonth, countryCode });
      const snapshotNo = `GLF${countryCode}-${archiveMonth.slice(0, 7).replace("-", "")}`;
      const totalAmount = roundMoney(rows.reduce((total, row) => total + Number(row.internalServiceFeeAmount ?? 0), 0));
      const totalReportingAmount = roundMoney(rows.reduce((total, row) => total + Number(row.internalServiceFeeReportingAmount ?? 0), 0));
      await feeExecute(`
        INSERT INTO internalservicefeesnapshots
          (snapshotNo,archiveMonth,countryCode,itemCount,totalAmount,reportingCurrency,totalReportingAmount,confirmedAt)
        VALUES
          (:snapshotNo,:archiveMonth,:countryCode,:itemCount,:totalAmount,'USD',:totalReportingAmount,CURRENT_TIMESTAMP)
      `, { snapshotNo, archiveMonth, countryCode, itemCount: rows.length, totalAmount, totalReportingAmount });
      if (rows.length) {
        const fields = [
          "id", "snapshotNo", "monthlyFeeId", "ledgerId", "writeOffMonth", "countryCode", "batchName",
          "requestNo", "poNo", "deviceCode", "supplierId", "undertakingUnitId", "customerId", "currency",
          "internalServiceFeeAmount", "reportingCurrency", "exchangeRate",
          "internalServiceFeeReportingAmount", "sourceType", "adjustmentNo",
        ];
        const params: Row = {};
        const values = rows.map((row, index) => `(${fields.map((field) => {
          const parameter = `r${index}_${field}`;
          params[parameter] = field === "id"
            ? `${snapshotNo}-${String(index + 1).padStart(5, "0")}`
            : field === "snapshotNo"
              ? snapshotNo
              : field === "monthlyFeeId"
                ? row.id
                : row[field];
          return `:${parameter}`;
        }).join(",")})`).join(",");
        await feeQuery(`
          INSERT INTO internalservicefeesnapshotitems (${fields.join(",")})
          VALUES ${values}
        `, params);
      }
      await feeExecute(`
        UPDATE monthlyinternalservicefees
        SET archived=1,archivedAt=CURRENT_TIMESTAMP,archiveSnapshotNo=:snapshotNo
        WHERE writeOffMonth=:archiveMonth AND countryCode=:countryCode AND archived=0
      `, { snapshotNo, archiveMonth, countryCode });
      await feeExecute(`
        UPDATE merge_power_internalservicejcmonths m
        JOIN merge_power_internalservicejccomponents c ON c.id=m.componentId
        SET m.archived=1,m.snapshotNo=:snapshotNo
        WHERE m.month=:archiveMonth AND m.archived=0 AND c.countryCode=:countryCode
      `, { snapshotNo, archiveMonth, countryCode });
      snapshotCount += 1;
      itemCount += rows.length;
      monthTotals.push({ snapshotNo, countryCode, month: archiveMonth, itemCount: rows.length, totalReportingAmount });
      if (snapshotCount % 12 === 0) console.log(`[rebuild] snapshots ${snapshotCount}/102`);
    }
  }
  return { snapshotCount, itemCount, monthTotals };
}

function approvalMap(items: AdjustmentItem[], pricing: WorkbookPricing, rates: Map<string, { reportingCurrency: string; exchangeRate: number }>) {
  const byLedger = new Map<string, Record<string, number>>();
  const unmatched: Array<{
    itemId: string;
    adjustmentNo: string;
    batchName: string;
    deviceCode: string;
    modelCode: string;
    reason: string;
    candidateShapeKeys: string[];
  }> = [];
  let workbookMatches = 0;
  for (const item of items) {
    const rate = rates.get(item.ledgerId);
    if (!rate) continue;
    const key = exactKey(item.batchName, item.deviceCode, item.modelCode);
    const fallbackKey = exactKey(item.batchName, item.deviceCode, "");
    const originalCandidates = [Number(item.originalPrice) / rate.exchangeRate, Number(item.originalPrice) / 7.2];
    const adjustedCandidates = [Number(item.adjustedPrice) / rate.exchangeRate, Number(item.adjustedPrice) / 7.2];
    const shapePrice = (original: number, adjusted: number) => approvalShapeKey(item.batchName, item.deviceCode, item.quantity, original, adjusted);
    const candidateShapeKeys = originalCandidates.flatMap((original) => adjustedCandidates.map((adjusted) => shapePrice(original, adjusted)));
    const exactApproved = pricing.duplicateApprovalKeys.has(key) ? undefined : pricing.approvedReporting.get(key);
    const fallbackApproved = pricing.duplicateApprovalKeys.has(fallbackKey) ? undefined : pricing.approvedReporting.get(fallbackKey);
    let shapeApproved: number | undefined;
    for (const original of originalCandidates) {
      for (const adjusted of adjustedCandidates) {
        const shapeKey = shapePrice(original, adjusted);
        if (pricing.duplicateApprovalShapeKeys.has(shapeKey)) continue;
        const candidate = pricing.approvedReportingByShape.get(shapeKey);
        if (candidate != null) shapeApproved = candidate;
      }
    }
    if (shapeApproved == null) {
      const approximate = pricing.approvalShapes.filter((shape) =>
        shape.batchName === String(item.batchName).trim()
        && shape.deviceCode === String(item.deviceCode).trim()
        && shape.quantity === Number(item.quantity)
        && originalCandidates.some((price) => Math.abs(price - shape.originalPrice) <= 0.02)
        && adjustedCandidates.some((price) => Math.abs(price - shape.adjustedPrice) <= 0.02),
      );
      const values = Array.from(new Set(approximate.map((shape) => shape.approvedReporting)));
      if (values.length === 1) shapeApproved = values[0];
    }
    const batchDeviceApproved = pricing.duplicateApprovalBatchDeviceKeys.has(batchDeviceKey(item.batchName, item.deviceCode))
      ? undefined
      : pricing.approvedReportingByBatchDevice.get(batchDeviceKey(item.batchName, item.deviceCode));
    const approved = exactApproved ?? shapeApproved ?? batchDeviceApproved ?? fallbackApproved;
    if (approved == null) {
      unmatched.push({
        itemId: item.id,
        adjustmentNo: item.adjustmentNo,
        batchName: item.batchName,
        deviceCode: item.deviceCode,
        modelCode: item.modelCode,
        reason: "missing",
        candidateShapeKeys,
      });
      continue;
    }
    workbookMatches += 1;
    const current = byLedger.get(item.ledgerId) ?? {};
    current[item.id] = approved;
    byLedger.set(item.ledgerId, current);
  }
  return { byLedger, workbookMatches, unmatched };
}

async function main() {
  const apply = process.argv.includes("--apply");
  const replaceArchives = process.argv.includes("--replace-archives");
  const discardAfterVerify = process.argv.includes("--discard-after-verify");
  const auOnly = process.argv.includes("--au-only");
  const workbookPath = argValue("excel") || defaultWorkbook;
  const workbookSheet = argValue("sheet") || defaultSheet;
  const draftPath = argValue("draft") || "outputs/management-fee-initialization-draft-20261208/data.json";
  const archiveThrough = argValue("archive-through") || "2026-10";
  const initializeBeforeMonth = argValue("initialize-before") || "2026-11";
  if (!/^\d{4}-\d{2}$/.test(initializeBeforeMonth)) {
    throw new Error("--initialize-before 必须是 YYYY-MM 格式");
  }
  const initializeBefore = `${initializeBeforeMonth}-01`;
  const reuseBackup = argValue("reuse-backup");
  if (auOnly) throw new Error("当前审批草稿覆盖全量数据，不能与 --au-only 同时执行");
  if (discardAfterVerify && !apply) throw new Error("--discard-after-verify 必须与 --apply 一起使用");
  if (discardAfterVerify && !replaceArchives) throw new Error("全量验证必须同时使用 --replace-archives");
  const draft = await readManagementFeeDraft(draftPath);
  const draftRowsBySource = new Map(draft.generated.map((row) => [row.sourceRow, row]));
  const allLedgers = await billingLedgers(initializeBefore);
  const allItems = await adjustmentItems(initializeBefore);
  const safety = await preflight(apply && !replaceArchives);
  const pricing = await readWorkbookPricing(
    workbookPath,
    allLedgers,
    initializeBefore,
    auOnly,
    workbookSheet,
    new Set(draft.generated.map((row) => row.sourceRow)),
  );
  pricing.spares = pricing.spares.filter((row) => draftRowsBySource.get(row.rowNumber)?.category === "备件");
  // Draft rows without a system billing ledger still need an initialization
  // ledger. This includes future-start rows whose first non-zero month is after
  // the 2026-10 history cutoff and which therefore have no historical source
  // cells in attachmentOnlyRows.
  const matchedContractSourceRows = new Set(pricing.ledgerAttachmentRows.values());
  pricing.attachmentOnlyRows = pricing.contractRows.filter((row) =>
    draftRowsBySource.get(row.rowNumber)?.category === "实例"
    && !matchedContractSourceRows.has(row.rowNumber),
  );
  const selectedLedgerIds = new Set(pricing.ledgerAttachmentRows.keys());
  const ledgers = auOnly
    ? allLedgers.filter((ledger) => selectedLedgerIds.has(ledger.ledgerId))
    : allLedgers;
  const items = auOnly
    ? allItems.filter((item) => selectedLedgerIds.has(item.ledgerId))
    : allItems;
  if (auOnly && !ledgers.length) throw new Error("AU 列有数据的工作簿行没有匹配到系统实例");
  const auSelectedRows = new Set([
    ...pricing.contractRows.map((row) => row.rowNumber),
    ...pricing.jcRows.map((row) => row.rowNumber),
    ...pricing.spares.map((row) => row.rowNumber),
  ]);
  if (auOnly && selectedLedgerIds.size !== pricing.contractRows.length) {
    throw new Error(`AU 过滤后工作簿实例行 ${pricing.contractRows.length} 条，系统台账 ${selectedLedgerIds.size} 条，无法一一匹配`);
  }
  const rates = await resolveRates(ledgers, pricing);
  const priceTargets = contractPriceTargets(ledgers, pricing, rates);
  const approvals = approvalMap(items, pricing, rates);
  const affectedLedgerIds = new Set(items.map((item) => item.ledgerId));
  const ledgerById = new Map(ledgers.map((ledger) => [ledger.ledgerId, ledger]));

  const summary = {
    initializedLedgers: ledgers.length,
    workbookPath,
    workbookSheet,
    draftPath,
    draftRows: draft.generated.length,
    draftPendingRows: draft.pending.length,
    draftCategoryCounts: draft.generated.reduce<Record<string, number>>((result, row) => {
      result[row.category] = (result[row.category] ?? 0) + 1;
      return result;
    }, {}),
    auOnly,
    auSelectedAttachmentRows: auSelectedRows.size,
    auSelectedBatches: auOnly ? [...pricing.selectedAuBatches].sort() : [],
    auSelectedLedgerIds: auOnly ? [...selectedLedgerIds].sort() : [],
    affectedLedgers: affectedLedgerIds.size,
    confirmedAdjustmentItems: items.length,
    workbookContracts: priceTargets.targets.size,
    draftAttachmentOnlyInstances: pricing.attachmentOnlyRows.length,
    priceAdjustments: 0,
    contractsMissingWorkbookPrice: priceTargets.missing,
    workbookSpares: pricing.spares.length,
    initializeBefore,
    skippedAttachmentRowsByInitializeBefore: pricing.skippedByInitializationCutoff,
    archiveThrough,
    replaceArchives,
    workbookRateMatches: rates.size,
    workbookJcApprovalMatches: approvals.workbookMatches,
    unmatchedJcApprovalItems: approvals.unmatched,
    duplicateRateKeys: [...pricing.duplicateRateKeys],
    duplicateApprovalKeys: [...pricing.duplicateApprovalKeys],
    safety,
  };
  console.log(JSON.stringify({
    mode: discardAfterVerify ? "VERIFY_ROLLBACK" : apply ? "APPLY" : "PLAN",
    ...summary,
  }, null, 2));
  if (!apply) return;

  const backup = discardAfterVerify
    ? { suffix: "discard-after-verify", names: [] as string[] }
    : reuseBackup
      ? { suffix: reuseBackup, names: [] as string[] }
      : await createBackup();
  console.log(reuseBackup ? `BACKUP reused: ${reuseBackup}` : `BACKUP ${backup.names.join(", ")}`);
  let historyAdjustmentResult: Awaited<ReturnType<typeof applyApprovedDraftSchedules>> | null = null;
  let archiveResult: Awaited<ReturnType<typeof archiveManagementFeesThrough>> | null = null;
  let transactionVerification: Awaited<ReturnType<typeof verifyApprovedDraftState>> | null = null;

  try {
    await withInternalFeeTransaction(async () => {
    console.log("[rebuild] transaction started");
    if (replaceArchives) {
      await feeExecute("DELETE FROM internalservicefeesnapshotitems");
      await feeExecute("DELETE FROM internalservicefeesnapshots");
      await feeExecute("DELETE FROM monthlyinternalservicefees");
      await feeExecute("DELETE FROM internalservicefeeadjustments");
      await feeExecute("DELETE FROM internalserviceledgers");
      await feeExecute("DELETE FROM merge_power_internalservicejcmonths");
      await feeExecute("DELETE FROM merge_power_internalservicejcaudit");
      await feeExecute("DELETE FROM merge_power_internalservicejccomponents");
      console.log("[rebuild] old snapshots and auxiliary ledgers cleared");
    }
    console.log("[rebuild] initializing base ledger schedules in batches");
    const baseInitialization = await initializeBaseLedgersBatch(ledgers, rates);
    console.log(`[rebuild] base ledgers complete: ${baseInitialization.ledgerCount}/${ledgers.length}, monthly rows ${baseInitialization.monthlyRowCount}`);

    console.log("[rebuild] initializing JC components in batches");
    const jcInitialization = await initializeJcBatch(ledgerById, items, approvals.byLedger, rates, systemActor);
    console.log(`[rebuild] JC complete: components ${jcInitialization.componentCount}, months ${jcInitialization.monthCount}`);
    console.log("[rebuild] rebuilding spares");
    await rebuildSpareLedgers(pricing.spares);
    console.log(`[rebuild] spares complete: ${pricing.spares.length}`);
    console.log("[rebuild] rebuilding attachment-only historical instances");
    const attachmentOnlyLedgers = await rebuildAttachmentOnlyLedgers(pricing.attachmentOnlyRows, "instance");
    const unusedJcRows = await unusedJcAttachmentRows(pricing);
    const attachmentOnlyJcLedgers = await rebuildAttachmentOnlyLedgers(unusedJcRows, "jc");
    for (const [ledgerId, rowNumber] of attachmentOnlyJcLedgers) attachmentOnlyLedgers.set(ledgerId, rowNumber);
    console.log(`[rebuild] attachment-only rows complete: instances ${pricing.attachmentOnlyRows.length}, JC ${unusedJcRows.length}`);
    console.log("[rebuild] applying approved draft schedules");
    historyAdjustmentResult = await applyApprovedDraftSchedules(pricing, archiveThrough, attachmentOnlyLedgers, draft);
    console.log("[rebuild] approved draft schedules complete");
    console.log("[rebuild] archiving country-month snapshots");
      archiveResult = await archiveManagementFeesThrough(archiveThrough);
      console.log(`[rebuild] snapshots complete: ${archiveResult.snapshotCount}`);
      transactionVerification = await verifyApprovedDraftState(draft, archiveThrough);
      if (!transactionVerification.passed) {
        throw new Error(`事务内校验失败：${JSON.stringify(transactionVerification)}`);
      }
      console.log(`[rebuild] transaction verification passed: ${JSON.stringify(transactionVerification.counts)}`);
      if (discardAfterVerify) throw new Error("__DRAFT_VERIFICATION_ROLLBACK__");
    });
  } catch (error) {
    if (discardAfterVerify && error instanceof Error && error.message === "__DRAFT_VERIFICATION_ROLLBACK__") {
      console.log(JSON.stringify({
        mode: "VERIFY_ROLLBACK",
        committed: false,
        verification: transactionVerification,
        archiveResult,
        historyAdjustmentResult,
      }, null, 2));
      return;
    }
    throw error;
  }

  const verification = transactionVerification ?? await verifyApprovedDraftState(draft, archiveThrough);
  console.log(JSON.stringify({
    mode: "APPLY",
    committed: true,
    verification,
    historyAdjustmentResult,
    archiveResult,
    backup: backup.names,
  }, null, 2));
  if (!verification.passed) throw new Error("管理费历史国家月账单校验未通过");
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.stack ?? error.message : "管理费重建失败");
    process.exitCode = 1;
  })
  .finally(closeDb);
