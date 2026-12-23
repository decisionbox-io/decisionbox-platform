package askserve

import (
	"context"
	"testing"

	"go.mongodb.org/mongo-driver/bson"
	"go.mongodb.org/mongo-driver/mongo/integration/mtest"

	commonmodels "github.com/decisionbox-io/decisionbox/libs/go-common/models"
)

// The orphan sweep is what CI's unit job can see: the Mongo round trip lives
// in the integration suite, which a pull request does not run unless it is
// labelled for it. This checks the filter the sweep sends, because a sweep
// that still matches every running turn would fail a Playbook turn the API
// is answering, and the later finish would then drop the answer.
func TestSweepOrphans_SkipsTurnsTheAPIIsRunning(t *testing.T) {
	mt := mtest.New(t, mtest.NewOptions().ClientType(mtest.Mock))
	mt.Run("filter", func(mt *mtest.T) {
		store := &turnStore{turns: mt.Coll}
		mt.AddMockResponses(mtest.CreateSuccessResponse(
			bson.E{Key: "n", Value: int32(1)},
			bson.E{Key: "nModified", Value: int32(1)},
		))

		n, err := store.SweepOrphans(context.Background())
		if err != nil {
			mt.Fatalf("sweep: %v", err)
		}
		if n != 1 {
			mt.Fatalf("swept = %d, want 1", n)
		}

		evt := mt.GetStartedEvent()
		if evt == nil || evt.CommandName != "update" {
			mt.Fatalf("command = %v, want update", evt)
		}
		updates, err := evt.Command.Lookup("updates").Array().Values()
		if err != nil || len(updates) != 1 {
			mt.Fatalf("updates = %v, err = %v", updates, err)
		}
		filter := updates[0].Document().Lookup("q").Document()
		if got := filter.Lookup("status").StringValue(); got != commonmodels.AskTurnStatusRunning {
			mt.Errorf("status filter = %q, want %q", got, commonmodels.AskTurnStatusRunning)
		}
		excluded := filter.Lookup("executor").Document().Lookup("$ne").StringValue()
		if excluded != commonmodels.AskTurnExecutorAPI {
			mt.Errorf("executor filter excludes %q, want %q", excluded, commonmodels.AskTurnExecutorAPI)
		}
	})
}
