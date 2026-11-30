# 集采 CRM 研究记录

## 现有代码

- 潜在客户表：`merge_common_prospects`，当前只有跟进状态，没有销售阶段。
- 跟进记录：`merge_common_prospect_followups`，记录沟通内容、跟进状态和下次跟进。
- 转化：`convertProspect` 已使用事务、版本校验和客户重复检查。
- 集采客户 PO：`merge_po_customer_pos`。
- 报价单：`merge_po_quotations`，通过 `sourcePoId/sourcePoNo` 关联客户 PO。
- 项目结算：`merge_po_settlement_projects`，与确认报价单一对一。

## 一期正式项目

集采正式项目定义为已经生成项目结算的唯一机会。

## 首页现状

- `HomeDashboardPanel` 当前顺序：算力、集采、华为云。
- 算力数据计算和图表集中在现有组件中，本次不修改其算法和查询。

## 待完成

- 设计迁移和回滚。
- 新增 stage events 表。
- 新增首页聚合 API。
