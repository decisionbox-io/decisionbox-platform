// Whether the global Ask side panel is open, and on which project, for usage
// analytics (#539). The panel opens over any page without changing the path
// and keeps its own project across navigation, so the path alone would credit
// a chat to the page underneath — and to whatever project that page is in.
// Module scope, like usage-summary.ts: the tracker sits above the provider
// that knows.

let project: string | null = null;

/** The project of the open Ask side panel, or null when it is closed. */
export function askPanelProject(): string | null {
  return project;
}

export function setAskPanelProject(projectId: string | null): void {
  project = projectId;
}
