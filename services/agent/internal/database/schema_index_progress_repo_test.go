package database

import (
	"testing"

	"github.com/decisionbox-io/decisionbox/services/agent/internal/models"
)

// Every phase the agent sets must be accepted by this validator.
//
// A phase constant added to models and not here is not a build error: SetPhase
// fails at runtime, logs a warning, and the dashboard keeps showing the
// previous phase. That is exactly what happened to the structural read, so a
// leg that can run for minutes on a source without a bulk column read was
// invisible while it ran.
func TestIsValidAgentSchemaIndexPhase_AcceptsEveryDeclaredPhase(t *testing.T) {
	for _, phase := range []string{
		models.SchemaIndexPhaseListingTables,
		models.SchemaIndexPhaseSchemaDiscovery,
		models.SchemaIndexPhaseDescribingTables,
		models.SchemaIndexPhaseEmbedding,
		models.SchemaIndexPhaseStructureFingerprint,
	} {
		if !isValidAgentSchemaIndexPhase(phase) {
			t.Errorf("phase %q is declared but rejected", phase)
		}
	}
	if isValidAgentSchemaIndexPhase("not_a_phase") {
		t.Error("an unknown phase must still be rejected")
	}
}
