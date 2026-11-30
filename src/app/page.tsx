import { HomeDashboardPanel } from "@/components/home-dashboard-panel";
import { CrmHomeSalesPipeline } from "@/components/crm-home-sales-pipeline";

export const dynamic = "force-dynamic";

/**
 * 首页。
 *
 * 这里只放标题和分域总览。原来下方还铺了一整张"所有导航分组 + 链接"的网格，
 * 内容与左侧目录完全重复，而且每个链接都要单独过一遍权限过滤；删除后
 * 导航只保留侧边栏一处，首页专注看数据。
 */
export default function HomePage() {
  return (
    <>
      <CrmHomeSalesPipeline />
      <HomeDashboardPanel />
    </>
  );
}
