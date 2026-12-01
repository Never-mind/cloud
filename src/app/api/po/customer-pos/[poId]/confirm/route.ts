import { NextRequest, NextResponse } from "next/server";
import { getOperationActor } from "@/lib/operation-actor";
import { confirmCustomerPo } from "@/lib/customer-po-confirm-service";

export async function POST(request: NextRequest, context: { params: Promise<{ poId: string }> }) {
  const { poId } = await context.params;
  const id = decodeURIComponent(poId);
  const actor = await getOperationActor(request);
  if (!actor) return NextResponse.json({ error: "登录状态已失效，请重新登录" }, { status: 401 });
  try {
    return NextResponse.json(await confirmCustomerPo(id, actor));
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : "客户PO确认失败" }, { status: 400 });
  }
}
