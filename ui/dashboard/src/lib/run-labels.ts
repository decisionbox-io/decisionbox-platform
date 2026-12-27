// The words the project page uses for a discovery run.
//
// A build that layers its own dashboard over this one can put its own file at
// this path to call a run something else; the page reads every one of these
// from here, and so do its tests, so the tests hold for either wording.
export const runLabels = {
  /** The button that starts a run. */
  start: 'Run discovery',
  /** The control that opens the step budget and the area picker. Here it is
   *  the same button: it opens a menu. */
  pickerTrigger: 'Run discovery',
  /** The button while a run is in flight. */
  inFlight: 'Running...',
  started: 'Discovery started',
  running: 'Discovery running',
  paused: 'Discovery paused',
  complete: 'Discovery complete',
  failed: 'Discovery failed',
  cancelled: 'Discovery cancelled',
  runError: 'Discovery run error',
  runs: 'Discovery runs',
};
