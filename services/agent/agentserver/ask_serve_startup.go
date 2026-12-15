package agentserver

import (
	"context"
	"time"

	"github.com/decisionbox-io/decisionbox/libs/go-common/startup"
	"github.com/decisionbox-io/decisionbox/libs/go-common/vectorstore"
	applog "github.com/decisionbox-io/decisionbox/services/agent/internal/log"
)

// askServeWaitForVectorStore connects ask-serve's vector store, waiting up to
// wait for it: a rolling upgrade restarts Qdrant alongside this service, and a
// store found missing at startup stays missing until the next restart. It
// returns the store and its cleanup, or the last error once the wait is over
// (the caller then runs without search_insights, as before).
func askServeWaitForVectorStore(ctx context.Context, wait time.Duration, connect func(context.Context) (vectorstore.Provider, func(), error)) (vectorstore.Provider, func(), error) {
	var store vectorstore.Provider
	cleanup := func() {}
	err := startup.Retry(ctx, wait, func(attempt int, err error, next time.Duration) {
		applog.WithError(err).WithFields(applog.Fields{"attempt": attempt, "retry_in": next.String()}).
			Warn("ask-serve: Qdrant not reachable yet — waiting for it")
	}, func(ctx context.Context) error {
		vs, c, err := connect(ctx)
		if err != nil {
			return err
		}
		store, cleanup = vs, c
		return nil
	})
	if err != nil {
		return nil, func() {}, err
	}
	return store, cleanup, nil
}

// askServeConfigureSources runs the knowledge-sources configuration, retrying
// it for up to wait, since nothing retries it later.
func askServeConfigureSources(ctx context.Context, wait time.Duration, configure func(context.Context) error) error {
	return startup.Retry(ctx, wait, func(attempt int, err error, next time.Duration) {
		applog.WithError(err).WithFields(applog.Fields{"attempt": attempt, "retry_in": next.String()}).
			Warn("ask-serve: knowledge sources provider configuration failed — retrying")
	}, configure)
}
