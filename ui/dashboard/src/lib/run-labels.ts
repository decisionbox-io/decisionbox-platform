// The project page's words for a run, in the enterprise dashboard: a
// discovery run is a learning session here. This file replaces the community
// one at the same path; the page and the community tests read every label from
// it, so both hold for this wording.
export const runLabels = {
  /** The button that starts a learning session over every area. */
  start: 'Start learning session',
  /** The step budget and the area picker are behind "Advanced". */
  pickerTrigger: 'Advanced',
  /** The button while a session is in flight. */
  inFlight: 'Learning...',
  started: 'Learning session started',
  running: 'Learning session in progress',
  paused: 'Learning session paused',
  complete: 'Learning session complete',
  failed: 'Learning session failed',
  cancelled: 'Learning session cancelled',
  runError: 'Learning session error',
  runs: 'Learning sessions',
  /** A project with no session yet. */
  none: 'No learning sessions yet',
  first: 'Start the first learning session',
  firstHint: 'Start the first learning session to see insights.',
  waitingHint: 'The schema index is not ready yet. Once indexing finishes, you can start the first learning session.',
  /** Under the count of open questions. */
  sharpen: 'Answer them to sharpen the next learning session.',
};
