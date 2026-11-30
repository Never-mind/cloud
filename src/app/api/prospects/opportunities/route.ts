import { NextRequest, NextResponse } from "next/server";
import { listCrmOpportunities, saveCrmOpportunity } from "@/lib/crm-opportunity-service";
import { prospectErrorResponse, requireProspectAccess } from "@/lib/prospect-access";

export async function GET(request: NextRequest) {
  try {
    await requireProspectAccess(request, "view", undefined, "crm-opportunities");
    return NextResponse.json(await listCrmOpportunities(request.nextUrl.searchParams));
  } catch (error) {
    return prospectErrorResponse(error);
  }
}

export async function POST(request: NextRequest) {
  try {
    const { actor } = await requireProspectAccess(request, "create", undefined, "crm-opportunities");
    return NextResponse.json(await saveCrmOpportunity(null, await request.json(), actor), { status: 201 });
  } catch (error) {
    return prospectErrorResponse(error);
  }
}
