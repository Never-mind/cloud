import { NextRequest, NextResponse } from "next/server";
import { addCrmOpportunityFollowup } from "@/lib/crm-opportunity-service";
import { prospectErrorResponse, requireProspectAccess } from "@/lib/prospect-access";

type Context = { params: Promise<{ id: string }> };

export async function POST(request: NextRequest, { params }: Context) {
  try {
    const { actor } = await requireProspectAccess(request, "update", undefined, "crm-opportunities");
    return NextResponse.json(await addCrmOpportunityFollowup((await params).id, await request.json(), actor), { status: 201 });
  } catch (error) {
    return prospectErrorResponse(error);
  }
}
