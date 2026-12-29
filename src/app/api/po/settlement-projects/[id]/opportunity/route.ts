import { NextRequest, NextResponse } from "next/server";
import { getOperationActor } from "@/lib/operation-actor";
import { updateSettlementProjectOpportunity } from "@/lib/settlement-project-service";
import { getOperationRequestId, recordOperationLog } from "@/lib/operation-log";

export async function PUT(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  try {
    const body = await request.json().catch(() => ({}));
    const projectId = decodeURIComponent((await context.params).id);
    const opportunityId = String(body.opportunityId ?? "").trim();
    const actor = await getOperationActor(request);
    const result = await updateSettlementProjectOpportunity(projectId, opportunityId, actor);
    await recordOperationLog({
      actor,
      domainKey: "po",
      moduleKey: "settlement-projects",
      action: "opportunity_change",
      entityType: "settlement-projects",
      entityId: projectId,
      requestId: getOperationRequestId(request),
      detail: { result: "success", opportunityId: opportunityId || null },
    });
    return NextResponse.json(result);
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : "项目关联商机更新失败" }, { status: 400 });
  }
}
