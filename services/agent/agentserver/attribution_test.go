package agentserver

import (
	"testing"

	gollm "github.com/decisionbox-io/decisionbox/libs/go-common/llm"
)

func TestRunModesAreAttributedToDiscovery(t *testing.T) {
	cases := []struct {
		name string
		got  gollm.CallAttribution
		ref  string
	}{
		{"discovery run", discoveryAttribution("r1"), "run:r1"},
		{"index build with a run", indexAttribution("p1", "i1"), "index:i1"},
		{"index build without one", indexAttribution("p1", ""), "index:p1"},
		{"validation of a run", validationAttribution(&validationJobDoc{ID: "j1", DiscoveryID: "r2"}), "run:r2"},
		{"validation without a run", validationAttribution(&validationJobDoc{ID: "j1"}), "validation:j1"},
	}
	for _, c := range cases {
		if c.got.Feature != gollm.FeatureDiscovery || c.got.Ref != c.ref || c.got.Subject != "" {
			t.Errorf("%s: got %+v, want feature discovery, ref %s, no person", c.name, c.got, c.ref)
		}
	}
}
