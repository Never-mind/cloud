import type { CrmPipelineSnapshot } from "./crm-pipeline";

const FUNNEL_KEYS = ["leads", "followed", "opportunities", "quoted", "projects"] as const;

/**
 * 沙漏显示相对首层潜在客户的累计转化率。
 * 每个阶段都除以同一分母，并限制不超过上一层，避免展示时出现“下层反弹”。
 */
export function cumulativeCrmFunnelRates(funnel: CrmPipelineSnapshot["funnel"]) {
  const base = Number(funnel.leads ?? 0);
  if (base <= 0) return FUNNEL_KEYS.map((_, index) => index === 0 ? 1 : 0);
  let previous = 1;
  return FUNNEL_KEYS.map((key, index) => {
    if (index === 0) return 1;
    const rate = Math.min(previous, Math.max(0, Number(funnel[key] ?? 0) / base));
    previous = rate;
    return rate;
  });
}
