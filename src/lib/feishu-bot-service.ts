import { randomUUID } from "node:crypto";
import { execute, queryRows, type Row } from "./db";
import { feishuBotEnv, getFeishuBotConfig } from "./feishu-bot-config";
import {
  resolveFeishuBotLlmDecision,
  type FeishuBotLlmDecision,
} from "./feishu-bot-llm";
import {
  decryptFeishuBotPayload,
  parseJsonObject,
  verifyFeishuBotSignature,
  verifyFeishuBotTenant,
  verifyFeishuBotToken,
  type FeishuBotRequestHeaders,
} from "./feishu-bot-security";
import {
  downloadFeishuMessageResource,
  sendFeishuCardToUser,
  sendFeishuFileToUser,
  sendFeishuTextToUser,
} from "./feishu-message-service";
import { recognizeInvoiceFile, type InvoiceRecognition } from "./invoice-recognition-service";
import { hasPermission, type PermissionAction } from "./permission-definitions";
import { getPermissionStateForEmail } from "./permission-service";
import type { OperationActor } from "./operation-actor";
import { addSettlementInvoice, getSettlementProjectIssueContext } from "./settlement-project-service";
import { recordOperationLog } from "./operation-log";
import {
  matchBotProjects,
  parseProjectSelection,
  type BotProjectCandidateRow,
  type BotProjectMatch,
  type BotProjectResolution,
} from "./feishu-bot-project-match";
import {
  LOCAL_INVOICE_ACTION_TYPE,
  buildApprovalInvoiceStatusCard,
  buildApprovalInvoiceSubmittedCard,
  buildLocalInvoiceConfirmationCard,
  buildLocalInvoiceResultCard,
  executeApprovalInvoiceIssuePlan,
  executeLocalInvoiceIssuePlan,
  parseLocalInvoiceIssueIntent,
  previewLocalInvoiceIssue,
  readIssuedInvoiceForSending,
  type LocalInvoiceIntent,
  type LocalInvoiceIssuePlan,
} from "./feishu-bot-invoice-issue";
import { syncInvoiceApproval } from "./feishu-approval-service";
import {
  HUAWEI_CLOUD_BATCH_ACTION_TYPE,
  buildHuaweiCloudBatchConfirmationCard,
  buildHuaweiCloudBatchResultCard,
  executeHuaweiCloudBatchPlan,
  parseCloudRowLocalInvoiceIntent,
  parseHuaweiCloudBatchCommand,
  resendHuaweiCloudBatchInvoices,
  resolveHuaweiCloudBatchPlan,
  type CloudRowInvoiceIntent,
  type HuaweiCloudBatchExecutionResult,
  type HuaweiCloudBatchPlan,
  type ParsedHuaweiCloudBatch,
} from "./feishu-bot-huawei-cloud-workflow";
import {
  CLOUD_RECEIPT_ACTION_TYPE,
  buildCloudReceiptConfirmationCard,
  executeCloudReceiptPlan,
  formatCloudReceiptExecutionSummary,
  localDateInMexico,
  parseCloudReceiptIntent,
  resolveCloudReceiptPlan,
  type CloudReceiptIntent,
  type CloudReceiptPlan,
  type CloudReceiptSelection,
} from "./feishu-bot-cloud-receipt";
import {
  CRM_RECEIPT_ALLOCATION_ACTION_TYPE,
  buildCrmReceiptAllocationConfirmationCard,
  executeCrmReceiptAllocationPlan,
  formatCrmReceiptAllocationExecutionResult,
  formatCrmReceiptAllocationPreparationSummary,
  prepareCrmReceiptAllocationPlan,
  type CrmReceiptAllocationIntent,
  type CrmReceiptAllocationPlan,
} from "./feishu-bot-crm-receipt";
import { parseBotQueryIntent, type BotQueryIntent } from "./feishu-bot-query";
import {
  CLOUD_OWNER_BULK_ACTION_TYPE,
  buildCloudOwnerBulkConfirmationCard,
  executeCloudOwnerBulkPlan,
  formatCloudOwnerBulkExecutionResult,
  parseCloudOwnerBulkCommand,
  resolveCloudOwnerBulkPlan,
  type CloudOwnerBulkIntent,
  type CloudOwnerBulkPlan,
} from "./feishu-bot-business-owner";
import {
  BUSINESS_PLAN_ACTION_TYPE,
  buildBusinessPlanConfirmationCard,
  executeBusinessPlan,
  formatBusinessPlanExecutionResult,
  resolveBusinessPlan,
  type BusinessPlan,
  type BusinessPlanIntent,
} from "./feishu-bot-business-plan";
import {
  answerBotCloudPeriodQuery,
  answerBotCustomerQuery,
  answerBotInvoiceQuery,
  answerBotProjectQuery,
} from "./feishu-bot-query-service";
import {
  RECEIPT_IMAGE_CONTEXT_MODE,
  RECEIPT_REGISTRATION_ACTION_TYPE,
  buildReceiptIntentFromImageFacts,
  buildReceiptRegistrationConfirmationCard,
  executeReceiptRegistrationPlan,
  formatReceiptImageFacts,
  formatReceiptRegistrationResult,
  mergeReceiptImageFacts,
  parseReceiptRegistrationIntent,
  resolveReceiptRegistrationPlan,
  type ReceiptImageFacts,
  type ReceiptRegistrationIntent,
  type ReceiptRegistrationPlan,
} from "./feishu-bot-receipt-registration";
import { extractReceiptImageFacts } from "./feishu-bot-receipt-image";

type FeishuBotUser = OperationActor & { status: string };
type FeishuBotMessageEvent = {
  sender: {
    sender_id?: { open_id?: string };
    sender_type?: string;
  };
  message: {
    message_id?: string;
    chat_id?: string;
    chat_type?: string;
    message_type?: string;
    content?: string;
  };
};

type BotActionValue = {
  action?: string;
  token?: string;
  scope?: string;
  rowId?: string;
};

type ConversationMode = "awaiting_file" | "awaiting_project" | "select_project" | typeof RECEIPT_IMAGE_CONTEXT_MODE;

type BotConversation = {
  id: string;
  mode: ConversationMode;
  projectId: string;
  projectNo: string;
  pendingActionId: string;
  candidates: BotProjectMatch[];
  receiptImageFacts?: ReceiptImageFacts;
};

export type FeishuBotWebhookResult = {
  status: number;
  body: Record<string, unknown>;
  task?: () => Promise<void>;
};

function text(value: unknown) {
  return String(value ?? "").trim();
}

function numberText(value: unknown, fallback = "") {
  const raw = text(value);
  if (!raw) return fallback;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? String(parsed) : fallback;
}

function dateOnly(value: unknown) {
  const match = text(value).match(/^\d{4}-\d{2}-\d{2}/);
  return match?.[0] ?? "";
}

function addDays(value: string, days: number) {
  const date = new Date(`${value}T00:00:00`);
  if (Number.isNaN(date.getTime())) return "";
  date.setDate(date.getDate() + days);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function stripSecrets(value: unknown, depth = 0): unknown {
  if (depth > 8) return null;
  if (Array.isArray(value)) return value.map((item) => stripSecrets(item, depth + 1));
  if (!value || typeof value !== "object") return value;
  const output: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (["token", "encrypt", "app_secret", "authorization"].includes(key.toLowerCase())) {
      output[key] = "[redacted]";
    } else {
      output[key] = stripSecrets(item, depth + 1);
    }
  }
  return output;
}

function parseCommandContent(content: string) {
  const parsed = parseJsonObject(content);
  return text(parsed?.text);
}

export function parseFeishuBotCommand(
  content: string,
  options: { today?: string; imageFacts?: ReceiptImageFacts } = {},
) {
  const message = text(content);
  const cloudOwnerBulk = parseCloudOwnerBulkCommand(message);
  if (cloudOwnerBulk) {
    return { kind: "cloud_owner_bulk_action" as const, intent: cloudOwnerBulk, message };
  }
  const cloudBatch = parseHuaweiCloudBatchCommand(message);
  if (cloudBatch) {
    return { kind: "huawei_cloud_batch" as const, parsed: cloudBatch, message };
  }
  const cloudRowInvoiceIntent = parseCloudRowLocalInvoiceIntent(message);
  if (cloudRowInvoiceIntent) {
    return { kind: "huawei_cloud_row_invoice" as const, intent: cloudRowInvoiceIntent, message };
  }
  const localInvoiceIntent = parseLocalInvoiceIssueIntent(message);
  if (localInvoiceIntent) {
    return { kind: "local_invoice_action" as const, intent: localInvoiceIntent, message };
  }
  const queryIntent = parseBotQueryIntent(message);
  if (queryIntent) {
    return { kind: "bot_query" as const, intent: queryIntent, message };
  }
  const cloudReceiptIntent = parseCloudReceiptIntent(message);
  const prefersUnifiedReceipt = /回款编号|银行流水号|交易流水号|流水号|交易号|附言/u.test(message);
  if (cloudReceiptIntent && !prefersUnifiedReceipt) {
    return { kind: "cloud_receipt_action" as const, intent: cloudReceiptIntent, message };
  }
  const receiptRegistration = parseReceiptRegistrationIntent(message, options);
  if (receiptRegistration) {
    return {
      kind: "receipt_registration_action" as const,
      intent: receiptRegistration,
      message,
    };
  }
  const projectMatch = message.match(/\b(PJ-[A-Za-z0-9-]+)\b/i);
  if (projectMatch) return { kind: "select_project" as const, projectNo: projectMatch[1].toUpperCase(), message };
  if (/^测试|消息测试|收到吗/.test(message)) return { kind: "test" as const, message };
  if (/取消|退出录入/.test(message)) return { kind: "cancel_context" as const, message };
  if (/帮助|help|怎么用/i.test(message)) return { kind: "help" as const, message };
  if (
    /成本发票|录入发票|上传.{0,12}发票|发票.{0,16}(?:项目|录到|录入|放到|放至|归到|归入)|项目(?:名称)?(?:是|为)|(?:录到|录入到|放到|放至|上传到|归到|归属|属于|归入)|(?:这是|我上传的是).{0,40}发票/.test(
      message,
    )
  ) {
    return { kind: "project_query" as const, message };
  }
  return { kind: "unknown" as const, message };
}

export type FeishuBotCommand =
  | ReturnType<typeof parseFeishuBotCommand>
  | { kind: "unsupported_bi_receipt_sync"; message: string }
  | {
      kind: "cloud_owner_bulk_action";
      intent: CloudOwnerBulkIntent;
      message: string;
    }
  | {
      kind: "business_plan_action";
      intent: BusinessPlanIntent;
      message: string;
    }
  | {
      kind: "crm_receipt_allocation_action";
      intent: CrmReceiptAllocationIntent;
      message: string;
    }
  | {
      kind: "receipt_registration_action";
      intent: ReceiptRegistrationIntent;
      message: string;
    };

export function buildFeishuBotLlmCommand(
  decision: FeishuBotLlmDecision,
  originalMessage: string,
  options: { today?: string } = {},
): FeishuBotCommand | null {
  const message = text(originalMessage);
  const receiptDate = options.today || localDateInMexico();
  if (decision.action === "sync_crm_receipts_and_allocate") {
    return {
      kind: "crm_receipt_allocation_action",
      intent: {
        periods: decision.periods,
        customerQuery: decision.customerQuery,
        message,
      },
      message,
    };
  }
  if (decision.action === "unsupported_bi_receipt_sync") {
    return { kind: "unsupported_bi_receipt_sync", message };
  }
  if (decision.action === "assign_cloud_owners") {
    return {
      kind: "cloud_owner_bulk_action",
      intent: {
        defaultOwnerQuery: decision.ownerQuery,
        exceptions: decision.ownerExceptions.map((exception) => ({
          matchText: exception.matchQuery,
          ownerQuery: exception.ownerQuery,
        })),
        message,
      },
      message,
    };
  }
  if (decision.action === "business_plan") {
    return {
      kind: "business_plan_action",
      intent: {
        module: decision.module,
        operation: decision.operation,
        ...(decision.ownerQuery ? { ownerQuery: decision.ownerQuery } : {}),
        ...(decision.ownerExceptions?.length
          ? {
              ownerExceptions: decision.ownerExceptions.map((exception) => ({
                matchText: exception.matchQuery,
                ownerQuery: exception.ownerQuery,
              })),
            }
          : {}),
        ...(decision.remark ? { remark: decision.remark } : {}),
        ...(decision.period ? { period: decision.period } : {}),
        ...(decision.countryCode ? { countryCode: decision.countryCode } : {}),
        ...(decision.customerQuery ? { customerQuery: decision.customerQuery } : {}),
        ...(decision.accountQuery ? { accountQuery: decision.accountQuery } : {}),
        ...(decision.projectQuery ? { projectQuery: decision.projectQuery } : {}),
        ...(decision.excludeQueries?.length ? { excludeQueries: decision.excludeQueries } : {}),
        message,
      },
      message,
    };
  }
  if (decision.action === "register_receipt") {
    const intent: ReceiptRegistrationIntent = {
      module: decision.module,
      ...(decision.snapshotNo ? { snapshotNo: decision.snapshotNo } : {}),
      ...(decision.period ? { period: decision.period } : {}),
      ...(decision.countryCode ? { countryCode: decision.countryCode } : {}),
      ...(decision.customerQuery ? { customerQuery: decision.customerQuery } : {}),
      ...(decision.accountQuery ? { accountQuery: decision.accountQuery } : {}),
      ...(decision.batchCode ? { batchCode: decision.batchCode } : {}),
      ...(decision.projectNo ? { projectNo: decision.projectNo } : {}),
      ...(decision.projectQuery ? { projectQuery: decision.projectQuery } : {}),
      ...(decision.invoiceNo ? { invoiceNo: decision.invoiceNo } : {}),
      amountMode: decision.amountMode,
      ...(decision.amount !== undefined ? { amount: decision.amount } : {}),
      ...(decision.currency ? { currency: decision.currency } : {}),
      receiptDate: decision.receiptDate || receiptDate,
      ...(decision.bankSerialNo ? { bankSerialNo: decision.bankSerialNo } : {}),
      message,
    };
    return { kind: "receipt_registration_action", intent, message };
  }
  if (decision.action === "cancel") return { kind: "cancel_context", message };
  if (decision.action === "help") return { kind: "help", message };
  if (decision.action === "unknown") return { kind: "unknown", message };
  if (decision.action === "query_project") {
    return {
      kind: "bot_query",
      intent: {
        kind: "project",
        query: decision.projectNo || decision.projectQuery,
        message,
      },
      message,
    };
  }
  if (decision.action === "query_invoice") {
    return {
      kind: "bot_query",
      intent: { kind: "invoice", query: decision.invoiceQuery, message },
      message,
    };
  }
  if (decision.action === "query_cloud_period") {
    return {
      kind: "bot_query",
      intent: {
        kind: "cloud_period",
        period: decision.period,
        customerQuery: decision.customerQuery,
        message,
      },
      message,
    };
  }
  if (decision.action === "query_customer") {
    return {
      kind: "bot_query",
      intent: { kind: "customer", query: decision.customerQuery, message },
      message,
    };
  }
  if (decision.action === "upload_invoice") {
    return decision.projectNo
      ? { kind: "select_project", projectNo: decision.projectNo, message }
      : { kind: "project_query", message: decision.projectQuery };
  }
  if (decision.action === "issue_invoice") {
    const intent: LocalInvoiceIntent = {
      mode: decision.mode,
      projectNo: decision.projectNo,
      projectQuery: decision.projectQuery,
      ...(decision.amount !== undefined ? { amount: decision.amount, amountKind: decision.amountKind } : {}),
      ...(decision.currency ? { currency: decision.currency } : {}),
      ...(decision.taxRate !== undefined ? { taxRate: decision.taxRate } : {}),
      ...(decision.exchangeRate !== undefined ? { exchangeRate: decision.exchangeRate } : {}),
      ...(decision.invoiceDate ? { invoiceDate: decision.invoiceDate } : {}),
      ...(decision.dueDate ? { dueDate: decision.dueDate } : {}),
      ...(decision.comment ? { comment: decision.comment } : {}),
      message,
    };
    return { kind: "local_invoice_action", intent, message };
  }
  if (decision.action === "update_cloud_receipt") {
    const intent: CloudReceiptIntent = {
      period: decision.period,
      customerQuery: decision.customerQuery,
      markCollected: decision.markCollected,
      receiptDate: decision.receiptDate || receiptDate,
      message,
    };
    return { kind: "cloud_receipt_action", intent, message };
  }
  if (decision.action === "issue_cloud_invoice") {
    const intent: CloudRowInvoiceIntent = {
      period: decision.period,
      periods: decision.periods,
      customerQuery: decision.customerQuery,
      sendFile: decision.sendFile,
      message,
    };
    return { kind: "huawei_cloud_row_invoice", intent, message };
  }
  if (decision.action === "cloud_batch") {
    const receiptIntents: CloudReceiptIntent[] = [];
    const invoiceIntents: CloudRowInvoiceIntent[] = [];
    const items = decision.operations.map((operation, index) => ({
      index: index + 1,
      text: text(operation.type === "receipt"
        ? `${operation.period} ${operation.customerQuery}`
        : `${operation.periods.join("、")} ${operation.customerQuery}`),
    }));
    for (const operation of decision.operations) {
      if (operation.type === "receipt") {
        receiptIntents.push({
          period: operation.period,
          customerQuery: operation.customerQuery,
          markCollected: operation.markCollected,
          receiptDate: operation.receiptDate || receiptDate,
          message,
        });
      } else {
        invoiceIntents.push({
          period: operation.period,
          periods: operation.periods,
          customerQuery: operation.customerQuery,
          sendFile: operation.sendFile,
          message,
        });
      }
    }
    const parsed: ParsedHuaweiCloudBatch = {
      originalMessage: message,
      items,
      receiptIntents,
      invoiceIntents,
      unsupported: [],
    };
    return { kind: "huawei_cloud_batch", parsed, message };
  }
  return null;
}

