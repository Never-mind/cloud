import { navGroups, type EntityConfig } from "./modules";

export type WorkspaceTab = {
  id?: string;
  route: string;
  title: string;
  closable: boolean;
};

export type WorkspaceState = {
  tabs: WorkspaceTab[];
  activeRoute: string;
};

export const HOME_TAB: WorkspaceTab = {
  id: "workspace-home",
  route: "/",
  title: "首页",
  closable: false,
};

type WorkspaceMessage =
  | { type: "cloud-power:route"; route: string; title: string }
  | { type: "cloud-power:open-tab"; route: string; title: string };

declare global {
  interface Window {
    /**
     * app-shell 注册的本地工作区处理器。
     *
     * 首页是被 app-shell 直接渲染的（不在 iframe 里），它发的 open-tab 消息没有 iframe 父级，
     * 以前会退化成 `window.location.assign` 整页跳转 —— 页面被替换后工作区状态和 URL 对不上，
     * 再点「首页」就回不去了。现在有处理器就交给它开标签。
     */
    __cloudPowerWorkspaceHandler?: (message: WorkspaceMessage) => void;
  }
}

function flattenNavItems(groups: typeof navGroups) {
  return groups.flatMap((group) => {
    const flattenChildren = (children: NonNullable<typeof group.children>): EntityConfig[] => children.flatMap((child) => [
      ...child.items,
      ...(child.children ? flattenChildren(child.children) : []),
    ]);
    return [...group.items, ...(group.children ? flattenChildren(group.children) : [])];
  });
}

const workspaceModuleTitles = new Map(flattenNavItems(navGroups).map((item) => [item.route, item.title]));

export function getWorkspaceTabId(tab: WorkspaceTab) {
  return tab.id ?? `workspace-route:${tab.route}`;
}

function ensureUniqueTabIds(tabs: WorkspaceTab[]) {
  const used = new Set<string>();
  let changed = false;
  const next = tabs.map(tab => {
    let id = getWorkspaceTabId(tab);
    if (used.has(id)) {
      const base = `workspace-route:${tab.route}`;
      id = base;
      let suffix = 2;
      while (used.has(id)) {
        id = `${base}:${suffix}`;
        suffix += 1;
      }
      changed = true;
      used.add(id);
      return { ...tab, id };
    }
    used.add(id);
    return tab;
  });
  return changed ? next : tabs;
}

export function normalizeWorkspaceState(state: WorkspaceState): WorkspaceState {
  const tabsByRoute = new Map<string, WorkspaceTab>();
  const usedIds = new Set<string>();
  for (const tab of state.tabs) {
    if (!tab || !tab.route || tabsByRoute.has(tab.route)) continue;
    const route = getWorkspaceRouteFromLocation(
      new URL(tab.route, "http://local").pathname,
      new URL(tab.route, "http://local").search,
    );
    // The standalone opportunity module was removed; do not restore its stale
    // iframe after upgrading. Sales opportunities now live inside prospect detail.
    if (new URL(route, "http://local").pathname === "/prospects/opportunities") continue;
    if (tabsByRoute.has(route)) continue;
    let id = getWorkspaceTabId({ ...tab, route });
    if (usedIds.has(id)) {
      const base = `workspace-route:${route}`;
      id = base;
      let suffix = 2;
      while (usedIds.has(id)) {
        id = `${base}:${suffix}`;
        suffix += 1;
      }
    }
    usedIds.add(id);
    const normalizedTab = { ...tab, route, title: getWorkspaceTabTitle(route), id };
    tabsByRoute.set(route, normalizedTab);
  }
  if (!tabsByRoute.has("/")) tabsByRoute.set("/", HOME_TAB);
  const tabs = Array.from(tabsByRoute.values());
  const activeUrl = new URL(state.activeRoute || "/", "http://local");
  const normalizedActiveRoute = getWorkspaceRouteFromLocation(activeUrl.pathname, activeUrl.search);
  const activeRoute = tabs.some((tab) => tab.route === normalizedActiveRoute) ? normalizedActiveRoute : "/";
  return {
    tabs,
    activeRoute,
  };
}

export function createInitialWorkspace(route = "/", title = "首页"): WorkspaceState {
  if (route === "/") {
    return { tabs: [HOME_TAB], activeRoute: "/" };
  }
  const tab = { id: `workspace-route:${route}`, route, title, closable: true };
  return { tabs: [HOME_TAB, tab], activeRoute: route };
}

export function openWorkspaceTab(state: WorkspaceState, tab: WorkspaceTab): WorkspaceState {
  const tabs = ensureUniqueTabIds(state.tabs);
  const normalizedState = tabs === state.tabs ? state : { ...state, tabs };
  const existing = tabs.find((item) => item.route === tab.route);
  if (existing) {
    return normalizedState.activeRoute === existing.route ? normalizedState : { ...normalizedState, activeRoute: existing.route };
  }
  /**
   * 列表页进入详情时标签会保留列表页的 ID、只更新 route。
   * 此时再从侧栏打开模块列表，不能复用同一个 ID 新增第二个标签，
   * 否则两个 iframe 的 ID/React key 冲突，界面会继续停留在旧详情页。
   * 直接把这个模块标签恢复为列表页。
   */
  const tabId = getWorkspaceTabId(tab);
  const sameIdTab = tabs.find((item) => getWorkspaceTabId(item) === tabId);
  if (sameIdTab) {
    const nextTabs = tabs.map((item) =>
      getWorkspaceTabId(item) === tabId
        ? { ...item, route: tab.route, title: tab.title }
        : item,
    );
    return { tabs: nextTabs, activeRoute: tab.route };
  }
  const nextTab = { ...tab, id: tab.id ?? `workspace-route:${tab.route}` };
  return {
    tabs: [...tabs, nextTab],
    activeRoute: nextTab.route,
  };
}

