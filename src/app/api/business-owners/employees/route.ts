import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedUserEmail } from "@/lib/auth";
import { searchBusinessOwnerOptions } from "@/lib/business-owner-service";

export async function GET(request: NextRequest) {
  try {
    if (!getAuthenticatedUserEmail(request)) return NextResponse.json({ error: "请先登录" }, { status: 401 });
    const params = request.nextUrl.searchParams;
    const options = await searchBusinessOwnerOptions(params.get("keyword") ?? "", Number(params.get("limit") ?? 20));
    return NextResponse.json({ options });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : "飞书人员搜索失败" }, { status: 400 });
  }
}
