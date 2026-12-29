import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { loadEnvConfig } from "@next/env";
import { closeDb, execute, queryRows } from "../src/lib/db";

loadEnvConfig(process.cwd());

async function main() {
  const apply = process.argv.includes("--apply");
  const [identity] = await queryRows<{ databaseName: string }>("SELECT DATABASE() AS databaseName");
  const sql = await readFile(resolve("scripts/business-owners.sql"), "utf8");
  const statements = sql.split(";").map((part) => part.trim()).filter(Boolean);
  console.log(JSON.stringify({ host: process.env.DB_HOST ?? "localhost", database: identity.databaseName, apply, tables: 4 }));
  for (const statement of statements) {
    const table = statement.match(/CREATE TABLE IF NOT EXISTS `([^`]+)`/)?.[1] ?? "unknown";
    console.log(`${apply ? "APPLY" : "PLAN"} ${table}`);
    if (apply) await execute(statement);
  }
  if (apply) {
    await execute(`
      INSERT INTO merge_common_feishu_employees
        (openId,feishuUserId,unionId,name,email,source,active,isResigned,lastSyncedAt)
      SELECT feishuOpenId,NULL AS feishuUserId,feishuUnionId,
        COALESCE(NULLIF(feishuName,''),NULLIF(displayName,''),email,feishuOpenId),
        NULLIF(email,''),'system',IF(status='active',1,0),0,CURRENT_TIMESTAMP
      FROM merge_common_users
      WHERE COALESCE(feishuOpenId,'')<>''
      ON DUPLICATE KEY UPDATE
        name=IF(COALESCE(merge_common_feishu_employees.name,'')='',VALUES(name),merge_common_feishu_employees.name),
        email=COALESCE(NULLIF(merge_common_feishu_employees.email,''),VALUES(email)),
        active=IF(merge_common_feishu_employees.source='system',VALUES(active),merge_common_feishu_employees.active),
        updatedAt=CURRENT_TIMESTAMP
    `);
    const [count] = await queryRows<{ employees: number }>("SELECT COUNT(*) AS employees FROM merge_common_feishu_employees");
    console.log(`已从已绑定飞书的系统账户初始化 ${Number(count?.employees ?? 0)} 位成员`);
  }
}

main()
  .catch((error) => {
    console.error(error instanceof Error ? error.message : "负责人迁移失败");
    process.exitCode = 1;
  })
  .finally(closeDb);
