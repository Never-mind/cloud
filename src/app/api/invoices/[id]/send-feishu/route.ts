import { NextRequest, NextResponse } from "next/server";
import { getAuthenticatedUserEmail } from "@/lib/auth";
import { queryRows, type Row } from "@/lib/db";
import { getInvoice, readInvoiceFile } from "@/lib/invoice-service";
import { sendFeishuFileToUser } from "@/lib/feishu-message-service";
import { recordOperationLog } from "@/lib/operation-log";
import { hasPermission } from "@/lib/permission-definitions";
import { getPermissionStateForEmail } from "@/lib/permission-service";

/** 从发票台账把已开票文件发送到当前账号绑定的飞书私聊。 */
export async function POST(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  try {
    const email = getAuthenticatedUserEmail(request);
    if (!email) return NextResponse.json({ error: "未登录" }, { status: 401 });
    const permission = await getPermissionStateForEmail(email);
    if (!hasPermission(permission, "invoices", "view")) {
      return NextResponse.json({ error: "当前账号没有发票查看权限" }, { status: 403 });
    }
    const users = await queryRows<Row>(
      `SELECT userId,displayName,email,feishuOpenId
         FROM merge_common_users
        WHERE LOWER(email)=LOWER(:email) AND status='active'
        LIMIT 1`,
      { email },
    );
    const currentUser = users[0];
    if (!currentUser) return NextResponse.json({ error: "当前登录账号不存在或未启用" }, { status: 403 });
    const recipient = currentUser;
    const openId = String(currentUser.feishuOpenId ?? "").trim();
    if (!openId) {
      return NextResponse.json({ error: `${String(currentUser.displayName || currentUser.email || "当前账号")} 尚未绑定飞书账号` }, { status: 400 });
    }

    const { id } = await context.params;
    const invoiceId = decodeURIComponent(id);
    const invoice = await getInvoice(invoiceId);
    if (!invoice) return NextResponse.json({ error: "发票记录不存在" }, { status: 404 });
    if (String(invoice.status) !== "issued") {
      return NextResponse.json({ error: "只有已开票记录可以发送，草稿或已作废发票不能发送" }, { status: 400 });
    }
    const file = await readInvoiceFile(invoiceId);
    if (!file) return NextResponse.json({ error: "发票文件不存在，无法发送" }, { status: 404 });
    const sent = await sendFeishuFileToUser(openId, {
      bytes: file.bytes,
      fileName: file.fileName,
      fileType: file.contentType,
    });
    if (!sent.ok) return NextResponse.json({ error: sent.error }, { status: 502 });

    await recordOperationLog({
      actor: {
        userId: String(currentUser.userId),
        displayName: String(currentUser.displayName || ""),
        email: String(currentUser.email || email),
      },
      domainKey: "po",
      moduleKey: "invoices",
      action: "send_feishu",
      entityType: "invoice",
      entityId: invoiceId,
      detail: {
        result: "success",
        invoiceNo: String(invoice.invoiceNo ?? ""),
        fileName: file.fileName,
        recipientUserId: String(recipient.userId),
        recipientName: String(recipient.displayName ?? ""),
        messageId: sent.messageId,
      },
    });
    return NextResponse.json({
      ok: true,
      messageId: sent.messageId,
      recipientName: String(recipient.displayName || recipient.email || ""),
      fileName: file.fileName,
    });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "发送到飞书失败" },
      { status: 400 },
    );
  }
}