export function updateWorkspaceTabRoute(
  state: WorkspaceState,
  tabId: string,
  route: string,
  title: string,
): WorkspaceState {
  const index = state.tabs.findIndex((tab) => getWorkspaceTabId(tab) === tabId);
  if (index < 0) return state;

  if (state.tabs[index].route === route && state.tabs[index].title === title) return state;

  const duplicateIndex = state.tabs.findIndex((tab, tabIndex) => tabIndex !== index && tab.route === route);
  const duplicate = duplicateIndex >= 0 ? state.tabs[duplicateIndex] : undefined;
  if (duplicate) {
    // The source iframe is the one that has already been loaded. Keep it as
    // the destination tab so a stale/restored duplicate cannot activate an
    // unloaded iframe and leave the workspace blank.
    const tabs = state.tabs.filter((_, tabIndex) => tabIndex !== duplicateIndex);
    const sourceIndex = tabs.findIndex((tab) => getWorkspaceTabId(tab) === tabId);
    if (sourceIndex < 0) return state;
    tabs[sourceIndex] = { ...tabs[sourceIndex], id: tabId, route, title };
    return {
      ...state,
      activeRoute: duplicate.route,
      tabs,
    };
  }

  const tabs = [...state.tabs];
  tabs[index] = { ...tabs[index], id: tabId, route, title };
  return { tabs, activeRoute: route };
}

export function closeWorkspaceTab(state: WorkspaceState, route: string): WorkspaceState {
  const tabIndex = state.tabs.findIndex((tab) => tab.route === route);
  const tab = state.tabs[tabIndex];
  if (!tab || !tab.closable) return state;

  const nextTabs = state.tabs.filter((item) => item.route !== route);
  if (state.activeRoute !== route) {
    return { ...state, tabs: nextTabs };
  }

  const nextActive = nextTabs[Math.max(0, tabIndex - 1)] ?? HOME_TAB;
  return {
    tabs: nextTabs.length ? nextTabs : [HOME_TAB],
    activeRoute: nextActive.route,
  };
}

export function getEmbeddedRoute(route: string) {
  const url = new URL(route, "http://local");
  if (url.pathname === "/") return "/";
  url.searchParams.set("embed", "1");
  return `${url.pathname}${url.search}`;
}

export function getWorkspaceRouteFromLocation(pathname: string, search: string) {
  const params = new URLSearchParams(search);
  params.delete("embed");
  const query = params.toString();
  return query ? `${pathname}?${query}` : pathname;
}

export function getWorkspaceTabTitle(route: string) {
  const pathname = new URL(route, "http://local").pathname.replace(/\/$/, "") || "/";
  const exactTitles: Record<string, string> = {
    "/": "首页",
    "/finance/prepayment-contracts": "预付款合同",
    "/finance/monthly-prepayment-writeoffs": "预付款每月核销明细",
    "/finance/service-fee-snapshots": "服务费对账单",
    "/finance/service-fee-snapshot-items": "服务费对账单明细",
    "/finance/billing-statements": "月账单对账单",
    "/po/settlement-projects": "项目结算",
  };
  if (exactTitles[pathname]) return exactTitles[pathname];
  const moduleTitle = workspaceModuleTitles.get(pathname);
  if (moduleTitle) return moduleTitle;
  if (/^\/finance\/prepayment-contracts\/[^/]+$/.test(pathname)) return "预付款合同明细";
  if (/^\/finance\/billing-statements\/[^/]+$/.test(pathname)) return "月账单对账单明细";
  if (/^\/product-catalog\/[^/]+$/.test(pathname)) return "产品主档详情";
  if (/^\/suppliers\/[^/]+$/.test(pathname)) return "供应商详情";
  if (/^\/prospects\/[^/]+$/.test(pathname)) return "潜在客户详情";
  if (/^\/customers\/[^/]+$/.test(pathname)) return "正式客户详情";
  if (/^\/undertaking-units\/[^/]+$/.test(pathname)) return "承接单位详情";
  if (/^\/requests\/orders\/[^/]+$/.test(pathname)) return "需求单明细";
  if (/^\/purchase\/orders\/[^/]+$/.test(pathname)) return "采购订单明细";
  if (/^\/customer-pos\/[^/]+$/.test(pathname)) return "客户PO明细";
  if (/^\/quotation\/list\/[^/]+$/.test(pathname)) return "报价单明细";
  if (/^\/finance\/billing-adjustments\/[^/]+$/.test(pathname)) return "月账单调整单明细";
  if (/^\/finance\/prepayment-writeoff-adjustments\/[^/]+$/.test(pathname)) return "预付款核销调整单明细";
  if (/^\/finance\/balance-settlements\/[^/]+$/.test(pathname)) return "实例结差明细";
  return "业务明细";
}

export function postWorkspaceMessage(message: WorkspaceMessage) {
  if (typeof window === "undefined") return;
  if (window.parent === window) {
    if (window.__cloudPowerWorkspaceHandler) {
      window.__cloudPowerWorkspaceHandler(message);
      return;
    }
    window.location.assign(message.route);
    return;
  }
  window.parent.postMessage(message, window.location.origin);
}
