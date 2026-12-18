// Every plugin gets one of the seven categories the ZCode store knows how to label
// and sort: productivity, developer-tools, utilities, finance, legal, template, other.

// Categories used by Claude Code marketplaces, grouped by the ZCode category they map to.
const GROUPS = [
  ['finance', 'finance payments trading'],
  ['legal', 'legal compliance law'],
  ['template', 'template templates boilerplate'],
  ['utilities', 'utilities design creative guides'],
  ['productivity', 'productivity business marketing learning communication writing research product-management project-management'],
  ['developer-tools', 'developer-tools development dev engineering programming languages api database testing quality security governance devops infrastructure deployment cloud automation ai-ml data blockchain web3 gaming performance migration modernization monitoring operations math documentation workflows accessibility tooling orchestration specialized'],
];
const UPSTREAM = new Map(GROUPS.flatMap(([target, words]) => words.split(' ').map((w) => [w, target])));

const KEYWORDS = [
  ['legal', /\b(legal|law|lawsuit|contract|compliance|regulat|gdpr|litigat|nda)\b/i],
  ['finance', /\b(financ|accounting|invoice|payment|billing|budget|tax\b|trading|invest|cryptocurren|bookkeep)\b/i],
  ['template', /\b((?:project|repo|plugin|skill|app|service|api) templates?|boilerplate|scaffold\w*|starter kit|skeleton)\b/i],
  ['productivity', /\b(docx|word document|pdf|pptx|powerpoint|spreadsheet|xlsx|excel|slides|presentation|report|writing|email|meeting|agenda|documentation|readme|changelog|roadmap|retro|standup|interview|pms?|product manager|product management|marketing|market research|personas?|segmentation|survey|sales|customer|business|startup|seo|communicat\w*|note[- ]?taking|vaults?|journal|knowledge base)\b/i],
  ['developer-tools', /\b(code|debug|engineer\w*|develop\w*|test(?:ing|s)?|api|rest|graphql|sql|database|refactor|lint|deploy|ci\/cd|docker|kubernetes|k8s|git\b|security|vulnerab|performance|profil|backend|frontend|full[- ]stack|react|vue|angular|svelte|node|python|typescript|javascript|rust|java\b|compiler|devops|infrastructure|terraform|aws|gcp|azure|mcp|architect|microservice|serverless|hook|skill creator|plugin)\b/i],
  ['utilities', /\b(utilit|helper|toolkit)\b/i],
];

// Skills from anthropics/skills whose category is fixed by hand.
export const DEV_SKILLS = new Set([
  'mcp-builder', 'claude-api', 'webapp-testing', 'web-artifacts-builder', 'skill-creator',
]);
export const DOC_SKILLS = new Set(['docx', 'pptx', 'pdf', 'xlsx']);

function normalize(category) {
  const key = String(category ?? '').trim().toLowerCase().replace(/[\s_]+/g, '-').replace(/-$/, '');
  return UPSTREAM.get(key) ?? UPSTREAM.get(key.replace(/s$/, ''));
}

// `category` is what the upstream marketplace declared, when it declared one.
export function categorize({ category, name, description }) {
  const mapped = normalize(category);
  if (mapped) return mapped;
  const text = `${name}. ${description ?? ''}`;
  for (const [target, re] of KEYWORDS) {
    if (re.test(text)) return target;
  }
  return 'other';
}

// Category of a skill that lives in skills/<name> of this repo.
export function skillCategory(name, description) {
  if (DOC_SKILLS.has(name)) return 'productivity';
  if (DEV_SKILLS.has(name)) return 'developer-tools';
  return categorize({ name, description });
}
