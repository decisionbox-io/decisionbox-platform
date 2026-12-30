// Friendly display labels for the Ask transcript. End customers see this UI, so
// raw wire enums (tool names like `search_insights`, insight `type`/`severity`/
// `analysis_area` values) must be humanized before they're shown.

// humanizeEnum turns a wire enum (snake_case, SCREAMING_CASE, kebab-case, or
// camelCase) into Title Case, e.g. `churn_risk` → "Churn Risk", `high` → "High".
// Empty / nullish input yields "".
export function humanizeEnum(value: string | null | undefined): string {
  if (!value) return '';
  const cleaned = String(value)
    .replace(/[_-]+/g, ' ') // snake / kebab → spaces
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2') // camelCase → spaced
    .trim();
  if (!cleaned) return '';
  return cleaned
    .split(/\s+/)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
    .join(' ');
}

// TOOL_EVENT_TITLE maps a tool-event wire name to the friendly phrase shown as
// the card header. Unknown tools fall back to humanizeEnum via toolEventTitle so
// a future tool never surfaces a raw enum to a customer.
const TOOL_EVENT_TITLE: Record<string, string> = {
  query_data: 'Ran a query',
  search_insights: 'Reviewed insights & recommendations',
  lookup_schema: 'Inspected schema',
  search_tables: 'Searched tables',
  run_python: 'Read the attached files',
  view_image: 'Looked at an image',
};

export function toolEventTitle(name: string | null | undefined): string {
  if (!name) return 'Step';
  return TOOL_EVENT_TITLE[name] || humanizeEnum(name);
}

// insightTypeLabel renders an insight/recommendation type enum as a friendly noun.
export function insightTypeLabel(type: string | null | undefined): string {
  if (type === 'recommendation') return 'Recommendation';
  if (type === 'insight') return 'Insight';
  return humanizeEnum(type) || 'Insight';
}
