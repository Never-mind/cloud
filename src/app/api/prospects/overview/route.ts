import { NextRequest, NextResponse } from "next/server";
import { loadProcurementCrmOverview } from "@/lib/crm-overview-service";
import { prospectErrorResponse, requireProspectAccess } from "@/lib/prospect-access";

export async function GET(request: NextRequest) {
  try {
    await requireProspectAccess(request, "view", "view");
    return NextResponse.json(await loadProcurementCrmOverview(request.nextUrl.searchParams));
  } catch (error) {
    return prospectErrorResponse(error);
  }
}
