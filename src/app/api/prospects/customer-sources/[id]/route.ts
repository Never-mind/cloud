import { NextRequest, NextResponse } from "next/server";
import { ensureCustomerCrmSource } from "@/lib/customer-crm-source-service";
import { prospectErrorResponse, requireProspectAccess } from "@/lib/prospect-access";

type Context = { params: Promise<{ id: string }> };

export async function POST(request: NextRequest, { params }: Context) {
  try {
    const { actor } = await requireProspectAccess(request, "create");
    const customerId = decodeURIComponent((await params).id);
    return NextResponse.json(await ensureCustomerCrmSource(customerId, actor));
  } catch (error) {
    return prospectErrorResponse(error);
  }
}
