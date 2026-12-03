import { randomUUID } from "node:crypto";
import { executeInTransaction, queryRowsInTransaction, withTransaction, type Row } from "./db";
import type { OperationActor } from "./operation-actor";
import { CRM_BUSINESS_LINE } from "./prospect";
import { ProspectError } from "./prospect-service";

/**
 * 正式客户是独立主档，而 CRM 销售机会必须通过一条来源档案关联。
 * 对直接从客户管理创建或导入的客户，首次新增线索/商机时补建一条已转化的来源档案。
 */
export async function ensureCustomerCrmSource(reference: string, actor: OperationActor) {
  const key = String(reference ?? "").trim();
  if (!key) throw new ProspectError("缺少客户编号", 400);

  return withTransaction(async connection => {
    const [customer] = await queryRowsInTransaction(
      connection,
      `SELECT customerId,customerCode,name,nameEn,shortName,country,city,address,taxNumber,status
         FROM merge_common_customers
        WHERE customerId=:key OR customerCode=:key
        LIMIT 1 FOR UPDATE`,
      { key },
    );
    if (!customer) throw new ProspectError("客户不存在", 404);
    if (customer.status && customer.status !== "active") throw new ProspectError("停用客户不能新增CRM销售机会", 409);

    const customerId = String(customer.customerId);
    const [existing] = await queryRowsInTransaction(
      connection,
      `SELECT id,name,ownerName,status,customerId
         FROM merge_common_prospects
        WHERE customerId=:customerId AND businessLine=:businessLine
        ORDER BY internalId ASC
        LIMIT 1`,
      { customerId, businessLine: CRM_BUSINESS_LINE },
    );
    if (existing) return { prospect: existing, created: false };

    const [contact] = await queryRowsInTransaction(
      connection,
      `SELECT name,phone,email
         FROM merge_common_customer_contacts
        WHERE customerId=:customerId
        ORDER BY isPrimary DESC,internalId ASC
        LIMIT 1`,
      { customerId },
    );
    const id = randomUUID();
    const name = String(customer.name || customer.customerCode || customerId);
    const values: Row = {
      id,
      name,
      nameEn: customer.nameEn ?? null,
      shortName: customer.shortName ?? null,
      country: customer.country ?? null,
      city: customer.city ?? null,
      address: customer.address ?? null,
      taxNumber: customer.taxNumber ?? null,
      contactName: contact?.name ?? null,
      contactPhone: contact?.phone ?? null,
      contactEmail: contact?.email ?? null,
      source: "客户管理补建CRM来源",
      businessLine: CRM_BUSINESS_LINE,
      salesStage: "opportunity",
      status: "converted",
      remark: "正式客户新增CRM销售机会时自动建立关联来源档案",
      customerId,
      convertedByName: actor.displayName,
      createdByUserId: actor.userId,
      createdByName: actor.displayName,
      updatedByUserId: actor.userId,
      updatedByName: actor.displayName,
    };
    const keys = Object.keys(values);
    await executeInTransaction(
      connection,
      `INSERT INTO merge_common_prospects (${keys.map(key => `\`${key}\``).join(",")},convertedAt)
       VALUES (${keys.map(key => `:${key}`).join(",")},CURRENT_TIMESTAMP)`,
      values,
    );
    await executeInTransaction(
      connection,
      `INSERT INTO merge_common_operation_logs
         (logId,userId,userName,domainKey,moduleKey,action,entityType,entityId,requestId,detailJson)
       VALUES (:logId,:userId,:userName,'common','prospects','create','prospects',:entityId,:requestId,:detailJson)`,
      {
        logId: randomUUID(),
        userId: actor.userId,
        userName: actor.displayName,
        entityId: id,
        requestId: randomUUID(),
        detailJson: JSON.stringify({ customerId, reason: "正式客户补建CRM来源档案" }),
      },
    );
    return {
      prospect: { id, name, ownerName: null, status: "converted", customerId },
      created: true,
    };
  });
}
