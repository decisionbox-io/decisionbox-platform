package apiserver

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/decisionbox-io/decisionbox/libs/go-common/vectorstore"
)

// fakeVectorStore stands in for a connected Qdrant provider.
type fakeVectorStore struct{ vectorstore.Provider }

func TestWaitForQdrantConnectsAfterARefusal(t *testing.T) {
	calls, closed := 0, false
	want := &fakeVectorStore{}
	got, closeFn, err := waitForQdrant(context.Background(), time.Minute, func(context.Context) (vectorstore.Provider, func(), error) {
		calls++
		if calls == 1 {
			return nil, func() {}, errors.New("connection refused")
		}
		return want, func() { closed = true }, nil
	})
	if err != nil {
		t.Fatalf("want a connection after one refusal, got %v", err)
	}
	if got != want || calls != 2 {
		t.Fatalf("got %v after %d calls, want the fake store after 2", got, calls)
	}
	closeFn()
	if !closed {
		t.Fatal("the returned close function must close the connected provider")
	}
}

func TestWaitForQdrantGivesUpAfterTheWait(t *testing.T) {
	got, closeFn, err := waitForQdrant(context.Background(), 0, func(context.Context) (vectorstore.Provider, func(), error) {
		return nil, func() {}, errors.New("connection refused")
	})
	if err == nil || got != nil {
		t.Fatalf("want the connection error and no provider, got %v, %v", got, err)
	}
	closeFn() // must be safe to call
}

func TestConfigureSourcesRetriesThenSucceeds(t *testing.T) {
	calls := 0
	err := configureSources(context.Background(), time.Minute, func(context.Context) error {
		calls++
		if calls == 1 {
			return errors.New("index build timed out")
		}
		return nil
	})
	if err != nil || calls != 2 {
		t.Fatalf("want success on the second call, got calls=%d err=%v", calls, err)
	}
}

func TestConfigureSourcesReportsAPersistentFailure(t *testing.T) {
	err := configureSources(context.Background(), 0, func(context.Context) error {
		return errors.New("vector store is required")
	})
	if err == nil {
		t.Fatal("want the configuration error back")
	}
}
