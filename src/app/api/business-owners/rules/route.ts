import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedUserEmail } from "@/lib/auth";
import { getPermissionStateForEmail } from "@/lib/permission-service";
import { hasPermission } from "@/lib/permission-definitions";
import { getOperationActor } from "@/lib/operation-actor";
import {
  deleteBusinessOwnerRule,
  listBusinessOwnerRules,
  saveBusinessOwnerRule,
} from "@/lib/business-owner-service";
import type { BusinessOwnerModule, BusinessOwnerScopeType } from "@/lib/business-owner-config";

const MODULE_PERMISSIONS: Record<BusinessOwnerModule, string> = {
  cloud: "huawei-cloud-mappings",
  power: "service-fee-snapshots",
  project: "settlement-projects",
};

async function canManage(request: NextRequest, moduleKey: BusinessOwnerModule) {
  const email = getAuthenticatedUserEmail(request);
  if (!email) return false;
  const state = await getPermissionStateForEmail(email);
  return hasPermission(state, MODULE_PERMISSIONS[moduleKey], "update");
}

export async function GET(request: NextRequest) {
  try {
    if (!getAuthenticatedUserEmail(request)) return NextResponse.json({ error: "请先登录" }, { status: 401 });
    const moduleKey = request.nextUrl.searchParams.get("moduleKey") as BusinessOwnerModule | null;
    if (moduleKey && !MODULE_PERMISSIONS[moduleKey]) return NextResponse.json({ error: "业务模块不正确" }, { status: 400 });
    return NextResponse.json({ rules: await listBusinessOwnerRules(moduleKey ?? undefined) });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : "负责人规则加载失败" }, { status: 400 });
  }
}

export async function POST(request: NextRequest) {
  try {
    const body = (await request.json()) as Record<string, unknown>;
    const moduleKey = String(body.moduleKey ?? "") as BusinessOwnerModule;
    if (!MODULE_PERMISSIONS[moduleKey]) return NextResponse.json({ error: "业务模块不正确" }, { status: 400 });
    if (!await canManage(request, moduleKey)) return NextResponse.json({ error: "当前账号没有维护负责人默认规则的权限" }, { status: 403 });
    const rule = await saveBusinessOwnerRule({
      moduleKey,
      scopeType: String(body.scopeType ?? "") as BusinessOwnerScopeType,
      scopeId: String(body.scopeId ?? ""),
      ownerOpenId: String(body.ownerOpenId ?? ""),
    }, await getOperationActor(request));
    return NextResponse.json({ ok: true, rule });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : "负责人规则保存失败" }, { status: 400 });
  }
}

export async function DELETE(request: NextRequest) {
  try {
    const body = (await request.json()) as Record<string, unknown>;
    const moduleKey = String(body.moduleKey ?? "") as BusinessOwnerModule;
    if (!MODULE_PERMISSIONS[moduleKey]) return NextResponse.json({ error: "业务模块不正确" }, { status: 400 });
    if (!await canManage(request, moduleKey)) return NextResponse.json({ error: "当前账号没有维护负责人默认规则的权限" }, { status: 403 });
    await deleteBusinessOwnerRule(String(body.id ?? ""));
    return NextResponse.json({ ok: true });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : "负责人规则删除失败" }, { status: 400 });
  }
}
