package apiserver

import (
	"context"
	"time"

	"github.com/decisionbox-io/decisionbox/libs/go-common/startup"
	"github.com/decisionbox-io/decisionbox/libs/go-common/vectorstore"
	apilog "github.com/decisionbox-io/decisionbox/services/api/internal/log"
)

// sourcesConfigureWait bounds the retries of the knowledge-sources
// configuration at startup. Qdrant is already up by then, so what is left to
// wait out is short.
const sourcesConfigureWait = 30 * time.Second

// waitForQdrant connects to Qdrant at startup, waiting up to wait for it. A
// rolling upgrade restarts Qdrant alongside the API, and an API that gave up
// at the first refusal would run without vector search, knowledge sources and
// Ask until someone restarted it. It returns the provider and its close
// function, or the last connection error once the wait is over.
func waitForQdrant(ctx context.Context, wait time.Duration, connect func(context.Context) (vectorstore.Provider, func(), error)) (vectorstore.Provider, func(), error) {
	var provider vectorstore.Provider
	closeFn := func() {}
	err := startup.Retry(ctx, wait, func(attempt int, err error, next time.Duration) {
		apilog.WithFields(apilog.Fields{"error": err.Error(), "attempt": attempt, "retry_in": next.String()}).
			Warn("Qdrant not reachable yet — waiting for it")
	}, func(ctx context.Context) error {
		p, c, err := connect(ctx)
		if err != nil {
			return err
		}
		provider, closeFn = p, c
		return nil
	})
	if err != nil {
		return nil, func() {}, err
	}
	return provider, closeFn, nil
}

// configureSources runs the knowledge-sources configuration, retrying it for
// up to wait: the plugins it runs (Ask among them) build indexes and can fail
// on a database that is still settling, and nothing retries it later.
func configureSources(ctx context.Context, wait time.Duration, configure func(context.Context) error) error {
	return startup.Retry(ctx, wait, func(attempt int, err error, next time.Duration) {
		apilog.WithFields(apilog.Fields{"error": err.Error(), "attempt": attempt, "retry_in": next.String()}).
			Warn("Knowledge sources provider configuration failed — retrying")
	}, configure)
}
