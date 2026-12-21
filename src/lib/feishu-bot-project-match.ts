export type BotProjectCandidateRow = {
  id: string;
  projectNo: string;
  projectName: string;
  customerName?: string;
  contractingUnitName?: string;
  status?: string;
};

export type BotProjectMatch = {
  project: BotProjectCandidateRow;
  score: number;
  matchedBy: "projectNo" | "projectName" | "customerName" | "contractingUnitName";
};

export type BotProjectResolution =
  | { kind: "matched"; match: BotProjectMatch; query: string }
  | { kind: "ambiguous"; candidates: BotProjectMatch[]; query: string }
  | { kind: "none"; candidates: BotProjectMatch[]; query: string };

const CANDIDATE_THRESHOLD = 0.58;
const AUTO_MATCH_THRESHOLD = 0.82;
const STRONG_MARGIN = 0.08;
const MAX_DEFAULT_CANDIDATES = 5;

function text(value: unknown) {
  return String(value ?? "").trim();
}

export function normalizeProjectQuery(input: unknown) {
  return text(input)
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, "");
}

function stripProjectWrappers(value: string) {
  let output = text(value)
    .normalize("NFKC")
    .replace(/[「」『』【】\[\]（）()<>《》"'“”‘’]/g, " ")
    .replace(/[，,。；;：:、!?！？]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  const leading = /^(?:麻烦|请|帮我|帮忙|我要|我想|需要|看看|查一下|找一下|匹配一下|我(?:上传|发|传)的是|上传的是|发的是|把|将|给|这张|这个|这份|该|上述|还是|就|那|这是|这叫|这个是|这张是|说的是|是|放到|放在|放到第|录在|放在|记在|归在|挂在|录入到|录到|上传到|归到|归入|归属到|关联到|记到|添加到|挂到|录入|上传|成本发票|发票文件|发票)+/u;
  for (let index = 0; index < 6; index += 1) {
    const next = output.replace(leading, "").trim();
    if (next === output) break;
    output = next;
  }

  output = output
    .replace(/(?:那个|这个|一下)/gu, "")
    .replace(/(?:里面|中|下|里)?的?(?:成本)?(?:发票|文件|附件)$/u, "")
    .replace(/(?:项目名称|所属项目|对应项目|项目号|项目编号)$/u, "")
    .replace(/(?:那个|这个)?项目$/u, "")
    .replace(/^的+/u, "")
    .replace(/的$/u, "")
    .trim();
  return output;
}

function captureAfter(value: string, pattern: RegExp) {
  const match = value.match(pattern);
  if (!match) return "";
  const captured = match[1] ?? "";
  return captured
    .split(/[，,。；;：:!?！？\n]/u)[0]
    .replace(/(?:里面|中|下|里)$/u, "")
    .replace(/的?(?:成本)?(?:发票|文件|附件)$/u, "")
    .replace(/项目$/u, "")
    .trim();
}

export function extractProjectQuery(message: string) {
  const raw = text(message).normalize("NFKC");
  const projectNo = raw.match(/\b(PJ-[A-Za-z0-9-]+)\b/i)?.[1];
  if (projectNo) return projectNo.toUpperCase();

  const correction = raw.match(
    /(?:不是|不对|错了)[^，,。；;]{0,30}?(?:[，,]\s*)?(?:是|要|应该是|应当是|换成|改成|而是)\s*([^\n，,。；;：:]{1,80})/u,
  );
  if (correction) {
    const captured = stripProjectWrappers(correction[1]);
    if (normalizeProjectQuery(captured)) return captured;
  }

  const explicit = [
    /(?:项目名称|项目名|所属项目|对应项目|项目号|项目编号)\s*(?:是|为|叫|[:：])?\s*([^\n，,。；;]{1,80})/u,
    /(?:录入到|录到|上传到|归到|归入|归属到|关联到|记到|添加到|挂到|放到|放至|属于)\s*([^\n，,。；;]{1,80})/u,
    /(?:放到|放在|记在|归在|挂在)\s*([^\n，,。；;]{1,80})/u,
  ];
  for (const pattern of explicit) {
    const captured = stripProjectWrappers(captureAfter(raw, pattern));
    if (normalizeProjectQuery(captured)) return captured;
  }

  const beforeProject = raw.match(/([^\n，,。；;：:]{1,80}?)项目/u)?.[1] ?? "";
  const strippedBefore = stripProjectWrappers(beforeProject);
  if (normalizeProjectQuery(strippedBefore)) return strippedBefore;

  return stripProjectWrappers(raw.replace(/\bPJ-[A-Za-z0-9-]+\b/gi, " "));
}

function levenshtein(a: string, b: string) {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i += 1) {
    const current = [i];
    for (let j = 1; j <= b.length; j += 1) {
      const substitution = previous[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1);
      current[j] = Math.min(previous[j] + 1, current[j - 1] + 1, substitution);
    }
    previous = current;
  }
  return previous[b.length];
}

function bigrams(value: string) {
  if (value.length < 2) return value ? [value] : [];
  const output: string[] = [];
  for (let index = 0; index < value.length - 1; index += 1) output.push(value.slice(index, index + 2));
  return output;
}

function diceSimilarity(a: string, b: string) {
  const left = bigrams(a);
  const right = bigrams(b);
  if (!left.length || !right.length) return 0;
  const counts = new Map<string, number>();
  for (const item of left) counts.set(item, (counts.get(item) ?? 0) + 1);
  let overlap = 0;
  for (const item of right) {
    const count = counts.get(item) ?? 0;
    if (count > 0) {
      overlap += 1;
      counts.set(item, count - 1);
    }
  }
  return (2 * overlap) / (left.length + right.length);
}

function isSubsequence(short: string, long: string) {
  let index = 0;
  for (const char of long) {
    if (char === short[index]) index += 1;
    if (index === short.length) return true;
  }
  return short.length === 0;
}

function fuzzyNameScore(query: string, target: string) {
  if (!query || !target) return 0;
  if (query === target) return 1;
  const maxLength = Math.max(query.length, target.length);
  const editSimilarity = 1 - levenshtein(query, target) / maxLength;
  const dice = diceSimilarity(query, target);
  const coverage = Math.min(query.length, target.length) / maxLength;
  let score = editSimilarity * 0.58 + dice * 0.27 + coverage * 0.15;
  if (
    query.length >= 4
    && isSubsequence(query, target)
  ) {
    score = Math.max(score, 0.8 + 0.16 * coverage);
  }
  return Math.min(score, 0.99);
}

function scoreField(query: string, target: unknown) {
  const normalized = normalizeProjectQuery(target);
  if (!normalized) return 0;
  if (normalized === query) return 1;

  const shorter = query.length <= normalized.length ? query : normalized;
  const longer = query.length <= normalized.length ? normalized : query;
  const coverage = shorter.length / longer.length;
  if (shorter.length >= 2 && longer.includes(shorter)) {
    // 用户少打项目名中的字时保留较高分；如果用户输入比单个字段更长，
    // 只是“顺带包含”客户名等短字段，则压低分数，避免仅凭“滴滴”抢占项目关键字。
    if (query.length <= normalized.length) {
      return Math.max(0.7, 0.7 + 0.28 * coverage);
    }
    return Math.max(0.62, 0.62 + 0.24 * coverage);
  }
  return fuzzyNameScore(query, normalized);
}

function combinedCustomerProjectScore(query: string, project: BotProjectCandidateRow) {
  const customer = normalizeProjectQuery(project.customerName);
  const projectName = normalizeProjectQuery(project.projectName);
  if (customer.length < 2 || projectName.length < 2 || !query.includes(customer)) return 0;
  const remainder = query.replace(customer, "");
  if (remainder.length < 2) return 0;
  const remainderScore = scoreField(remainder, projectName);
  if (remainderScore < 0.68) return 0;
  return Math.min(0.98, 0.82 + 0.16 * remainderScore);
}

type FieldScore = {
  score: number;
  matchedBy: BotProjectMatch["matchedBy"];
};

function scoreProject(queries: string[], project: BotProjectCandidateRow): FieldScore {
  let best: FieldScore = { score: 0, matchedBy: "projectName" };
  for (const query of queries) {
    if (!query) continue;
    const projectNo = normalizeProjectQuery(project.projectNo);
    const projectName = normalizeProjectQuery(project.projectName);
    if (projectNo && query === projectNo) {
      return { score: 1.3, matchedBy: "projectNo" };
    }
    if (projectName && query === projectName) {
      return { score: 1.2, matchedBy: "projectName" };
    }

    const fields: Array<[BotProjectMatch["matchedBy"], number, number]> = [
      ["projectNo", scoreField(query, projectNo) * 1.04, 0],
      ["projectName", scoreField(query, projectName), 0],
      ["customerName", scoreField(query, project.customerName) * 0.95, 0],
      ["contractingUnitName", scoreField(query, project.contractingUnitName) * 0.9, 0],
    ];
    for (const [matchedBy, score, adjustment] of fields) {
      if (score > best.score) best = { score: score + adjustment, matchedBy };
    }
    const combinedScore = combinedCustomerProjectScore(query, project);
    if (combinedScore > best.score) best = { score: combinedScore, matchedBy: "projectName" };
  }
  return best;
}

function buildQueries(input: string) {
  const raw = text(input);
  const pj = raw.match(/\b(PJ-[A-Za-z0-9-]+)\b/i)?.[1]?.toUpperCase() ?? "";
  const extracted = extractProjectQuery(raw);
  return [...new Set([
    pj,
    raw,
    extracted,
    ...raw.split(/[，,。；;!?！？\n]/u).map((item) => stripProjectWrappers(item)),
  ].map(normalizeProjectQuery).filter(Boolean))];
}

function roundScore(value: number) {
  return Math.round(value * 10000) / 10000;
}

export function matchBotProjects(
  messageOrQuery: string,
  projects: BotProjectCandidateRow[],
  options: { candidateIds?: string[]; maxCandidates?: number } = {},
): BotProjectResolution {
  const queries = buildQueries(messageOrQuery);
  const query = extractProjectQuery(messageOrQuery) || text(messageOrQuery);
  if (!queries.length) return { kind: "none", candidates: [], query };

  const allowed = options.candidateIds?.length ? new Set(options.candidateIds) : null;
  const scored = projects
    .filter((project) => !allowed || allowed.has(text(project.id)))
    .map((project) => ({ project, ...scoreProject(queries, project) }))
    .map((item) => ({ ...item, score: roundScore(item.score) }))
    .filter((item) => item.score >= CANDIDATE_THRESHOLD)
    .sort((left, right) => {
      if (right.score !== left.score) return right.score - left.score;
      const leftClosed = text(left.project.status) === "closed" ? 1 : 0;
      const rightClosed = text(right.project.status) === "closed" ? 1 : 0;
      if (leftClosed !== rightClosed) return leftClosed - rightClosed;
      return text(right.project.projectNo).localeCompare(text(left.project.projectNo), "zh-CN");
    });

  if (!scored.length) return { kind: "none", candidates: [], query };

  const maxCandidates = Math.max(1, Math.min(10, Math.floor(options.maxCandidates ?? MAX_DEFAULT_CANDIDATES)));
  const top = scored[0];
  const second = scored[1];
  const margin = second ? top.score - second.score : top.score;
  const onlyOneExact = scored.filter((item) => item.score >= 1.18).length === 1;
  const exactMatch = onlyOneExact && top.score >= 1.18;
  const strongUnique = !second && top.score >= AUTO_MATCH_THRESHOLD;
  const clearWinner = top.score >= AUTO_MATCH_THRESHOLD && margin >= STRONG_MARGIN;

  if (exactMatch || strongUnique || clearWinner) {
    return { kind: "matched", match: top, query };
  }
  return {
    kind: "ambiguous",
    candidates: scored.slice(0, maxCandidates),
    query,
  };
}

const CHINESE_NUMBERS: Record<string, number> = {
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
  十: 10,
};

export function parseProjectSelection(message: string, count: number): number | null {
  if (!Number.isFinite(count) || count <= 0) return null;
  const raw = text(message).normalize("NFKC");
  if (!raw || /不是|换成|改成|不要|不选/u.test(raw)) return null;
  const compact = raw.replace(/\s+/g, "").replace(/[，,。.!！?？]/g, "");
  const match = compact.match(
    /^(?:我?就?选|选择|要|是|就)?(?:第)?([0-9]{1,2}|[一二两三四五六七八九十])(?:个|条|项|号)?(?:吧|就行|好了)?$/u,
  );
  if (!match) return null;
  const token = match[1];
  const index = /^\d+$/.test(token) ? Number(token) : CHINESE_NUMBERS[token];
  if (!Number.isInteger(index) || index < 1 || index > count) return null;
  return index;
}
