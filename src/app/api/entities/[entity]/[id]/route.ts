import { NextRequest, NextResponse } from "next/server";
import { deleteBillingLedger, updateBillingLedger } from "@/lib/billing-service";
import { deleteEntityRow, getEntityRow, updateEntityRow } from "@/lib/crud";
import { execute, type Row } from "@/lib/db";
import { getEntityConfig } from "@/lib/modules";
import { recalculateQuotationSummary } from "@/lib/quotation-workflow";
import { deletePurchaseOrder, deleteRequestItem, deleteRequestOrder } from "@/lib/order-delete-service";
import { deleteCustomerPoDraft, deleteQuotationDraft } from "@/lib/po-document-delete-service";
import { deleteBillingStatementDraft } from "@/lib/billing-statement-service";
import { deletePrepaymentDraft } from "@/lib/prepayment-service";
import { deleteServiceFeeStatementDraft } from "@/lib/service-fee-service";
import { getOperationActor, operationFields } from "@/lib/operation-actor";
import { assertPurchaseItemPowerPricingStorage, persistPurchaseItemPowerPricing, persistPurchaseOrderUsdRate } from "@/lib/purchase-power-pricing-service";
import { getOperationRequestId, recordOperationLog } from "@/lib/operation-log";
import { getPermissionDomainKey } from "@/lib/permission-definitions";
import { describeExchangeRateWriteError, prepareExchangeRateWrite } from "@/lib/exchange-rate-service";
import { resolveCustomerOpportunityLink } from "@/lib/customer-opportunity-link";
import {
  assertInstanceContractKeyMutable,
  assertInstanceContractManagementFeeRecalcAllowed,
  assertPurchaseOrderItemManagementFeeRecalcAllowed,
  assertPurchaseOrderManagementFeeRecalcAllowed,
  syncManagementFeesForInstanceContracts,
  syncManagementFeesForPurchaseOrder,
  syncManagementFeesForPurchaseOrderItems,
} from "@/lib/management-fee-sync-service";

const PURCHASE_ORDER_COST_FIELDS = ["currency"] as const;
const PURCHASE_ORDER_ITEM_COST_FIELDS = ["currency", "taxExcludedUnitPrice", "taxSurcharge", "unitPrice"] as const;
const INSTANCE_CONTRACT_PRICE_FIELDS = ["currency", "first24MonthPriceUSD", "next36MonthPriceUSD"] as const;

function fieldsChanged(before: Row | null, after: Row, fields: readonly string[]) {
  if (!before) return true;
  return fields.some((field) => {
    const left = before[field];
    const right = after[field];
    const leftNumber = Number(left);
    const rightNumber = Number(right);
    if (
      left !== null && left !== undefined && left !== ""
      && right !== null && right !== undefined && right !== ""
      && Number.isFinite(leftNumber) && Number.isFinite(rightNumber)
    ) {
      return Math.abs(leftNumber - rightNumber) > 1e-8;
    }
    return String(left ?? "").trim().toUpperCase() !== String(right ?? "").trim().toUpperCase();
  });
}

function sameInstanceContractKey(
  left: { contractNo: string; countryCode: string; deviceCode: string },
  right: { contractNo: string; countryCode: string; deviceCode: string },
) {
  return left.contractNo === right.contractNo
    && left.countryCode === right.countryCode
    && left.deviceCode === right.deviceCode;
}

export async function GET(_request: NextRequest, context: { params: Promise<{ entity: string; id: string }> }) {
  const { entity, id } = await context.params;
  const config = getEntityConfig(entity);

  if (!config) {
    return NextResponse.json({ error: "Unknown entity" }, { status: 404 });
  }

  try {
    const row = await getEntityRow(config, id);
    if (!row) {
      return NextResponse.json({ error: "Not found" }, { status: 404 });
    }

    return NextResponse.json(row);
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "详情加载失败" },
      { status: 500 },
    );
  }
}

