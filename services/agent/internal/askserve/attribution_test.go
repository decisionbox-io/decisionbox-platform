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