export function enrichFeishuBotCommandWithLlm(
  ruleCommand: ReturnType<typeof parseFeishuBotCommand>,
  decision: FeishuBotLlmDecision,
  originalMessage: string,
  options: { today?: string } = {},
): FeishuBotCommand | null {
  if (ruleCommand.kind === "unknown") {
    return buildFeishuBotLlmCommand(decision, originalMessage, options);
  }
  if (ruleCommand.kind === "project_query" && decision.action === "upload_invoice") {
    return buildFeishuBotLlmCommand(decision, originalMessage, options);
  }
  if (ruleCommand.kind === "local_invoice_action" && decision.action === "issue_invoice") {
    const llmCommand = buildFeishuBotLlmCommand(decision, originalMessage, options);
    if (!llmCommand || llmCommand.kind !== "local_invoice_action") return null;
    const ruleIntent = ruleCommand.intent;
    const llmIntent = llmCommand.intent;
    const amount = ruleIntent.amount !== undefined ? ruleIntent.amount : llmIntent.amount;
    const amountKind = ruleIntent.amount !== undefined ? ruleIntent.amountKind : llmIntent.amountKind;
    return {
      kind: "local_invoice_action",
      intent: {
        mode: ruleIntent.mode,
        projectNo: ruleIntent.projectNo || llmIntent.projectNo,
        projectQuery: ruleIntent.projectNo
          ? (ruleIntent.projectQuery || llmIntent.projectQuery)
          : (llmIntent.projectQuery || ruleIntent.projectQuery),
        ...(amount !== undefined ? { amount, amountKind } : {}),
        ...(ruleIntent.currency || llmIntent.currency ? { currency: ruleIntent.currency || llmIntent.currency } : {}),
        ...((ruleIntent.taxRate ?? llmIntent.taxRate) !== undefined
          ? { taxRate: ruleIntent.taxRate ?? llmIntent.taxRate }
          : {}),
        ...((ruleIntent.exchangeRate ?? llmIntent.exchangeRate) !== undefined
          ? { exchangeRate: ruleIntent.exchangeRate ?? llmIntent.exchangeRate }
          : {}),
        ...(ruleIntent.invoiceDate || llmIntent.invoiceDate
          ? { invoiceDate: ruleIntent.invoiceDate || llmIntent.invoiceDate }
          : {}),
        ...(ruleIntent.dueDate || llmIntent.dueDate
          ? { dueDate: ruleIntent.dueDate || llmIntent.dueDate }
          : {}),
        ...(ruleIntent.comment || llmIntent.comment
          ? { comment: ruleIntent.comment || llmIntent.comment }
          : {}),
        message: text(originalMessage),
      },
      message: text(originalMessage),
    };
  }
  return null;
}

async function getBotUser(openId: string): Promise<FeishuBotUser | null> {
  const rows = await queryRows<Row>(
    `SELECT userId,email,displayName,status
       FROM merge_common_users
      WHERE feishuOpenId=:openId AND status='active'
      LIMIT 1`,
    { openId },
  );
  const row = rows[0];
  return row
    ? {
        userId: text(row.userId),
        email: text(row.email),
        displayName: text(row.displayName),
        status: text(row.status),
      }
    : null;
}

async function requireModulePermission(
  user: FeishuBotUser,
  moduleKey: string,
  action: PermissionAction,
  deniedMessage: string,
) {
  const permissions = await getPermissionStateForEmail(user.email);
  if (!hasPermission(permissions, moduleKey, action)) {
    throw new Error(deniedMessage);
  }
  return user;
}

async function requireProjectPermission(user: FeishuBotUser) {
  return requireModulePermission(
    user,
    "settlement-projects",
    "create",
    "你的系统账号没有项目结算的新增权限，不能通过机器人录入成本发票",
  );
}

async function requireInvoicePermission(user: FeishuBotUser, action: PermissionAction = "create") {
  return requireModulePermission(
    user,
    "invoices",
    action,
    action === "view"
      ? "你的系统账号没有发票管理的查看权限，不能重新发送发票"
      : "你的系统账号没有开票权限，不能通过机器人开具发票",
  );
}

async function requireBotUser(openId: string) {
  const user = await getBotUser(openId);
  if (!user) throw new Error("飞书账号未绑定系统账号");
  return user;
}

async function findProject(projectNo: string) {
  const rows = await queryRows<Row>(
    `SELECT id,projectNo,projectName,customerId,customerName,contractingUnitId,contractingUnitName,
            status,exchangeRateUsd,exchangeRateMxn
       FROM merge_po_settlement_projects
      WHERE projectNo=:projectNo
      LIMIT 1`,
    { projectNo },
  );
  return rows[0] ?? null;
}

async function findProjectById(projectId: string) {
  const rows = await queryRows<Row>(
    `SELECT id,projectNo,projectName,customerId,customerName,contractingUnitId,contractingUnitName,
            status,exchangeRateUsd,exchangeRateMxn
       FROM merge_po_settlement_projects
      WHERE id=:projectId
      LIMIT 1`,
    { projectId },
  );
  return rows[0] ?? null;
}

async function loadProjectCandidates() {
  return queryRows<BotProjectCandidateRow & Row>(
    `SELECT id,projectNo,projectName,customerId,customerName,contractingUnitId,contractingUnitName,status
       FROM merge_po_settlement_projects
      ORDER BY updatedAt DESC, projectNo DESC`,
  );
}

function parseConversationCandidates(raw: unknown): BotProjectMatch[] {
  const value = text(raw);
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is BotProjectMatch => {
      if (!item || typeof item !== "object") return false;
      const project = (item as { project?: unknown }).project;
      return Boolean(
        project
        && typeof project === "object"
        && text((project as Row).id)
        && text((project as Row).projectNo)
        && text((project as Row).projectName),
      );
    });
  } catch {
    return [];
  }
}

async function saveConversation(input: {
  openId: string;
  chatId: string;
  mode: ConversationMode;
  projectId?: string;
  projectNo?: string;
  pendingActionId?: string;
  candidates?: BotProjectMatch[];
  receiptImageFacts?: ReceiptImageFacts;
  ttlMinutes: number;
}) {
  const expires = new Date(Date.now() + input.ttlMinutes * 60_000);
  await execute(
    `INSERT INTO merge_common_feishu_bot_contexts
      (id,senderOpenId,chatId,mode,projectId,projectNo,pendingActionId,candidatesJson,expiresAt)
     VALUES
      (:id,:openId,:chatId,:mode,:projectId,:projectNo,:pendingActionId,:candidatesJson,:expiresAt)
     ON DUPLICATE KEY UPDATE
       mode=:mode,
       projectId=:projectId,
       projectNo=:projectNo,
       pendingActionId=:pendingActionId,
       candidatesJson=:candidatesJson,
       expiresAt=:expiresAt,
       updatedAt=CURRENT_TIMESTAMP`,
    {
      id: randomUUID(),
      openId: input.openId,
      chatId: input.chatId,
      mode: input.mode,
      projectId: text(input.projectId) || null,
      projectNo: text(input.projectNo) || null,
      pendingActionId: text(input.pendingActionId) || null,
      candidatesJson: input.receiptImageFacts
        ? JSON.stringify({ receiptImageFacts: input.receiptImageFacts })
        : input.candidates?.length ? JSON.stringify(input.candidates) : null,
      expiresAt: expires,
    },
  );
}

async function cancelPendingDraftAction(actionId: string, reason = "已取消当前待录入发票") {
  if (!actionId) return;
  await execute(
    `UPDATE merge_common_feishu_bot_actions
        SET status='cancelled',error=:reason,completedAt=CURRENT_TIMESTAMP,attachmentContent=NULL
      WHERE id=:actionId AND status='awaiting_project'`,
    { actionId, reason: reason.slice(0, 990) },
  );
}

async function clearConversation(openId: string, chatId: string, cancelDraft = false) {
  const rows = await queryRows<Row>(
    "SELECT pendingActionId FROM merge_common_feishu_bot_contexts WHERE senderOpenId=:openId AND chatId=:chatId LIMIT 1",
    { openId, chatId },
  );
  if (cancelDraft && rows[0]) {
    await cancelPendingDraftAction(text(rows[0].pendingActionId));
  }
  await execute(
    "DELETE FROM merge_common_feishu_bot_contexts WHERE senderOpenId=:openId AND chatId=:chatId",
    { openId, chatId },
  );
}

async function getConversation(openId: string, chatId: string): Promise<BotConversation | null> {
  const rows = await queryRows<Row>(
    `SELECT id,mode,projectId,projectNo,pendingActionId,candidatesJson,expiresAt
       FROM merge_common_feishu_bot_contexts
      WHERE senderOpenId=:openId AND chatId=:chatId AND expiresAt>NOW()
      LIMIT 1`,
    { openId, chatId },
  );
  const row = rows[0];
  if (!row) return null;
  const rawMode = text(row.mode);
  const mode: ConversationMode = ["awaiting_file", "awaiting_project", "select_project", RECEIPT_IMAGE_CONTEXT_MODE].includes(rawMode)
    ? (rawMode as ConversationMode)
    : "awaiting_file";
  let receiptImageFacts: ReceiptImageFacts | undefined;
  if (mode === RECEIPT_IMAGE_CONTEXT_MODE) {
    const raw = parseJsonObject(row.candidatesJson);
    const facts = parseJsonObject(raw?.receiptImageFacts);
    if (facts) receiptImageFacts = facts as ReceiptImageFacts;
  }
  return {
    id: text(row.id),
    mode,
    projectId: text(row.projectId),
    projectNo: text(row.projectNo),
    pendingActionId: text(row.pendingActionId),
    candidates: parseConversationCandidates(row.candidatesJson),
    ...(receiptImageFacts ? { receiptImageFacts } : {}),
  };
}

async function setEventStatus(id: string, status: string, error: string | null = null) {
  await execute(
    `UPDATE merge_common_feishu_bot_events
        SET status=:status,error=:error,
            processingAt=CASE WHEN :status='processing' THEN CURRENT_TIMESTAMP ELSE processingAt END,
            completedAt=CASE WHEN :status IN ('completed','failed','ignored') THEN CURRENT_TIMESTAMP ELSE completedAt END,
            attempts=attempts+1
      WHERE id=:id`,
    { id, status, error },
  );
}

async function respondText(openId: string, content: string) {
  const result = await sendFeishuTextToUser(openId, content);
  if (!result.ok) console.error(`[feishu-bot] 文本回复失败 ${openId}: ${result.error}`);
  return result;
}

async function respondTextRequired(openId: string, content: string) {
  const result = await respondText(openId, content);
  if (!result.ok) throw new Error(`飞书回复发送失败：${result.error}`);
  return result;
}

function progressDelayMs(name: string, fallback: number, min: number, max: number) {
  const parsed = Number(feishuBotEnv(name));
  return Number.isFinite(parsed) && parsed >= min && parsed <= max ? parsed : fallback;
}

export function scheduleFeishuBotProgressFeedback(input: {
  openId: string;
  sendText?: (openId: string, content: string) => Promise<unknown>;
  firstDelayMs?: number;
  repeatDelayMs?: number;
}) {
  const sendText = input.sendText ?? respondText;
  const firstDelayMs = input.firstDelayMs
    ?? progressDelayMs("FEISHU_BOT_PROGRESS_FIRST_DELAY_MS", 3000, 500, 30000);
  const repeatDelayMs = input.repeatDelayMs
    ?? progressDelayMs("FEISHU_BOT_PROGRESS_REPEAT_DELAY_MS", 20000, 500, 120000);
  const effectiveRepeatDelayMs = Math.max(repeatDelayMs, firstDelayMs + 500);
  let finished = false;

  const sendProgress = async (content: string) => {
    if (finished) return;
    try {
      await sendText(input.openId, content);
    } catch (error) {
      console.warn(
        "[feishu-bot] 处理进度提示发送失败",
        error instanceof Error ? error.message : "未知错误",
      );
    }
  };

  const firstTimer = setTimeout(() => {
    void sendProgress("已收到，正在处理，请稍候。处理完成后会在这里发送结果。");
  }, firstDelayMs);
  (firstTimer as { unref?: () => void }).unref?.();

  const repeatTimer = setTimeout(() => {
    void sendProgress("仍在处理中，请稍候…");
  }, effectiveRepeatDelayMs);
  (repeatTimer as { unref?: () => void }).unref?.();

  return {
    async sendNow(content: string) {
      clearTimeout(firstTimer);
      await sendProgress(content);
    },
    finish() {
      finished = true;
      clearTimeout(firstTimer);
      clearTimeout(repeatTimer);
    },
  };
}

async function createPendingCloudReceiptAction(input: {
  eventId: string;
  messageId: string;
  openId: string;
  chatId: string;
  plan: CloudReceiptPlan;
  ttlMinutes: number;
}) {
  const actionId = randomUUID();
  const token = randomUUID();
  const expiresAt = new Date(Date.now() + input.ttlMinutes * 60_000);
  await execute(
    `INSERT INTO merge_common_feishu_bot_actions
      (id,token,actionType,eventId,messageId,senderOpenId,chatId,status,payloadJson,expiresAt)
     VALUES
      (:id,:token,:actionType,:eventId,:messageId,:openId,:chatId,'needs_confirmation',:payloadJson,:expiresAt)`,
    {
      id: actionId,
      token,
      actionType: CLOUD_RECEIPT_ACTION_TYPE,
      eventId: input.eventId,
      messageId: input.messageId,
      openId: input.openId,
      chatId: input.chatId,
      payloadJson: JSON.stringify(input.plan),
      expiresAt,
    },
  );
  const sent = await sendFeishuCardToUser(
    input.openId,
    buildCloudReceiptConfirmationCard(input.plan, token),
  );
  if (!sent.ok) {
    await execute(
      "UPDATE merge_common_feishu_bot_actions SET status='failed',error=:error,completedAt=CURRENT_TIMESTAMP WHERE id=:id",
      { id: actionId, error: sent.error.slice(0, 990) },
    );
    throw new Error(`确认卡片发送失败：${sent.error}`);
  }
  await setEventStatus(input.eventId, "confirmation");
  return actionId;
}

async function createPendingReceiptRegistrationAction(input: {
  eventId: string;
  messageId: string;
  openId: string;
  chatId: string;
  plan: ReceiptRegistrationPlan;
  ttlMinutes: number;
}) {
  const actionId = randomUUID();
  const token = randomUUID();
  const expiresAt = new Date(Date.now() + input.ttlMinutes * 60_000);
  await execute(
    `INSERT INTO merge_common_feishu_bot_actions
      (id,token,actionType,eventId,messageId,senderOpenId,chatId,status,payloadJson,expiresAt)
     VALUES
      (:id,:token,:actionType,:eventId,:messageId,:openId,:chatId,'needs_confirmation',:payloadJson,:expiresAt)`,
    {
      id: actionId,
      token,
      actionType: RECEIPT_REGISTRATION_ACTION_TYPE,
      eventId: input.eventId,
      messageId: input.messageId,
      openId: input.openId,
      chatId: input.chatId,
      payloadJson: JSON.stringify(input.plan),
      expiresAt,
    },
  );
  const sent = await sendFeishuCardToUser(
    input.openId,
    buildReceiptRegistrationConfirmationCard(input.plan, token),
  );
  if (!sent.ok) {
    await execute(
      "UPDATE merge_common_feishu_bot_actions SET status='failed',error=:error,completedAt=CURRENT_TIMESTAMP WHERE id=:id",
      { id: actionId, error: sent.error.slice(0, 990) },
    );
    throw new Error(`确认卡片发送失败：${sent.error}`);
  }
  await setEventStatus(input.eventId, "confirmation");
  return actionId;
}

async function createPendingCloudOwnerBulkAction(input: {
  eventId: string;
  messageId: string;
  openId: string;
  chatId: string;
  plan: CloudOwnerBulkPlan;
  ttlMinutes: number;
}) {
  const actionId = randomUUID();
  const token = randomUUID();
  const expiresAt = new Date(Date.now() + input.ttlMinutes * 60_000);
  await execute(
    `INSERT INTO merge_common_feishu_bot_actions
      (id,token,actionType,eventId,messageId,senderOpenId,chatId,status,payloadJson,expiresAt)
     VALUES
      (:id,:token,:actionType,:eventId,:messageId,:openId,:chatId,'needs_confirmation',:payloadJson,:expiresAt)`,
    {
      id: actionId,
      token,
      actionType: CLOUD_OWNER_BULK_ACTION_TYPE,
      eventId: input.eventId,
      messageId: input.messageId,
      openId: input.openId,
      chatId: input.chatId,
      payloadJson: JSON.stringify(input.plan),
      expiresAt,
    },
  );
  const sent = await sendFeishuCardToUser(
    input.openId,
    buildCloudOwnerBulkConfirmationCard(input.plan, token),
  );
  if (!sent.ok) {
    await execute(
      "UPDATE merge_common_feishu_bot_actions SET status='failed',error=:error,completedAt=CURRENT_TIMESTAMP WHERE id=:id",
      { id: actionId, error: sent.error.slice(0, 990) },
    );
    throw new Error(`确认卡片发送失败：${sent.error}`);
  }
  await setEventStatus(input.eventId, "confirmation");
  return actionId;
}

async function createPendingBusinessPlanAction(input: {
  eventId: string;
  messageId: string;
  openId: string;
  chatId: string;
  plan: BusinessPlan;
  ttlMinutes: number;
}) {
  const actionId = randomUUID();
  const token = randomUUID();
  const expiresAt = new Date(Date.now() + input.ttlMinutes * 60_000);
  await execute(
    `INSERT INTO merge_common_feishu_bot_actions
      (id,token,actionType,eventId,messageId,senderOpenId,chatId,status,payloadJson,expiresAt)
     VALUES
      (:id,:token,:actionType,:eventId,:messageId,:openId,:chatId,'needs_confirmation',:payloadJson,:expiresAt)`,
    {
      id: actionId,
      token,
      actionType: BUSINESS_PLAN_ACTION_TYPE,
      eventId: input.eventId,
      messageId: input.messageId,
      openId: input.openId,
      chatId: input.chatId,
      payloadJson: JSON.stringify(input.plan),
      expiresAt,
    },
  );
  const sent = await sendFeishuCardToUser(
    input.openId,
    buildBusinessPlanConfirmationCard(input.plan, token),
  );
  if (!sent.ok) {
    await execute(
      "UPDATE merge_common_feishu_bot_actions SET status='failed',error=:error,completedAt=CURRENT_TIMESTAMP WHERE id=:id",
      { id: actionId, error: sent.error.slice(0, 990) },
    );
    throw new Error(`确认卡片发送失败：${sent.error}`);
  }
  await setEventStatus(input.eventId, "confirmation");
  return actionId;
}

async function createPendingCrmReceiptAllocationAction(input: {
  eventId: string;
  messageId: string;
  openId: string;
  chatId: string;
  plan: CrmReceiptAllocationPlan;
  ttlMinutes: number;
}) {
  const actionId = randomUUID();
  const token = randomUUID();
  const expiresAt = new Date(Date.now() + input.ttlMinutes * 60_000);
  await execute(
    `INSERT INTO merge_common_feishu_bot_actions
      (id,token,actionType,eventId,messageId,senderOpenId,chatId,status,payloadJson,expiresAt)
     VALUES
      (:id,:token,:actionType,:eventId,:messageId,:openId,:chatId,'needs_confirmation',:payloadJson,:expiresAt)`,
    {
      id: actionId,
      token,
      actionType: CRM_RECEIPT_ALLOCATION_ACTION_TYPE,
      eventId: input.eventId,
      messageId: input.messageId,
      openId: input.openId,
      chatId: input.chatId,
      payloadJson: JSON.stringify(input.plan),
      expiresAt,
    },
  );
  const sent = await sendFeishuCardToUser(
    input.openId,
    buildCrmReceiptAllocationConfirmationCard(input.plan, token),
  );
  if (!sent.ok) {
    await execute(
      "UPDATE merge_common_feishu_bot_actions SET status='failed',error=:error,completedAt=CURRENT_TIMESTAMP WHERE id=:id",
      { id: actionId, error: sent.error.slice(0, 990) },
    );
    throw new Error(`确认卡片发送失败：${sent.error}`);
  }
  await setEventStatus(input.eventId, "confirmation");
  return actionId;
}

