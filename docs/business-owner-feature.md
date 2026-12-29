# 负责人

## 业务口径

- 负责人来源于飞书通讯录，业务表保存稳定的 `open_id`，姓名仅用于显示和导出。
- 华为云现有“华为对账人”是供应商华为侧联系人，继续按文本维护，不与负责人混用。
- 华为云优先取账号服务映射中的负责人，其次客户默认、业务默认，最后显示“待分配”；具体账期可以手工改派覆盖。
- 算力支持按国家配置默认负责人，服务费对账单可单独指定一位或多位负责人。
- 集采项目可从线索/商机对接人继承；只有在飞书目录中存在唯一同名在职成员时才自动继承。项目及关联订单以项目当前负责人为准。
- 人工改派保留前后负责人、操作人和时间，并在 `merge_common_business_owner_history` 中留痕。

## 查询与导出

- 华为云对账台账、算力服务费对账单、集采项目结算均支持按“负责人”列筛选和排序，筛选命中手工负责人、账号/客户/国家/业务默认负责人及线索继承负责人。
- 页面工具栏提供“只看我的”，按当前登录账号对应的飞书 `open_id` 过滤；账号未直接绑定飞书时，会按企业邮箱或唯一姓名匹配人员目录。
- 三个模块的 Excel 导出均包含“负责人”列，并沿用当前搜索、列筛选、排序和“只看我的”条件。

## 入口

- 华为云对账：`跨月对账台账`增加“负责人”列；`服务映射`增加账号级“负责人”。
- 算力服务费：`服务费对账单`增加“负责人”列，并在页面工具栏提供“默认负责人”配置。
- 集采项目：`项目结算`列表和详情页增加负责人选择和改派。
- 飞书员工目录同步接口：`POST /api/business-owners/sync`，仅管理员可执行。
- 飞书员工目录默认每 30 分钟自动同步一次，新增成员会自动追加，离职或移出通讯录的成员在目录完整时自动停用；可通过 `FEISHU_DIRECTORY_AUTO_SYNC=0` 关闭，或通过 `FEISHU_DIRECTORY_AUTO_SYNC_INTERVAL_SECONDS` 调整间隔。
- 负责人默认优先展示 Cloud 部门成员；可通过 `BUSINESS_OWNER_PREFERRED_DEPARTMENTS`（逗号分隔，默认 `Cloud`）调整优先部门名称，或通过 `BUSINESS_OWNER_PREFERRED_DEPARTMENT_IDS` 指定优先部门 ID。
- 员工模糊搜索：`GET /api/business-owners/employees?keyword=姓名`。
- 默认规则：`GET/POST/DELETE /api/business-owners/rules`。
- 实体负责人：`GET/PUT /api/business-owners/assignments`。

## 飞书权限

飞书自建应用需要通讯录读取权限。当前环境中：

- 部门列表和成员 ID 可读取；
- 部分租户尚未开放成员姓名、部门名称的通讯录基础字段。系统会优先用本地系统账号邮箱匹配飞书成员并补齐姓名，例如未绑定飞书的本地账号也能通过企业邮箱匹配；其余仅有邮箱的成员会以邮箱前缀进入搜索目录。
- 没有姓名、邮箱等识别信息的飞书成员会被保留但不误标离职；开通 `contact:user.base:readonly` 等通讯录基础字段权限后，自动同步会补齐真实姓名和部门。
- 飞书返回的部门名称可用后，Cloud 部门会自动优先排序；在部门名称尚未开放前，也可以用 `BUSINESS_OWNER_PREFERRED_DEPARTMENT_IDS` 直接指定 Cloud 部门的 `open_department_id`。

如需立即同步，可执行：

```powershell
npm run sync:business-owner-directory
```

## 数据库升级

在目标数据库按部署流程完成备份后执行：

```powershell
npm run schema:business-owners
npm run schema:business-owners -- --apply
```

迁移只新增四张表，并从已绑定飞书的系统账户初始化人员目录：

- `merge_common_feishu_employees`
- `merge_common_business_owner_defaults`
- `merge_common_business_owner_assignments`
- `merge_common_business_owner_history`

不会自动修改既有账单、项目、发票或回款金额。

## 验证

```powershell
npx vitest run src/lib/business-owner-config.test.ts
$env:BUSINESS_OWNER_VERIFY_LOCAL = '1'
$env:BUSINESS_OWNER_VERIFY_PORT = '3317'
npx tsx scripts/verify-business-owners.ts
```

隔离 MySQL 验证只连接本机测试端口，创建随机测试库并在结束时删除，不读取项目 `.env.local`，不会连接生产库。
