import type { NextRequest } from "next/server";
import { resolveBusinessOwnerOpenIdForActor } from "./business-owner-service";
import { getOperationActor } from "./operation-actor";

/**
 * 只有显式带 mine=1 时才解析当前登录人的飞书 open_id。
 * 返回值 undefined 表示未启用我的筛选；空字符串表示启用了但账号未匹配到飞书成员。
 */
export async function mineOwnerOpenIdForRequest(request: NextRequest, params: URLSearchParams) {
  if (params.get("mine") !== "1") return undefined;
  return resolveBusinessOwnerOpenIdForActor(await getOperationActor(request));
}
