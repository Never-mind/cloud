import { NextRequest, NextResponse } from "next/server";
import { exportSettlementProjects } from "@/lib/settlement-project-service";
import { mineOwnerOpenIdForRequest } from "@/lib/business-owner-request";

export async function GET(request: NextRequest) {
  try {
    const params = request.nextUrl.searchParams;
    const mineOwnerOpenId = await mineOwnerOpenIdForRequest(request, params);
    const buffer = await exportSettlementProjects(params, { currentOwnerOpenId: mineOwnerOpenId });
    return new NextResponse(buffer as unknown as BodyInit, {
      headers: {
        "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "Content-Disposition": "attachment; filename=settlement-projects.xlsx",
      },
    });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : "项目结算导出失败" }, { status: 400 });
  }
}
