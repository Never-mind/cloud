import { NextRequest, NextResponse } from "next/server";
import { deleteCrmOpportunity, getCrmOpportunity, saveCrmOpportunity } from "@/lib/crm-opportunity-service";
import { prospectErrorResponse, requireProspectAccess } from "@/lib/prospect-access";

type Context = { params: Promise<{ id: string }> };

export async function GET(request: NextRequest, { params }: Context) {
  try {
    await requireProspectAccess(request, "view", undefined, "crm-opportunities");
    return NextResponse.json(await getCrmOpportunity((await params).id));
  } catch (error) {
    return prospectErrorResponse(error);
  }
}

export async function PUT(request: NextRequest, { params }: Context) {
  try {
    const { actor } = await requireProspectAccess(request, "update", undefined, "crm-opportunities");
    return NextResponse.json(await saveCrmOpportunity((await params).id, await request.json(), actor));
  } catch (error) {
    return prospectErrorResponse(error);
  }
}

export async function DELETE(request: NextRequest, { params }: Context) {
  try {
    const { actor } = await requireProspectAccess(request, "delete", undefined, "crm-opportunities");
    return NextResponse.json(await deleteCrmOpportunity((await params).id, actor));
  } catch (error) {
    return prospectErrorResponse(error);
  }
}
