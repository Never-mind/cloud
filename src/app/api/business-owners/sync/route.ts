import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedUserEmail } from "@/lib/auth";
import { syncFeishuEmployeeDirectory } from "@/lib/business-owner-service";
import { getPermissionStateForEmail } from "@/lib/permission-service";
import { getOperationActor } from "@/lib/operation-actor";

export async function POST(request: NextRequest) {
  try {
    const email = getAuthenticatedUserEmail(request);
    if (!email) return NextResponse.json({ error: "请先登录" }, { status: 401 });
    const state = await getPermissionStateForEmail(email);
    if (state.role !== "admin") return NextResponse.json({ error: "仅管理员可以同步飞书员工目录" }, { status: 403 });
    const result = await syncFeishuEmployeeDirectory(await getOperationActor(request));
    return NextResponse.json({ ok: true, ...result });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : "飞书员工目录同步失败" }, { status: 400 });
  }
}
