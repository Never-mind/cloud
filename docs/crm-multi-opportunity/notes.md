# Notes: 集采 CRM 多销售机会

## Current Model

- `merge_common_prospects` 同时保存客户资料和单条销售机会字段。
- `salesStage`、`needSummary`、`expectedScale`、`expectedAmount`、`currency`、`expectedCloseDate` 都在客户主表。
- `merge_common_prospect_followups` 只关联 `prospectId`，无法区分同一客户的不同机会。
- `merge_common_crm_stage_events` 只关联 `prospectId`，记录的是客户主档的阶段变化。
- 详情页通过修改客户主档来“录入线索资料”或“录入商机资料”，因此同一客户只能保留当前的一组机会字段。

## Target Model

- 客户主档：公司、联系人、来源、负责人等公共资料。
- 销售机会：客户下的多条记录，字段按机会独立维护。
- 跟进记录：增加 `opportunityId`，归属具体机会。
- 阶段历史：增加 `opportunityId`，归属具体机会。
- 首页当前管道按机会展示存量；漏斗转化率按客户去重，避免同一客户多条机会导致转化率超过100%。

## Commands

- `npm run schema:prospects -- --apply`
- `npx tsc --noEmit --pretty false`
- `npm test -- src/lib/prospect.test.ts src/lib/prospect-service.test.ts src/lib/crm-pipeline.test.ts src/lib/crm-opportunity-service.test.ts src/lib/module-search.test.ts src/lib/modules.test.ts src/lib/list-page-capabilities.test.ts`
- `npm run build`

## Known Full-Suite Noise

- 全量测试中另有 5 项与本次 CRM 改造无关的既有失败：日期时区断言（3 项）和两个耗时超过单测默认 timeout 的发票附件测试。

## Iteration 2 Scope

- 在销售机会列表中直接展开机会详情和机会级跟进时间线。
- 从列表直接新增跟进，不要求先进入客户详情页。
- 清楚提示今日跟进、已逾期和未安排跟进。
- 增加机会汇总卡：跟进中线索、跟进中商机、预计金额、逾期数量。
- 为终止机会保存终止原因，并在机会列表中可追溯。
- 机会详情通过独立抽屉展示，不打断客户档案上下文。
- 列表汇总按当前筛选条件计算，金额按币种分别展示。

## Iteration 3 Decision

- 销售机会不是独立一级模块，不提供独立菜单或独立列表页面。
- 所有线索和商机都从潜在客户详情的“销售机会”区域维护。
- 客户详情拆成“线索列表”和“商机列表”，分别提供新增按钮。

## Embedded Layout Fix

- 内嵌页面不再把桌面端 111.1111vh 的缩放补偿叠加到 iframe 内部。
- iframe 内页面固定贴合自身可视高度，由页面文档统一纵向滚动。
- 恢复工作区时清除已下线的 `/prospects/opportunities` 标签。
- 恢复工作区时按当前路由重新计算标签标题，避免旧“销售机会”标题残留。

## Hourglass Visual

- 沙漏最终采用参考图1的五段彩色胶囊条，从宽到窄排列。
- 每条左侧显示阶段编号，中间显示阶段和数量，右侧显示相对上一阶段的转化率。
- 沙漏最大宽度限制为 440px，避免占用过多首页空间。

## Pipeline Board

- 七列分别展示名单、线索、商机、合同、回款、复购、升级。
- 每列最多展示两个客户/机会卡片，顶部显示当前阶段总数。
- 超出预览数量时提供“查看全部”弹窗，最多保留 200 条详情。
- 卡片可以进入对应客户、销售机会或正式客户档案。