function candidateProject(row: Row): BotProjectCandidateRow {
  return {
    id: text(row.id),
    projectNo: text(row.projectNo),
    projectName: text(row.projectName),
    customerName: text(row.customerName),
    contractingUnitName: text(row.contractingUnitName),
    status: text(row.status),
  };
}

async function loadMatchableProjects() {
  return (await loadProjectCandidates()).map(candidateProject);
}

function formatProjectCandidates(candidates: BotProjectMatch[]) {
  return candidates
    .slice(0, 5)
    .map((candidate, index) => {
      const project = candidate.project;
      const customer = text(project.customerName);
      const unit = text(project.contractingUnitName);
      return `${index + 1}. ${project.projectNo} ${project.projectName}${customer ? `（客户：${customer}）` : ""}${unit ? `（承接：${unit}）` : ""}`;
    })
    .join("\n");
}

function formatPendingInvoicePrompt(fileName: string, recognition: InvoiceRecognition) {
  const form = recognition.form;
  return [
    `已收到并识别发票：${fileName}`,
    `发票号：${text(form.invoiceNo) || "未识别"}`,
    `开票单位：${text(form.invoiceEntity) || "未识别"}`,
    `含税金额：${text(form.currency) || "-"} ${amountText(form.invoiceTotal)}`,
    "",
    "这张发票要录入哪个项目？直接回复项目名称、简称或编号即可，名称少几个字也可以。",
  ].join("\n");
}

function assertProjectCanReceiveInvoice(project: Row) {
  if (text(project.status) === "closed") {
    throw new Error(`项目 ${text(project.projectNo)} ${text(project.projectName)} 已经完结，不能新增成本发票`);
  }
}

async function respondWithProjectCandidates(input: {
  openId: string;
  chatId: string;
  candidates: BotProjectMatch[];
  pendingActionId: string;
  ttlMinutes: number;
}) {
  await saveConversation({
    openId: input.openId,
    chatId: input.chatId,
    mode: input.pendingActionId ? "awaiting_project" : "select_project",
    pendingActionId: input.pendingActionId,
    candidates: input.candidates,
    ttlMinutes: input.ttlMinutes,
  });
  await respondText(
    input.openId,
    [
      `找到 ${input.candidates.length} 个可能的项目，请回复对应序号：`,
      formatProjectCandidates(input.candidates),
      "",
      "也可以直接补充更完整的项目名称或项目编号。",
    ].join("\n"),
  );
}

async function createPendingLocalInvoiceIntentAction(input: {
  eventId: string;
  messageId: string;
  openId: string;
  chatId: string;
  intent: LocalInvoiceIntent;
  ttlMinutes: number;
}) {
  const actionId = randomUUID();
  const token = randomUUID();
  const expiresAt = new Date(Date.now() + input.ttlMinutes * 60_000);
  await execute(
    `INSERT INTO merge_common_feishu_bot_actions
      (id,token,actionType,eventId,messageId,senderOpenId,chatId,status,payloadJson,expiresAt)
     VALUES
      (:id,:token,:actionType,:eventId,:messageId,:openId,:chatId,'awaiting_project',:payloadJson,:expiresAt)`,
    {
      id: actionId,
      token,
      actionType: LOCAL_INVOICE_ACTION_TYPE,
      eventId: input.eventId,
      messageId: input.messageId,
      openId: input.openId,
      chatId: input.chatId,
      payloadJson: JSON.stringify({ stage: "intent", intent: input.intent }),
      expiresAt,
    },
  );
  return actionId;
}

async function createLocalInvoiceConfirmationAction(input: {
  eventId: string;
  messageId: string;
  openId: string;
  chatId: string;
  plan: LocalInvoiceIssuePlan;
  ttlMinutes: number;
}) {
  const actionId = randomUUID();
  const token = randomUUID();
  const expiresAt = new Date(Date.now() + input.ttlMinutes * 60_000);
  await execute(
    `INSERT INTO merge_common_feishu_bot_actions
      (id,token,actionType,eventId,messageId,senderOpenId,chatId,projectId,projectNo,status,payloadJson,expiresAt)
     VALUES
      (:id,:token,:actionType,:eventId,:messageId,:openId,:chatId,:projectId,:projectNo,'needs_confirmation',:payloadJson,:expiresAt)`,
    {
      id: actionId,
      token,
      actionType: LOCAL_INVOICE_ACTION_TYPE,
      eventId: input.eventId,
      messageId: input.messageId,
      openId: input.openId,
      chatId: input.chatId,
      projectId: input.plan.project.id,
      projectNo: input.plan.project.projectNo,
      payloadJson: JSON.stringify(input.plan),
      expiresAt,
    },
  );
  const sent = await sendFeishuCardToUser(
    input.openId,
    buildLocalInvoiceConfirmationCard(input.plan, token),
  );
  if (!sent.ok) {
    await execute(
      "UPDATE merge_common_feishu_bot_actions SET status='failed',error=:error,completedAt=CURRENT_TIMESTAMP WHERE id=:id",
      { id: actionId, error: sent.error.slice(0, 990) },
    );
    throw new Error(`确认卡片发送失败：${sent.error}`);
  }
  await setEventStatus(input.eventId, "confirmation");
  return actionId;
}

async function finalizePendingLocalInvoiceIntent(input: {
  actionId: string;
  eventId: string;
  openId: string;
  chatId: string;
  project: Row;
  ttlMinutes: number;
}) {
  const rows = await queryRows<Row>(
    "SELECT * FROM merge_common_feishu_bot_actions WHERE id=:actionId LIMIT 1",
    { actionId: input.actionId },
  );
  const action = rows[0];
  if (
    !action
    || text(action.actionType) !== LOCAL_INVOICE_ACTION_TYPE
    || text(action.status) !== "awaiting_project"
    || text(action.senderOpenId) !== input.openId
    || text(action.chatId) !== input.chatId
  ) {
    throw new Error("待开票请求已处理、取消或失效，请重新发起");
  }
  if (new Date(String(action.expiresAt)).getTime() <= Date.now()) {
    await execute(
      "UPDATE merge_common_feishu_bot_actions SET status='expired',completedAt=CURRENT_TIMESTAMP WHERE id=:id",
      { id: input.actionId },
    );
    throw new Error("待开票请求已超过有效期，请重新发起");
  }
  const payload = parseJsonObject(action.payloadJson);
  const intent = payload?.intent as LocalInvoiceIntent | undefined;
  if (!intent || typeof intent !== "object") throw new Error("待开票请求数据无效，请重新发起");
  let plan: LocalInvoiceIssuePlan;
  try {
    plan = await previewLocalInvoiceIssue(text(input.project.id), intent);
  } catch (error) {
    const message = error instanceof Error ? error.message : "开票资料校验失败";
    await execute(
      "UPDATE merge_common_feishu_bot_actions SET status='failed',error=:error,completedAt=CURRENT_TIMESTAMP WHERE id=:id",
      { id: input.actionId, error: message.slice(0, 990) },
    );
    await clearConversation(input.openId, input.chatId);
    await respondText(input.openId, `暂时不能开票：${message}`);
    await setEventStatus(input.eventId, "completed", message.slice(0, 990));
    return false;
  }
  const expiresAt = new Date(Date.now() + input.ttlMinutes * 60_000);
  const updated = await execute(
    `UPDATE merge_common_feishu_bot_actions
        SET eventId=:eventId,projectId=:projectId,projectNo=:projectNo,status='needs_confirmation',
            payloadJson=:payloadJson,expiresAt=:expiresAt,error=NULL
      WHERE id=:id AND status='awaiting_project'`,
    {
      id: input.actionId,
      eventId: input.eventId,
      projectId: text(input.project.id),
      projectNo: text(input.project.projectNo),
      payloadJson: JSON.stringify(plan),
      expiresAt,
    },
  );
  if (Number((updated as { affectedRows?: number }).affectedRows ?? 0) !== 1) {
    throw new Error("待开票请求正在处理或已失效，请勿重复提交");
  }
  const sent = await sendFeishuCardToUser(
    input.openId,
    buildLocalInvoiceConfirmationCard(plan, text(action.token)),
  );
  if (!sent.ok) {
    await execute(
      "UPDATE merge_common_feishu_bot_actions SET status='failed',error=:error,completedAt=CURRENT_TIMESTAMP WHERE id=:id",
      { id: input.actionId, error: sent.error.slice(0, 990) },
    );
    throw new Error(`确认卡片发送失败：${sent.error}`);
  }
  await setEventStatus(input.eventId, "confirmation");
  return true;
}

async function handleLocalInvoiceCommand(input: {
  eventId: string;
  messageId: string;
  openId: string;
  chatId: string;
  intent: LocalInvoiceIntent;
  user: FeishuBotUser;
  config: ReturnType<typeof getFeishuBotConfig>;
}) {
  await requireInvoicePermission(input.user, "create");
  const conversation = await getConversation(input.openId, input.chatId);
  if (conversation?.pendingActionId) {
    await respondText(input.openId, "当前还有一条待处理操作，请先确认或发送“取消”，再发起新的开票。");
    await setEventStatus(input.eventId, "completed");
    return;
  }
  const query = input.intent.projectNo
    || input.intent.projectQuery
    || (conversation?.mode === "awaiting_file" ? conversation.projectNo : "");
  if (!query) {
    await respondText(input.openId, "要开票给哪个项目？请回复项目名称、简称或项目编号。");
    await setEventStatus(input.eventId, "completed");
    return;
  }

  let resolution: BotProjectResolution | null = null;
  if (input.intent.projectNo) {
    const project = await findProject(input.intent.projectNo);
    resolution = project
      ? {
          kind: "matched",
          match: { project: candidateProject(project), score: 1.3, matchedBy: "projectNo" },
          query: input.intent.projectNo,
        }
      : { kind: "none", candidates: [], query: input.intent.projectNo };
  } else {
    resolution = matchBotProjects(query, await loadMatchableProjects());
  }

  if (resolution.kind === "none") {
    await respondText(
      input.openId,
      `没有匹配到项目「${resolution.query || query}」。请回复更完整的项目名称、客户名称或 PJ 项目编号。`,
    );
    await setEventStatus(input.eventId, "completed");
    return;
  }
  if (resolution.kind === "ambiguous") {
    const actionId = await createPendingLocalInvoiceIntentAction({
      eventId: input.eventId,
      messageId: input.messageId,
      openId: input.openId,
      chatId: input.chatId,
      intent: input.intent,
      ttlMinutes: input.config.actionTtlMinutes,
    });
    await respondWithProjectCandidates({
      openId: input.openId,
      chatId: input.chatId,
      candidates: resolution.candidates,
      pendingActionId: actionId,
      ttlMinutes: input.config.actionTtlMinutes,
    });
    await setEventStatus(input.eventId, "completed");
    return;
  }

  const project = await findProjectById(resolution.match.project.id);
  if (!project) throw new Error(`项目 ${resolution.match.project.projectNo} 不存在`);
  let plan: LocalInvoiceIssuePlan;
  try {
    plan = await previewLocalInvoiceIssue(text(project.id), input.intent);
  } catch (error) {
    await respondText(
      input.openId,
      `暂时不能开票：${error instanceof Error ? error.message : "开票资料校验失败"}`,
    );
    await setEventStatus(input.eventId, "completed");
    return;
  }
  await createLocalInvoiceConfirmationAction({
    eventId: input.eventId,
    messageId: input.messageId,
    openId: input.openId,
    chatId: input.chatId,
    plan,
    ttlMinutes: input.config.actionTtlMinutes,
  });
  await clearConversation(input.openId, input.chatId);
}

async function handleHuaweiCloudBatchCommand(input: {
  eventId: string;
  messageId: string;
  openId: string;
  chatId: string;
  parsed: ParsedHuaweiCloudBatch;
  user: FeishuBotUser;
  config: ReturnType<typeof getFeishuBotConfig>;
}) {
  const conversation = await getConversation(input.openId, input.chatId);
  if (conversation?.pendingActionId) {
    await respondTextRequired(input.openId, "当前还有一条待处理操作，请先确认或发送“取消”，再发起新的华为云操作。");
    await setEventStatus(input.eventId, "completed");
    return;
  }
  if (input.parsed.unsupported.length) {
    const details = input.parsed.unsupported
      .map((item) => `第${item.index}项：${item.text}`)
      .join("\n");
    await respondTextRequired(
      input.openId,
      `有内容暂时无法理解，本次没有执行任何操作：\n${details}\n请调整表述后重新发送。`,
    );
    await setEventStatus(input.eventId, "completed");
    return;
  }
  if (input.parsed.receiptIntents.length) {
    await requireModulePermission(
      input.user,
      "huawei-cloud",
      "update",
      "你的系统账号没有华为云对账的修改权限，不能执行收款登记",
    );
  }
  if (input.parsed.invoiceIntents.length) await requireInvoicePermission(input.user, "create");

  let plan: HuaweiCloudBatchPlan;
  try {
    plan = await resolveHuaweiCloudBatchPlan(input.parsed);
  } catch (error) {
    await respondTextRequired(
      input.openId,
      `暂时不能执行华为云操作：${error instanceof Error ? error.message : "对账数据校验失败"}`,
    );
    await setEventStatus(input.eventId, "completed");
    return;
  }

  const actionId = randomUUID();
  const token = randomUUID();
  const expiresAt = new Date(Date.now() + input.config.actionTtlMinutes * 60_000);
  await execute(
    `INSERT INTO merge_common_feishu_bot_actions
      (id,token,actionType,eventId,messageId,senderOpenId,chatId,status,payloadJson,expiresAt)
     VALUES
      (:id,:token,:actionType,:eventId,:messageId,:openId,:chatId,'needs_confirmation',:payloadJson,:expiresAt)`,
    {
      id: actionId,
      token,
      actionType: HUAWEI_CLOUD_BATCH_ACTION_TYPE,
      eventId: input.eventId,
      messageId: input.messageId,
      openId: input.openId,
      chatId: input.chatId,
      payloadJson: JSON.stringify(plan),
      expiresAt,
    },
  );
  const sent = await sendFeishuCardToUser(
    input.openId,
    buildHuaweiCloudBatchConfirmationCard(plan, token),
  );
  if (!sent.ok) {
    await execute(
      "UPDATE merge_common_feishu_bot_actions SET status='failed',error=:error,completedAt=CURRENT_TIMESTAMP WHERE id=:id",
      { id: actionId, error: sent.error.slice(0, 990) },
    );
    throw new Error(`确认卡片发送失败：${sent.error}`);
  }
  await setEventStatus(input.eventId, "confirmation");
  if (conversation) await clearConversation(input.openId, input.chatId);
}

