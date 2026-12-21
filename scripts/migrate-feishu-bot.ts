import { closeDb, executeRaw, queryRowsRaw } from "../src/lib/db";

async function createTableIfMissing(tableName: string, ddl: string) {
  const rows = await queryRowsRaw<{ count: number }>(
    `SELECT COUNT(*) AS count
       FROM information_schema.TABLES
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = :tableName`,
    { tableName },
  );
  if (Number(rows[0]?.count ?? 0) > 0) {
    console.log(`已存在：${tableName}`);
    return;
  }
  await executeRaw(ddl);
  console.log(`已创建：${tableName}`);
}

async function getColumn(tableName: string, columnName: string) {
  const rows = await queryRowsRaw<{ isNullable: string }>(
    `SELECT IS_NULLABLE AS isNullable
       FROM information_schema.COLUMNS
      WHERE TABLE_SCHEMA = DATABASE()
        AND TABLE_NAME = :tableName
        AND COLUMN_NAME = :columnName
      LIMIT 1`,
    { tableName, columnName },
  );
  return rows[0] ?? null;
}

async function ensureColumn(tableName: string, columnName: string, definition: string) {
  if (await getColumn(tableName, columnName)) return;
  await executeRaw(`ALTER TABLE \`${tableName}\` ADD COLUMN ${definition}`);
  console.log(`已补充列：${tableName}.${columnName}`);
}

async function ensureNullableColumn(tableName: string, columnName: string, definition: string) {
  const column = await getColumn(tableName, columnName);
  if (!column || column.isNullable === "YES") return;
  await executeRaw(`ALTER TABLE \`${tableName}\` MODIFY COLUMN ${definition}`);
  console.log(`已允许为空：${tableName}.${columnName}`);
}

