import { NextRequest, NextResponse } from "next/server";
import { exportServiceFeeStatements } from "@/lib/service-fee-service";
import { mineOwnerOpenIdForRequest } from "@/lib/business-owner-request";

export async function GET(request: NextRequest) {
  try {
    const params = request.nextUrl.searchParams;
    const mineOwnerOpenId = await mineOwnerOpenIdForRequest(request, params);
    const buffer = await exportServiceFeeStatements(params, { currentOwnerOpenId: mineOwnerOpenId });
    return new NextResponse(buffer as unknown as BodyInit, {
      headers: {
        "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "Content-Disposition": 'attachment; filename="service-fee-statements.xlsx"',
      },
    });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "服务费对账单导出失败" },
      { status: 400 },
    );
  }
}
