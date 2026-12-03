import { randomUUID } from "node:crypto";
import { executeInTransaction, queryRowsInTransaction, withTransaction, type Row } from "./db";
import type { OperationActor } from "./operation-actor";

export async function confirmCustomerPo(poId: string, actor: OperationActor) {
  return withTransaction(async connection => {
    const [po] = await queryRowsInTransaction(
      connection,
      "SELECT id,poNo,status,customerId,opportunityId FROM merge_po_customer_pos WHERE id=:id FOR UPDATE",
      { id: poId },
    );
    if (!po) throw new Error("客户PO不存在");
    if (String(po.status ?? "") === "confirmed") throw new Error("客户PO已经确认");
    if (!po.customerId) throw new Error("该客户PO属于潜在客户，请先在潜在客户详情执行“签约并转客户”，再确认客户PO");

    await executeInTransaction(
      connection,
      `UPDATE merge_po_customer_pos
          SET status='confirmed',confirmedByUserId=:userId,confirmedByName=:userName,
              confirmedAt=CURRENT_TIMESTAMP,updatedByUserId=:userId,updatedByName=:userName
        WHERE id=:id AND status<>'confirmed'`,
      { id: poId, userId: actor.userId, userName: actor.displayName },
    );

    const opportunityId = String(po.opportunityId ?? "").trim();
    if (opportunityId) {
      const [opportunity] = await queryRowsInTransaction(
        connection,
        "SELECT * FROM merge_common_crm_opportunities WHERE id=:id FOR UPDATE",
        { id: opportunityId },
      );
      if (!opportunity) throw new Error("关联的CRM销售机会不存在");
      if (opportunity.status === "lost") throw new Error("已终止的销售机会不能通过客户PO成交");
      if (opportunity.customerId && String(opportunity.customerId) !== String(po.customerId)) {
        throw new Error("客户PO的客户与销售机会所属客户不一致");
      }
      if (opportunity.status === "open") {
        const [prospect] = await queryRowsInTransaction(
          connection,
          "SELECT id,customerId FROM merge_common_prospects WHERE id=:id FOR UPDATE",
          { id: opportunity.prospectId },
        );
        if (!prospect) throw new Error("销售机会所属客户主档不存在");
        if (prospect.customerId && String(prospect.customerId) !== String(po.customerId)) {
          throw new Error("客户PO的客户与销售机会所属客户不一致");
        }
        const priorStage = String(opportunity.salesStage ?? "lead");
        const nextStage = "opportunity";
        await executeInTransaction(
          connection,
          `UPDATE merge_common_crm_opportunities
              SET customerId=:customerId,salesStage=:stage,status='won',wonAt=CURRENT_TIMESTAMP,
                  stageChangedAt=CURRENT_TIMESTAMP,version=version+1,
                  updatedByUserId=:userId,updatedByName=:userName
            WHERE id=:id`,
          { id: opportunityId, customerId: po.customerId, stage: nextStage, userId: actor.userId, userName: actor.displayName },
        );
        if (priorStage !== nextStage) {
          await executeInTransaction(
            connection,
            `INSERT INTO merge_common_crm_stage_events
               (id,prospectId,opportunityId,customerId,businessLine,fromStage,toStage,eventSource,relatedType,relatedId,relatedNo,changedByUserId,changedByName,reason)
             VALUES
               (:id,:prospectId,:opportunityId,:customerId,'procurement',:fromStage,:toStage,'purchase_order','customer_po',:relatedId,:relatedNo,:userId,:userName,:reason)`,
            {
              id: randomUUID(),
              prospectId: opportunity.prospectId,
              opportunityId,
              customerId: po.customerId,
              fromStage: priorStage,
              toStage: nextStage,
              relatedId: po.id,
              relatedNo: po.poNo,
              userId: actor.userId,
              userName: actor.displayName,
              reason: "客户PO确认，销售机会推进至商机",
            },
          );
        }
        await executeInTransaction(
          connection,
          `INSERT INTO merge_common_crm_stage_events
             (id,prospectId,opportunityId,customerId,businessLine,fromStage,toStage,eventSource,relatedType,relatedId,relatedNo,changedByUserId,changedByName,reason)
           VALUES
             (:id,:prospectId,:opportunityId,:customerId,'procurement','opportunity','won','purchase_order','customer_po',:relatedId,:relatedNo,:userId,:userName,:reason)`,
          {
            id: randomUUID(),
            prospectId: opportunity.prospectId,
            opportunityId,
            customerId: po.customerId,
            relatedId: po.id,
            relatedNo: po.poNo,
            userId: actor.userId,
            userName: actor.displayName,
            reason: "客户PO确认，销售机会成交",
          },
        );
        await executeInTransaction(
          connection,
          `UPDATE merge_common_prospects
              SET customerId=:customerId,status='converted',convertedAt=COALESCE(convertedAt,CURRENT_TIMESTAMP),
                  convertedByName=COALESCE(convertedByName,:userName),version=version+1,
                  updatedByUserId=:userId,updatedByName=:userName
            WHERE id=:prospectId`,
          { prospectId: opportunity.prospectId, customerId: po.customerId, userId: actor.userId, userName: actor.displayName },
        );
        await executeInTransaction(
          connection,
          "UPDATE merge_common_crm_opportunities SET customerId=:customerId WHERE prospectId=:prospectId",
          { prospectId: opportunity.prospectId, customerId: po.customerId },
        );
      }
    }

    await executeInTransaction(
      connection,
      `INSERT INTO merge_common_operation_logs
         (logId,userId,userName,domainKey,moduleKey,action,entityType,entityId,requestId,detailJson)
       VALUES
         (:logId,:userId,:userName,'po','customer-pos','confirm','customer-pos',:entityId,:requestId,:detailJson)`,
      {
        logId: randomUUID(),
        userId: actor.userId,
        userName: actor.displayName,
        entityId: poId,
        requestId: randomUUID(),
        detailJson: JSON.stringify({ poNo: po.poNo, opportunityId: opportunityId || null }),
      },
    );
    return { ok: true, poNo: String(po.poNo ?? ""), confirmedByName: actor.displayName };
  });
}