async function handleResolvedProject(input: {
  eventId: string;
  openId: string;
  chatId: string;
  user: FeishuBotUser;
  projectRow: Row;
  conversation: BotConversation | null;
  config: ReturnType<typeof getFeishuBotConfig>;
}) {
  if (input.conversation?.pendingActionId) {
    const pendingRows = await queryRows<Row>(
      "SELECT actionType,status FROM merge_common_feishu_bot_actions WHERE id=:id LIMIT 1",
      { id: input.conversation.pendingActionId },
    );
    const pendingAction = pendingRows[0];
    if (text(pendingAction?.actionType) === LOCAL_INVOICE_ACTION_TYPE) {
      const completed = await finalizePendingLocalInvoiceIntent({
        actionId: input.conversation.pendingActionId,
        eventId: input.eventId,
        openId: input.openId,
        chatId: input.chatId,
        project: input.projectRow,
        ttlMinutes: input.config.actionTtlMinutes,
      });
      if (completed) await clearConversation(input.openId, input.chatId);
      return;
    }
    assertProjectCanReceiveInvoice(input.projectRow);
    try {
      await finalizePendingInvoiceDraft({
        actionId: input.conversation.pendingActionId,
        eventId: input.eventId,
        openId: input.openId,
        chatId: input.chatId,
        project: input.projectRow,
        user: input.user,
        ttlMinutes: input.config.actionTtlMinutes,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "待录入发票处理失败";
      if (/不存在|已处理|取消|失效|过期/.test(message)) {
        await clearConversation(input.openId, input.chatId);
      }
      throw error;
    }
    await clearConversation(input.openId, input.chatId);
    return;
  }
  assertProjectCanReceiveInvoice(input.projectRow);
  await saveConversation({
    openId: input.openId,
    chatId: input.chatId,
    mode: "awaiting_file",
    projectId: text(input.projectRow.id),
    projectNo: text(input.projectRow.projectNo),
    ttlMinutes: input.config.actionTtlMinutes,
  });
  await respondText(
    input.openId,
    `已选择项目：${text(input.projectRow.projectNo)} ${text(input.projectRow.projectName)}\n请在${input.config.actionTtlMinutes}分钟内发送需要录入的成本发票PDF/XML/OFD/Excel文件。`,
  );
  await setEventStatus(input.eventId, "completed");
}

async function handleProjectQuery(input: {
  eventId: string;
  message: string;
  projectNo: string;
  openId: string;
  chatId: string;
  user: FeishuBotUser;
  conversation: BotConversation | null;
  config: ReturnType<typeof getFeishuBotConfig>;
}) {
  let resolution: BotProjectResolution | null = null;
  if (input.conversation?.candidates.length) {
    const selectedIndex = parseProjectSelection(input.message, input.conversation.candidates.length);
    if (selectedIndex !== null) {
      const selected = input.conversation.candidates[selectedIndex]?.project;
      if (selected) {
        const projectRow = await findProjectById(selected.id);
        if (!projectRow) throw new Error(`候选项目 ${selected.projectNo} ${selected.projectName} 已不存在，请重新发送项目名称`);
        resolution = {
          kind: "matched",
          match: { project: candidateProject(projectRow), score: 1, matchedBy: "projectName" },
          query: selected.projectName,
        };
      }
    }
  }

  if (!resolution && input.projectNo) {
    const projectRow = await findProject(input.projectNo);
    resolution = projectRow
      ? {
          kind: "matched",
          match: { project: candidateProject(projectRow), score: 1.3, matchedBy: "projectNo" },
          query: input.projectNo,
        }
      : { kind: "none", candidates: [], query: input.projectNo };
  }

  if (!resolution) {
    resolution = matchBotProjects(input.message, await loadMatchableProjects());
  }

  if (resolution.kind === "matched") {
    const projectRow = await findProjectById(resolution.match.project.id);
    if (!projectRow) throw new Error(`项目 ${resolution.match.project.projectNo} ${resolution.match.project.projectName} 不存在`);
    await handleResolvedProject({
      eventId: input.eventId,
      openId: input.openId,
      chatId: input.chatId,
      user: input.user,
      projectRow,
      conversation: input.conversation,
      config: input.config,
    });
    return;
  }

  if (resolution.kind === "ambiguous") {
    await respondWithProjectCandidates({
      openId: input.openId,
      chatId: input.chatId,
      candidates: resolution.candidates,
      pendingActionId: input.conversation?.pendingActionId ?? "",
      ttlMinutes: input.config.actionTtlMinutes,
    });
    await setEventStatus(input.eventId, "completed");
    return;
  }

  const pendingActionId = input.conversation?.pendingActionId ?? "";
  if (pendingActionId) {
    const message = `没有匹配到项目「${resolution.query || input.message}」。请补充项目名称、客户名称或 PJ 项目编号，也可以发送“取消”终止本次录入。`;
    await respondText(input.openId, message);
    await setEventStatus(input.eventId, "completed");
    return;
  }
  if (input.projectNo) throw new Error(`没有找到项目 ${input.projectNo}`);
  if (input.conversation?.mode === "awaiting_file" && input.conversation.projectNo) {
    await respondText(
      input.openId,
      `没有匹配到新项目「${resolution.query || input.message}」。当前仍选择：${input.conversation.projectNo}。可以直接发送发票文件，或发送更完整的项目名称切换项目。`,
    );
  } else {
    await respondText(
      input.openId,
      `没有匹配到项目「${resolution.query || input.message}」。请回复项目名称、简称或编号；名称少几个字也可以，例如“极兔2台交换”。`,
    );
  }
  await setEventStatus(input.eventId, "completed");
}

async function handleBotQuery(input: {
  eventId: string;
  openId: string;
  intent: BotQueryIntent;
  config: ReturnType<typeof getFeishuBotConfig>;
  user: FeishuBotUser;
}) {
  let reply = "";
  if (input.intent.kind === "project") {
    await requireModulePermission(
      input.user,
      "settlement-projects",
      "view",
      "你的系统账号没有项目结算的查看权限，不能查询项目",
    );
    reply = await answerBotProjectQuery(input.intent.query, input.config.baseUrl);
  } else if (input.intent.kind === "invoice") {
    await requireModulePermission(
      input.user,
      "invoices",
      "view",
      "你的系统账号没有发票管理的查看权限，不能查询发票",
    );
    reply = await answerBotInvoiceQuery(input.intent.query, input.config.baseUrl);
  } else if (input.intent.kind === "cloud_period") {
    await requireModulePermission(
      input.user,
      "huawei-cloud",
      "view",
      "你的系统账号没有华为云对账的查看权限，不能查询账期",
    );
    reply = await answerBotCloudPeriodQuery(input.intent.period, input.intent.customerQuery, input.config.baseUrl);
  } else {
    await requireModulePermission(
      input.user,
      "customers",
      "view",
      "你的系统账号没有客户管理的查看权限，不能查询客户",
    );
    reply = await answerBotCustomerQuery(input.intent.query, input.config.baseUrl);
  }
  await respondTextRequired(input.openId, reply);
  await setEventStatus(input.eventId, "completed");
}

async function handleTextMessageCore(input: {
  eventId: string;
  messageId: string;
  openId: string;
  chatId: string;
  content: string;
  config: ReturnType<typeof getFeishuBotConfig>;
  progress?: ReturnType<typeof scheduleFeishuBotProgressFeedback>;
}) {
  const existingConversation = await getConversation(input.openId, input.chatId);
  const receiptImageFacts = existingConversation?.mode === RECEIPT_IMAGE_CONTEXT_MODE
    ? existingConversation.receiptImageFacts
    : undefined;
  let command: FeishuBotCommand = parseFeishuBotCommand(input.content, {
    imageFacts: receiptImageFacts,
  });
  if (command.kind === "test") {
    await respondText(
      input.openId,
      "消息接收成功。机器人支持业务查询、成本发票录入、本地/审批开票，以及算力、华为云、集采项目回款登记。发送“帮助”可查看示例。",
    );
    await setEventStatus(input.eventId, "completed");
    return;
  }
  if (command.kind === "help") {
    await respondText(input.openId,
      "用法：\n1. 查询业务：可发「查询极兔巡检项目」「查一下发票 WZ-202610-0001」「查询华为云2026年10月Hengshan的开票和收款情况」「查询客户Hengshan」；\n2. 录入成本发票：先发发票文件，再回复项目名称、简称或PJ编号；也可先说「把下一张发票录到极兔2台交换机采购」；\n3. 集采开票：发送「给极兔巡检本地开一张发票，金额101 CNY」，或发送「给极兔巡检走飞书审批开票，金额101 USD」；\n4. 华为云支持多账期本地开票：例如「2026年9月至10月的Hengshan华为云使用本地开票，开票后发我」；\n5. CRM/BI 回款同步分摊：例如「从CRM同步2026年10月Hengshan的回款，并按建议分摊到账单实收」，先生成预览，确认后才写入；\n6. 华为云负责人批量设置：例如「把华为云的负责人除了Afore选用武立扬外，其他的都填入neo」，确认后才会修改；\n7. 华为云可发编号多行指令，例如：\n「帮我在华为云做以下操作\n1、2026年10月hengshan登记为已收款，金额按发票金额来\n2、2026年10月llama使用本地开票并将发票发给我」；\n8. 算力、华为云、集采项目回款：可发文字或到账凭证图片，再补充业务归属；例如「把算力对账单FWF-CL-USD202609改为已回款，按发票金额，回款日期2026-12-30，回款编号FBSN-CL-202609」；\n9. 项目匹配到多个时回复候选序号；\n10. 所有写操作和审批发起都需要在确认卡片点击确认。",
    );
    await setEventStatus(input.eventId, "completed");
    return;
  }
  if (command.kind === "cancel_context") {
    await clearConversation(input.openId, input.chatId, true);
    await respondText(input.openId, "已取消当前操作上下文。");
    await setEventStatus(input.eventId, "completed");
    return;
  }

  const user = await getBotUser(input.openId);
  if (!user) throw new Error("当前飞书账号尚未绑定Cloud业务系统账号，请先在系统中完成绑定");
  if (command.kind === "cloud_owner_bulk_action") {
    await requireModulePermission(
      user,
      "huawei-cloud-mappings",
      "update",
      "你的系统账号没有华为云服务映射的修改权限，不能批量修改负责人",
    );
    await input.progress?.sendNow("已解析，正在核对华为云服务映射和负责人，请稍候…");
    try {
      const plan = await resolveCloudOwnerBulkPlan(command.intent);
      await createPendingCloudOwnerBulkAction({
        eventId: input.eventId,
        messageId: input.messageId,
        openId: input.openId,
        chatId: input.chatId,
        plan,
        ttlMinutes: input.config.actionTtlMinutes,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "华为云负责人批量修改准备失败";
      await respondText(input.openId, `华为云负责人批量修改未执行：${message}`);
      await setEventStatus(input.eventId, "failed", message.slice(0, 990));
    }
    return;
  }
  if (
    command.kind === "unknown"
    || command.kind === "project_query"
    || command.kind === "local_invoice_action"
  ) {
    const today = localDateInMexico();
    try {
      const llmMessage = receiptImageFacts
        ? `${input.content}\n已从图片识别到：${JSON.stringify(receiptImageFacts)}`
        : input.content;
      const resolved = await resolveFeishuBotLlmDecision(llmMessage, {
        today,
      });
      if (resolved) {
        let llmCommand = enrichFeishuBotCommandWithLlm(command, resolved.decision, input.content, {
          today,
        });
        if (llmCommand?.kind === "receipt_registration_action" && receiptImageFacts) {
          llmCommand = {
            ...llmCommand,
            intent: mergeReceiptImageFacts(llmCommand.intent, receiptImageFacts) || llmCommand.intent,
          };
        }
        if (llmCommand) {
          command = llmCommand;
          console.info("[feishu-bot] 大模型意图解析", {
            action: resolved.decision.action,
            confidence: resolved.decision.confidence,
            model: resolved.model,
          });
        }
      }
    } catch (error) {
      console.warn(
        "[feishu-bot] 大模型意图解析失败，已回退规则流程",
        error instanceof Error ? error.message : "未知错误",
      );
    }
  }
  if (command.kind === "receipt_registration_action") {
    const modulePermission = command.intent.module === "power"
      ? {
          moduleKey: "service-fee-snapshots",
          denied: "你的系统账号没有算力服务费对账单的修改权限，不能登记回款",
        }
      : command.intent.module === "cloud"
        ? {
          moduleKey: "huawei-cloud",
          denied: "你的系统账号没有华为云对账的修改权限，不能登记回款",
        }
        : {
          moduleKey: "settlement-projects",
          denied: "你的系统账号没有集采项目结算的修改权限，不能登记回款",
        };
    await requireModulePermission(user, modulePermission.moduleKey, "update", modulePermission.denied);
    await input.progress?.sendNow("已解析，正在核对回款金额、日期和对应单据，请稍候…");
    try {
      const plan = await resolveReceiptRegistrationPlan(command.intent);
      await createPendingReceiptRegistrationAction({
        eventId: input.eventId,
        messageId: input.messageId,
        openId: input.openId,
        chatId: input.chatId,
        plan,
        ttlMinutes: input.config.actionTtlMinutes,
      });
      if (existingConversation?.mode === RECEIPT_IMAGE_CONTEXT_MODE) {
        await clearConversation(input.openId, input.chatId);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : "回款登记准备失败";
      await respondText(input.openId, `回款登记未执行：${message}`);
      await setEventStatus(input.eventId, "failed", message.slice(0, 990));
    }
    return;
  }
  if (command.kind === "business_plan_action") {
    await input.progress?.sendNow("已解析，正在生成修改预览，请稍候…");
    try {
      const plan = await resolveBusinessPlan(command.intent);
      if (plan.entityType === "cloud_mapping") {
        await requireModulePermission(
          user,
          "huawei-cloud-mappings",
          "update",
          "你的系统账号没有华为云服务映射的修改权限，不能执行该操作",
        );
      } else if (plan.entityType === "cloud_row") {
        await requireModulePermission(
          user,
          "huawei-cloud",
          "update",
          "你的系统账号没有华为云对账的修改权限，不能执行该操作",
        );
      } else if (plan.module === "power") {
        await requireModulePermission(
          user,
          "service-fee-snapshots",
          "update",
          "你的系统账号没有算力服务费对账单的修改权限，不能执行该操作",
        );
      } else {
        await requireModulePermission(
          user,
          "settlement-projects",
          "update",
          "你的系统账号没有集采项目结算的修改权限，不能执行该操作",
        );
      }
      await createPendingBusinessPlanAction({
        eventId: input.eventId,
        messageId: input.messageId,
        openId: input.openId,
        chatId: input.chatId,
        plan,
        ttlMinutes: input.config.actionTtlMinutes,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "生成业务修改预览失败";
      await respondText(input.openId, `操作未执行：${message}`);
      await setEventStatus(input.eventId, "failed", message.slice(0, 990));
    }
    return;
  }
  if (command.kind === "crm_receipt_allocation_action") {
    await requireModulePermission(
      user,
      "huawei-cloud",
      "update",
      "你的系统账号没有华为云对账的修改权限，不能同步并分摊回款",
    );
    const periodLabel = command.intent.periods
      .map((period) => `${period.slice(0, 4)}-${period.slice(4, 6)}`)
      .join("、");
    await input.progress?.sendNow(
      `已解析，正在从 CRM/BI 同步 ${periodLabel} 回款并生成「${command.intent.customerQuery}」分摊预览，请稍候…`,
    );
    const preparation = await prepareCrmReceiptAllocationPlan({
      periods: command.intent.periods,
      customerQuery: command.intent.customerQuery,
      actor: user,
    });
    if (preparation.plan.items.length) {
      await createPendingCrmReceiptAllocationAction({
        eventId: input.eventId,
        messageId: input.messageId,
        openId: input.openId,
        chatId: input.chatId,
        plan: preparation.plan,
        ttlMinutes: input.config.actionTtlMinutes,
      });
      return;
    }
    await respondText(
      input.openId,
      formatCrmReceiptAllocationPreparationSummary(preparation, input.config.baseUrl),
    );
    await setEventStatus(input.eventId, "completed");
    return;
  }
  if (command.kind === "bot_query") {
    await handleBotQuery({
      eventId: input.eventId,
      openId: input.openId,
      intent: command.intent,
      config: input.config,
      user,
    });
    return;
  }
  if (command.kind === "unsupported_bi_receipt_sync") {
    await respondText(
      input.openId,
      "已收到。这个 CRM/BI 请求缺少明确的月份或客户，或属于机器人尚未开放的 CRM 写入操作，因此没有修改任何数据。\n目前可发送例如：「从 CRM 同步 2026年10月 Hengshan 的回款，并按系统建议分摊到账单实收」，机器人会先同步，再展示分摊确认卡片，确认后才写入。\n也可以在「华为云对账 → 账期发票（CRM）」页面手工同步和分摊。",
    );
    await setEventStatus(input.eventId, "completed");
    return;
  }
  if (command.kind === "huawei_cloud_batch" || command.kind === "huawei_cloud_row_invoice") {
    const parsed: ParsedHuaweiCloudBatch = command.kind === "huawei_cloud_batch"
      ? command.parsed
      : {
          originalMessage: command.message,
          items: [{ index: 1, text: command.message }],
          receiptIntents: [],
          invoiceIntents: [command.intent],
          unsupported: [],
        };
    await handleHuaweiCloudBatchCommand({
      eventId: input.eventId,
      messageId: input.messageId,
      openId: input.openId,
      chatId: input.chatId,
      parsed,
      user,
      config: input.config,
    });
    return;
  }
  if (command.kind === "local_invoice_action") {
    await handleLocalInvoiceCommand({
      eventId: input.eventId,
      messageId: input.messageId,
      openId: input.openId,
      chatId: input.chatId,
      intent: command.intent,
      user,
      config: input.config,
    });
    return;
  }
  if (command.kind === "cloud_receipt_action") {
    await requireModulePermission(
      user,
      "huawei-cloud",
      "update",
      "你的系统账号没有华为云对账的修改权限，不能执行该操作",
    );
    const plan = await resolveCloudReceiptPlan(command.intent);
    await createPendingCloudReceiptAction({
      eventId: input.eventId,
      messageId: input.messageId,
      openId: input.openId,
      chatId: input.chatId,
      plan,
      ttlMinutes: input.config.actionTtlMinutes,
    });
    return;
  }

  const conversation = existingConversation;
  let shouldResolveProject = command.kind === "select_project"
    || command.kind === "project_query"
    || Boolean(conversation && ["awaiting_file", "awaiting_project", "select_project"].includes(conversation.mode));
  if (!shouldResolveProject && command.kind === "unknown") {
    const preview = matchBotProjects(command.message, await loadMatchableProjects());
    shouldResolveProject = preview.kind !== "none";
  }
  if (!shouldResolveProject) {
    await respondText(
      input.openId,
      "我没有理解要执行的业务操作。目前支持项目/客户/发票查询、成本发票录入、本地/审批开票，以及算力、华为云、集采项目回款登记。发送“帮助”可查看示例。",
    );
    await setEventStatus(input.eventId, "completed");
    return;
  }

  await requireProjectPermission(user);
  await handleProjectQuery({
    eventId: input.eventId,
    message: command.message,
    projectNo: command.kind === "select_project" ? command.projectNo : "",
    openId: input.openId,
    chatId: input.chatId,
    user,
    conversation,
    config: input.config,
  });
}

async function handleTextMessage(input: {
  eventId: string;
  messageId: string;
  openId: string;
  chatId: string;
  content: string;
  config: ReturnType<typeof getFeishuBotConfig>;
}) {
  const progress = scheduleFeishuBotProgressFeedback({ openId: input.openId });
  const initialCommand = parseFeishuBotCommand(input.content);
  if (!["test", "help", "cancel_context"].includes(initialCommand.kind)) {
    await progress.sendNow("已收到，正在解析您的指令，请稍候…");
  }
  try {
    await handleTextMessageCore({ ...input, progress });
  } finally {
    progress.finish();
  }
}

function parseFileContent(content: string) {
  const parsed = parseJsonObject(content);
  return {
    fileKey: text(parsed?.file_key),
    fileName: text(parsed?.file_name),
  };
}

function friendlyPartyStatus(recognition: InvoiceRecognition) {
  const issuer = recognition.partyMatches?.issuerSupplier;
  const receiver = recognition.partyMatches?.receiverUnit;
  return {
    supplierMatched: issuer?.status === "matched",
    supplierStatus: issuer?.status ?? "unmatched",
    supplierName: issuer?.name ?? text(recognition.facts?.issuerName),
    supplierId: issuer?.id || text(recognition.matches?.issuerSupplierId),
    receiverMatched: receiver?.status === "matched",
    receiverStatus: receiver?.status ?? "unmatched",
    receiverName: receiver?.name ?? text(recognition.facts?.receiverName),
    receiverUnitId: receiver?.id || text(recognition.matches?.receiverUnitId),
  };
}

function numericValue(value: unknown) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function compactDecimal(value: number) {
  return String(Math.round(value * 100000) / 100000);
}

export function buildFeishuInvoicePayload(
  project: Row,
  recognition: InvoiceRecognition,
  supplierId: string,
  requestedBy: string,
) {
  const form = recognition.form;
  const invoiceDate = dateOnly(form.invoiceDate);
  if (!form.invoiceNo || !invoiceDate) throw new Error("发票号码或开票日期未识别");
  if (!form.amountExcludingTax || !form.invoiceTotal) throw new Error("发票未税金额或含税金额未识别");
  if (form.type && form.type !== "cost") throw new Error("该文件被识别为非成本发票");
  const amountExcludingTax = numericValue(form.amountExcludingTax);
  const invoiceTotal = numericValue(form.invoiceTotal);
  const taxAmount = numericValue(form.taxAmount) || Math.round((invoiceTotal - amountExcludingTax) * 100) / 100;
  if (amountExcludingTax <= 0 || invoiceTotal <= 0 || taxAmount < 0 || Math.abs(amountExcludingTax + taxAmount - invoiceTotal) > 0.011) {
    throw new Error("发票未税金额、税额和含税金额不一致");
  }
  const taxRate = numericValue(form.taxRate) || Math.round((taxAmount / amountExcludingTax) * 10000) / 100;
  return {
    type: "cost",
    accountPeriod: `${invoiceDate.slice(0, 7)}-01`,
    accountingDate: invoiceDate,
    companyEntityId: text(project.contractingUnitId),
    companyEntity: text(project.contractingUnitName),
    invoiceEntityId: supplierId,
    invoiceEntityType: "supplier",
    invoiceEntity: text(form.invoiceEntity),
    invoiceDate,
    invoiceNo: text(form.invoiceNo),
    taxUuid: text(form.taxUuid),
    invoiceTotal: numberText(form.invoiceTotal),
    amountExcludingTax: numberText(form.amountExcludingTax),
    taxAmount: compactDecimal(taxAmount),
    taxRate: compactDecimal(taxRate),
    currency: text(form.currency) || "USD",
    exchangeRate: numberText(form.exchangeRate, "1"),
    receivableDate: dateOnly(form.receivableDate) || addDays(invoiceDate, 30),
    actualReceiptDate: null,
    isPaid: false,
    isInvoiced: true,
    requestedBy,
  };
}

function amountText(value: unknown) {
  const number = Number(value);
  return Number.isFinite(number) ? number.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : text(value);
}

export function buildFeishuBotConfirmationCard(input: {
  token: string;
  project: Row;
  recognition: InvoiceRecognition;
  attachmentName: string;
  warnings: string[];
}) {
  const form = input.recognition.form;
  const warnings = input.warnings.length ? `\n**注意**\n${input.warnings.map((item) => `- ${item}`).join("\n")}` : "";
  return {
    config: { wide_screen_mode: true, update_multi: true },
    header: {
      template: "blue",
      title: { tag: "plain_text", content: "成本发票待确认" },
    },
    elements: [
      {
        tag: "div",
        text: {
          tag: "lark_md",
          content:
            `**项目**：${text(input.project.projectNo)} ${text(input.project.projectName)}\n` +
            `**供应商**：${text(form.invoiceEntity) || "-"}\n` +
            `**发票号**：${text(form.invoiceNo) || "-"}\n` +
            `**开票日期**：${dateOnly(form.invoiceDate) || "-"}\n` +
            `**未税金额**：${text(form.currency) || "-"} ${amountText(form.amountExcludingTax)}\n` +
            `**税额**：${text(form.currency) || "-"} ${amountText(form.taxAmount)}\n` +
            `**含税金额**：${text(form.currency) || "-"} ${amountText(form.invoiceTotal)}\n` +
            `**附件**：${input.attachmentName}${warnings}`,
        },
      },
      {
        tag: "action",
        actions: [
          {
            tag: "button",
            text: { tag: "plain_text", content: "确认录入" },
            type: "primary",
            value: { action: "confirm_cost_invoice", token: input.token },
          },
          {
            tag: "button",
            text: { tag: "plain_text", content: "取消" },
            type: "default",
            value: { action: "cancel_cost_invoice", token: input.token },
          },
        ],
      },
    ],
  };
}

async function createPendingInvoiceAction(input: {
  eventId: string;
  messageId: string;
  openId: string;
  chatId: string;
  project: Row;
  user: FeishuBotUser;
  recognition: InvoiceRecognition;
  fileName: string;
  fileType: string;
  bytes: Buffer;
  ttlMinutes: number;
}) {
  const invoicePayload = await prepareInvoicePayload({
    project: input.project,
    recognition: input.recognition,
    user: input.user,
  });

  const actionId = randomUUID();
  const token = randomUUID();
  const expiresAt = new Date(Date.now() + input.ttlMinutes * 60_000);
  await execute(
    `INSERT INTO merge_common_feishu_bot_actions
      (id,token,actionType,eventId,messageId,senderOpenId,chatId,projectId,projectNo,status,
       invoiceJson,attachmentName,attachmentType,attachmentSize,attachmentContent,recognitionJson,expiresAt)
     VALUES
      (:id,:token,'create_cost_invoice',:eventId,:messageId,:openId,:chatId,:projectId,:projectNo,'needs_confirmation',
       :invoiceJson,:fileName,:fileType,:fileSize,:attachmentContent,:recognitionJson,:expiresAt)`,
    {
      id: actionId,
      token,
      eventId: input.eventId,
      messageId: input.messageId,
      openId: input.openId,
      chatId: input.chatId,
      projectId: text(input.project.id),
      projectNo: text(input.project.projectNo),
      invoiceJson: JSON.stringify(invoicePayload),
      fileName: input.fileName,
      fileType: input.fileType,
      fileSize: input.bytes.length,
      attachmentContent: input.bytes,
      recognitionJson: JSON.stringify(input.recognition),
      expiresAt,
    },
  );
  const card = buildFeishuBotConfirmationCard({
    token,
    project: input.project,
    recognition: input.recognition,
    attachmentName: input.fileName,
    warnings: input.recognition.warnings,
  });
  const sent = await sendFeishuCardToUser(input.openId, card);
  if (!sent.ok) {
    await execute(
      "UPDATE merge_common_feishu_bot_actions SET status='failed',error=:error,attachmentContent=NULL WHERE id=:id",
      { id: actionId, error: sent.error.slice(0, 990) },
    );
    throw new Error(`确认卡片发送失败：${sent.error}`);
  }
  await setEventStatus(input.eventId, "confirmation");
  return actionId;
}

async function prepareInvoicePayload(input: {
  project: Row;
  recognition: InvoiceRecognition;
  user: FeishuBotUser;
}) {
  const match = friendlyPartyStatus(input.recognition);
  if (!match.supplierMatched || !match.supplierId) {
    throw new Error(`供应商未唯一匹配：${input.recognition.facts?.issuerName || match.supplierName || "未识别"}，请先在供应商档案中补全税号`);
  }
  if (!match.receiverMatched || !match.receiverUnitId) {
    throw new Error(`购买方未唯一匹配：${input.recognition.facts?.receiverName || match.receiverName || "未识别"}`);
  }
  if (match.receiverUnitId !== text(input.project.contractingUnitId)) {
    throw new Error("发票购买方与项目承接单位不一致");
  }
  const invoicePayload = buildFeishuInvoicePayload(input.project, input.recognition, match.supplierId, input.user.displayName);
  const taxUuid = text(invoicePayload.taxUuid);
  const invoiceNo = text(invoicePayload.invoiceNo);
  const invoiceNoKey = invoiceNo.toUpperCase().replace(/[^A-Z0-9]/g, "");
  const duplicate = await queryRows<Row>(
    `SELECT id,invoiceNo FROM merge_po_settlement_invoices
      WHERE projectId=:projectId AND (
        (:taxUuid<>'' AND taxUuid=:taxUuid) OR
        (:invoiceNoKey<>'' AND REPLACE(REPLACE(UPPER(invoiceNo),'/',''),'-','')=:invoiceNoKey
          AND type='cost' AND invoiceEntityId=:supplierId)
      ) LIMIT 1`,
    {
      projectId: text(input.project.id),
      taxUuid,
      invoiceNoKey,
      supplierId: match.supplierId,
    },
  );
  if (duplicate.length) throw new Error("该成本发票已经录入，无需重复提交");
  return invoicePayload;
}

async function createPendingInvoiceDraft(input: {
  eventId: string;
  messageId: string;
  openId: string;
  chatId: string;
  recognition: InvoiceRecognition;
  fileName: string;
  fileType: string;
  bytes: Buffer;
  ttlMinutes: number;
}) {
  const actionId = randomUUID();
  const token = randomUUID();
  const expiresAt = new Date(Date.now() + input.ttlMinutes * 60_000);
  await execute(
    `INSERT INTO merge_common_feishu_bot_actions
      (id,token,actionType,eventId,messageId,senderOpenId,chatId,status,
       attachmentName,attachmentType,attachmentSize,attachmentContent,recognitionJson,expiresAt)
     VALUES
      (:id,:token,'create_cost_invoice',:eventId,:messageId,:openId,:chatId,'awaiting_project',
       :fileName,:fileType,:fileSize,:attachmentContent,:recognitionJson,:expiresAt)`,
    {
      id: actionId,
      token,
      eventId: input.eventId,
      messageId: input.messageId,
      openId: input.openId,
      chatId: input.chatId,
      fileName: input.fileName,
      fileType: input.fileType,
      fileSize: input.bytes.length,
      attachmentContent: input.bytes,
      recognitionJson: JSON.stringify(input.recognition),
      expiresAt,
    },
  );
  return { actionId, token };
}

async function finalizePendingInvoiceDraft(input: {
  actionId: string;
  eventId: string;
  openId: string;
  chatId: string;
  project: Row;
  user: FeishuBotUser;
  ttlMinutes: number;
}) {
  const rows = await queryRows<Row>(
    "SELECT * FROM merge_common_feishu_bot_actions WHERE id=:actionId LIMIT 1",
    { actionId: input.actionId },
  );
  const action = rows[0];
  if (!action) throw new Error("待录入的发票上下文不存在，请重新发送发票文件");
  if (
    text(action.actionType) !== "create_cost_invoice"
    || text(action.status) !== "awaiting_project"
    || text(action.senderOpenId) !== input.openId
    || text(action.chatId) !== input.chatId
  ) {
    throw new Error("这张待录入发票已处理、取消或失效，请重新发送发票文件");
  }
  if (new Date(String(action.expiresAt)).getTime() <= Date.now()) {
    await execute(
      "UPDATE merge_common_feishu_bot_actions SET status='expired',completedAt=CURRENT_TIMESTAMP,attachmentContent=NULL WHERE id=:id",
      { id: input.actionId },
    );
    throw new Error("这张待录入发票已超过有效期，请重新发送发票文件");
  }
  const bytes = action.attachmentContent;
  if (!bytes || !Buffer.isBuffer(bytes)) throw new Error("发票临时附件已过期，请重新发送文件");
  const fileName = text(action.attachmentName);
  const projectContext = await getSettlementProjectIssueContext(text(input.project.id));
  const recognition = await recognizeInvoiceFile({
    projectId: text(input.project.id),
    direction: "cost",
    fileName,
    bytes,
    project: projectContext,
  });
  const invoicePayload = await prepareInvoicePayload({ project: input.project, recognition, user: input.user });
  const expiresAt = new Date(Date.now() + input.ttlMinutes * 60_000);
  const updated = await execute(
    `UPDATE merge_common_feishu_bot_actions
        SET eventId=:eventId,projectId=:projectId,projectNo=:projectNo,status='needs_confirmation',
            invoiceJson=:invoiceJson,recognitionJson=:recognitionJson,expiresAt=:expiresAt,
            confirmedAt=NULL,completedAt=NULL,error=NULL
      WHERE id=:id AND status='awaiting_project' AND senderOpenId=:openId AND chatId=:chatId`,
    {
      id: input.actionId,
      eventId: input.eventId,
      projectId: text(input.project.id),
      projectNo: text(input.project.projectNo),
      invoiceJson: JSON.stringify(invoicePayload),
      recognitionJson: JSON.stringify(recognition),
      expiresAt,
      openId: input.openId,
      chatId: input.chatId,
    },
  );
  if (Number((updated as { affectedRows?: number }).affectedRows ?? 0) !== 1) {
    throw new Error("这张待录入发票正在处理或已失效，请勿重复提交");
  }
  const card = buildFeishuBotConfirmationCard({
    token: text(action.token),
    project: input.project,
    recognition,
    attachmentName: fileName,
    warnings: recognition.warnings,
  });
  const sent = await sendFeishuCardToUser(input.openId, card);
  if (!sent.ok) {
    await execute(
      "UPDATE merge_common_feishu_bot_actions SET status='failed',error=:error,completedAt=CURRENT_TIMESTAMP,attachmentContent=NULL WHERE id=:id",
      { id: input.actionId, error: sent.error.slice(0, 990) },
    );
    throw new Error(`确认卡片发送失败：${sent.error}`);
  }
  await setEventStatus(input.eventId, "confirmation");
  return input.actionId;
}

async function handleFileMessage(input: {
  eventId: string;
  messageId: string;
  openId: string;
  chatId: string;
  content: string;
  config: ReturnType<typeof getFeishuBotConfig>;
}) {
  const user = await requireProjectPermission(await requireBotUser(input.openId));
  const conversation = await getConversation(input.openId, input.chatId);
  if (conversation && ["awaiting_project", "select_project"].includes(conversation.mode)) {
    await respondText(
      input.openId,
      conversation.mode === "awaiting_project"
        ? "还有一张已经识别的发票正在等待指定项目。请先回复项目名称、简称、编号或候选序号，也可以发送“取消”后重新上传。"
        : "请先回复要选择的项目序号或更完整的项目名称，再发送发票文件。",
    );
    await setEventStatus(input.eventId, "completed");
    return;
  }
  const parsed = parseFileContent(input.content);
  if (!parsed.fileKey || !parsed.fileName) throw new Error("未能从飞书文件消息中读取文件信息");
  if (!/\.(pdf|xml|ofd|xlsx|xls)$/i.test(parsed.fileName)) {
    throw new Error("目前支持PDF、XML、OFD和Excel发票，图片OCR暂未通过机器人开放");
  }
  await respondText(
    input.openId,
    conversation
      ? `已收到 ${parsed.fileName}，正在识别并匹配项目...`
      : `已收到 ${parsed.fileName}，正在识别发票信息...`,
  );
  const resource = await downloadFeishuMessageResource(input.messageId, parsed.fileKey, "file", input.config.maxFileBytes);
  if (!resource.bytes.length) throw new Error("下载到的发票文件为空");
  if (resource.bytes.length > input.config.maxFileBytes) {
    throw new Error(`发票文件超过${Math.round(input.config.maxFileBytes / 1024 / 1024)}MB限制`);
  }

  if (!conversation) {
    const recognition = await recognizeInvoiceFile({
      direction: "cost",
      fileName: parsed.fileName,
      bytes: resource.bytes,
    });
    const draft = await createPendingInvoiceDraft({
      eventId: input.eventId,
      messageId: input.messageId,
      openId: input.openId,
      chatId: input.chatId,
      recognition,
      fileName: parsed.fileName,
      fileType: resource.contentType,
      bytes: resource.bytes,
      ttlMinutes: input.config.actionTtlMinutes,
    });
    await saveConversation({
      openId: input.openId,
      chatId: input.chatId,
      mode: "awaiting_project",
      pendingActionId: draft.actionId,
      ttlMinutes: input.config.actionTtlMinutes,
    });
    const prompt = await respondText(input.openId, formatPendingInvoicePrompt(parsed.fileName, recognition));
    if (!prompt.ok) {
      await cancelPendingDraftAction(draft.actionId, "发票项目选择提示发送失败");
      await clearConversation(input.openId, input.chatId);
      throw new Error(`项目选择提示发送失败：${prompt.error}`);
    }
    await setEventStatus(input.eventId, "completed");
    return;
  }

  const project = await findProjectById(text(conversation.projectId))
    || await findProject(text(conversation.projectNo));
  if (!project) throw new Error(`项目 ${text(conversation.projectNo)} 不存在`);
  assertProjectCanReceiveInvoice(project);
  const recognition = await recognizeInvoiceFile({
    projectId: text(project.id),
    direction: "cost",
    fileName: parsed.fileName,
    bytes: resource.bytes,
    project: await getSettlementProjectIssueContext(text(project.id)),
  });
  await createPendingInvoiceAction({
    eventId: input.eventId,
    messageId: input.messageId,
    openId: input.openId,
    chatId: input.chatId,
    project,
    user,
    recognition,
    fileName: parsed.fileName,
    fileType: resource.contentType,
    bytes: resource.bytes,
    ttlMinutes: input.config.actionTtlMinutes,
  });
}

async function handleImageMessage(input: {
  eventId: string;
  messageId: string;
  openId: string;
  chatId: string;
  content: string;
  config: ReturnType<typeof getFeishuBotConfig>;
}) {
  const parsed = parseJsonObject(input.content);
  const imageKey = text(parsed?.image_key);
  if (!imageKey) throw new Error("未能从飞书图片消息中读取 image_key");
  await respondText(input.openId, "已收到图片，正在识别回款金额、日期和回款编号，请稍候…");
  const resource = await downloadFeishuMessageResource(
    input.messageId,
    imageKey,
    "image",
    input.config.maxFileBytes,
  );
  if (!resource.bytes.length) throw new Error("下载到的图片为空");
  if (resource.bytes.length > input.config.maxFileBytes) {
    throw new Error(`图片超过${Math.round(input.config.maxFileBytes / 1024 / 1024)}MB限制`);
  }
  const today = localDateInMexico();
  const facts = await extractReceiptImageFacts({
    bytes: resource.bytes,
    contentType: resource.contentType,
    today,
  });
  if (!facts || (!facts.amount && !facts.receiptDate && !facts.bankSerialNo && !facts.customerQuery && !facts.projectQuery && !facts.snapshotNo)) {
    await respondText(input.openId, "图片中没有识别到可用的回款信息。请换一张清晰的到账凭证，或直接发送文字指令。");
    await setEventStatus(input.eventId, "completed");
    return;
  }
  const intent = buildReceiptIntentFromImageFacts(facts, {
    today,
    message: "图片识别回款",
  });
  if (intent) {
    const user = await getBotUser(input.openId);
    if (!user) throw new Error("当前飞书账号尚未绑定Cloud业务系统账号，请先在系统中完成绑定");
    const modulePermission = intent.module === "power"
      ? { moduleKey: "service-fee-snapshots", denied: "你的系统账号没有算力服务费对账单的修改权限，不能登记回款" }
      : intent.module === "cloud"
        ? { moduleKey: "huawei-cloud", denied: "你的系统账号没有华为云对账的修改权限，不能登记回款" }
        : { moduleKey: "settlement-projects", denied: "你的系统账号没有集采项目结算的修改权限，不能登记回款" };
    await requireModulePermission(user, modulePermission.moduleKey, "update", modulePermission.denied);
    await respondText(input.openId, "已识别图片信息，正在核对回款对象并生成确认卡片…");
    try {
      const plan = await resolveReceiptRegistrationPlan(intent);
      await createPendingReceiptRegistrationAction({
        eventId: input.eventId,
        messageId: input.messageId,
        openId: input.openId,
        chatId: input.chatId,
        plan,
        ttlMinutes: input.config.actionTtlMinutes,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "图片回款登记准备失败";
      await respondText(input.openId, `图片已识别，但回款登记未执行：${message}`);
      await setEventStatus(input.eventId, "failed", message.slice(0, 990));
    }
    return;
  }
  await saveConversation({
    openId: input.openId,
    chatId: input.chatId,
    mode: RECEIPT_IMAGE_CONTEXT_MODE,
    receiptImageFacts: facts,
    ttlMinutes: input.config.actionTtlMinutes,
  });
  const factsText = formatReceiptImageFacts(facts);
  await respondText(
    input.openId,
    `已从图片识别到：\n${factsText || "部分回款信息"}\n\n请再回复一句业务归属，例如：\n` +
    "「算力 FWF-CL-USD202609 已回款」\n" +
    "「华为云 202609 Hengshan 已回款」\n" +
    "「集采 项目名称或PJ编号 已回款」\n" +
    "如需覆盖图片中的金额、日期或编号，也可以直接在回复里写明。",
  );
  await setEventStatus(input.eventId, "completed");
}

async function sendHuaweiCloudBatchResultCard(input: {
  openId: string;
  token: string;
  result: HuaweiCloudBatchExecutionResult;
}) {
  const sent = await sendFeishuCardToUser(
    input.openId,
    buildHuaweiCloudBatchResultCard({ token: input.token, result: input.result }),
  );
  if (sent.ok) return;
  const summaries = [
    ...input.result.receiptResults.map((item) => (
      item.ok
        ? `实收 ${item.period}/${item.customerQuery}：${item.summary || "成功"}`
        : `实收 ${item.period}/${item.customerQuery} 失败：${item.error || "未知错误"}`
    )),
    ...input.result.invoiceResults.map((item) => (
      item.ok
        ? `开票 ${item.period}/${item.customerQuery}：${item.invoiceNo || "-"}，${item.sent ? "PDF已发送" : `发送失败：${item.error || "未知错误"}`}`
        : `开票 ${item.period}/${item.customerQuery} 失败：${item.error || "未知错误"}`
    )),
  ];
  await respondText(input.openId, summaries.join("\n") || "华为云操作已结束");
}

async function processMessageEventById(id: string) {
  const rows = await queryRows<Row>(
    `SELECT * FROM merge_common_feishu_bot_events WHERE id=:id LIMIT 1`,
    { id },
  );
  const record = rows[0];
  if (!record || !["queued", "failed"].includes(text(record.status))) return;
  await setEventStatus(id, "processing");
  const payload = parseJsonObject(record.payloadJson) ?? {};
  const event = (payload.event && typeof payload.event === "object" ? payload.event : {}) as FeishuBotMessageEvent;
  const openId = text(event.sender?.sender_id?.open_id);
  const chatId = text(event.message?.chat_id);
  const messageId = text(event.message?.message_id);
  const senderType = text(event.sender?.sender_type);
  const chatType = text(event.message?.chat_type);
  try {
    if (senderType === "bot") {
      await setEventStatus(id, "ignored");
      return;
    }
    if (!openId) throw new Error("消息事件缺少发送人 open_id");
    if (chatType !== "p2p") {
      await respondText(openId, "目前仅支持在机器人私聊中使用成本发票录入和华为云对账更新。");
      await setEventStatus(id, "completed");
      return;
    }
    const messageType = text(event.message?.message_type);
    const content = text(event.message?.content);
    const config = getFeishuBotConfig();
    if (messageType === "text") {
      await handleTextMessage({
        eventId: id,
        messageId,
        openId,
        chatId,
        content: parseCommandContent(content),
        config,
      });
      return;
    }
    if (messageType === "file") {
      await handleFileMessage({
        eventId: id,
        messageId,
        openId,
        chatId,
        content,
        config,
      });
      return;
    }
    if (messageType === "image") {
      await handleImageMessage({
        eventId: id,
        messageId,
        openId,
        chatId,
        content,
        config,
      });
      return;
    }
    await respondText(openId, "目前支持文字指令、回款图片，以及PDF/XML/OFD/Excel发票文件。");
    await setEventStatus(id, "completed");
  } catch (error) {
    const message = error instanceof Error ? error.message : "消息处理失败";
    if (openId) await respondText(openId, `处理失败：${message}`);
    await setEventStatus(id, "failed", message.slice(0, 990));
    throw error;
  }
}

type ApprovalBotResult = {
  instanceCode?: string;
  approvalId?: string;
  approvalCode?: string;
  approvalStatus?: string;
  serialNumber?: string;
  rejectReason?: string;
  sentInvoiceId?: string;
  sent?: boolean;
  fileName?: string;
  error?: string;
  botActionStatus?: string;
};

async function processApprovalInvoiceAction(input: {
  action: Row;
  user: FeishuBotUser;
  openId: string;
  forceNotify: boolean;
  forceSend?: boolean;
}) {
  const action = input.action;
  const actionId = text(action.id);
  const token = text(action.token);
  const prior = parseJsonObject(action.resultJson) as ApprovalBotResult | null;
  let instanceCode = text(prior?.instanceCode);

  if (!instanceCode) {
    const plan = parseJsonObject(action.payloadJson) as LocalInvoiceIssuePlan | null;
    if (!plan || plan.actionType !== LOCAL_INVOICE_ACTION_TYPE || plan.mode !== "approval") {
      throw new Error("待发起的审批开票数据无效，请重新发起");
    }
    const executed = await executeApprovalInvoiceIssuePlan({
      plan,
      user: input.user,
      starterOpenId: input.openId,
      actionId,
    });
    instanceCode = executed.instanceCode;
    const result: ApprovalBotResult = {
      instanceCode,
      approvalId: executed.approvalId,
      approvalCode: executed.approvalCode,
      approvalStatus: "pending",
      serialNumber: "",
      botActionStatus: "approval_pending",
    };
    await execute(
      `UPDATE merge_common_feishu_bot_actions
          SET status='approval_pending',resultJson=:resultJson,error=NULL
        WHERE id=:id`,
      { id: actionId, resultJson: JSON.stringify(result) },
    );
    await execute(
      "UPDATE merge_common_feishu_bot_events SET status='completed',error=NULL,completedAt=CURRENT_TIMESTAMP WHERE id=:eventId",
      { eventId: text(action.eventId) },
    );
    await recordOperationLog({
      actor: input.user,
      domainKey: "po",
      moduleKey: "invoices",
      action: "submit_approval",
      entityType: "invoice-approval",
      entityId: executed.approvalId || instanceCode,
      requestId: `feishu-bot:${actionId}`,
      detail: {
        result: "success",
        source: "feishu-bot",
        projectNo: text(action.projectNo),
        instanceCode,
        existing: executed.existing,
      },
    });
    await sendFeishuCardToUser(
      input.openId,
      buildApprovalInvoiceSubmittedCard({
        token,
        instanceCode,
        approvalId: executed.approvalId,
      }),
    );
    return;
  }

  let syncError = "";
  try {
    await syncInvoiceApproval(instanceCode);
  } catch (error) {
    syncError = error instanceof Error ? error.message : "同步审批状态失败";
  }
  const rows = await queryRows<Row>(
    `SELECT id,instanceCode,serialNumber,status,rejectReason,invoiceId,syncError
       FROM merge_common_feishu_approvals
      WHERE instanceCode=:instanceCode LIMIT 1`,
    { instanceCode },
  );
  const approval = rows[0];
  if (!approval) throw new Error(`未找到审批台账：${instanceCode}`);
  const approvalStatus = text(approval.status) || "pending";
  const previousStatus = text(prior?.approvalStatus) || "pending";
  const invoiceId = text(approval.invoiceId);
  let invoice: Row | null = null;
  let fileName = "";
  let sent: boolean | undefined;
  let sendError = "";
  let actionStatus = approvalStatus === "pending"
    ? "approval_pending"
    : approvalStatus === "returned"
      ? "approval_returned"
      : approvalStatus === "approved"
        ? "approved_waiting_file"
        : approvalStatus === "rejected"
          ? "approval_rejected"
          : approvalStatus === "canceled"
            ? "approval_canceled"
            : "approval_pending";

  if (approvalStatus === "approved" && invoiceId) {
    const alreadySent = !input.forceSend && previousStatus === "completed" && text(prior?.sentInvoiceId) === invoiceId;
    actionStatus = "issued_send_failed";
    try {
      const loaded = await readIssuedInvoiceForSending(invoiceId);
      invoice = loaded.invoice;
      fileName = loaded.file.fileName;
      if (alreadySent) {
        sent = true;
        actionStatus = "completed";
      } else {
        const sentResult = await sendFeishuFileToUser(input.openId, {
          bytes: loaded.file.bytes,
          fileName: loaded.file.fileName,
          fileType: loaded.file.contentType,
        });
        sent = sentResult.ok;
        actionStatus = sentResult.ok ? "completed" : "issued_send_failed";
        if (!sentResult.ok) sendError = sentResult.error;
      }
    } catch (error) {
      sendError = error instanceof Error ? error.message : "读取或发送审批回传发票失败";
      actionStatus = "issued_send_failed";
    }
  }
  const result: ApprovalBotResult = {
    instanceCode,
    approvalId: text(prior?.approvalId) || text(approval.id),
    approvalCode: text(prior?.approvalCode),
    approvalStatus: actionStatus === "completed" ? "completed" : approvalStatus,
    serialNumber: text(approval.serialNumber),
    rejectReason: text(approval.rejectReason),
    ...(invoiceId ? { sentInvoiceId: invoiceId } : {}),
    ...(sent !== undefined ? { sent } : {}),
    ...(fileName ? { fileName } : {}),
    ...(sendError || syncError || text(approval.syncError)
      ? { error: sendError || syncError || text(approval.syncError) }
      : {}),
    botActionStatus: actionStatus,
  };
  await execute(
    `UPDATE merge_common_feishu_bot_actions
        SET status=:status,resultInvoiceId=:invoiceId,resultJson=:resultJson,error=:error
      WHERE id=:id`,
    {
      id: actionId,
      status: actionStatus,
      invoiceId: invoiceId || null,
      resultJson: JSON.stringify(result),
      error: result.error ? result.error.slice(0, 990) : null,
    },
  );
  const stateChanged = previousStatus !== result.approvalStatus
    || actionStatus !== text(prior?.botActionStatus)
    || Boolean(result.error && prior?.error !== result.error);
  if (input.forceNotify || stateChanged) {
    await sendFeishuCardToUser(
      input.openId,
      buildApprovalInvoiceStatusCard({
        token,
        instanceCode,
        serialNumber: text(approval.serialNumber),
        status: actionStatus === "completed" ? "completed" : approvalStatus,
        rejectReason: text(approval.rejectReason),
        invoice,
        fileName,
        sent,
        error: result.error,
        link: action.projectId
          ? `${getFeishuBotConfig().baseUrl}/po/settlement-projects/${encodeURIComponent(text(action.projectId))}`
          : undefined,
      }),
    );
  }
}

async function processCardActionById(id: string) {
  const rows = await queryRows<Row>(
    "SELECT * FROM merge_common_feishu_bot_actions WHERE id=:id LIMIT 1",
    { id },
  );
  const action = rows[0];
  if (!action || text(action.status) !== "processing") return;
  const openId = text(action.senderOpenId);
  const isInvoiceIssueAction = text(action.actionType) === LOCAL_INVOICE_ACTION_TYPE;
  const isCloudReceiptAction = text(action.actionType) === CLOUD_RECEIPT_ACTION_TYPE;
  const isCloudBatchAction = text(action.actionType) === HUAWEI_CLOUD_BATCH_ACTION_TYPE;
  const isCrmReceiptAllocationAction = text(action.actionType) === CRM_RECEIPT_ALLOCATION_ACTION_TYPE;
  const isCloudOwnerBulkAction = text(action.actionType) === CLOUD_OWNER_BULK_ACTION_TYPE;
  const isBusinessPlanAction = text(action.actionType) === BUSINESS_PLAN_ACTION_TYPE;
  const isReceiptRegistrationAction = text(action.actionType) === RECEIPT_REGISTRATION_ACTION_TYPE;
  try {
    const user = await requireBotUser(openId);
    if (isReceiptRegistrationAction) {
      const plan = parseJsonObject(action.payloadJson) as ReceiptRegistrationPlan | null;
      if (!plan || plan.actionType !== RECEIPT_REGISTRATION_ACTION_TYPE) {
        throw new Error("待确认的回款登记计划无效");
      }
      if (plan.module === "power") {
        await requireModulePermission(
          user,
          "service-fee-snapshots",
          "update",
          "你的系统账号没有算力服务费对账单的修改权限，不能登记回款",
        );
      } else if (plan.module === "cloud") {
        await requireModulePermission(
          user,
          "huawei-cloud",
          "update",
          "你的系统账号没有华为云对账的修改权限，不能登记回款",
        );
      } else {
        await requireModulePermission(
          user,
          "settlement-projects",
          "update",
          "你的系统账号没有集采项目结算的修改权限，不能登记回款",
        );
      }
      await respondText(openId, "已确认，正在登记回款信息，完成后会在这里通知您。");
      const result = await executeReceiptRegistrationPlan(plan, user, id);
      await execute(
        `UPDATE merge_common_feishu_bot_actions
            SET status='completed',resultJson=:resultJson,error=NULL,completedAt=CURRENT_TIMESTAMP
          WHERE id=:id`,
        { id, resultJson: JSON.stringify(result) },
      );
      await execute(
        "UPDATE merge_common_feishu_bot_events SET status='completed',error=NULL,completedAt=CURRENT_TIMESTAMP WHERE id=:eventId",
        { eventId: text(action.eventId) },
      );
      await respondText(openId, formatReceiptRegistrationResult(result));
      return;
    }
    if (isCloudOwnerBulkAction) {
      await requireModulePermission(
        user,
        "huawei-cloud-mappings",
        "update",
        "你的系统账号没有华为云服务映射的修改权限，不能批量修改负责人",
      );
      const plan = parseJsonObject(action.payloadJson) as CloudOwnerBulkPlan | null;
      if (!plan || plan.actionType !== CLOUD_OWNER_BULK_ACTION_TYPE) {
        throw new Error("待确认的华为云负责人计划无效");
      }
      await respondText(openId, "已确认，正在执行华为云负责人修改，完成后会在这里通知您。");
      const result = await executeCloudOwnerBulkPlan(plan, user);
      await execute(
        `UPDATE merge_common_feishu_bot_actions
            SET status='completed',resultJson=:resultJson,error=NULL,completedAt=CURRENT_TIMESTAMP
          WHERE id=:id`,
        { id, resultJson: JSON.stringify(result) },
      );
      await execute(
        "UPDATE merge_common_feishu_bot_events SET status='completed',error=NULL,completedAt=CURRENT_TIMESTAMP WHERE id=:eventId",
        { eventId: text(action.eventId) },
      );
      await respondText(openId, formatCloudOwnerBulkExecutionResult(result, getFeishuBotConfig().baseUrl));
      return;
    }
    if (isBusinessPlanAction) {
      const plan = parseJsonObject(action.payloadJson) as BusinessPlan | null;
      if (!plan || plan.actionType !== BUSINESS_PLAN_ACTION_TYPE) {
        throw new Error("待确认的业务修改计划无效");
      }
      if (plan.entityType === "cloud_mapping") {
        await requireModulePermission(
          user,
          "huawei-cloud-mappings",
          "update",
          "你的系统账号没有华为云服务映射的修改权限，不能执行该操作",
        );
      } else if (plan.entityType === "cloud_row") {
        await requireModulePermission(
          user,
          "huawei-cloud",
          "update",
          "你的系统账号没有华为云对账的修改权限，不能执行该操作",
        );
      } else if (plan.module === "power") {
        await requireModulePermission(
          user,
          "service-fee-snapshots",
          "update",
          "你的系统账号没有算力服务费对账单的修改权限，不能执行该操作",
        );
      } else {
        await requireModulePermission(
          user,
          "settlement-projects",
          "update",
          "你的系统账号没有集采项目结算的修改权限，不能执行该操作",
        );
      }
      await respondText(openId, "已确认，正在执行修改，完成后会在这里通知您。");
      const result = await executeBusinessPlan(plan, user);
      await execute(
        `UPDATE merge_common_feishu_bot_actions
            SET status='completed',resultJson=:resultJson,error=NULL,completedAt=CURRENT_TIMESTAMP
          WHERE id=:id`,
        { id, resultJson: JSON.stringify(result) },
      );
      await execute(
        "UPDATE merge_common_feishu_bot_events SET status='completed',error=NULL,completedAt=CURRENT_TIMESTAMP WHERE id=:eventId",
        { eventId: text(action.eventId) },
      );
      await respondText(openId, formatBusinessPlanExecutionResult(result, getFeishuBotConfig().baseUrl));
      return;
    }
    if (isCrmReceiptAllocationAction) {
      await requireModulePermission(
        user,
        "huawei-cloud",
        "update",
        "你的系统账号没有华为云对账的修改权限，不能确认回款分摊",
      );
      const plan = parseJsonObject(action.payloadJson) as CrmReceiptAllocationPlan | null;
      if (!plan || plan.actionType !== CRM_RECEIPT_ALLOCATION_ACTION_TYPE) {
        throw new Error("待确认的 CRM 回款分摊计划无效");
      }
      const result = await executeCrmReceiptAllocationPlan({
        plan,
        actor: user,
        actionId: id,
      });
      const status = result.ok ? "completed" : "failed";
      const error = result.ok ? null : result.errors.join("；").slice(0, 990) || "回款分摊未完成";
      await execute(
        `UPDATE merge_common_feishu_bot_actions
            SET status=:status,resultJson=:resultJson,error=:error,
                completedAt=CASE WHEN :status IN ('completed','failed') THEN CURRENT_TIMESTAMP ELSE completedAt END
          WHERE id=:id`,
        { id, status, resultJson: JSON.stringify(result), error },
      );
      await execute(
        "UPDATE merge_common_feishu_bot_events SET status=:status,error=:error,completedAt=CURRENT_TIMESTAMP WHERE id=:eventId",
        { eventId: text(action.eventId), status: result.ok ? "completed" : "failed", error },
      );
      await respondText(
        openId,
        formatCrmReceiptAllocationExecutionResult(result, getFeishuBotConfig().baseUrl),
      );
      return;
    }
    if (isInvoiceIssueAction) {
      const issuePlan = parseJsonObject(action.payloadJson) as LocalInvoiceIssuePlan | null;
      if (issuePlan?.mode === "approval") {
        const priorResult = parseJsonObject(action.resultJson) as ApprovalBotResult | null;
        await requireInvoicePermission(user, priorResult?.instanceCode ? "view" : "create");
        const selectionMode = text(parseJsonObject(action.selectionJson)?.mode);
        try {
          await processApprovalInvoiceAction({
            action,
            user,
            openId,
            forceNotify: selectionMode === "approval_sync" || selectionMode === "resend",
            forceSend: selectionMode === "resend",
          });
        } catch (error) {
          const message = error instanceof Error ? error.message : "飞书审批开票失败";
          const prior = parseJsonObject(action.resultJson) as ApprovalBotResult | null;
          const nextStatus = prior?.instanceCode ? text(prior.botActionStatus) || "approval_pending" : "failed";
          await execute(
            `UPDATE merge_common_feishu_bot_actions
                SET status=:status,error=:error,selectionJson=NULL
              WHERE id=:id`,
            { id, status: nextStatus, error: message.slice(0, 990) },
          );
          if (!prior?.instanceCode) {
            await execute(
              "UPDATE merge_common_feishu_bot_events SET status='failed',error=:error,completedAt=CURRENT_TIMESTAMP WHERE id=:eventId",
              { eventId: text(action.eventId), error: message.slice(0, 990) },
            );
          }
          await respondText(openId, `飞书审批开票失败：${message}`);
        }
        return;
      }
    }
    if (isCloudBatchAction) {
      const selectionValue = parseJsonObject(action.selectionJson);
      const resendOnly = text(selectionValue?.mode) === "resend";
      const priorResult = parseJsonObject(action.resultJson) as HuaweiCloudBatchExecutionResult | null;
      if (resendOnly) {
        await requireInvoicePermission(user, "view");
        if (!priorResult || !Array.isArray(priorResult.invoiceResults) || !priorResult.invoiceResults.some((item) => item.invoiceId)) {
          throw new Error("没有可重新发送的发票文件");
        }
        const result = await resendHuaweiCloudBatchInvoices({ result: priorResult, openId });
        const issued = result.invoiceResults.filter((item) => item.ok && item.invoiceId);
        const sendFailed = issued.some((item) => item.sent === false);
        const status = result.ok ? "completed" : sendFailed ? "issued_send_failed" : "failed";
        const invoiceId = issued[0]?.invoiceId ?? null;
        const error = result.ok ? null : result.errors.join("；") || "部分操作未完成";
        await execute(
          `UPDATE merge_common_feishu_bot_actions
              SET status=:status,resultInvoiceId=:invoiceId,resultJson=:resultJson,error=:error,
                  completedAt=CASE WHEN :status IN ('completed','failed') THEN CURRENT_TIMESTAMP ELSE completedAt END
            WHERE id=:id`,
          { id, status, invoiceId, resultJson: JSON.stringify(result), error: error ? error.slice(0, 990) : null },
        );
        await execute(
          "UPDATE merge_common_feishu_bot_events SET status='completed',error=:error,completedAt=CURRENT_TIMESTAMP WHERE id=:eventId",
          { eventId: text(action.eventId), error: error ? error.slice(0, 990) : null },
        );
        await sendHuaweiCloudBatchResultCard({ openId, token: text(action.token), result });
        return;
      }

      const plan = parseJsonObject(action.payloadJson) as HuaweiCloudBatchPlan | null;
      if (!plan || plan.actionType !== HUAWEI_CLOUD_BATCH_ACTION_TYPE) {
        throw new Error("待确认的华为云操作数据无效");
      }
      if (!Array.isArray(plan.receiptPlans) || !Array.isArray(plan.invoicePlans)) {
        throw new Error("待确认的华为云操作数据不完整");
      }
      if (plan.receiptPlans.length) {
        await requireModulePermission(
          user,
          "huawei-cloud",
          "update",
          "你的系统账号没有华为云对账的修改权限，不能执行收款登记",
        );
      }
      if (plan.invoicePlans.length) await requireInvoicePermission(user, "create");
      const result = await executeHuaweiCloudBatchPlan({
        plan,
        actor: user,
        openId,
        actionId: id,
      });
      const issued = result.invoiceResults.filter((item) => item.ok && item.invoiceId);
      const sendFailed = issued.some((item) => item.sent === false);
      const status = result.ok ? "completed" : sendFailed ? "issued_send_failed" : "failed";
      const invoiceId = issued[0]?.invoiceId ?? null;
      const error = result.ok ? null : result.errors.join("；") || "部分操作未完成";
      await execute(
        `UPDATE merge_common_feishu_bot_actions
            SET status=:status,resultInvoiceId=:invoiceId,resultJson=:resultJson,error=:error,
                completedAt=CASE WHEN :status IN ('completed','failed') THEN CURRENT_TIMESTAMP ELSE completedAt END
          WHERE id=:id`,
        { id, status, invoiceId, resultJson: JSON.stringify(result), error: error ? error.slice(0, 990) : null },
      );
      await execute(
        "UPDATE merge_common_feishu_bot_events SET status='completed',error=:error,completedAt=CURRENT_TIMESTAMP WHERE id=:eventId",
        { eventId: text(action.eventId), error: error ? error.slice(0, 990) : null },
      );
      await sendHuaweiCloudBatchResultCard({ openId, token: text(action.token), result });
      return;
    }
    if (isInvoiceIssueAction) {
      const existingInvoiceId = text(action.resultInvoiceId);
      await requireInvoicePermission(user, existingInvoiceId ? "view" : "create");
      let invoiceId = existingInvoiceId;
      let issued: Awaited<ReturnType<typeof executeLocalInvoiceIssuePlan>> | null = null;
      if (!invoiceId) {
        const plan = parseJsonObject(action.payloadJson) as LocalInvoiceIssuePlan | null;
        if (!plan || plan.actionType !== LOCAL_INVOICE_ACTION_TYPE) {
          throw new Error("待确认的开票数据无效，请重新发起");
        }
        issued = await executeLocalInvoiceIssuePlan({ plan, user, actionId: id });
        invoiceId = issued.invoiceId;
        await execute(
          `UPDATE merge_common_feishu_bot_actions
              SET status='issued_send_failed',resultInvoiceId=:invoiceId,resultJson=:resultJson,error=NULL
            WHERE id=:id`,
          {
            id,
            invoiceId,
            resultJson: JSON.stringify({
              invoiceNo: text(issued.invoice.invoiceNo),
              currency: text(issued.invoice.currency),
              amountIncludingTax: text(issued.invoice.amountIncludingTax),
              fileName: issued.file.fileName,
            }),
          },
        );
        await recordOperationLog({
          actor: user,
          domainKey: "po",
          moduleKey: "invoices",
          action: "create",
          entityType: "invoice",
          entityId: invoiceId,
          requestId: `feishu-bot:${id}`,
          detail: {
            result: "success",
            source: "feishu-bot",
            projectNo: text(action.projectNo),
            invoiceNo: text(issued.invoice.invoiceNo),
            currency: text(issued.invoice.currency),
            amountIncludingTax: text(issued.invoice.amountIncludingTax),
          },
        });
      }
      const loaded = issued
        ? { invoice: issued.invoice, file: issued.file }
        : await readIssuedInvoiceForSending(invoiceId);
      const sent = await sendFeishuFileToUser(openId, {
        bytes: loaded.file.bytes,
        fileName: loaded.file.fileName,
        fileType: loaded.file.contentType,
      });
      if (!sent.ok) {
        const resultJson = {
          invoiceNo: text(loaded.invoice.invoiceNo),
          currency: text(loaded.invoice.currency),
          amountIncludingTax: text(loaded.invoice.amountIncludingTax),
          fileName: loaded.file.fileName,
          sendError: sent.error,
        };
        await execute(
          `UPDATE merge_common_feishu_bot_actions
              SET status='issued_send_failed',resultJson=:resultJson,error=:error
            WHERE id=:id`,
          { id, resultJson: JSON.stringify(resultJson), error: sent.error.slice(0, 990) },
        );
        await execute(
          "UPDATE merge_common_feishu_bot_events SET status='completed',error=:error,completedAt=CURRENT_TIMESTAMP WHERE id=:eventId",
          { eventId: text(action.eventId), error: sent.error.slice(0, 990) },
        );
        const failureCard = buildLocalInvoiceResultCard({
          token: text(action.token),
          invoice: loaded.invoice,
          fileName: loaded.file.fileName,
          sent: false,
          error: sent.error,
        });
        const cardResult = await sendFeishuCardToUser(openId, failureCard);
        if (!cardResult.ok) {
          await respondText(
            openId,
            `发票 ${text(loaded.invoice.invoiceNo)} 已开具，但PDF发送失败：${sent.error}。请回复“重发发票 ${text(loaded.invoice.invoiceNo)}”。`,
          );
        }
        return;
      }
      const resultJson = {
        invoiceNo: text(loaded.invoice.invoiceNo),
        currency: text(loaded.invoice.currency),
        amountIncludingTax: text(loaded.invoice.amountIncludingTax),
        fileName: loaded.file.fileName,
        fileKey: sent.fileKey,
        messageId: sent.messageId,
      };
      await execute(
        `UPDATE merge_common_feishu_bot_actions
            SET status='completed',resultJson=:resultJson,completedAt=CURRENT_TIMESTAMP,error=NULL
          WHERE id=:id`,
        { id, resultJson: JSON.stringify(resultJson) },
      );
      await execute(
        "UPDATE merge_common_feishu_bot_events SET status='completed',error=NULL,completedAt=CURRENT_TIMESTAMP WHERE id=:eventId",
        { eventId: text(action.eventId) },
      );
      const cardResult = await sendFeishuCardToUser(
        openId,
        buildLocalInvoiceResultCard({
          token: text(action.token),
          invoice: loaded.invoice,
          fileName: loaded.file.fileName,
          sent: true,
        }),
      );
      if (!cardResult.ok) {
        await respondText(
          openId,
          `发票 ${text(loaded.invoice.invoiceNo)} 已开具并发送PDF。查看记录：${getFeishuBotConfig().baseUrl}/invoices?keyword=${encodeURIComponent(text(loaded.invoice.invoiceNo))}`,
        );
      }
      return;
    }
    if (isCloudReceiptAction) {
      await requireModulePermission(
        user,
        "huawei-cloud",
        "update",
        "你的系统账号没有华为云对账的修改权限，不能执行该操作",
      );
      const plan = parseJsonObject(action.payloadJson) as CloudReceiptPlan | null;
      if (!plan || plan.actionType !== CLOUD_RECEIPT_ACTION_TYPE || !Array.isArray(plan.operations)) {
        throw new Error("待确认的华为云对账操作数据无效");
      }
      const selectionValue = parseJsonObject(action.selectionJson);
      const selection: CloudReceiptSelection = text(selectionValue?.scope) === "row"
        ? { scope: "row", rowId: text(selectionValue?.rowId) }
        : { scope: "all" };
      const result = await executeCloudReceiptPlan(plan, selection, user, id);
      await execute(
        `UPDATE merge_common_feishu_bot_actions
            SET status='completed',resultJson=:resultJson,completedAt=CURRENT_TIMESTAMP,
                attachmentContent=NULL,error=NULL
          WHERE id=:id`,
        { id, resultJson: JSON.stringify(result) },
      );
      await execute(
        "UPDATE merge_common_feishu_bot_events SET status='completed',error=NULL,completedAt=CURRENT_TIMESTAMP WHERE id=:eventId",
        { eventId: text(action.eventId) },
      );
      await respondText(openId, formatCloudReceiptExecutionSummary(result));
      return;
    }
    await requireProjectPermission(user);
    const project = await findProject(text(action.projectNo));
    if (!project) throw new Error(`项目 ${text(action.projectNo)} 不存在`);
    assertProjectCanReceiveInvoice(project);
    const invoice = parseJsonObject(action.invoiceJson);
    if (!invoice) throw new Error("待确认发票数据无效");
    const attachmentBytes = action.attachmentContent;
    if (!attachmentBytes || !Buffer.isBuffer(attachmentBytes)) throw new Error("发票临时附件已过期，请重新发送文件");
    const dataUrl = `data:${text(action.attachmentType) || "application/octet-stream"};base64,${attachmentBytes.toString("base64")}`;
    const result = await addSettlementInvoice(
      text(action.projectId),
      {
        ...invoice,
        attachment: {
          fileName: text(action.attachmentName),
          fileType: text(action.attachmentType),
          fileSize: Number(action.attachmentSize ?? 0),
          dataUrl,
          description: `飞书机器人录入成本发票 ${text(action.attachmentName)}`,
        },
      },
      user,
    );
    const invoiceResult = result.invoices.find((item) => item.type === "cost" && item.invoiceNo === text(invoice.invoiceNo));
    if (!invoiceResult) throw new Error("成本发票写入后未找到新记录");
    await execute(
      `UPDATE merge_common_feishu_bot_actions
          SET status='completed',resultInvoiceId=:invoiceId,completedAt=CURRENT_TIMESTAMP,
              attachmentContent=NULL,error=NULL
        WHERE id=:id`,
      { id, invoiceId: String(invoiceResult.id) },
    );
    await execute(
      "UPDATE merge_common_feishu_bot_events SET status='completed',completedAt=CURRENT_TIMESTAMP WHERE id=:eventId",
      { eventId: text(action.eventId) },
    );
    await recordOperationLog({
      actor: user,
      domainKey: "po",
      moduleKey: "settlement-projects",
      action: "create",
      entityType: "settlement-invoices",
      entityId: String(invoiceResult.id),
      requestId: `feishu-bot:${id}`,
      detail: {
        result: "success",
        source: "feishu-bot",
        projectNo: text(action.projectNo),
        messageId: text(action.messageId),
        invoiceNo: text(invoiceResult.invoiceNo),
        attachmentName: text(action.attachmentName),
      },
    });
    await respondText(
      openId,
      `成本发票已录入成功。\n项目：${text(project.projectNo)} ${text(project.projectName)}\n发票号：${text(invoiceResult.invoiceNo)}\n金额：${text(invoiceResult.currency)} ${amountText(invoiceResult.invoiceTotal)}\n查看：${getFeishuBotConfig().baseUrl}/po/settlement-projects/${encodeURIComponent(text(project.id))}`,
    );
  } catch (error) {
    const message = error instanceof Error
      ? error.message
      : isCrmReceiptAllocationAction
        ? "CRM 回款分摊失败"
        : isBusinessPlanAction ? "业务修改失败"
        : isReceiptRegistrationAction ? "回款登记失败"
          : isCloudOwnerBulkAction ? "华为云负责人修改失败"
          : isCloudBatchAction ? "华为云操作失败" : isInvoiceIssueAction ? "本地开票失败" : isCloudReceiptAction ? "华为云对账操作失败" : "成本发票录入失败";
    if (isCloudOwnerBulkAction) {
      await execute(
        `UPDATE merge_common_feishu_bot_actions
            SET status='failed',error=:error,completedAt=CURRENT_TIMESTAMP
          WHERE id=:id`,
        { id, error: message.slice(0, 990) },
      );
      await execute(
        "UPDATE merge_common_feishu_bot_events SET status='failed',error=:error,completedAt=CURRENT_TIMESTAMP WHERE id=:eventId",
        { eventId: text(action.eventId), error: message.slice(0, 990) },
      );
      await respondText(openId, `华为云负责人修改失败：${message}`);
      throw error;
    }
    if (isBusinessPlanAction) {
      await execute(
        `UPDATE merge_common_feishu_bot_actions
            SET status='failed',error=:error,completedAt=CURRENT_TIMESTAMP
          WHERE id=:id`,
        { id, error: message.slice(0, 990) },
      );
      await execute(
        "UPDATE merge_common_feishu_bot_events SET status='failed',error=:error,completedAt=CURRENT_TIMESTAMP WHERE id=:eventId",
        { eventId: text(action.eventId), error: message.slice(0, 990) },
      );
      await respondText(openId, `业务修改失败：${message}`);
      throw error;
    }
    if (isCloudBatchAction) {
      const status = text(action.resultInvoiceId) ? "issued_send_failed" : "failed";
      await execute(
        `UPDATE merge_common_feishu_bot_actions
            SET status=:status,error=:error,completedAt=CASE WHEN :status='failed' THEN CURRENT_TIMESTAMP ELSE completedAt END
          WHERE id=:id`,
        { id, status, error: message.slice(0, 990) },
      );
      await execute(
        "UPDATE merge_common_feishu_bot_events SET status='completed',error=:error,completedAt=CURRENT_TIMESTAMP WHERE id=:eventId",
        { eventId: text(action.eventId), error: message.slice(0, 990) },
      );
      await respondText(openId, `华为云操作失败：${message}`);
      return;
    }
    if (isInvoiceIssueAction) {
      const existing = (await queryRows<Row>(
        "SELECT id FROM merge_common_invoices WHERE remark=:remark LIMIT 1",
        { remark: `feishu-bot:${id}` },
      ).catch(() => [] as Row[]))[0];
      const invoiceId = text(existing?.id) || text(action.resultInvoiceId) || null;
      await execute(
        `UPDATE merge_common_feishu_bot_actions
            SET status=:status,resultInvoiceId=:invoiceId,error=:error,completedAt=CURRENT_TIMESTAMP
          WHERE id=:id`,
        {
          id,
          status: invoiceId ? "issued_send_failed" : "failed",
          invoiceId,
          error: message.slice(0, 990),
        },
      );
      await execute(
        "UPDATE merge_common_feishu_bot_events SET status='completed',error=:error,completedAt=CURRENT_TIMESTAMP WHERE id=:eventId",
        { eventId: text(action.eventId), error: message.slice(0, 990) },
      );
      if (invoiceId) {
        try {
          const loaded = await readIssuedInvoiceForSending(invoiceId);
          await sendFeishuCardToUser(
            openId,
            buildLocalInvoiceResultCard({
              token: text(action.token),
              invoice: loaded.invoice,
              fileName: loaded.file.fileName,
              sent: false,
              error: message,
            }),
          );
        } catch {
          await respondText(openId, `发票已写入系统，但后续处理失败：${message}。请进入发票管理查看。`);
        }
      } else {
        await respondText(openId, `本地开票失败：${message}`);
      }
      return;
    }
    if (isCloudReceiptAction) {
      await execute(
        `UPDATE merge_common_feishu_bot_actions
            SET status='failed',error=:error,completedAt=CURRENT_TIMESTAMP,attachmentContent=NULL
          WHERE id=:id`,
        { id, error: message.slice(0, 990) },
      );
      await execute(
        "UPDATE merge_common_feishu_bot_events SET status='failed',error=:error,completedAt=CURRENT_TIMESTAMP WHERE id=:eventId",
        { eventId: text(action.eventId), error: message.slice(0, 990) },
      );
      await respondText(openId, `华为云对账操作失败：${message}`);
      throw error;
    }
    if (isCrmReceiptAllocationAction) {
      await execute(
        `UPDATE merge_common_feishu_bot_actions
            SET status='failed',error=:error,completedAt=CURRENT_TIMESTAMP
          WHERE id=:id`,
        { id, error: message.slice(0, 990) },
      );
      await execute(
        "UPDATE merge_common_feishu_bot_events SET status='failed',error=:error,completedAt=CURRENT_TIMESTAMP WHERE id=:eventId",
        { eventId: text(action.eventId), error: message.slice(0, 990) },
      );
      await respondText(openId, `CRM 回款分摊失败：${message}`);
      throw error;
    }
    if (/已经录入|已存在/.test(message)) {
      const invoice = parseJsonObject(action.invoiceJson);
      const invoiceNoKey = text(invoice?.invoiceNo).toUpperCase().replace(/[^A-Z0-9]/g, "");
      const existing = invoiceNoKey
        ? (await queryRows<Row>(
            `SELECT id,invoiceNo,currency,invoiceTotal
               FROM merge_po_settlement_invoices
              WHERE projectId=:projectId AND type='cost'
                AND REPLACE(REPLACE(UPPER(invoiceNo),'/',''),'-','')=:invoiceNoKey
              ORDER BY createdAt DESC LIMIT 1`,
            { projectId: text(action.projectId), invoiceNoKey },
          ))[0]
        : null;
      if (existing) {
        await execute(
          `UPDATE merge_common_feishu_bot_actions
              SET status='completed',resultInvoiceId=:invoiceId,completedAt=CURRENT_TIMESTAMP,
                  attachmentContent=NULL,error=NULL
            WHERE id=:id`,
          { id, invoiceId: String(existing.id) },
        );
        await execute(
          "UPDATE merge_common_feishu_bot_events SET status='completed',completedAt=CURRENT_TIMESTAMP WHERE id=:eventId",
          { eventId: text(action.eventId) },
        );
        await respondText(
          openId,
          `这张成本发票已经录入，本次确认没有产生重复记录。\n发票号：${text(existing.invoiceNo)}\n金额：${text(existing.currency)} ${amountText(existing.invoiceTotal)}`,
        );
        return;
      }
    }
    await execute(
      `UPDATE merge_common_feishu_bot_actions
          SET status='failed',error=:error,completedAt=CURRENT_TIMESTAMP,attachmentContent=NULL
        WHERE id=:id`,
      { id, error: message.slice(0, 990) },
    );
    await execute(
      "UPDATE merge_common_feishu_bot_events SET status='failed',error=:error,completedAt=CURRENT_TIMESTAMP WHERE id=:eventId",
      { eventId: text(action.eventId), error: message.slice(0, 990) },
    );
    await respondText(openId, `成本发票录入失败：${message}`);
    throw error;
  }
}

async function acceptMessageEvent(payload: Record<string, unknown>) {
  const header = parseJsonObject(payload.header) ?? {};
  const event = parseJsonObject(payload.event);
  if (!event) throw new Error("飞书消息事件缺少 event");
  const message = parseJsonObject(event.message) ?? {};
  const sender = parseJsonObject(event.sender) ?? {};
  const senderId = parseJsonObject(sender.sender_id) ?? {};
  const eventId = text(header.event_id) || `message:${text(message.message_id)}`;
  const messageId = text(message.message_id);
  if (!eventId || !messageId) throw new Error("飞书消息事件缺少 event_id 或 message_id");
  const id = randomUUID();
  const sanitized = stripSecrets(payload);
  await execute(
    `INSERT IGNORE INTO merge_common_feishu_bot_events
      (id,eventId,messageId,eventType,senderOpenId,chatId,chatType,messageType,content,payloadJson,status)
     VALUES
      (:id,:eventId,:messageId,:eventType,:openId,:chatId,:chatType,:messageType,:content,:payloadJson,'queued')`,
    {
      id,
      eventId,
      messageId,
      eventType: "im.message.receive_v1",
      openId: text(senderId.open_id) || null,
      chatId: text(message.chat_id) || null,
      chatType: text(message.chat_type) || null,
      messageType: text(message.message_type) || null,
      content: text(message.content) || null,
      payloadJson: JSON.stringify(sanitized),
    },
  );
  const rows = await queryRows<Row>(
    `SELECT id,status FROM merge_common_feishu_bot_events
      WHERE eventId=:eventId OR messageId=:messageId ORDER BY createdAt LIMIT 1`,
    { eventId, messageId },
  );
  const record = rows[0];
  if (!record || text(record.status) !== "queued") return null;
  return text(record.id);
}

async function acceptCardAction(payload: Record<string, unknown>) {
  const event = parseJsonObject(payload.event);
  if (!event) throw new Error("卡片回调缺少 event");
  const operator = parseJsonObject(event.operator) ?? {};
  const action = parseJsonObject(event.action) ?? {};
  const value = parseJsonObject(action.value);
  if (!value) throw new Error("卡片回调缺少 action.value");
  const openId = text(operator.open_id);
  const token = text(value.token);
  const actionName = text(value.action);
  const allowedActions = [
    "confirm_cost_invoice",
    "cancel_cost_invoice",
    "confirm_cloud_action",
    "confirm_cloud_owner_bulk",
    "confirm_business_plan",
    "confirm_receipt_registration",
    "confirm_cloud_batch",
    "confirm_crm_receipt_allocation",
    "confirm_local_invoice",
    "sync_approval_status",
    "resend_invoice_file",
    "cancel_bot_action",
  ];
  if (!openId || !token || !allowedActions.includes(actionName)) {
    return { status: 200, body: { toast: { type: "error", content: "卡片操作无效或已过期" } } } satisfies FeishuBotWebhookResult;
  }
  const rows = await queryRows<Row>(
    `SELECT * FROM merge_common_feishu_bot_actions WHERE token=:token LIMIT 1`,
    { token },
  );
  const record = rows[0];
  if (!record) return { status: 200, body: { toast: { type: "error", content: "该操作不存在或已失效" } } };
  const actionType = text(record.actionType);
  const isCloudReceiptAction = actionType === CLOUD_RECEIPT_ACTION_TYPE;
  const isCloudOwnerBulkAction = actionType === CLOUD_OWNER_BULK_ACTION_TYPE;
  const isBusinessPlanAction = actionType === BUSINESS_PLAN_ACTION_TYPE;
  const isReceiptRegistrationAction = actionType === RECEIPT_REGISTRATION_ACTION_TYPE;
  const isInvoiceIssueAction = actionType === LOCAL_INVOICE_ACTION_TYPE;
  const isCloudBatchAction = actionType === HUAWEI_CLOUD_BATCH_ACTION_TYPE;
  const isCrmReceiptAllocationAction = actionType === CRM_RECEIPT_ALLOCATION_ACTION_TYPE;
  const validTypeActions = isReceiptRegistrationAction
    ? ["confirm_receipt_registration", "cancel_bot_action"]
    : isCrmReceiptAllocationAction
    ? ["confirm_crm_receipt_allocation", "cancel_bot_action"]
    : isCloudOwnerBulkAction
      ? ["confirm_cloud_owner_bulk", "cancel_bot_action"]
    : isBusinessPlanAction
      ? ["confirm_business_plan", "cancel_bot_action"]
    : isCloudReceiptAction
    ? ["confirm_cloud_action", "cancel_bot_action"]
    : isCloudBatchAction
      ? ["confirm_cloud_batch", "resend_invoice_file", "cancel_bot_action"]
      : isInvoiceIssueAction
        ? ["confirm_local_invoice", "sync_approval_status", "resend_invoice_file", "cancel_bot_action"]
        : ["confirm_cost_invoice", "cancel_cost_invoice"];
  if (!validTypeActions.includes(actionName)) {
    return { status: 200, body: { toast: { type: "error", content: "卡片操作类型不匹配" } } };
  }
  if (text(record.senderOpenId) !== openId) {
    return { status: 200, body: { toast: { type: "error", content: "只能由发起该操作的用户确认" } } };
  }

  if (actionName === "sync_approval_status") {
    const plan = parseJsonObject(record.payloadJson);
    if (!isInvoiceIssueAction || text(plan?.mode) !== "approval") {
      return { status: 200, body: { toast: { type: "error", content: "该操作不支持刷新审批状态" } } };
    }
    const currentStatus = text(record.status);
    if (currentStatus === "processing") {
      return { status: 200, body: { toast: { type: "info", content: "正在同步审批状态，请勿重复点击" } } };
    }
    if (["completed", "approval_rejected", "approval_canceled", "cancelled", "expired"].includes(currentStatus)) {
      return { status: 200, body: { toast: { type: "warning", content: "该审批已结束，无需继续刷新" } } };
    }
    const claimed = await execute(
      `UPDATE merge_common_feishu_bot_actions
          SET status='processing',selectionJson=:selectionJson,error=NULL
        WHERE id=:id AND status=:currentStatus`,
      { id: text(record.id), currentStatus, selectionJson: JSON.stringify({ mode: "approval_sync" }) },
    );
    if (Number((claimed as { affectedRows?: number }).affectedRows ?? 0) !== 1) {
      return { status: 200, body: { toast: { type: "info", content: "该审批状态正在同步，请稍候" } } };
    }
    return {
      status: 200,
      body: { toast: { type: "info", content: "正在刷新飞书审批状态" } },
      task: () => processCardActionById(text(record.id)),
    } satisfies FeishuBotWebhookResult;
  }

  if (actionName === "resend_invoice_file") {
    if (!(isInvoiceIssueAction || isCloudBatchAction) || !text(record.resultInvoiceId)) {
      return { status: 200, body: { toast: { type: "error", content: "该操作没有可重新发送的发票" } } };
    }
    const currentStatus = text(record.status);
    if (currentStatus === "processing") {
      return { status: 200, body: { toast: { type: "info", content: "正在发送发票，请勿重复点击" } } };
    }
    if (!["completed", "issued_send_failed", "failed"].includes(currentStatus)) {
      return { status: 200, body: { toast: { type: "warning", content: "请先确认开票，再发送发票PDF" } } };
    }
    const selectionJson = isCloudBatchAction || isInvoiceIssueAction
      ? JSON.stringify({ mode: "resend" })
      : null;
    const claimed = await execute(
      `UPDATE merge_common_feishu_bot_actions
          SET status='processing',selectionJson=:selectionJson,error=NULL
        WHERE id=:id AND status=:currentStatus`,
      { id: text(record.id), currentStatus, selectionJson },
    );
    if (Number((claimed as { affectedRows?: number }).affectedRows ?? 0) !== 1) {
      return { status: 200, body: { toast: { type: "info", content: "该操作正在处理中，请勿重复点击" } } };
    }
    return {
      status: 200,
      body: { toast: { type: "info", content: "正在重新发送发票PDF，请稍候" } },
      task: () => processCardActionById(text(record.id)),
    } satisfies FeishuBotWebhookResult;
  }

  if (text(record.status) === "completed") {
    return { status: 200, body: { toast: { type: "success", content: "该操作已经处理完成，无需重复确认" } } };
  }
  if (isInvoiceIssueAction && text(record.status) === "issued_send_failed") {
    return { status: 200, body: { toast: { type: "warning", content: "发票已开具，请点击结果卡片中的“再次发送PDF”" } } };
  }
  if (isCloudBatchAction && ["issued_send_failed", "failed"].includes(text(record.status))) {
    return { status: 200, body: { toast: { type: "warning", content: "该操作已有执行结果，请使用结果卡片查看或重新发送PDF" } } };
  }
  if (isCrmReceiptAllocationAction && text(record.status) === "failed") {
    return { status: 200, body: { toast: { type: "warning", content: "该回款分摊已有执行结果，请查看消息或重新发起" } } };
  }
  if (["cancelled", "expired"].includes(text(record.status))) {
    return { status: 200, body: { toast: { type: "warning", content: "该操作已取消或过期" } } };
  }
  if (text(record.status) !== "needs_confirmation") {
    return { status: 200, body: { toast: { type: "info", content: "该操作正在处理中，请勿重复点击" } } };
  }
  if (new Date(String(record.expiresAt)).getTime() <= Date.now()) {
    await execute(
      "UPDATE merge_common_feishu_bot_actions SET status='expired',attachmentContent=NULL WHERE id=:id",
      { id: text(record.id) },
    );
    return { status: 200, body: { toast: { type: "warning", content: "确认已过期，请重新发送指令" } } };
  }
  if (actionName === "cancel_cost_invoice" || actionName === "cancel_bot_action") {
    await execute(
      "UPDATE merge_common_feishu_bot_actions SET status='cancelled',completedAt=CURRENT_TIMESTAMP,attachmentContent=NULL WHERE id=:id",
      { id: text(record.id) },
    );
    await execute(
      "UPDATE merge_common_feishu_bot_events SET status='completed',completedAt=CURRENT_TIMESTAMP WHERE id=:eventId",
      { eventId: text(record.eventId) },
    );
    await respondText(
      openId,
      isCrmReceiptAllocationAction
        ? "已取消本次 CRM 回款分摊。"
        : isCloudOwnerBulkAction
        ? "已取消本次华为云负责人批量修改。"
        : isBusinessPlanAction
        ? "已取消本次业务批量修改。"
        : isReceiptRegistrationAction
        ? "已取消本次回款登记。"
        : isCloudReceiptAction
        ? "已取消本次华为云对账操作。"
        : isCloudBatchAction
          ? "已取消本次华为云操作。"
        : isInvoiceIssueAction
          ? "已取消本次本地开票。"
          : "已取消本次成本发票录入。",
    );
    return { status: 200, body: { toast: { type: "success", content: "已取消" } } };
  }
  let selectionJson: string | null = null;
  if (isCrmReceiptAllocationAction) {
    selectionJson = JSON.stringify({ mode: "execute" });
  } else if (isCloudOwnerBulkAction || isBusinessPlanAction || isReceiptRegistrationAction) {
    selectionJson = JSON.stringify({ mode: "execute" });
  } else if (isCloudReceiptAction) {
    const scope = text(value.scope) === "row" ? "row" : "all";
    const rowId = text(value.rowId);
    if (scope === "row" && !rowId) {
      return { status: 200, body: { toast: { type: "error", content: "选择的记录无效" } } };
    }
    selectionJson = JSON.stringify(scope === "row" ? { scope, rowId } : { scope: "all" });
  } else if (isCloudBatchAction) {
    selectionJson = JSON.stringify({ mode: "execute" });
  }
  const claimed = await execute(
    `UPDATE merge_common_feishu_bot_actions
        SET status='processing',confirmedAt=CURRENT_TIMESTAMP,selectionJson=:selectionJson
      WHERE id=:id AND status='needs_confirmation'`,
    { id: text(record.id), selectionJson },
  );
  const affectedRows = Number((claimed as { affectedRows?: number }).affectedRows ?? 0);
  if (affectedRows !== 1) return { status: 200, body: { toast: { type: "info", content: "该操作正在处理中，请勿重复点击" } } };
  return {
    status: 200,
    body: {
      toast: {
        type: "info",
        content: isCrmReceiptAllocationAction
          ? "正在按预览结果分摊回款并更新账单实收，请稍候"
          : isCloudOwnerBulkAction
          ? "正在更新华为云服务映射负责人，请稍候"
          : isBusinessPlanAction
          ? "正在执行批量修改，请稍候"
          : isReceiptRegistrationAction
          ? "正在登记回款信息，请稍候"
          : isCloudReceiptAction
          ? "正在更新华为云对账，请稍候"
          : isCloudBatchAction
          ? "正在执行华为云操作并发送发票PDF，请稍候"
          : isInvoiceIssueAction
          ? "正在开票并发送PDF，请稍候"
          : "正在录入成本发票，请稍候",
      },
    },
    task: () => processCardActionById(text(record.id)),
  } satisfies FeishuBotWebhookResult;
}

async function dispatchFeishuBotPayload(
  payload: Record<string, unknown>,
  config: ReturnType<typeof getFeishuBotConfig>,
): Promise<FeishuBotWebhookResult> {
  const header = parseJsonObject(payload.header) ?? {};
  const eventType = text(header.event_type || payload.event_type);
  const token = header.token || payload.token;
  if (!verifyFeishuBotToken(token, config.verificationToken)) {
    return { status: 403, body: { error: "Verification Token校验失败" } };
  }
  const appId = text(header.app_id || payload.app_id);
  if (appId && appId !== config.appId) {
    return { status: 403, body: { error: "事件不属于当前飞书应用" } };
  }
  if (!verifyFeishuBotTenant(payload, feishuBotEnv("FEISHU_TENANT_KEY"))) {
    return { status: 403, body: { error: "事件不属于允许的飞书租户" } };
  }

  if (eventType === "im.message.receive_v1") {
    const eventId = await acceptMessageEvent(payload);
    return {
      status: 200,
      body: { code: 0 },
      task: eventId ? () => processMessageEventById(eventId) : undefined,
    };
  }
  if (eventType === "card.action.trigger") {
    return acceptCardAction(payload);
  }
  return { status: 200, body: { code: 0 } };
}

export async function handleFeishuBotLongConnectionEvent(
  eventType: string,
  data: Record<string, unknown>,
): Promise<FeishuBotWebhookResult> {
  const config = getFeishuBotConfig();
  const event: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(data ?? {})) {
    if (eventType === "card.action.trigger" && key === "token") {
      event.token = value;
      continue;
    }
    if (["schema", "app_id", "create_time", "event_id", "event_type", "tenant_key", "token"].includes(key)) continue;
    event[key] = value;
  }
  const payload = {
    schema: "2.0",
    header: {
      event_id: text(data.event_id) || `long-connection-${Date.now()}-${randomUUID()}`,
      token: config.verificationToken,
      create_time: text(data.create_time) || String(Date.now()),
      event_type: eventType,
      tenant_key: text(data.tenant_key),
      app_id: text(data.app_id) || config.appId,
    },
    event,
  };
  return dispatchFeishuBotPayload(payload, config);
}

export async function handleFeishuBotWebhook(rawBody: string, headers: FeishuBotRequestHeaders): Promise<FeishuBotWebhookResult> {
  const config = getFeishuBotConfig();
  let payload: Record<string, unknown>;
  try {
    payload = JSON.parse(rawBody) as Record<string, unknown>;
  } catch {
    return { status: 400, body: { error: "请求体不是有效JSON" } };
  }
  if ((payload.type === "url_verification" || typeof payload.challenge === "string") && typeof payload.encrypt !== "string") {
    if (!verifyFeishuBotToken(payload.token, config.verificationToken)) {
      return { status: 403, body: { error: "Verification Token校验失败" } };
    }
    return { status: 200, body: { challenge: payload.challenge } };
  }
  if (!verifyFeishuBotSignature({ rawBody, headers, encryptKey: config.encryptKey })) {
    return { status: 403, body: { error: "飞书事件签名校验失败" } };
  }
  if (typeof payload.encrypt === "string") {
    try {
      payload = decryptFeishuBotPayload(payload.encrypt, config.encryptKey);
    } catch (error) {
      return { status: 400, body: { error: error instanceof Error ? error.message : "事件解密失败" } };
    }
  } else if (config.encryptKey) {
    return { status: 403, body: { error: "飞书已启用加密策略，但请求未加密" } };
  }

  if (payload.type === "url_verification" || typeof payload.challenge === "string") {
    if (!verifyFeishuBotToken(payload.token, config.verificationToken)) {
      return { status: 403, body: { error: "Verification Token校验失败" } };
    }
    return { status: 200, body: { challenge: payload.challenge } };
  }

  return dispatchFeishuBotPayload(payload, config);
}

export async function processFeishuBotPending(limit = 10) {
  await execute("DELETE FROM merge_common_feishu_bot_contexts WHERE expiresAt<=NOW()");
  await execute(
    `UPDATE merge_common_feishu_bot_actions
        SET status='expired',attachmentContent=NULL,completedAt=CURRENT_TIMESTAMP
      WHERE status IN ('needs_confirmation','awaiting_project') AND expiresAt<=NOW()`,
  );
  await execute(
    `UPDATE merge_common_feishu_bot_events e
       JOIN merge_common_feishu_bot_actions a ON a.eventId=e.id
        SET e.status='completed',e.completedAt=CURRENT_TIMESTAMP
      WHERE a.status='expired' AND e.status='confirmation'`,
  );
  await execute(
    `UPDATE merge_common_feishu_bot_events
        SET status='failed',error='处理超时，等待重试',completedAt=CURRENT_TIMESTAMP
      WHERE status='processing' AND processingAt<DATE_SUB(NOW(), INTERVAL 5 MINUTE) AND attempts<3`,
  );
  const rows = await queryRows<Row>(
    `SELECT id FROM merge_common_feishu_bot_events
      WHERE status IN ('queued','failed') AND attempts<3
      ORDER BY createdAt LIMIT ${Math.max(1, Math.min(50, Math.floor(limit)))}`,
  );
  for (const row of rows) {
    await processMessageEventById(text(row.id)).catch((error) => {
      console.error("[feishu-bot] 重试事件失败", String(row.id), error);
    });
  }
  const recoverActions = await queryRows<Row>(
    `SELECT id FROM merge_common_feishu_bot_actions
      WHERE status='processing' AND updatedAt < DATE_SUB(NOW(), INTERVAL 2 MINUTE)
      ORDER BY updatedAt LIMIT ${Math.max(1, Math.min(20, Math.floor(limit)))}`,
  );
  for (const row of recoverActions) {
    await processCardActionById(text(row.id)).catch((error) => {
      console.error("[feishu-bot] 恢复确认动作失败", String(row.id), error);
    });
  }
  const approvalActions = await queryRows<Row>(
    `SELECT id,status FROM merge_common_feishu_bot_actions
      WHERE actionType=:actionType
        AND status IN ('approval_pending','approval_returned','approved_waiting_file')
        AND updatedAt < DATE_SUB(NOW(), INTERVAL 45 SECOND)
      ORDER BY updatedAt
      LIMIT ${Math.max(1, Math.min(10, Math.floor(limit)))}`,
    { actionType: LOCAL_INVOICE_ACTION_TYPE },
  );
  let refreshedApprovals = 0;
  for (const row of approvalActions) {
    const currentStatus = text(row.status);
    const claimed = await execute(
      `UPDATE merge_common_feishu_bot_actions
          SET status='processing',selectionJson=:selectionJson
        WHERE id=:id AND status=:currentStatus`,
      { id: text(row.id), currentStatus, selectionJson: JSON.stringify({ mode: "approval_worker" }) },
    );
    if (Number((claimed as { affectedRows?: number }).affectedRows ?? 0) !== 1) continue;
    await processCardActionById(text(row.id)).catch((error) => {
      console.error("[feishu-bot] 刷新审批动作失败", String(row.id), error);
    });
    refreshedApprovals += 1;
  }
  return rows.length + recoverActions.length + refreshedApprovals;
}
