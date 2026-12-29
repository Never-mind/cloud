import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedUserEmail } from "@/lib/auth";
import { getPermissionStateForEmail } from "@/lib/permission-service";
import { hasPermission } from "@/lib/permission-definitions";
import { getOperationActor } from "@/lib/operation-actor";
import {
  listBusinessOwnerAssignments,
  listBusinessOwnerHistory,
  replaceEntityBusinessOwners,
} from "@/lib/business-owner-service";
import type { BusinessOwnerEntityType, BusinessOwnerModule } from "@/lib/business-owner-config";

const ENTITY_PERMISSIONS: Record<BusinessOwnerEntityType, { module: BusinessOwnerModule; permission: string }> = {
  cloud_row: { module: "cloud", permission: "huawei-cloud" },
  cloud_mapping: { module: "cloud", permission: "huawei-cloud-mappings" },
  power_snapshot: { module: "power", permission: "service-fee-snapshots" },
  power_contract: { module: "power", permission: "instance-contracts" },
  settlement_project: { module: "project", permission: "settlement-projects" },
};

export async function GET(request: NextRequest) {
  try {
    if (!getAuthenticatedUserEmail(request)) return NextResponse.json({ error: "请先登录" }, { status: 401 });
    const params = request.nextUrl.searchParams;
    const entityType = params.get("entityType") as BusinessOwnerEntityType;
    const entityId = String(params.get("entityId") ?? "").trim();
    if (!ENTITY_PERMISSIONS[entityType] || !entityId) return NextResponse.json({ error: "缺少负责人查询参数" }, { status: 400 });
    const owners = (await listBusinessOwnerAssignments(entityType, [entityId])).get(entityId) ?? [];
    const history = await listBusinessOwnerHistory(entityType, entityId);
    return NextResponse.json({ owners, history });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : "负责人加载失败" }, { status: 400 });
  }
}

export async function PUT(request: NextRequest) {
  try {
    const email = getAuthenticatedUserEmail(request);
    if (!email) return NextResponse.json({ error: "请先登录" }, { status: 401 });
    const body = (await request.json()) as Record<string, unknown>;
    const entityType = String(body.entityType ?? "") as BusinessOwnerEntityType;
    const entityId = String(body.entityId ?? "").trim();
    const permission = ENTITY_PERMISSIONS[entityType];
    if (!permission || !entityId) return NextResponse.json({ error: "业务单据类型或编号不正确" }, { status: 400 });
    if ((body.moduleKey && body.moduleKey !== permission.module)) return NextResponse.json({ error: "负责人所属业务与单据不一致" }, { status: 400 });
    const permissionState = await getPermissionStateForEmail(email);
    if (!hasPermission(permissionState, permission.permission, "update")) {
      return NextResponse.json({ error: "当前账号没有修改该业务单据的权限" }, { status: 403 });
    }
    const owners = Array.isArray(body.owners)
      ? body.owners.map((owner) => ({ openId: String((owner as Record<string, unknown>)?.openId ?? "") }))
      : [];
    const result = await replaceEntityBusinessOwners({
      moduleKey: permission.module,
      entityType,
      entityId,
      owners,
      reason: String(body.reason ?? ""),
    }, await getOperationActor(request));
    return NextResponse.json({ ok: true, owners: result });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : "负责人保存失败" }, { status: 400 });
  }
}