export async function PUT(request: NextRequest, context: { params: Promise<{ entity: string; id: string }> }) {
  const { entity, id } = await context.params;
  const config = getEntityConfig(entity);

  if (!config) {
    return NextResponse.json({ error: "Unknown entity" }, { status: 404 });
  }

  if (["billing-statements", "service-fee-snapshots", "service-fee-snapshot-items", "prepayment-contracts"].includes(entity)) {
    return NextResponse.json({ error: "该单据不能通过通用编辑接口修改" }, { status: 400 });
  }

  const body = await request.json();
  const requestId = getOperationRequestId(request);
  const actor = await getOperationActor(request);
  if (entity === "purchase-order-items") {
    try {
      await assertPurchaseItemPowerPricingStorage(body);
    } catch (error) {
      return NextResponse.json({ error: error instanceof Error ? error.message : "采购明细测算字段校验失败" }, { status: 400 });
    }
  }
  if (entity === "customer-pos") {
    try {
      const current = await getEntityRow(config, id);
      if (!current) return NextResponse.json({ error: "客户PO不存在" }, { status: 404 });
      if (String(current.status ?? "") === "confirmed") {
        return NextResponse.json({ error: "已确认的客户PO不能修改" }, { status: 400 });
      }
      if (String(body.status ?? current.status ?? "draft") === "confirmed") {
        return NextResponse.json({ error: "客户PO请通过确认操作确认，不能直接修改状态" }, { status: 400 });
      }
      const resolved = await resolveCustomerOpportunityLink({
        customerId: body.customerId ?? current.customerId,
        opportunityId: body.opportunityId ?? current.opportunityId,
        prospectId: body.prospectId ?? current.prospectId,
        requireWhenMultiple: true,
      });
      body.customerId = resolved.customerId ?? body.customerId ?? current.customerId ?? null;
      body.prospectId = resolved.prospectId ?? body.prospectId ?? current.prospectId ?? null;
      body.opportunityId = resolved.opportunityId;
    } catch (error) {
      return NextResponse.json({ error: error instanceof Error ? error.message : "客户PO校验失败" }, { status: 400 });
    }
  }
  if (entity === "billing-ledgers") {
    try {
      const row = await updateBillingLedger(id, body);
      await recordOperationLog({ actor, domainKey: getPermissionDomainKey(entity), moduleKey: entity, action: "update", entityType: config.key, entityId: id, requestId, detail: { result: "success" } });
      return NextResponse.json(row);
    } catch (error) {
      return NextResponse.json(
        { error: error instanceof Error ? error.message : "月账单合同更新失败" },
        { status: 400 },
      );
    }
  }

  try {
    const before = ["purchase-orders", "purchase-order-items", "instance-contracts", "quotation-items"].includes(entity)
      ? await getEntityRow(config, id)
      : null;
    const contractKey = (source: Row | null | undefined) => ({
      contractNo: String(source?.contractNo ?? ""),
      countryCode: String(source?.countryCode ?? ""),
      deviceCode: String(source?.deviceCode ?? ""),
    });
    const previewAfter = { ...(before ?? {}), ...body } as Row;
    const purchaseOrderItemCostChanged = entity === "purchase-order-items"
      && fieldsChanged(before, previewAfter, PURCHASE_ORDER_ITEM_COST_FIELDS);
    const purchaseOrderCostChanged = entity === "purchase-orders"
      && fieldsChanged(before, previewAfter, PURCHASE_ORDER_COST_FIELDS);
    const instanceContractPriceChanged = entity === "instance-contracts"
      && fieldsChanged(before, previewAfter, INSTANCE_CONTRACT_PRICE_FIELDS);
    if (purchaseOrderItemCostChanged) {
      await assertPurchaseOrderItemManagementFeeRecalcAllowed(id);
    } else if (purchaseOrderCostChanged) {
      await assertPurchaseOrderManagementFeeRecalcAllowed(id);
    } else if (instanceContractPriceChanged && before) {
      const previousKey = contractKey(before);
      const nextKey = contractKey({ ...before, ...body });
      await assertInstanceContractKeyMutable(previousKey, nextKey);
      await assertInstanceContractManagementFeeRecalcAllowed(previousKey);
    } else if (entity === "instance-contracts" && before) {
      await assertInstanceContractKeyMutable(contractKey(before), contractKey({ ...before, ...body }));
    }
    const auditedBody = entity === "exchange-rates"
      ? { ...prepareExchangeRateWrite(body), ...operationFields(actor, "update") }
      : ["requests", "purchase-orders", "customer-pos", "quotations", "history-quotations"].includes(entity)
        ? { ...body, ...operationFields(actor, "update") }
        : body;
    const row = await updateEntityRow(config, id, auditedBody);
    if (entity === "purchase-orders") await persistPurchaseOrderUsdRate(id, auditedBody);
    if (entity === "purchase-order-items") await persistPurchaseItemPowerPricing(id, auditedBody);
    if (entity === "purchase-orders" && before && body.poNo && String(before.poNo ?? "") !== String(body.poNo)) {
      await execute("UPDATE purchaseorderitems SET poNo = :poNo WHERE purchaseOrderId = :purchaseOrderId", {
        poNo: body.poNo,
        purchaseOrderId: id,
      });
      await execute("UPDATE shipments SET poNo = :poNo WHERE poNo = :oldPoNo", {
        poNo: body.poNo,
        oldPoNo: before.poNo,
      });
    }
    if (purchaseOrderItemCostChanged) {
      await syncManagementFeesForPurchaseOrderItems([id]);
    } else if (purchaseOrderCostChanged) {
      await syncManagementFeesForPurchaseOrder(id);
    } else if (
      entity === "instance-contracts"
      && before
      && (instanceContractPriceChanged || !sameInstanceContractKey(contractKey(before), contractKey(row ?? previewAfter)))
    ) {
      await syncManagementFeesForInstanceContracts([
        contractKey(before),
        contractKey(row ?? { ...before, ...auditedBody }),
      ]);
    }
    if (entity === "quotation-items") {
      const previousQuotationId = String(before?.quotationId ?? "").trim();
      const nextQuotationId = String(row?.quotationId ?? auditedBody.quotationId ?? "").trim();
      if (previousQuotationId && previousQuotationId !== nextQuotationId) {
        await recalculateQuotationSummary(previousQuotationId, actor);
      }
      if (nextQuotationId) {
        await recalculateQuotationSummary(nextQuotationId, actor);
      }
    }
    if (entity === "quotations") {
      await recalculateQuotationSummary(id, actor);
    }
    await recordOperationLog({ actor, domainKey: getPermissionDomainKey(entity), moduleKey: entity, action: "update", entityType: config.key, entityId: id, requestId, detail: { result: "success" } });
    return NextResponse.json(row);
  } catch (error) {
    return NextResponse.json(
      { error: entity === "exchange-rates" ? describeExchangeRateWriteError(error) : error instanceof Error ? error.message : "保存失败" },
      { status: 400 },
    );
  }
}

