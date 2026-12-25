package askserve

import (
	"testing"

	gollm "github.com/decisionbox-io/decisionbox/libs/go-common/llm"
	commonmodels "github.com/decisionbox-io/decisionbox/libs/go-common/models"
)

func TestTurnAttribution(t *testing.T) {
	asked := turnAttribution(TurnRequest{TurnID: "t1", CallerSub: "user-1"})
	if want := (gollm.CallAttribution{Subject: "user-1", Feature: gollm.FeatureAsk, Ref: "turn:t1"}); asked != want {
		t.Errorf("asked turn = %+v, want %+v", asked, want)
	}
	for _, origin := range []string{commonmodels.AskOriginBotNote, commonmodels.AskOriginSchedule, commonmodels.AskOriginAlert} {
		got := turnAttribution(TurnRequest{TurnID: "t2", CallerSub: "user-1", Origin: origin})
		if want := (gollm.CallAttribution{Subject: "user-1", Feature: gollm.FeatureBot, Ref: "turn:t2"}); got != want {
			t.Errorf("origin %q = %+v, want %+v", origin, got, want)
		}
	}
}

// The API may name the feature for work it counts elsewhere (a Team Bot's own
// turn is discovery's); an unknown value is ignored.
func TestTurnAttributionTakesTheAPIsFeature(t *testing.T) {
	got := turnAttribution(TurnRequest{TurnID: "t3", CallerSub: "user-1", Origin: commonmodels.AskOriginSchedule, Feature: gollm.FeatureDiscovery})
	if got.Feature != gollm.FeatureDiscovery || got.Subject != "user-1" {
		t.Errorf("named feature = %+v, want discovery on user-1", got)
	}
	got = turnAttribution(TurnRequest{TurnID: "t4", CallerSub: "user-1", Feature: "free"})
	if got.Feature != gollm.FeatureAsk {
		t.Errorf("unknown feature = %+v, want ask", got)
	}
}
