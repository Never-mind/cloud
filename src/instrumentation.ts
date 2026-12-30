export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs" && process.env.NEXT_PHASE !== "phase-production-build") {
    const { startInvoiceApprovalAutoSync } = await import("./lib/invoice-approval-auto-sync");
    startInvoiceApprovalAutoSync();
    const { startCostPaymentAutoSync } = await import("./lib/cost-payment-auto-sync");
    startCostPaymentAutoSync();
    const { startFrappeDemandAutoSync } = await import("./lib/frappe-demand-auto-sync");
    startFrappeDemandAutoSync();
    const { startFeishuBotWorker } = await import("./lib/feishu-bot-auto-sync");
    startFeishuBotWorker();
    const { startFeishuBotLongConnection } = await import("./lib/feishu-bot-long-connection");
    startFeishuBotLongConnection();
    const { startFeishuDirectoryAutoSync } = await import("./lib/feishu-directory-auto-sync");
    startFeishuDirectoryAutoSync();
  }
}
