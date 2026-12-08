package agentserver

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/decisionbox-io/decisionbox/libs/go-common/vectorstore"
)

type fakeAskServeStore struct{ vectorstore.Provider }

func TestAskServeWaitForVectorStoreConnectsAfterARefusal(t *testing.T) {
	calls, cleaned := 0, false
	want := &fakeAskServeStore{}
	got, cleanup, err := askServeWaitForVectorStore(context.Background(), time.Minute, func(context.Context) (vectorstore.Provider, func(), error) {
		calls++
		if calls == 1 {
			return nil, func() {}, errors.New("connection refused")
		}
		return want, func() { cleaned = true }, nil
	})
	if err != nil || got != want || calls != 2 {
		t.Fatalf("got %v, %v after %d calls; want the fake store after 2", got, err, calls)
	}
	cleanup()
	if !cleaned {
		t.Fatal("the returned cleanup must close the connected store")
	}
}

func TestAskServeWaitForVectorStoreGivesUpAfterTheWait(t *testing.T) {
	got, cleanup, err := askServeWaitForVectorStore(context.Background(), 0, func(context.Context) (vectorstore.Provider, func(), error) {
		return nil, func() {}, errors.New("connection refused")
	})
	if err == nil || got != nil {
		t.Fatalf("want the error and no store, got %v, %v", got, err)
	}
	cleanup() // must be safe to call
}

func TestAskServeConfigureSources(t *testing.T) {
	calls := 0
	if err := askServeConfigureSources(context.Background(), time.Minute, func(context.Context) error {
		calls++
		if calls == 1 {
			return errors.New("index build timed out")
		}
		return nil
	}); err != nil || calls != 2 {
		t.Fatalf("want success on the second call, got calls=%d err=%v", calls, err)
	}
	if err := askServeConfigureSources(context.Background(), 0, func(context.Context) error {
		return errors.New("vector store is required")
	}); err == nil {
		t.Fatal("want a persistent failure reported")
	}
}
