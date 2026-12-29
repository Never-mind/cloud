export type DirectoryDepartment = {
  id: string;
  name: string;
};

export type DirectoryContact = {
  openId: string;
  feishuUserId: string | null;
  unionId: string | null;
  name: string;
  enName: string | null;
  email: string | null;
  avatarUrl: string | null;
  departmentIds: string[];
  isResigned: boolean;
};

export type DirectoryLocalUser = {
  userId: string;
  feishuOpenId: string | null;
  feishuUnionId: string | null;
  feishuName: string | null;
  displayName: string | null;
  email: string | null;
  status: string | null;
};

export type DirectoryExistingEmployee = {
  openId: string;
  feishuUserId?: string | null;
  unionId?: string | null;
  name?: string | null;
  enName?: string | null;
  email?: string | null;
  avatarUrl?: string | null;
  departmentIds?: string | null;
  departmentNames?: string | null;
  source?: string | null;
};

export type DirectoryEmployeeRecord = {
  openId: string;
  feishuUserId: string | null;
  unionId: string | null;
  name: string;
  enName: string | null;
  email: string | null;
  avatarUrl: string | null;
  departmentIds: string | null;
  departmentNames: string | null;
  source: "feishu" | "feishu_email" | "system";
  active: number;
  isResigned: number;
};

function text(value: unknown) {
  return String(value ?? "").trim();
}

function normalizedEmail(value: unknown) {
  return text(value).toLowerCase();
}

function normalizedName(value: unknown) {
  return text(value).toLocaleLowerCase("zh-CN").replace(/\s+/g, "");
}

function parseDepartmentIds(value: unknown) {
  const raw = text(value);
  if (!raw) return [] as string[];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map(text).filter(Boolean) : [];
  } catch {
    return [];
  }
}

function isRealName(value: unknown) {
  const name = text(value);
  return Boolean(name) && !name.includes("@");
}

function isAliasOfExistingEmployee(name: string, records: DirectoryEmployeeRecord[]) {
  const local = normalizedName(name);
  if (local.length < 3) return false;
  return records.some((record) => normalizedName(record.name).includes(local));
}

