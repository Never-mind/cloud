import { loadEnvConfig } from "@next/env";

loadEnvConfig(process.cwd());

async function main() {
  const { closeDb } = await import("../src/lib/db");
  const { syncFeishuEmployeeDirectory } = await import("../src/lib/business-owner-service");
  try {
    const result = await syncFeishuEmployeeDirectory(null);
    console.log(JSON.stringify(result));
    if (!result.completeDirectory) {
      console.log(`仍有 ${result.skippedNoName} 位飞书成员缺少姓名、邮箱等识别信息，本轮未更新这些成员。`);
    }
  } finally {
    await closeDb();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : "飞书人员目录同步失败");
  process.exitCode = 1;
});
