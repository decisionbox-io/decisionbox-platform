package agentserver

import (
	gollm "github.com/decisionbox-io/decisionbox/libs/go-common/llm"
)

// The attribution each of the agent's run modes starts from, set on the
// mode's root context so every model call under it carries it: the main
// client's, and those a plugin or the table-description step makes with a
// provider of its own. None is spent on a person; all are discovery's.

// discoveryAttribution is a discovery run's.
func discoveryAttribution(runID string) gollm.CallAttribution {
	return gollm.CallAttribution{Feature: gollm.FeatureDiscovery, Ref: "run:" + runID}
}

// indexAttribution is a schema index build's: its run, or the project when
// the build has no run id.
func indexAttribution(projectID, runID string) gollm.CallAttribution {
	ref := "index:" + projectID
	if runID != "" {
		ref = "index:" + runID
	}
	return gollm.CallAttribution{Feature: gollm.FeatureDiscovery, Ref: ref}
}

// validationAttribution is a document validation's: the discovery run it
// checks, or the job itself when it names none.
func validationAttribution(job *validationJobDoc) gollm.CallAttribution {
	ref := "validation:" + job.ID
	if job.DiscoveryID != "" {
		ref = "run:" + job.DiscoveryID
	}
	return gollm.CallAttribution{Feature: gollm.FeatureDiscovery, Ref: ref}
}
