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