export function buildFeishuEmployeeDirectory({
  contacts,
  departments,
  localUsers,
  existingEmployees,
}: {
  contacts: DirectoryContact[];
  departments: DirectoryDepartment[];
  localUsers: DirectoryLocalUser[];
  existingEmployees: DirectoryExistingEmployee[];
}) {
  const departmentNames = new Map(
    departments
      .map((department) => [text(department.id), text(department.name)] as const)
      .filter(([id, name]) => id && name),
  );
  const existingByOpenId = new Map(
    existingEmployees.map((employee) => [text(employee.openId), employee] as const).filter(([openId]) => openId),
  );
  const usableLocalUsers = localUsers.filter(
    (user) => text(user.userId) !== "admin" && text(user.status) === "active",
  );
  const localByOpenId = new Map<string, DirectoryLocalUser>();
  const localByEmail = new Map<string, DirectoryLocalUser>();
  for (const user of usableLocalUsers) {
    const openId = text(user.feishuOpenId);
    const email = normalizedEmail(user.email);
    if (openId && !localByOpenId.has(openId)) localByOpenId.set(openId, user);
    if (email && !email.endsWith("@feishu.local") && !localByEmail.has(email)) {
      localByEmail.set(email, user);
    }
  }

  const matchedLocalUserIds = new Set<string>();
  const records: DirectoryEmployeeRecord[] = [];
  let skippedNoName = 0;
  let emailFallbackCount = 0;

  for (const contact of contacts) {
    const openId = text(contact.openId);
    if (!openId) continue;
    const email = normalizedEmail(contact.email);
    const local = localByOpenId.get(openId) || (email ? localByEmail.get(email) : undefined);
    if (local?.userId) matchedLocalUserIds.add(text(local.userId));
    const existing = existingByOpenId.get(openId);
    const rawName = text(contact.name) || text(contact.enName);
    const localName = text(local?.feishuName) || text(local?.displayName);
    const existingName = text(existing?.name);
    const fallbackEmail = email || normalizedEmail(local?.email) || normalizedEmail(existing?.email);
    const existingIsEmailFallback =
      text(existing?.source) === "feishu_email"
      || Boolean(
        existingName
        && fallbackEmail
        && existingName.toLowerCase() === fallbackEmail.split("@")[0].toLowerCase(),
      );
    const preservedName = isRealName(existingName) && !existingIsEmailFallback ? existingName : "";
    const name = rawName || localName || preservedName || (fallbackEmail ? fallbackEmail.split("@")[0] : "");
    if (!name) {
      skippedNoName += 1;
      continue;
    }

    const authoritativeName = Boolean(rawName || localName || preservedName);
    if (!authoritativeName) emailFallbackCount += 1;
    const storedEmail = email || normalizedEmail(local?.email) || text(existing?.email) || null;
    const departmentIds = [
      ...new Set([
        ...contact.departmentIds.map(text).filter(Boolean),
        ...parseDepartmentIds(existing?.departmentIds),
      ]),
    ];
    const resolvedDepartmentNames = departmentIds
      .map((id) => departmentNames.get(id))
      .filter((value): value is string => Boolean(value));
    const enName =
      text(contact.enName) ||
      (localName && localName !== name ? localName : "") ||
      text(existing?.enName) ||
      null;

    records.push({
      openId,
      feishuUserId: text(contact.feishuUserId) || text(existing?.feishuUserId) || null,
      unionId: text(contact.unionId) || text(local?.feishuUnionId) || text(existing?.unionId) || null,
      name,
      enName,
      email: storedEmail,
      avatarUrl: text(contact.avatarUrl) || text(existing?.avatarUrl) || null,
      departmentIds:
        departmentIds.length > 0
          ? JSON.stringify(departmentIds)
          : text(existing?.departmentIds) || null,
      departmentNames: resolvedDepartmentNames.length > 0
        ? resolvedDepartmentNames.join(" / ").slice(0, 500)
        : text(existing?.departmentNames) || null,
      source: authoritativeName ? "feishu" : "feishu_email",
      active: contact.isResigned ? 0 : 1,
      isResigned: contact.isResigned ? 1 : 0,
    });
  }

  for (const local of usableLocalUsers) {
    const userId = text(local.userId);
    if (matchedLocalUserIds.has(userId)) continue;
    const openId = text(local.feishuOpenId);
    const localName = text(local.feishuName) || text(local.displayName);
    if (!openId || !localName || records.some((record) => record.openId === openId)) continue;
    const existing = existingByOpenId.get(openId);
    const departmentIds = parseDepartmentIds(existing?.departmentIds);
    records.push({
      openId,
      feishuUserId: text(existing?.feishuUserId) || null,
      unionId: text(local.feishuUnionId) || text(existing?.unionId) || null,
      name: localName,
      enName: text(local.feishuName) && text(local.displayName) && localName !== text(local.displayName)
        ? text(local.displayName)
        : text(existing?.enName) || null,
      email: normalizedEmail(local.email) || text(existing?.email) || null,
      avatarUrl: text(existing?.avatarUrl) || null,
      departmentIds: departmentIds.length > 0 ? JSON.stringify(departmentIds) : null,
      departmentNames: text(existing?.departmentNames) || null,
      source: "system",
      active: 1,
      isResigned: 0,
    });
    continue;
  }

  // 未绑定飞书、但姓名只是已同步成员英文别名的本地账号不再重复展示。
  for (const local of usableLocalUsers) {
    if (matchedLocalUserIds.has(text(local.userId))) continue;
    const localName = text(local.feishuName) || text(local.displayName);
    if (localName && isAliasOfExistingEmployee(localName, records)) {
      matchedLocalUserIds.add(text(local.userId));
    }
  }

  return {
    records,
    skippedNoName,
    emailFallbackCount,
    matchedLocalUsers: matchedLocalUserIds.size,
    completeDirectory: skippedNoName === 0,
  };
}
