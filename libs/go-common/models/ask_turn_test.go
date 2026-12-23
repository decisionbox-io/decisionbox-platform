package models

import (
	"encoding/json"
	"testing"

	"go.mongodb.org/mongo-driver/bson"
)

// TestAskTurn_ExecutorRoundTrip locks the on-disk name of the field that
// keeps an API-owned turn out of ask-serve's orphan sweep. A rename would
// make the sweep fail those turns again, and the API's later finish would
// then drop the answer.
func TestAskTurn_ExecutorRoundTrip(t *testing.T) {
	turn := AskTurn{ID: "t1", Executor: AskTurnExecutorAPI}

	raw, err := bson.Marshal(turn)
	if err != nil {
		t.Fatalf("bson marshal: %v", err)
	}
	var doc bson.M
	if err := bson.Unmarshal(raw, &doc); err != nil {
		t.Fatalf("bson unmarshal: %v", err)
	}
	if doc["executor"] != AskTurnExecutorAPI {
		t.Errorf("bson executor = %v, want %q", doc["executor"], AskTurnExecutorAPI)
	}
	var back AskTurn
	if err := bson.Unmarshal(raw, &back); err != nil {
		t.Fatalf("bson decode: %v", err)
	}
	if back.Executor != AskTurnExecutorAPI {
		t.Errorf("bson round trip executor = %q", back.Executor)
	}

	js, err := json.Marshal(turn)
	if err != nil {
		t.Fatalf("json marshal: %v", err)
	}
	var decoded AskTurn
	if err := json.Unmarshal(js, &decoded); err != nil {
		t.Fatalf("json unmarshal: %v", err)
	}
	if decoded.Executor != AskTurnExecutorAPI {
		t.Errorf("json round trip executor = %q", decoded.Executor)
	}

	// A turn written before the field existed has no executor, and the
	// sweep still treats that as ask-serve's.
	legacy, err := bson.Marshal(AskTurn{ID: "t2"})
	if err != nil {
		t.Fatalf("legacy marshal: %v", err)
	}
	var legacyDoc bson.M
	if err := bson.Unmarshal(legacy, &legacyDoc); err != nil {
		t.Fatalf("legacy unmarshal: %v", err)
	}
	if _, ok := legacyDoc["executor"]; ok {
		t.Errorf("empty executor must be omitted, got %v", legacyDoc["executor"])
	}
}