async function main() {
  await createTableIfMissing(
    "merge_common_feishu_bot_events",
    `
      CREATE TABLE \`merge_common_feishu_bot_events\` (
        \`id\` CHAR(36) NOT NULL COMMENT '内部事件ID',
        \`eventId\` VARCHAR(128) NOT NULL COMMENT '飞书event_id',
        \`messageId\` VARCHAR(128) NULL COMMENT '飞书message_id，按消息去重',
        \`eventType\` VARCHAR(64) NOT NULL COMMENT '事件类型',
        \`senderOpenId\` VARCHAR(64) NULL COMMENT '发送人open_id',
        \`chatId\` VARCHAR(64) NULL COMMENT '会话ID',
        \`chatType\` VARCHAR(16) NULL COMMENT 'p2p/group',
        \`messageType\` VARCHAR(32) NULL COMMENT '消息类型',
        \`content\` LONGTEXT NULL COMMENT '消息内容原文',
        \`payloadJson\` LONGTEXT NOT NULL COMMENT '脱敏后的事件快照',
        \`status\` VARCHAR(24) NOT NULL DEFAULT 'queued' COMMENT 'queued/processing/confirmation/completed/failed/ignored',
        \`attempts\` INT NOT NULL DEFAULT 0,
        \`error\` VARCHAR(1000) NULL COMMENT '失败原因',
        \`processingAt\` DATETIME NULL,
        \`completedAt\` DATETIME NULL,
        \`createdAt\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        \`updatedAt\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        PRIMARY KEY (\`id\`),
        UNIQUE KEY \`uk_feishu_bot_event\` (\`eventId\`),
        UNIQUE KEY \`uk_feishu_bot_message\` (\`messageId\`),
        KEY \`idx_feishu_bot_event_status\` (\`status\`, \`createdAt\`)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='飞书业务机器人事件'
    `,
  );

  await createTableIfMissing(
    "merge_common_feishu_bot_contexts",
    `
      CREATE TABLE \`merge_common_feishu_bot_contexts\` (
        \`id\` CHAR(36) NOT NULL,
        \`senderOpenId\` VARCHAR(64) NOT NULL COMMENT '飞书发送人open_id',
        \`chatId\` VARCHAR(64) NOT NULL COMMENT '飞书会话ID',
        \`mode\` VARCHAR(32) NOT NULL DEFAULT 'awaiting_file' COMMENT '会话状态：awaiting_file/awaiting_project/select_project',
        \`projectId\` CHAR(36) NULL COMMENT '当前业务项目ID',
        \`projectNo\` VARCHAR(64) NULL COMMENT '当前业务项目号',
        \`pendingActionId\` CHAR(36) NULL COMMENT '已收票但尚未指定项目的待确认动作ID',
        \`candidatesJson\` LONGTEXT NULL COMMENT '模糊匹配得到的候选项目',
        \`expiresAt\` DATETIME NOT NULL COMMENT '上下文过期时间',
        \`createdAt\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        \`updatedAt\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        PRIMARY KEY (\`id\`),
        UNIQUE KEY \`uk_feishu_bot_context_chat_user\` (\`senderOpenId\`, \`chatId\`),
        KEY \`idx_feishu_bot_context_expiry\` (\`expiresAt\`)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='飞书机器人对话上下文'
    `,
  );

  await createTableIfMissing(
    "merge_common_feishu_bot_actions",
    `
      CREATE TABLE \`merge_common_feishu_bot_actions\` (
        \`id\` CHAR(36) NOT NULL,
        \`token\` CHAR(36) NOT NULL COMMENT '卡片确认令牌',
        \`actionType\` VARCHAR(48) NOT NULL COMMENT 'create_cost_invoice',
        \`eventId\` CHAR(36) NULL COMMENT '来源机器人事件ID',
        \`messageId\` VARCHAR(128) NULL COMMENT '来源文件消息ID',
        \`senderOpenId\` VARCHAR(64) NOT NULL,
        \`chatId\` VARCHAR(64) NOT NULL,
        \`projectId\` CHAR(36) NULL COMMENT '业务项目ID（成本发票动作）',
        \`projectNo\` VARCHAR(64) NULL COMMENT '业务项目号（成本发票动作）',
        \`status\` VARCHAR(24) NOT NULL DEFAULT 'needs_confirmation' COMMENT 'awaiting_project/needs_confirmation/processing/completed/failed/cancelled/expired',
        \`invoiceJson\` LONGTEXT NULL COMMENT '确认后的成本发票写入参数',
        \`attachmentName\` VARCHAR(255) NULL,
        \`attachmentType\` VARCHAR(128) NULL,
        \`attachmentSize\` BIGINT NOT NULL DEFAULT 0,
        \`attachmentContent\` LONGBLOB NULL COMMENT '待确认期间的临时文件，确认/取消后清空',
        \`recognitionJson\` LONGTEXT NULL COMMENT '发票识别摘要',
        \`payloadJson\` LONGTEXT NULL COMMENT '通用业务动作计划',
        \`selectionJson\` LONGTEXT NULL COMMENT '用户确认时选择的执行范围',
        \`resultInvoiceId\` CHAR(36) NULL COMMENT '创建成功的结算发票ID',
        \`resultJson\` LONGTEXT NULL COMMENT '动作执行结果摘要',
        \`error\` VARCHAR(1000) NULL,
        \`expiresAt\` DATETIME NOT NULL,
        \`confirmedAt\` DATETIME NULL,
        \`completedAt\` DATETIME NULL,
        \`createdAt\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        \`updatedAt\` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        PRIMARY KEY (\`id\`),
        UNIQUE KEY \`uk_feishu_bot_action_token\` (\`token\`),
        KEY \`idx_feishu_bot_action_status\` (\`status\`, \`expiresAt\`),
        KEY \`idx_feishu_bot_action_sender\` (\`senderOpenId\`, \`createdAt\`)
      ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='飞书机器人待确认动作'
    `,
  );

  await ensureColumn(
    "merge_common_feishu_bot_contexts",
    "mode",
    "`mode` VARCHAR(32) NOT NULL DEFAULT 'awaiting_file' COMMENT '会话状态：awaiting_file/awaiting_project/select_project' AFTER `chatId`",
  );
  await ensureColumn(
    "merge_common_feishu_bot_contexts",
    "pendingActionId",
    "`pendingActionId` CHAR(36) NULL COMMENT '已收票但尚未指定项目的待确认动作ID' AFTER `projectNo`",
  );
  await ensureColumn(
    "merge_common_feishu_bot_contexts",
    "candidatesJson",
    "`candidatesJson` LONGTEXT NULL COMMENT '模糊匹配得到的候选项目' AFTER `pendingActionId`",
  );
  await ensureNullableColumn(
    "merge_common_feishu_bot_contexts",
    "projectId",
    "`projectId` CHAR(36) NULL COMMENT '当前业务项目ID'",
  );
  await ensureNullableColumn(
    "merge_common_feishu_bot_contexts",
    "projectNo",
    "`projectNo` VARCHAR(64) NULL COMMENT '当前业务项目号'",
  );
  await ensureColumn(
    "merge_common_feishu_bot_actions",
    "payloadJson",
    "`payloadJson` LONGTEXT NULL COMMENT '通用业务动作计划' AFTER `recognitionJson`",
  );
  await ensureColumn(
    "merge_common_feishu_bot_actions",
    "selectionJson",
    "`selectionJson` LONGTEXT NULL COMMENT '用户确认时选择的执行范围' AFTER `payloadJson`",
  );
  await ensureColumn(
    "merge_common_feishu_bot_actions",
    "resultJson",
    "`resultJson` LONGTEXT NULL COMMENT '动作执行结果摘要' AFTER `resultInvoiceId`",
  );
  await ensureNullableColumn(
    "merge_common_feishu_bot_actions",
    "projectId",
    "`projectId` CHAR(36) NULL COMMENT '业务项目ID（成本发票动作）'",
  );
  await ensureNullableColumn(
    "merge_common_feishu_bot_actions",
    "projectNo",
    "`projectNo` VARCHAR(64) NULL COMMENT '业务项目号（成本发票动作）'",
  );
  await ensureNullableColumn(
    "merge_common_feishu_bot_actions",
    "invoiceJson",
    "`invoiceJson` LONGTEXT NULL COMMENT '确认后的成本发票写入参数'",
  );
  await ensureNullableColumn(
    "merge_common_feishu_bot_actions",
    "attachmentName",
    "`attachmentName` VARCHAR(255) NULL",
  );

  console.log("飞书业务机器人表结构已就绪");
}

main()
  .catch((error) => {
    console.error("飞书业务机器人建表失败", error);
    process.exitCode = 1;
  })
  .finally(() => closeDb());
