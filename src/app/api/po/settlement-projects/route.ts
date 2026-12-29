import { NextRequest, NextResponse } from "next/server";
import { listSettlementProjectFilterOptions, listSettlementProjects } from "@/lib/settlement-project-service";
import { mineOwnerOpenIdForRequest } from "@/lib/business-owner-request";

export async function GET(request: NextRequest) {
  try {
    const params = request.nextUrl.searchParams;
    const mineOwnerOpenId = await mineOwnerOpenIdForRequest(request, params);
    if (params.has("field")) {
      return NextResponse.json(await listSettlementProjectFilterOptions(params, { currentOwnerOpenId: mineOwnerOpenId }));
    }
    return NextResponse.json(await listSettlementProjects(params, { currentOwnerOpenId: mineOwnerOpenId }));
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : "项目结算加载失败" }, { status: 500 });
  }
}
