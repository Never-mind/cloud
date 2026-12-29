import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import mysql from "mysql2/promise";

async function main() {
  if (process.env.BUSINESS_OWNER_VERIFY_LOCAL !== "1") throw new Error("Set BUSINESS_OWNER_VERIFY_LOCAL=1 for disposable local MySQL verification");
  const port = Number(process.env.BUSINESS_OWNER_VERIFY_PORT ?? 3317);
  const database = `business_owner_verify_${randomBytes(8).toString("hex")}`;
  const admin = await mysql.createConnection({ host: "127.0.0.1", port, user: "root", password: process.env.BUSINESS_OWNER_VERIFY_PASSWORD ?? "" });
  const { closeDb, execute, queryRows } = await import("../src/lib/db");
  try {
    await admin.query(`CREATE DATABASE \`${database}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`);
    Object.assign(process.env, {
      DB_HOST: "127.0.0.1", DB_PORT: String(port), DB_USER: "root",
      DB_PASSWORD: process.env.BUSINESS_OWNER_VERIFY_PASSWORD ?? "", DB_NAME: database,
      NODE_ENV: "test", DB_CONNECTION_LIMIT: "1",
    });
    const minimal = [
      "CREATE TABLE merge_common_users (userId VARCHAR(80),displayName VARCHAR(255),email VARCHAR(255),status VARCHAR(32),feishuOpenId VARCHAR(64),feishuUnionId VARCHAR(64),feishuName VARCHAR(255))",
      "CREATE TABLE merge_cloud_mappings (id VARCHAR(80) PRIMARY KEY)",
      "CREATE TABLE merge_cloud_rows (id VARCHAR(128) PRIMARY KEY,mappingId VARCHAR(80),customerId VARCHAR(64))",
      "CREATE TABLE merge_power_servicefeesnapshots (snapshotNo VARCHAR(128) PRIMARY KEY,countryCode VARCHAR(32),payerCustomerId VARCHAR(64))",
      "CREATE TABLE merge_power_instancecontracts (id VARCHAR(128) PRIMARY KEY)",
      "CREATE TABLE merge_po_settlement_projects (id CHAR(36) PRIMARY KEY,opportunityId VARCHAR(64),customerId VARCHAR(64))",
      "CREATE TABLE merge_common_crm_opportunities (id VARCHAR(64) PRIMARY KEY,ownerName VARCHAR(255))",
    ];
    for (const sql of minimal) await execute(sql);
    const migration = await readFile("scripts/business-owners.sql", "utf8");
    for (const sql of migration.split(";").map((part) => part.trim()).filter(Boolean)) await execute(sql);

    await execute("INSERT INTO merge_cloud_mappings (id) VALUES ('map-1')");
    await execute("INSERT INTO merge_cloud_rows (id,mappingId,customerId) VALUES ('cloud-1','map-1','cust-1'),('cloud-2','map-1','cust-1')");
    await execute("INSERT INTO merge_power_servicefeesnapshots (snapshotNo,countryCode,payerCustomerId) VALUES ('sf-1','BR','cust-1')");
    await execute("INSERT INTO merge_power_instancecontracts (id) VALUES ('contract-1')");
    await execute("INSERT INTO merge_common_crm_opportunities (id,ownerName) VALUES ('opp-1','乙员工')");
    await execute("INSERT INTO merge_po_settlement_projects (id,opportunityId,customerId) VALUES ('project-1','opp-1','cust-1')");
    await execute(`INSERT INTO merge_common_feishu_employees (openId,name,email,source,active,isResigned) VALUES
      ('ou_a','甲员工','a@example.invalid','feishu',1,0),
      ('ou_b','乙员工','b@example.invalid','feishu',1,0),
      ('ou_c','丙员工','c@example.invalid','feishu',1,1)`);

    const service = await import("../src/lib/business-owner-service");
    assert.deepEqual((await service.searchBusinessOwnerOptions("乙", 10)).map((item) => item.openId), ["ou_b"]);
    assert.deepEqual((await service.searchBusinessOwnerOptions("员工", 10)).map((item) => item.openId).sort(), ["ou_a", "ou_b"]);

    await service.replaceEntityBusinessOwners({ moduleKey: "cloud", entityType: "cloud_mapping", entityId: "map-1", owners: [{ openId: "ou_a" }] }, null);
    await service.replaceEntityBusinessOwners({ moduleKey: "cloud", entityType: "cloud_row", entityId: "cloud-2", owners: [{ openId: "ou_b" }] }, null);
    let cloud = await service.attachEffectiveBusinessOwners("cloud", "cloud_row", [
      { id: "cloud-1", mappingId: "map-1", customerId: "cust-1" },
      { id: "cloud-2", mappingId: "map-1", customerId: "cust-1" },
    ], (row) => ({ accountId: String(row.mappingId), customerId: String(row.customerId) }));
    assert.equal(cloud[0].businessOwnerOpenId, "ou_a");
    assert.equal(cloud[0].businessOwnerSource, "account_default");
    assert.equal(cloud[1].businessOwnerOpenId, "ou_b");
    assert.equal(cloud[1].businessOwnerSource, "manual");

    await service.saveBusinessOwnerRule({ moduleKey: "power", scopeType: "country", scopeId: "br", ownerOpenId: "ou_a" }, null);
    await service.saveBusinessOwnerRule({ moduleKey: "power", scopeType: "customer", scopeId: "cust-1", ownerOpenId: "ou_b" }, null);
    await service.replaceEntityBusinessOwners({ moduleKey: "power", entityType: "power_snapshot", entityId: "sf-1", owners: [{ openId: "ou_a" }, { openId: "ou_b" }] }, null);
    let power = await service.attachEffectiveBusinessOwners("power", "power_snapshot", [{ snapshotNo: "sf-1", countryCode: "BR", payerCustomerId: "cust-1" }], (row) => ({ countryCode: String(row.countryCode), customerId: String(row.payerCustomerId) }));
    assert.deepEqual((power[0].businessOwners as Array<Record<string, unknown>>).map((owner) => owner.ownerOpenId), ["ou_a", "ou_b"]);
    assert.equal(power[0].businessOwnerName, "甲员工、乙员工");
    await service.replaceEntityBusinessOwners({ moduleKey: "power", entityType: "power_snapshot", entityId: "sf-1", owners: [] }, null).catch(() => undefined);

    const projectWithLead = await service.attachEffectiveBusinessOwners("project", "settlement_project", [{ id: "project-1", customerId: "cust-1", leadOwnerName: "乙员工" }], (row) => ({ customerId: String(row.customerId), leadOwnerName: String(row.leadOwnerName) }));
    assert.equal(projectWithLead[0].businessOwnerOpenId, "ou_b");
    assert.equal(projectWithLead[0].businessOwnerSource, "lead_inheritance");
    await service.inheritProjectOwnerFromLead("project-1", null);
    const project = await service.attachEffectiveBusinessOwners("project", "settlement_project", [{ id: "project-1", customerId: "cust-1" }], (row) => ({ customerId: String(row.customerId) }));
    assert.equal(project[0].businessOwnerSource, "manual");
    const history = await service.listBusinessOwnerHistory("settlement_project", "project-1");
    assert.equal(history.length, 1);
    assert.match(String(history[0].reason), /继承线索/);

    await assert.rejects(
      service.replaceEntityBusinessOwners({ moduleKey: "cloud", entityType: "cloud_row", entityId: "cloud-1", owners: [{ openId: "ou_c" }] }, null),
      /有效的在职飞书成员/,
    );
    const [{ assignedRows }] = await queryRows<{ assignedRows: number }>("SELECT COUNT(*) AS assignedRows FROM merge_common_business_owner_assignments");
    assert.ok(Number(assignedRows) >= 3);
    console.log("PASS: isolated business owner schema, fuzzy employee search, account defaults, manual overrides, multiple owners, lead inheritance and audit history");
  } finally {
    await closeDb();
    await admin.query(`DROP DATABASE IF EXISTS \`${database}\``);
    await admin.end();
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
