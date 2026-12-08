import { NextRequest, NextResponse } from "next/server";
import { archiveInternalServiceFees, getInternalServiceArchivePreview } from "@/lib/internal-service-fee-service";

export async function GET(request: NextRequest) {
  try {
    return NextResponse.json(await getInternalServiceArchivePreview({
      countryCode: request.nextUrl.searchParams.get("countryCode") ?? "",
      archiveMonth: request.nextUrl.searchParams.get("archiveMonth") ?? "",
    }));
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : "管理费对账预检失败" }, { status: 400 });
  }
}

export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    return NextResponse.json(await archiveInternalServiceFees({
      countryCode: String(body.countryCode ?? ""),
      archiveMonth: String(body.archiveMonth ?? ""),
      exchangeRates: Array.isArray(body.exchangeRates) ? body.exchangeRates : [],
    }));
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : "管理费生成对账单失败" }, { status: 400 });
  }
}
