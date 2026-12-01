import { NextRequest, NextResponse } from "next/server";
import { queryRows, type Row } from "@/lib/db";

type Context = { params: Promise<{ id: string }> };

export async function GET(_request: NextRequest, { params }: Context) {
  try {
    const key = decodeURIComponent((await params).id);
    const [customer] = await queryRows<Row>(
      "SELECT customerId,customerCode FROM merge_common_customers WHERE customerId=:key OR customerCode=:key LIMIT 1",
      { key },
    );
    if (!customer) return NextResponse.json({ error: "客户不存在" }, { status: 404 });
    const customerId = String(customer.customerId);
    const rows = await queryRows<Row>(
      `SELECT p.id,p.projectNo,p.projectName,p.quotationNo,p.status,p.opportunityId,
              opportunity.name AS opportunityName,
              p.quotedSalesRevenueUsd,p.receivedRevenueUsd,
              DATE_FORMAT(p.createdAt,'%Y-%m-%d') AS createdAt
         FROM merge_po_settlement_projects p
         LEFT JOIN merge_common_crm_opportunities opportunity ON opportunity.id=p.opportunityId
        WHERE p.customerId=:customerId
        ORDER BY p.createdAt DESC,p.id DESC`,
      { customerId },
    );
    return NextResponse.json({ customerId, items: rows, count: rows.length });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : "合作历程加载失败" }, { status: 500 });
  }
}