export async function DELETE(_request: NextRequest, context: { params: Promise<{ entity: string; id: string }> }) {
  const { entity, id } = await context.params;
  const config = getEntityConfig(entity);

  if (!config) {
    return NextResponse.json({ error: "Unknown entity" }, { status: 404 });
  }

  const requestId = getOperationRequestId(_request);
  const actor = await getOperationActor(_request);
  const logDelete = () => recordOperationLog({ actor, domainKey: getPermissionDomainKey(entity), moduleKey: entity, action: "delete", entityType: config.key, entityId: id, requestId, detail: { result: "success" } });

  if (entity === "billing-ledgers") {
    await deleteBillingLedger(id);
    await logDelete();
    return NextResponse.json({ ok: true });
  }

  let before: Row | null = null;
  try {
    before = entity === "quotation-items" ? await getEntityRow(config, id) : null;
    if (entity === "billing-statements") {
      await deleteBillingStatementDraft(id);
      await logDelete();
      return NextResponse.json({ ok: true });
    }
    if (entity === "service-fee-snapshots") {
      await deleteServiceFeeStatementDraft(id);
      await logDelete();
      return NextResponse.json({ ok: true });
    }
    if (entity === "service-fee-snapshot-items") {
      return NextResponse.json({ error: "服务费对账单明细只能随未确认主单删除" }, { status: 400 });
    }
    if (entity === "prepayment-contracts") {
      await deletePrepaymentDraft(id);
      await logDelete();
      return NextResponse.json({ ok: true });
    }
    if (entity === "requests") {
      await deleteRequestOrder(id);
      await logDelete();
      return NextResponse.json({ ok: true });
    }
    // 需求明细单独删除：已生成采购订单的明细会被服务层挡住。
    if (entity === "request-items") {
      const result = await deleteRequestItem(id);
      await logDelete();
      return NextResponse.json({ ok: true, requestNo: result.requestNo });
    }
    if (entity === "purchase-orders") {
      await deletePurchaseOrder(id);
      await logDelete();
      return NextResponse.json({ ok: true });
    }
    if (entity === "customer-pos") {
      await deleteCustomerPoDraft(id);
      await logDelete();
      return NextResponse.json({ ok: true });
    }
    if (entity === "quotations") {
      await deleteQuotationDraft(id);
      await logDelete();
      return NextResponse.json({ ok: true });
    }
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "删除失败" },
      { status: 400 },
    );
  }

  await deleteEntityRow(config, id);
  if (entity === "quotation-items") {
    const quotationId = String(before?.quotationId ?? "").trim();
    if (quotationId) {
      await recalculateQuotationSummary(quotationId, actor);
    }
  }
  await logDelete();
  return NextResponse.json({ ok: true });
}
