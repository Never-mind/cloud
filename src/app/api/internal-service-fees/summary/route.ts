import { NextRequest, NextResponse } from "next/server";
import { listInternalServiceFeeSummary } from "@/lib/internal-service-fee-service";

export async function GET(request: NextRequest) {
  try {
    return NextResponse.json(await listInternalServiceFeeSummary(request.nextUrl.searchParams));
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "管理费实例汇总加载失败" },
      { status: 500 },
    );
  }
}
