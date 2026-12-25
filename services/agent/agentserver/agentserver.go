// Package agentserver contains the discovery agent startup logic.
// Exported as Run() so that custom builds can import it and register
// additional plugins (warehouse middleware, etc.) via init() before calling Run().
package agentserver

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"os"
	"sort"
	"strconv"
	"strings"
	"time"

	pb "github.com/qdrant/go-client/qdrant"
	"golang.org/x/crypto/argon2"

	goembedding "github.com/decisionbox-io/decisionbox/libs/go-common/embedding"
	gollm "github.com/decisionbox-io/decisionbox/libs/go-common/llm"
	llmlayer "github.com/decisionbox-io/decisionbox/libs/go-common/llmlayer"
	gomodels "github.com/decisionbox-io/decisionbox/libs/go-common/models"
	gomongo "github.com/decisionbox-io/decisionbox/libs/go-common/mongodb"
	"github.com/decisionbox-io/decisionbox/libs/go-common/notify"
	"github.com/decisionbox-io/decisionbox/libs/go-common/oauthreg"
	"github.com/decisionbox-io/decisionbox/libs/go-common/scoring"
	gosecrets "github.com/decisionbox-io/decisionbox/libs/go-common/secrets"
	gosources "github.com/decisionbox-io/decisionbox/libs/go-common/sources"
	"github.com/decisionbox-io/decisionbox/libs/go-common/telemetry"
	"github.com/decisionbox-io/decisionbox/libs/go-common/vectorstore"
	qdrantstore "github.com/decisionbox-io/decisionbox/libs/go-common/vectorstore/qdrant"
	goversion "github.com/decisionbox-io/decisionbox/libs/go-common/version"
	gowarehouse "github.com/decisionbox-io/decisionbox/libs/go-common/warehouse"
	_ "github.com/decisionbox-io/decisionbox/providers/secrets/aws"   // registers "aws"
	_ "github.com/decisionbox-io/decisionbox/providers/secrets/azure" // registers "azure"
	_ "github.com/decisionbox-io/decisionbox/providers/secrets/gcp"   // registers "gcp"
	mongoSecrets "github.com/decisionbox-io/decisionbox/providers/secrets/mongodb"
	"github.com/decisionbox-io/decisionbox/services/agent/internal/ai"
	"github.com/decisionbox-io/decisionbox/services/agent/internal/config"
	"github.com/decisionbox-io/decisionbox/services/agent/internal/database"
	"github.com/decisionbox-io/decisionbox/services/agent/internal/discovery"
	applog "github.com/decisionbox-io/decisionbox/services/agent/internal/log"
	"github.com/decisionbox-io/decisionbox/services/agent/internal/models"
	"github.com/decisionbox-io/decisionbox/services/agent/internal/validation/verifier"

	// LLM provider registrations
	_ "github.com/decisionbox-io/decisionbox/providers/llm/azure-foundry" // registers "azure-foundry"
	_ "github.com/decisionbox-io/decisionbox/providers/llm/bedrock"       // registers "bedrock" (stub)
	_ "github.com/decisionbox-io/decisionbox/providers/llm/claude"        // registers "claude"
	_ "github.com/decisionbox-io/decisionbox/providers/llm/litellm"       // registers "litellm"
	_ "github.com/decisionbox-io/decisionbox/providers/llm/ollama"        // registers "ollama"
	_ "github.com/decisionbox-io/decisionbox/providers/llm/openai"        // registers "openai"
	_ "github.com/decisionbox-io/decisionbox/providers/llm/vertex-ai"     // registers "vertex-ai"

	// Warehouse provider registrations
	_ "github.com/decisionbox-io/decisionbox/providers/warehouse/bigquery"   // registers "bigquery"
	_ "github.com/decisionbox-io/decisionbox/providers/warehouse/databricks" // registers "databricks"
	_ "github.com/decisionbox-io/decisionbox/providers/warehouse/mssql"      // registers "mssql"
	_ "github.com/decisionbox-io/decisionbox/providers/warehouse/postgres"   // registers "postgres"
	_ "github.com/decisionbox-io/decisionbox/providers/warehouse/redshift"   // registers "redshift"
	_ "github.com/decisionbox-io/decisionbox/providers/warehouse/snowflake"  // registers "snowflake"

	// Embedding provider registrations
	_ "github.com/decisionbox-io/decisionbox/providers/embedding/azure-openai" // registers "azure-openai"
	_ "github.com/decisionbox-io/decisionbox/providers/embedding/bedrock"      // registers "bedrock"
	_ "github.com/decisionbox-io/decisionbox/providers/embedding/litellm"      // registers "litellm"
	_ "github.com/decisionbox-io/decisionbox/providers/embedding/ollama"       // registers "ollama"
	_ "github.com/decisionbox-io/decisionbox/providers/embedding/openai"       // registers "openai"
	_ "github.com/decisionbox-io/decisionbox/providers/embedding/vertex-ai"    // registers "vertex-ai"
	_ "github.com/decisionbox-io/decisionbox/providers/embedding/voyage"       // registers "voyage"
)

// Run starts the DecisionBox discovery agent.
// Plugins (warehouse middleware, etc.) can register via init() in their
// packages — import them with blank imports before calling Run().
func Run() {
	var (
		projectID       = flag.String("project-id", "", "Project ID to run discovery for (required)")
		runID           = flag.String("run-id", "", "Discovery run ID for status updates (set by API)")
		forceIndex      = flag.Bool("force", false, "With --mode index-schema: rebuild every datasource even when its structure has not changed since the last index. The operator's override for the things a structure comparison cannot see — a manual schema edit, a newly added business definition, a description worth regenerating.")
		areasFlag       = flag.String("areas", "", "Comma-separated analysis areas to run (empty = all)")
		maxSteps        = flag.Int("max-steps", 100, "Maximum exploration steps")
		minSteps        = flag.Int("min-steps", 0, "Minimum exploration steps before accepting a done signal (0 = no floor). If the LLM says 'done' before this count, it is rejected and exploration continues. Guards against reasoning models that terminate too early.")
		attempt         = flag.Int("attempt", 0, "Which attempt of --run-id this process is, as decided by the API that spawned it. Only meaningful with --resume. 0 means the spawner did not say, in which case the attempt is read from the run document — correct only while that document has not moved on.")
		resume          = flag.Bool("resume", false, "Resume the run named by --run-id from its last exploration checkpoint instead of starting fresh. Replays the steps already executed (no warehouse re-queries, no exploration LLM calls for them) and continues from the next one; a run whose exploration already finished goes straight to analysis. Requires --run-id.")
		includeLog      = flag.Bool("include-log", false, "Include full exploration log")
		testMode        = flag.Bool("test", false, "Test mode - limit analyses for faster testing")
		enableDebugLogs = flag.Bool("enable-debug-logs", true, "Enable detailed debug logging to MongoDB")
		testConnection  = flag.String("test-connection", "", "Test provider connection: 'warehouse', 'llm', 'embedding', or 'blurb-llm'")
		listTables      = flag.Bool("list-tables", false, "List the warehouse's qualified table names as JSON and exit (cheap, no schema/blurb/embed) — powers the pre-index discovery-scope picker.")
		testWarehouseID = flag.String("warehouse-id", "", "For --test-connection / --list-tables: the specific datasource id to target. Empty = the project's primary (back-compat).")
		testLayer       = flag.String("layer", "", "For --test-connection llm: the LLM layer whose provider entry and model to test (e.g. exploration, table_descriptions). Empty = the project's default layer (back-compat).")
		mode            = flag.String("mode", "", "Alternate run mode: 'index-schema' to build the project's schema retrieval index and exit; 'validate-doc' to run the LLM-native verifier+refuter against one insight or recommendation for the job named by --job-id and exit; 'validate-sql' to compile-check a batch of SQL statements against the project's warehouse for the job named by --job-id and exit; 'ask-serve' to run the always-up ad-hoc data Q&A service (a long-lived multi-project HTTP server; does not take --project-id). Default: run discovery.")
		jobID           = flag.String("job-id", "", "Job _id when --mode=validate-doc (ValidationJob) or --mode=validate-sql (SQLValidationJob). Ignored in other modes.")
	)

	flag.Parse()

	cfg, err := config.Load()
	if err != nil {
		fmt.Fprintf(os.Stderr, "Failed to load config: %v\n", err)
		os.Exit(1)
	}

	// validate-doc is keyed by --job-id (the agent reads project_id /
	// discovery_id / doc_id from the loaded ValidationJob row), so it
	// skips the --project-id requirement that gates discovery /
	// index-schema. Dispatched ahead of the project-id check.
	if *mode == "validate-doc" {
		applog.Init(cfg.Service.Name, cfg.Service.LogLevel)
		err := runValidateDoc(cfg, *jobID)
		if err != nil {
			applog.WithError(err).Error("Validate-doc run failed")
		}
		applog.Sync()
		if err != nil {
			os.Exit(1)
		}
		return
	}

	// validate-sql is keyed by --job-id (the agent reads project_id from
	// the loaded SQLValidationJob row), so — like validate-doc — it skips
	// the --project-id requirement and is dispatched ahead of that check.
	if *mode == "validate-sql" {
		applog.Init(cfg.Service.Name, cfg.Service.LogLevel)
		err := runValidateSQL(cfg, *jobID)
		if err != nil {
			applog.WithError(err).Error("Validate-sql run failed")
		}
		applog.Sync()
		if err != nil {
			os.Exit(1)
		}
		return
	}

	// ask-serve is a long-lived, multi-project HTTP service (it pools project
	// connections on demand), so — like validate-doc / validate-sql — it skips
	// the single --project-id requirement and is dispatched ahead of that check.
	if *mode == "ask-serve" {
		applog.Init(cfg.Service.Name, cfg.Service.LogLevel)
		err := runAskServe(cfg)
		if err != nil {
			applog.WithError(err).Error("Ask-serve exited with error")
		}
		applog.Sync()
		if err != nil {
			os.Exit(1)
		}
		return
	}

	if *projectID == "" {
		fmt.Fprintf(os.Stderr, "Error: --project-id is required\n")
		flag.Usage()
		os.Exit(1)
	}

	// index-schema mode is the Phase B pipeline: drop Qdrant collection →
	// list tables → blurb + embed → upsert → exit. Runs before logger
	// init so the exit-code semantics stay clean for the API worker loop
	// that spawned this subprocess.
	if *mode == "index-schema" {
		applog.Init(cfg.Service.Name, cfg.Service.LogLevel)
		err := runIndexSchema(cfg, *projectID, *runID, *forceIndex)
		if err != nil {
			applog.WithError(err).Error("Schema index failed")
		}
		applog.Sync()
		if err != nil {
			os.Exit(1)
		}
		return
	}
	if *mode != "" {
		fmt.Fprintf(os.Stderr, "Error: unknown --mode %q (expected: 'index-schema', 'validate-doc', 'validate-sql', 'ask-serve', or empty)\n", *mode)
		os.Exit(1)
	}

	// Test connection mode runs before logger init — its own logging is minimal
	if *testConnection != "" {
		applog.Init(cfg.Service.Name, cfg.Service.LogLevel)
		if err := runTestConnection(cfg, *projectID, *testConnection, *testWarehouseID, *testLayer); err != nil {
			applog.WithError(err).Error("Test connection failed")
			applog.Sync()
			result, _ := json.Marshal(map[string]interface{}{
				"success": false,
				"error":   err.Error(),
			})
			fmt.Println(string(result))
			os.Exit(1)
		}
		applog.Sync()
		return
	}

	// List-tables mode: cheap pre-index enumeration for the discovery-scope
	// picker. Like test-connection, it prints a single JSON object and exits;
	// logging stays minimal so it doesn't pollute stdout.
	if *listTables {
		applog.Init(cfg.Service.Name, cfg.Service.LogLevel)
		if err := runListTables(cfg, *projectID, *testWarehouseID); err != nil {
			applog.WithError(err).Error("List tables failed")
			applog.Sync()
			result, _ := json.Marshal(map[string]interface{}{
				"success": false,
				"error":   err.Error(),
			})
			fmt.Println(string(result))
			os.Exit(1)
		}
		applog.Sync()
		return
	}

	applog.Init(cfg.Service.Name, cfg.Service.LogLevel)
	defer applog.Sync()

	if *testMode && *maxSteps > 20 {
		*maxSteps = 20
		applog.Info("Test mode enabled - reducing max steps to 20")
	}
	if *minSteps > *maxSteps {
		*minSteps = *maxSteps
	}
	if *minSteps < 0 {
		*minSteps = 0
	}

	applog.WithFields(applog.Fields{
		"project_id": *projectID,
		"max_steps":  *maxSteps,
		"min_steps":  *minSteps,
		"env":        cfg.Service.Environment,
	}).Info("Starting DecisionBox Agent")

	// Parse areas filter
	var selectedAreas []string
	if *areasFlag != "" {
		for _, a := range strings.Split(*areasFlag, ",") {
			a = strings.TrimSpace(a)
			if a != "" {
				selectedAreas = append(selectedAreas, a)
			}
		}
	}

	if err := runDiscovery(cfg, *projectID, *runID, selectedAreas, *maxSteps, *minSteps, *includeLog, *testMode, *enableDebugLogs, *resume, *attempt); err != nil {
		applog.WithError(err).Fatal("Discovery failed")
	}

	applog.Info("Discovery completed successfully")
}

// --- Shared provider initialization helpers ---
// Used by both runDiscovery and runTestConnection to avoid duplication.

func initMongoDB(ctx context.Context, cfg *config.Config) (*gomongo.Client, error) {
	mongoCfg := gomongo.DefaultConfig()
	mongoCfg.URI = cfg.MongoDB.URI
	mongoCfg.Database = cfg.MongoDB.Database
	client, err := gomongo.NewClient(ctx, mongoCfg)
	if err != nil {
		return nil, fmt.Errorf("failed to connect to MongoDB: %w", err)
	}
	applog.Info("Connected to MongoDB")
	return client, nil
}

func initSecretProvider(mongoClient *gomongo.Client) (gosecrets.Provider, error) {
	secretsCfg := gosecrets.LoadConfig()
	if secretsCfg.Provider == "mongodb" || secretsCfg.Provider == "" {
		sp, err := mongoSecrets.NewMongoProvider(
			mongoClient.Collection("secrets"),
			secretsCfg.Namespace,
			secretsCfg.EncryptionKey,
		)
		if err != nil {
			return nil, fmt.Errorf("failed to create secret provider: %w", err)
		}
		applog.WithField("provider", "mongodb").Info("Secret provider initialized")
		return sp, nil
	}
	sp, err := gosecrets.NewProvider(secretsCfg)
	if err != nil {
		return nil, fmt.Errorf("failed to create secret provider: %w", err)
	}
	applog.WithField("provider", secretsCfg.Provider).Info("Secret provider initialized")
	return sp, nil
}

// initWarehouseProvider builds a live warehouse provider for one of the
// project's warehouses. warehouseID selects which one; an empty id
// resolves to the project's primary warehouse (the behaviour for legacy
// single-warehouse projects). Credentials are read from the
// per-warehouse secret key (warehouse.CredentialsKey) — the primary /
// "default" warehouse keeps the legacy "warehouse-credentials" key, so
// existing projects need no secret migration.
// warehouseDomainOr returns the warehouse's own domain-pack binding
// (multi-warehouse: each datasource carries the slug of the pack generated for
// it), falling back to the project-level domain for legacy / single-warehouse
// projects that never had a per-warehouse binding.
func warehouseDomainOr(wh models.WarehouseConfig, projectDomain string) string {
	if wh.Domain != "" {
		return wh.Domain
	}
	return projectDomain
}

// warehouseIDOrDefault returns the warehouse's id, mapping the empty id to the
// reserved default (matching the model accessors + schema_retrieve). Callers use
// it wherever an id feeds a warehouse-scoped lookup, so an id-less default entry
// filters on a concrete "default" rather than being read as "all warehouses".
func warehouseIDOrDefault(wh models.WarehouseConfig) string {
	if wh.ID == "" {
		return models.DefaultWarehouseID
	}
	return wh.ID
}

// applyOAuthAppRegistration adds the deployment's own OAuth client to a
// datasource's provider config when the datasource authenticates with a
// three-legged (user-delegated) method.
//
// The stored credential for such a datasource is a refresh token, which is
// worthless on its own: minting an access token from it requires the client
// that issued it. That client is registered once per deployment per OAuth
// provider — instance-scoped, not on the project document — so it is read here
// rather than travelling with the datasource.
//
// Keyed by the OAuth provider the method declares, not by the datasource slug:
// one registration serves every consumer of that provider, so a customer who
// has registered a Google client once does not register another for the next
// feature that needs one.
//
// A registration field that is simply unset is left out, so the provider
// reports its own "not configured" rather than a secret-store detail. A
// secret store that cannot be READ is a different thing and is returned as an
// error: it has not told us the field is empty, and reporting it as empty
// would send an operator to re-enter an app registration that is already
// there.
func applyOAuthAppRegistration(ctx context.Context, secretProvider gosecrets.Provider, providerSlug string, cfg gowarehouse.ProviderConfig) error {
	// The namespace belongs to the deployment, so nothing a project document
	// carries in it survives to a provider — whether it was written before the
	// datasource routes reserved the namespace, or by something else that
	// writes project documents. Cleared first and unconditionally: a value left
	// standing because its secret happened to be unset would hide a missing app
	// registration behind a stale per-project one, which is the failure this
	// separation exists to make impossible.
	for k := range cfg {
		if strings.HasPrefix(k, oauthreg.ConfigKey("")) {
			delete(cfg, k)
		}
	}

	meta, ok := gowarehouse.GetProviderMeta(providerSlug)
	if !ok {
		return nil // unregistered; NewProvider reports it with the name in hand
	}
	method, ok := meta.AuthMethodByID(cfg["auth_method"])
	if !ok || method.Flow != gowarehouse.FlowAuthorizationCode {
		return nil
	}

	// A three-legged method that names no OAuth provider can never authenticate:
	// there is no registration to look up and therefore no client to mint a token
	// with. That is a registry declaration error, and saying so beats letting the
	// provider report a generic "not configured" for something no operator can fix.
	if method.Authorization == nil || method.Authorization.Provider == "" {
		return fmt.Errorf("datasource provider %q declares a three-legged auth method (%q) with no OAuth provider", providerSlug, method.ID)
	}

	// Record the method this resolved to. A datasource saved while its provider
	// offered exactly one method stored no choice, and AuthMethodByID reads that
	// as the one it can only have been — but a factory switches on the config's
	// own auth_method, so leaving it empty would have this function and the
	// provider disagree about how the datasource authenticates. It is written
	// only on the branch that has established the answer.
	cfg["auth_method"] = method.ID

	oauthProvider := method.Authorization.Provider
	for _, field := range oauthreg.Fields {
		v, err := secretProvider.Get(ctx, "", oauthreg.Key(oauthProvider, field))
		switch {
		case errors.Is(err, gosecrets.ErrNotFound):
			continue
		case err != nil:
			return fmt.Errorf("read the %s OAuth app registration (%s): %w", oauthProvider, field, err)
		}
		if v != "" {
			cfg[oauthreg.ConfigKey(field)] = v
		}
	}
	return nil
}

// warehouseCredentialKey resolves which secret slot a datasource's credential
// lives in, and reports whether the datasource NAMED one.
//
// Derived from the datasource id unless the datasource names a shared slot —
// which is how a credential obtained once can be used by several datasources,
// since a derived key belongs to exactly one. A named slot is composed with
// THIS datasource's provider, so a reference can only ever address a credential
// obtained for it; a datasource naming another provider's slot gets a key that
// cannot exist, which is refused rather than handed a credential it was not
// issued.
//
// Extracted so the index run can fingerprint the credential it is about to use
// without a second, drifting copy of this derivation. Getting it wrong there
// would be quiet: a fingerprint of the wrong slot would compare equal forever.
func warehouseCredentialKey(wh models.WarehouseConfig) (key, sharedRef string, err error) {
	key = gowarehouse.CredentialsKey(wh.ID)
	sharedRef = strings.TrimSpace(wh.Config[gowarehouse.CredentialRefKey])
	if sharedRef == "" {
		return key, "", nil
	}
	shared, ok := gowarehouse.SharedCredentialKey(wh.Provider, sharedRef)
	if !ok {
		return "", sharedRef, fmt.Errorf("data source %q names a shared credential that cannot exist", wh.ID)
	}
	return shared, sharedRef, nil
}

// initWarehouseProvider builds a datasource's provider.
//
// Callers that must know WHICH credential it was built with use
// initWarehouseProviderWithCredential instead; this one is the plain form every
// other caller wants — and it never pays for the identity, which is deliberately
// expensive to compute.
func initWarehouseProvider(ctx context.Context, project *models.Project, warehouseID string, secretProvider gosecrets.Provider, projectID string) (gowarehouse.Provider, error) {
	provider, _, err := initWarehouseProviderWithCredential(ctx, project, warehouseID, secretProvider, projectID)
	return provider, err
}

// initWarehouseProviderWithCredential builds the provider and returns a way to
// ask for a fingerprint of the credential it was actually built with — a
// one-way function of it, never the credential.
//
// A second, independent read of the secret is NOT equivalent, and the
// difference is the wrong way round: a credential rotating between the two
// reads would have the index collect its sample rows under the OLD identity
// while recording the NEW identity's fingerprint. Every later run would then
// compare equal and go on reusing rows the current, more restricted credential
// was never authorised to read — the exact failure the fingerprint exists to
// prevent, introduced by the way it was taken.
//
// Returned as a function and not a value because computing it is deliberately
// slow (see credentialFingerprint) and almost no caller wants it: a provider is
// built for every Ask turn, and only an index run records an identity. Always
// non-nil; it answers "" when there is no identity to establish.
func initWarehouseProviderWithCredential(ctx context.Context, project *models.Project, warehouseID string, secretProvider gosecrets.Provider, projectID string) (gowarehouse.Provider, func() string, error) {
	wh, ok := project.WarehouseByID(warehouseID)
	if !ok || wh.Provider == "" {
		return nil, nil, fmt.Errorf("no warehouse provider configured")
	}

	// A dataset is required only of a source that has datasets. A
	// cube-shaped source has no tables and therefore nothing to put here —
	// demanding one would make it unconfigurable, or force an operator to
	// invent a value that means nothing. The shape is declared at provider
	// registration, so this needs no connection and no credentials.
	datasets := wh.Datasets
	if len(datasets) == 0 && gowarehouse.RequiresDataset(wh.Provider) {
		return nil, nil, fmt.Errorf("no datasets configured in project")
	}

	whCfg := gowarehouse.ProviderConfig{
		"project_id": wh.ProjectID,
		"location":   wh.Location,
	}
	if len(datasets) > 0 {
		whCfg["dataset"] = datasets[0]
	}
	for k, v := range wh.Config {
		whCfg[k] = v
	}

	// Which slot the credential lives in. Derived from the datasource id unless
	// the datasource names one — which is how a credential obtained once can be
	// used by several datasources, since a derived key belongs to exactly one.
	//
	// The ref is not passed on to the provider: it says where the credential was
	// found, which is no more a provider's business than the key it replaces.
	credentialKey, sharedRef, err := warehouseCredentialKey(wh)
	if err != nil {
		return nil, nil, err
	}
	delete(whCfg, gowarehouse.CredentialRefKey)

	whCreds, err := secretProvider.Get(ctx, projectID, credentialKey)
	switch {
	case err == nil && whCreds != "":
		whCfg["credentials_json"] = whCreds
		applog.Info("Warehouse credentials loaded from secret provider")

	case sharedRef != "":
		// A datasource that NAMES a credential and does not get one is a
		// different thing from one that has none. Falling through would build the
		// provider with an empty credential, and some of them read that as "use
		// the ambient identity" — a BigQuery source would run as the agent's own
		// service account, against a project the customer chose. Refuse instead,
		// whether the slot is empty, absent, or unreadable.
		if err == nil {
			return nil, nil, fmt.Errorf("data source %q reads a shared credential that is stored but empty", wh.ID)
		}
		return nil, nil, fmt.Errorf("data source %q reads a shared credential that is not available: %w", wh.ID, err)

	case err != nil && !errors.Is(err, gosecrets.ErrNotFound):
		applog.WithError(err).Warn("Failed to read warehouse credentials from secret provider")
	}

	if err := applyOAuthAppRegistration(ctx, secretProvider, wh.Provider, whCfg); err != nil {
		return nil, nil, err
	}

	provider, err := gowarehouse.NewProvider(wh.Provider, whCfg)
	if err != nil {
		return nil, nil, fmt.Errorf("failed to create warehouse provider (%s): %w", wh.Provider, err)
	}
	provider = gowarehouse.ApplyMiddleware(provider)

	applog.WithFields(applog.Fields{
		"provider":     wh.Provider,
		"warehouse_id": wh.ID,
		"datasets":     datasets,
	}).Info("Warehouse provider initialized")

	// Fingerprinted from the value this provider was built with, so the
	// identity recorded alongside an index is the one that collected its
	// samples. Hashed, never carried: a credential is a secret and this value
	// is stored and logged.
	//
	// Only when the provider actually authenticates with it. A stored
	// credential is not evidence of anything on its own: switching a datasource
	// to an ambient method — BigQuery to ADC, Redshift to an instance role —
	// leaves the previous method's secret in the store, because the config
	// panel writes a replacement and never deletes. Hashing it would record an
	// identity that CANNOT move when the real one does, so re-pointing the
	// deployment at a different principal would leave every later comparison
	// equal, and the index's sample rows would go on being served as if they
	// had been read as the new one.
	//
	// Empty means "cannot be established", which is a refusal to reuse rather
	// than a match — see discovery.Decide.
	cred := whCfg["credentials_json"]
	identity := func() string {
		if cred == "" || !gowarehouse.CredentialEstablishesIdentity(wh.Provider, whCfg) {
			return ""
		}
		return credentialFingerprint(projectID, wh.ID, wh.Provider, cred)
	}
	return provider, identity, nil
}

// credentialFingerprint is the value recorded alongside an index to say which
// credential its sample rows were read under.
//
// # Why this is not a SHA-256 of the credential
//
// It was, and that put a password verifier in MongoDB. For the password auth
// methods — PostgreSQL, SQL Server, Snowflake and others — the stored
// credential IS the password, and a deployment that keeps its secrets in a
// provider-backed store (GCP Secret Manager, Azure Key Vault) deliberately
// keeps them OUT of MongoDB. A plain digest hands anyone with a database dump
// an offline, wordlist-speed check against every candidate password, and —
// being deterministic and unsalted — tells them which projects share one.
//
// So the fingerprint is a password hash, and is built like one:
//
//   - argon2id, which is memory-hard, so the dump is worth roughly nothing: a
//     wordlist runs at tens of guesses per second per core instead of billions.
//   - Salted per datasource, derived from its identity rather than stored. A
//     per-document random salt would be better still, but the comparison
//     happens where only the recorded value is in hand, and deriving it keeps
//     this a plain string equality. Distinctness is what a salt is for here —
//     it stops one precomputation covering every row, and stops equal
//     fingerprints revealing a shared password.
//
// The cost is paid once per index run, against a pass that reads a warehouse's
// whole structure, so it does not show up. It is why this is computed on
// demand rather than for every provider the agent builds.
//
// # Why not an HMAC
//
// Better, and it needs a key that is not in MongoDB — which means either new
// deployment configuration or the agent writing to the secret store, a
// permission deployments do not grant it today. A key would make this
// unattackable rather than expensive to attack; it is the right next step, not
// a reason to keep a bare digest in the meantime.
func credentialFingerprint(projectID, warehouseID, provider, credential string) string {
	// Domain-separated so this salt cannot collide with any other use of the
	// same identifiers, and versioned so a future change of parameters is a
	// distinguishable value rather than a silent mismatch. A mismatch is the
	// harmless direction — one rebuild — but it should be explicable.
	salt := sha256.Sum256([]byte("decisionbox/schema-index/credential-fingerprint/v1\x00" +
		projectID + "\x00" + warehouseID + "\x00" + provider))
	// time=2, memory=32 MiB, threads=2: the interactive end of argon2id, chosen
	// so a run pays tens of milliseconds and a cracker pays everything.
	sum := argon2.IDKey([]byte(credential), salt[:], 2, 32*1024, 2, 32)
	return "a2:" + hex.EncodeToString(sum)
}

func initQdrant(ctx context.Context, cfg *config.Config) (vectorstore.Provider, func(), error) {
	if cfg.Qdrant.URL == "" {
		applog.Info("Qdrant not configured — vector search disabled")
		return nil, func() {}, nil
	}

	// Parse host:port from URL
	host := cfg.Qdrant.URL
	port := 6334
	if parts := strings.SplitN(host, ":", 2); len(parts) == 2 {
		host = parts[0]
		if p, err := strconv.Atoi(parts[1]); err == nil {
			port = p
		}
	}

	provider, err := qdrantstore.New(qdrantstore.Config{
		Host:   host,
		Port:   port,
		APIKey: cfg.Qdrant.APIKey,
	})
	if err != nil {
		return nil, func() {}, fmt.Errorf("failed to create Qdrant client: %w", err)
	}

	if err := provider.HealthCheck(ctx); err != nil {
		if closeErr := provider.Close(); closeErr != nil {
			applog.WithError(closeErr).Warn("Failed to close Qdrant client after health check failure")
		}
		return nil, func() {}, fmt.Errorf("qdrant health check failed: %w", err)
	}

	applog.WithField("url", cfg.Qdrant.URL).Info("Connected to Qdrant")
	return provider, func() {
		if err := provider.Close(); err != nil {
			applog.WithError(err).Warn("Failed to close Qdrant client")
		}
	}, nil
}

// resolveCredential applies the platform's credential-resolution order
// to a single slot: dashboard secret wins, env var is fallback, ambient
// (handled downstream by the provider factory for cloud auth methods) is
// last. The returned source string is one of "dashboard", "env", or
// "none" and is logged so operators can see where the credential came
// from.
//
// The order itself lives in the shared gosecrets.ResolveCredential helper
// so the agent, the API, and the enterprise plugins can't drift apart;
// this wrapper only adds the agent's warn-on-unexpected-error logging.
func resolveCredential(ctx context.Context, secretProvider gosecrets.Provider, projectID, secretKey, envVar string) (value, source string) {
	value, source, err := gosecrets.ResolveCredential(ctx, secretProvider, projectID, secretKey, envVar)
	if err != nil {
		// gcp/aws/azure backends wrap their errors with %w; ResolveCredential
		// already treats a (wrapped) ErrNotFound as "not set" and only
		// returns genuinely unexpected read failures here.
		applog.WithError(err).WithField("secret_key", secretKey).Warn("Failed to read credential from secret provider")
	}
	return value, source
}

func initEmbeddingProvider(ctx context.Context, project *models.Project, secretProvider gosecrets.Provider, projectID string) (goembedding.Provider, error) {
	if project.Embedding.Provider == "" {
		applog.Info("Embedding provider not configured — Phase 9 will skip embedding")
		return nil, nil
	}

	credential, source := resolveCredential(ctx, secretProvider, projectID, "embedding-credentials", "EMBEDDING_API_KEY")

	embCfg := goembedding.ProviderConfig{
		"credentials_json": credential,
		"model":            project.Embedding.Model,
	}
	// Copy provider-specific non-credential config (auth_method,
	// region, project_id, location, role_arn, external_id, …) from
	// the project document so Bedrock / Vertex factories see what the
	// dashboard saved. project.Embedding.Config is the map the
	// dashboard writes when the user picks an auth method or enters
	// method-specific fields.
	for k, v := range project.Embedding.Config {
		embCfg[k] = v
	}

	provider, err := goembedding.NewProvider(project.Embedding.Provider, embCfg)
	if err != nil {
		return nil, fmt.Errorf("failed to create embedding provider (%s): %w", project.Embedding.Provider, err)
	}

	applog.WithFields(applog.Fields{
		"provider":       project.Embedding.Provider,
		"model":          project.Embedding.Model,
		"dims":           provider.Dimensions(),
		"credential_src": source,
	}).Info("Embedding provider initialized")

	return provider, nil
}

// initLLMProvider builds the provider for a project's DEFAULT layer.
//
// Retained at its original signature because the connection test and the TLS
// tests call it, and because "the default layer" is what a caller with no
// layer in mind means. Discovery and ask-serve build a whole layer set
// instead; this is the single-target entry point.
func initLLMProvider(ctx context.Context, cfg *config.Config, project *models.Project, secretProvider gosecrets.Provider, projectID string) (gollm.Provider, error) {
	return initLayerLLMProvider(ctx, cfg, project, secretProvider, projectID, llmlayer.DefaultLayer)
}

// initLayerLLMProvider builds the provider for ONE layer of a project.
//
// A thin wrapper over llmlayer.BuildProvider, which owns the credential chain
// and the merge order — deployment defaults, then the project's own config
// (so a long-running on-prem project keeps the timeout it raised), then the
// layer's resolved prompt-cache setting pinned last.
//
// Ungated: the connection test and schema indexing must work on a project
// that has not yet been through settings. The product paths resolve their
// layers through buildLayerSet, which gates.
func initLayerLLMProvider(ctx context.Context, cfg *config.Config, project *models.Project, secretProvider gosecrets.Provider, projectID, layer string) (gollm.Provider, error) {
	spec, err := project.LayerSpecUnchecked(layer)
	if err != nil {
		return nil, err
	}
	provider, _, err := llmlayer.BuildProvider(ctx, secretProvider, projectID, spec, llmlayer.BuildOptions{
		MaxRetries:     cfg.LLM.MaxRetries,
		TimeoutSeconds: int(cfg.LLM.Timeout.Seconds()),
		RequestDelayMs: cfg.LLM.RequestDelayMs,
		// The agent's long-standing policy: log an unexpected secret-store
		// error and continue on the environment fallback, so an env-only or
		// managed deployment keeps working through a transient blip.
		Logf: func(format string, args ...any) { applog.Info(fmt.Sprintf(format, args...)) },
	})
	if err != nil {
		applog.WithFields(applog.Fields{
			"layer":       layer,
			"provider_id": spec.ProviderID,
			"provider":    spec.Provider,
			"error":       err.Error(),
		}).Error("Failed to create LLM provider")
		return nil, err
	}
	return provider, nil
}

// --- Test connection ---

func runTestConnection(cfg *config.Config, projectID, target, warehouseID, layer string) error {
	switch target {
	case "warehouse", "llm", "embedding", "blurb-llm":
	default:
		return fmt.Errorf("invalid test target %q: must be 'warehouse', 'llm', 'embedding', or 'blurb-llm'", target)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	// Set project ID in context for warehouse middleware (e.g. governance)
	ctx = gowarehouse.WithProjectID(ctx, projectID)

	mongoClient, err := initMongoDB(ctx, cfg)
	if err != nil {
		return err
	}
	defer func() { _ = mongoClient.Disconnect(ctx) }()

	db := database.New(mongoClient)
	projectRepo := database.NewProjectRepository(db)
	project, err := projectRepo.GetByID(ctx, projectID)
	if err != nil {
		return fmt.Errorf("failed to load project %s: %w", projectID, err)
	}

	secretProvider, err := initSecretProvider(mongoClient)
	if err != nil {
		return err
	}

	switch target {
	case "warehouse":
		// Test the requested datasource; an empty id resolves to the primary
		// through the accessor (not the raw id) so a stale / removed
		// primary_warehouse_id falls back to the first configured warehouse
		// instead of failing the test outright. This is what lets the Data
		// Sources UI test a specific secondary, not just the primary.
		testWHID := warehouseID
		if testWHID == "" {
			testWHID = warehouseIDOrDefault(project.PrimaryWarehouse())
		}
		testWH, ok := project.WarehouseByID(testWHID)
		if !ok || testWH.Provider == "" {
			return fmt.Errorf("no warehouse %q configured", testWHID)
		}
		// Scope per-warehouse governance to the datasource under test so its
		// HealthCheck runs under that warehouse's policies (mirrors discovery /
		// ask-serve / validation). Project id was stamped above.
		whCtx := gowarehouse.WithWarehouseID(ctx, testWHID)
		provider, err := initWarehouseProvider(whCtx, project, testWHID, secretProvider, projectID)
		if err != nil {
			return err
		}
		defer provider.Close()

		if err := provider.HealthCheck(whCtx); err != nil {
			return fmt.Errorf("warehouse health check failed: %w", err)
		}

		// Report the datasource we actually health-checked (the one under
		// test), not the legacy singular Warehouse field — the two diverge on a
		// real multi-warehouse project where Warehouse is empty/stale.
		out, err := json.Marshal(map[string]interface{}{
			"success":  true,
			"provider": testWH.Provider,
			"datasets": testWH.GetDatasets(),
		})
		if err != nil {
			return fmt.Errorf("failed to marshal result: %w", err)
		}
		fmt.Println(string(out))

	case "llm":
		// For test connection, use max_retries=1 and no request delay
		testCfg := *cfg
		testCfg.LLM.MaxRetries = 1
		testCfg.LLM.RequestDelayMs = 0

		// An empty --layer is the default layer, which is what every shipped
		// API omitting the flag means and what this target has always tested.
		testTarget := layer
		if testTarget == "" {
			testTarget = llmlayer.DefaultLayer
		}
		if !llmlayer.ValidateLayerKey(testTarget) {
			return fmt.Errorf("unknown LLM layer %q", testTarget)
		}
		spec, err := project.LayerSpecUnchecked(testTarget)
		if err != nil {
			return err
		}
		provider, err := initLayerLLMProvider(ctx, &testCfg, project, secretProvider, projectID, testTarget)
		if err != nil {
			return err
		}

		if err := provider.Validate(ctx); err != nil {
			return err
		}

		out, err := json.Marshal(map[string]interface{}{
			"success":     true,
			"layer":       testTarget,
			"provider_id": spec.ProviderID,
			"provider":    spec.Provider,
			"model":       spec.Model,
		})
		if err != nil {
			return fmt.Errorf("failed to marshal result: %w", err)
		}
		fmt.Println(string(out))

	case "embedding":
		provider, err := initEmbeddingProvider(ctx, project, secretProvider, projectID)
		if err != nil {
			return err
		}
		if provider == nil {
			return fmt.Errorf("embedding provider not configured")
		}
		// Issue a minimal embed call so credentials + model availability
		// are both checked end-to-end.
		if _, err := provider.Embed(ctx, []string{"ping"}); err != nil {
			return fmt.Errorf("embedding test failed: %w", err)
		}
		out, err := json.Marshal(map[string]interface{}{
			"success":    true,
			"provider":   project.Embedding.Provider,
			"model":      project.Embedding.Model,
			"dimensions": provider.Dimensions(),
		})
		if err != nil {
			return fmt.Errorf("failed to marshal result: %w", err)
		}
		fmt.Println(string(out))

	case "blurb-llm":
		// Equivalent to --test-connection llm --layer table_descriptions,
		// kept as its own target because it is a published API the dashboard
		// and scripts already call. Resolving it through llmlayer means this
		// test applies the layer's own rule — and reads the same
		// blurb-first credential chain — as an index run would.
		testCfg := *cfg
		testCfg.LLM.MaxRetries = 1
		testCfg.LLM.RequestDelayMs = 0

		spec, err := project.LayerSpecUnchecked(llmlayer.LayerTableDescriptions)
		if err != nil {
			return err
		}
		provider, err := initLayerLLMProvider(ctx, &testCfg, project, secretProvider, projectID, llmlayer.LayerTableDescriptions)
		if err != nil {
			return err
		}
		if err := provider.Validate(ctx); err != nil {
			return err
		}
		out, err := json.Marshal(map[string]interface{}{
			"success":     true,
			"layer":       llmlayer.LayerTableDescriptions,
			"provider_id": spec.ProviderID,
			"provider":    spec.Provider,
			"model":       spec.Model,
		})
		if err != nil {
			return fmt.Errorf("failed to marshal result: %w", err)
		}
		fmt.Println(string(out))
	}

	return nil
}

// --- Discovery ---

func runDiscovery(cfg *config.Config, projectID string, runID string, selectedAreas []string, maxSteps, minSteps int, includeLog, testMode, enableDebugLogs, resume bool, spawnAttempt int) error {
	ctx := context.Background()

	// Set project ID in context for warehouse middleware (e.g. governance)
	ctx = gowarehouse.WithProjectID(ctx, projectID)

	mongoClient, err := initMongoDB(ctx, cfg)
	if err != nil {
		return err
	}
	defer func() { _ = mongoClient.Disconnect(ctx) }()

	db := database.New(mongoClient)

	// Initialize telemetry (reuses the same install ID as the API)
	installID := telemetry.GetOrCreateInstallID(ctx, mongoClient.Database())
	telemetry.Init(installID, goversion.Version, "agent")
	defer telemetry.Shutdown()

	// Load project config from MongoDB
	projectRepo := database.NewProjectRepository(db)
	project, err := projectRepo.GetByID(ctx, projectID)
	if err != nil {
		return fmt.Errorf("failed to load project %s: %w", projectID, err)
	}

	applog.WithFields(applog.Fields{
		"project":  project.Name,
		"domain":   project.Domain,
		"category": project.Category,
	}).Info("Project loaded")

	// Validate project has seeded prompts
	if project.Prompts == nil {
		return fmt.Errorf("project %q has no seeded prompts — re-create the project or seed prompts via the API", projectID)
	}

	secretProvider, err := initSecretProvider(mongoClient)
	if err != nil {
		return err
	}

	// Resolve the primary through the accessor (not the raw id) so a stale /
	// removed primary_warehouse_id falls back to the first configured warehouse
	// instead of failing discovery outright.
	primaryWHID := warehouseIDOrDefault(project.PrimaryWarehouse())
	// Scope per-warehouse governance to the datasource discovery runs against, so
	// its exploration/sample queries are masked under that warehouse's policies
	// (project id was stamped above; ask-serve / index-schema / validation stamp
	// the same pair).
	ctx = gowarehouse.WithWarehouseID(ctx, primaryWHID)
	warehouseProvider, err := initWarehouseProvider(ctx, project, primaryWHID, secretProvider, projectID)
	if err != nil {
		return err
	}
	defer warehouseProvider.Close()

	// Multi-warehouse (multi-hop) discovery: open a live provider per
	// datasource so the exploration agent can target one datasource per
	// statement and hop between them across steps. The primary built above
	// is reused; each secondary is opened here (its own governance scope)
	// and closed on return. A secondary that fails to open is skipped with
	// a warning so the run degrades to the reachable datasources rather than
	// failing. Single-warehouse projects leave warehouseProviders nil and
	// take the unchanged primary-only path in the orchestrator.
	effectiveWarehouses := project.EffectiveWarehouses()
	var warehouseProviders map[string]gowarehouse.Provider
	if len(effectiveWarehouses) > 1 {
		warehouseProviders = map[string]gowarehouse.Provider{primaryWHID: warehouseProvider}
		for _, wh := range effectiveWarehouses {
			id := warehouseIDOrDefault(wh)
			if id == primaryWHID {
				continue
			}
			whCtx := gowarehouse.WithWarehouseID(ctx, id)
			p, provErr := initWarehouseProvider(whCtx, project, id, secretProvider, projectID)
			if provErr != nil {
				applog.WithError(provErr).WithField("datasource_id", id).
					Warn("multi-warehouse discovery: secondary datasource provider failed to open; it will be skipped")
				continue
			}
			warehouseProviders[id] = p
			defer p.Close()
		}
	}

	// Initialize Qdrant (optional — nil if not configured)
	qdrantProvider, closeQdrant, err := initQdrant(ctx, cfg)
	if err != nil {
		applog.WithError(err).Warn("Qdrant initialization failed — vector search disabled")
		qdrantProvider = nil
	}
	defer closeQdrant()

	// Activate the knowledge sources provider if an enterprise plugin
	// registered a factory. No-op when only the community build is loaded.
	if err := gosources.Configure(ctx, gosources.Dependencies{
		Mongo:          mongoClient.Database(),
		Vectorstore:    qdrantProvider,
		SecretProvider: secretProvider,
	}); err != nil {
		applog.WithError(err).Warn("Knowledge sources provider configuration failed; sources disabled for this run")
	}

	// Initialize embedding provider (optional — nil if not configured)
	embeddingProvider, err := initEmbeddingProvider(ctx, project, secretProvider, projectID)
	if err != nil {
		applog.WithError(err).Warn("Embedding provider initialization failed — Phase 9 will skip embedding")
		embeddingProvider = nil
	}

	// Initialize repositories
	contextRepo := database.NewContextRepository(db)
	discoveryRepo := database.NewDiscoveryRepository(db)
	debugLogRepo := database.NewDebugLogRepository(db, enableDebugLogs)
	// Per-step / per-area / per-result rows live in their own collections
	// (see database/discovery_log_repo.go). The previous embedded arrays
	// hit the 16MB BSON limit on long runs.
	discoveryLogRepo := database.NewDiscoveryLogRepository(db)
	discoveryQuestionRepo := database.NewDiscoveryQuestionRepository(db)
	// One row per exploration step while the run is in flight, so a run
	// killed mid-flight can be resumed instead of paying for the whole
	// phase again.
	discoveryCheckpointRepo := database.NewDiscoveryCheckpointRepository(db)
	// And one row per COMPLETED analysis area, so a run that dies in or
	// after Phase 4 re-enters at the areas it had not finished rather than
	// re-running every area from the top.
	discoveryAnalysisCheckpointRepo := database.NewDiscoveryAnalysisCheckpointRepository(db)

	// And, one rung finer, the area a run was in the middle of validating and
	// the recommendations it had already generated — so a run that dies inside
	// Phase 4.5 or in Phase 5 / 5.5 re-pays for neither the analysis call nor
	// the per-item verdicts a previous attempt already produced.
	discoveryAnalysisDraftRepo := database.NewDiscoveryAnalysisDraftRepository(db)
	discoveryRecommendationCheckpointRepo := database.NewDiscoveryRecommendationCheckpointRepository(db)

	// Discovery Ledger repositories (compounding discovery, enterprise#261).
	ledgerRepo := database.NewLedgerRepository(db)
	ledgerFindingRepo := database.NewLedgerFindingRepository(db)
	ledgerTaskRepo := database.NewLedgerTaskRepository(db)
	ledgerLearningRepo := database.NewLedgerLearningRepository(db)
	ledgerProposalRepo := database.NewLedgerProposalRepository(db)

	if err := contextRepo.EnsureIndexes(ctx); err != nil {
		applog.WithError(err).Warn("Failed to ensure context indexes")
	}
	if err := discoveryRepo.EnsureIndexes(ctx); err != nil {
		applog.WithError(err).Warn("Failed to ensure discovery indexes")
	}
	if err := discoveryLogRepo.EnsureIndexes(ctx); err != nil {
		applog.WithError(err).Warn("Failed to ensure discovery log split-collection indexes")
	}
	if err := discoveryQuestionRepo.EnsureIndexes(ctx); err != nil {
		applog.WithError(err).Warn("Failed to ensure discovery question indexes")
	}
	if err := discoveryCheckpointRepo.EnsureIndexes(ctx); err != nil {
		// A warning, not fatal: without the indexes the checkpoint writes
		// still work (they just lose the uniqueness guarantee and the TTL),
		// and refusing to run discovery over it would trade a working run
		// for a retention problem.
		applog.WithError(err).Warn("Failed to ensure discovery checkpoint indexes")
	}
	if err := discoveryAnalysisCheckpointRepo.EnsureIndexes(ctx); err != nil {
		// Same reasoning as the exploration checkpoints above: a warning,
		// because the writes still work without the indexes.
		applog.WithError(err).Warn("Failed to ensure discovery analysis checkpoint indexes")
	}
	if err := discoveryAnalysisDraftRepo.EnsureIndexes(ctx); err != nil {
		applog.WithError(err).Warn("Failed to ensure discovery analysis draft indexes")
	}
	if err := discoveryRecommendationCheckpointRepo.EnsureIndexes(ctx); err != nil {
		applog.WithError(err).Warn("Failed to ensure discovery recommendation checkpoint indexes")
	}
	for _, li := range []interface{ EnsureIndexes(context.Context) error }{
		ledgerRepo, ledgerFindingRepo, ledgerTaskRepo, ledgerLearningRepo, ledgerProposalRepo,
	} {
		if err := li.EnsureIndexes(ctx); err != nil {
			applog.WithError(err).Warn("Failed to ensure discovery ledger indexes")
		}
	}
	if enableDebugLogs {
		if err := debugLogRepo.EnsureIndexes(ctx); err != nil {
			applog.WithError(err).Warn("Failed to ensure debug log indexes")
		}
	}

	// Initialize run repositories for status updates. RunStepRepo
	// persists the per-step log rows that used to live in the embedded
	// `steps` array on the run document.
	runRepo := database.NewRunRepository(db)
	runStepRepo := database.NewRunStepRepository(db)
	if err := runStepRepo.EnsureIndexes(ctx); err != nil {
		applog.WithError(err).Warn("Failed to ensure run step indexes")
	}

	// Discovery runs against the primary warehouse — take its datasets and
	// filter from that warehouse config, NOT the legacy singular Warehouse
	// field (they diverge once a project has real per-warehouse entries and
	// the primary isn't the legacy one). For a legacy/single-warehouse
	// project PrimaryWarehouse() synthesises from Warehouse, so this is
	// identical to the old behaviour.
	primaryWH := project.PrimaryWarehouse()
	datasets := primaryWH.GetDatasets()

	// Schema-retrieval wiring (required — discovery is gated on
	// schema_index_status == "ready", so the cache + Qdrant collection
	// are guaranteed to exist by the time we get here).
	schemaCache := database.NewSchemaCacheRepository(db)
	warehouseHash := discovery.WarehouseConfigHash(primaryWH)

	schemaRetriever, err := newSchemaRetriever(cfg)
	if err != nil {
		return fmt.Errorf("failed to connect schema retriever (Qdrant): %w", err)
	}
	defer func() { _ = schemaRetriever.Close() }()

	// Run-scoped step index: separate Qdrant gRPC connection so the
	// shared schema-retrieval client isn't tied up by the analysis
	// path. Required for the run — analysis ranking depends on it,
	// so a missing embedding provider here is a hard error rather
	// than a silent regression to keyword-only selection.
	var runStepIndex discovery.RunStepIndex
	needRunStepIndex, err := runStepIndexNeeded(runID, embeddingProvider != nil)
	if err != nil {
		return err
	}
	if needRunStepIndex {
		runStepClient, runStepCloser, err := newRunStepIndexClient(cfg)
		if err != nil {
			return fmt.Errorf("connect run step index (Qdrant): %w", err)
		}
		defer runStepCloser()
		runStepIndex, err = discovery.NewRunStepIndex(runStepClient, embeddingProvider, runID)
		if err != nil {
			return fmt.Errorf("init run step index: %w", err)
		}
		applog.WithFields(applog.Fields{
			"run_id":         runID,
			"collection":     discovery.RunStepIndexCollectionName(runID),
			"embedder_model": embeddingProvider.ModelName(),
			"embedder_dims":  embeddingProvider.Dimensions(),
		}).Info("Run-step index ready")

		// Boot-time orphan sweep: drop per-run collections from previous
		// runs that crashed before reaching the deferred Drop. The
		// orchestrator's Drop covers clean exits; this covers crashes.
		sweepCtx, sweepCancel := context.WithTimeout(ctx, 30*time.Second)
		keep := loadActiveRunIDs(sweepCtx, db)
		keep[runID] = struct{}{}
		applog.WithFields(applog.Fields{
			"keep_count": len(keep),
			"run_id":     runID,
		}).Debug("Run-step-index orphan sweep starting")
		if dropped, err := discovery.SweepOrphanRunStepIndexes(sweepCtx, runStepClient, keep); err != nil {
			applog.WithError(err).Warn("Run-step-index orphan sweep failed; orphans will retry next boot")
		} else if dropped > 0 {
			applog.WithField("dropped", dropped).Info("Run-step-index orphan sweep dropped stale collections")
		}
		sweepCancel()
	}

	// Resolve the effective context window + output cap for this run without
	// depending on the model being catalogued: operator override → persisted
	// self-calibration → live auto-detection → catalog/default (see #347). The
	// orchestrator budgets the analysis + recommendation output against this so
	// input + output never overflows the window.
	modelWindowRepo := database.NewLLMModelWindowRepository(db)
	if err := modelWindowRepo.EnsureIndexes(ctx); err != nil {
		applog.WithError(err).Warn("Failed to ensure llm_model_windows indexes")
	}
	windowStore := projectModelWindowStore{repo: modelWindowRepo, projectID: projectID}

	// Which optional phases this run will execute, resolved BEFORE the layer
	// set so a disabled phase's provider is never built.
	phases := discoveryPhasesFor(ctx, project)

	// Build the per-layer LLM set (#407). One provider per (provider entry,
	// merged config, resolved credential), one budget resolution and live
	// probe per distinct model, one client per layer — so a project with
	// every layer on the default still pays for exactly one provider, one
	// probe and one budget, as it did before this existed.
	layerSet, err := buildLayerSet(ctx, layerSetInput{
		project:     project,
		projectID:   projectID,
		runID:       runID,
		layers:      discoveryLayers(phases),
		testMode:    testMode,
		debugLogger: nil, // the orchestrator owns the debug logger and attaches it to every client
		deps:        newLayerSetDeps(cfg, secretProvider, projectID, windowStore),
	})
	if err != nil {
		return err
	}
	defaultLayer := layerSet.For(llmlayer.DefaultLayer)
	resolvedWindow, resolvedOutputCap := defaultLayer.Window, defaultLayer.OutputCap

	// The severity weighting this run is scored under, pinned on the run
	// document so a resume is scored with the weights the run started with
	// rather than with whatever the project has since been changed to. A
	// resume reads the pin and never writes one — see pinRunScoringConfig for
	// why a run that pinned nothing has to stay unweighted.
	scoringConfig, err := pinRunScoringConfig(ctx, runRepo, runID, project, resume)
	if err != nil {
		return err
	}

	// Create orchestrator
	orchestrator := discovery.NewOrchestrator(discovery.OrchestratorOptions{
		AIClient:              defaultLayer.Client,
		LayerClients:          layerSet,
		Warehouse:             warehouseProvider,
		ContextRepo:           contextRepo,
		DiscoveryRepo:         discoveryRepo,
		DiscoveryLogRepo:      discoveryLogRepo,
		DiscoveryQuestionRepo: discoveryQuestionRepo,
		LedgerRepo:            ledgerRepo,
		LedgerFindingRepo:     ledgerFindingRepo,
		LedgerTaskRepo:        ledgerTaskRepo,
		LedgerLearningRepo:    ledgerLearningRepo,
		LedgerProposalRepo:    ledgerProposalRepo,
		FeedbackRepo:          database.NewFeedbackRepository(db),
		DebugLogRepo:          debugLogRepo,
		RunRepo:               runRepo,
		RunStepRepo:           runStepRepo,
		RunID:                 runID,
		ProjectID:             projectID,
		Domain:                warehouseDomainOr(primaryWH, project.Domain),
		Category:              project.Category,
		Language:              project.Language,
		Profile:               project.Profile,
		ProjectPrompts:        project.Prompts,
		ScoringConfig:         scoringConfig,
		Datasets:              datasets,
		FilterField:           primaryWH.FilterField,
		FilterValue:           primaryWH.FilterValue,
		LLMProvider:           defaultLayer.Provider,
		LLMModel:              defaultLayer.Model,
		LLMConfig:             defaultLayer.Config,
		LLMInputWindow:        resolvedWindow,
		LLMOutputCap:          resolvedOutputCap,
		ModelWindowRepo:       windowStore,
		WarehouseProvider:     primaryWH.Provider,
		EnableDebugLogs:       enableDebugLogs,
		VectorStore:           qdrantProvider,
		// Whether this DEPLOYMENT has one, which qdrantProvider being nil
		// does not say: initQdrant returns nil for an unset QDRANT_URL and
		// for a failed health check alike, and the failure is logged and
		// carried past. Retirement has to tell them apart.
		VectorStoreConfigured:           cfg.Qdrant.URL != "",
		EmbeddingProvider:               embeddingProvider,
		EmbedIndexStore:                 discovery.NewMongoEmbedIndexStore(db),
		DiscoveryCheckpointRepo:         discoveryCheckpointRepo,
		DiscoveryAnalysisCheckpointRepo: discoveryAnalysisCheckpointRepo,
		DiscoveryAnalysisDraftRepo:      discoveryAnalysisDraftRepo,

		DiscoveryRecommendationCheckpointRepo: discoveryRecommendationCheckpointRepo,
		SchemaRetriever:                       schemaRetriever,
		SchemaCache:                           schemaCache,
		WarehouseHash:                         warehouseHash,
		WarehouseID:                           warehouseIDOrDefault(primaryWH),
		WarehouseProviders:                    warehouseProviders,
		Warehouses:                            effectiveWarehouses,
		RunStepIndex:                          runStepIndex,
	})

	// Load the resume state before entering the run. The API checks that a
	// checkpoint exists before it spawns us, but a TTL expiry can race that
	// check, so this fails fast with a message that says what happened
	// rather than quietly re-exploring a run the operator was told would
	// resume.
	var resumeState *discovery.ResumeState
	if resume {
		resumeState, err = loadResumeState(ctx, runID, spawnAttempt, runRepo, discoveryCheckpointRepo)
		if err != nil {
			return err
		}
		applog.WithFields(applog.Fields{
			"run_id":               runID,
			"attempt":              resumeState.Attempt,
			"replayable_steps":     resumeState.Checkpoints.Len(),
			"exploration_complete": resumeState.Checkpoints.ExplorationComplete(),
			"prior_active_ms":      resumeState.PriorActiveMs,
		}).Info("Resuming discovery run from its exploration checkpoints")
	}

	// Run discovery. The outer cap is intentionally generous —
	// enterprise warehouses can return long-running SQL (multi-hour
	// scans, cold-start serverless warmup, etc.) and the per-step
	// budgets (warehouse provider QueryTimeout, LLM HTTP timeouts +
	// chatWithRetry, per-table schema timeout) are what keep stuck
	// operations responsive. The outer cap only exists as a
	// runaway-loop safety net; `DISCOVERY_MAX_DURATION=0` disables
	// it entirely for installs that prefer to rely on per-step
	// budgets alone.
	discoveryCtx, cancel := discoveryRunContext(ctx)
	defer cancel()

	result, err := orchestrator.RunDiscovery(discoveryCtx, discovery.DiscoveryOptions{
		MaxSteps:                   maxSteps,
		MinSteps:                   minSteps,
		IncludeExplorationLog:      includeLog,
		TestMode:                   testMode,
		SelectedAreas:              selectedAreas,
		ValidationEnabled:          project.EffectiveValidationEnabled(),
		SmartOverflowEnabled:       project.EffectiveSmartOverflowEnabled(),
		ReasoningEnabled:           project.EffectiveReasoningEnabled(),
		RecommendationVerdicts:     project.EffectiveRecommendationVerdicts(),
		ClarifyingQuestionsEnabled: project.EffectiveClarifyingQuestionsEnabled(),
		ReflectionEnabled:          project.EffectiveReflectionEnabled(),
		Resume:                     resumeState,
	})
	if err != nil {
		// Losing the run to a newer attempt is not a discovery failure, and
		// must not be reported as one: the run is alive and another agent
		// owns it. Announcing a failure here would notify the operator that
		// a run failed while it was still working, and bank a failure in
		// telemetry for an outcome that has not happened yet.
		//
		// This process has already stopped writing to the run (every write
		// it makes is attempt-fenced), so there is nothing to undo — it just
		// exits. The run's real outcome comes from whichever attempt owns it.
		if errors.Is(err, ai.ErrAttemptSuperseded) {
			applog.WithFields(applog.Fields{
				"project_id": projectID,
				"run_id":     runID,
			}).Warn("another attempt of this run has taken over; exiting without reporting a failure")
			return nil
		}
		// An operator paused the run. Not a failure, and must not be reported
		// as one: the run is `paused` — written by the orchestrator at the
		// seam it stopped on — its checkpoints are kept, and it is waiting to
		// be resumed. Announcing a failure here would notify the operator
		// that the run they just paused had broken, and bank a failure in
		// telemetry for an outcome that has not happened.
		//
		// Exiting 0 is deliberate and load-bearing: every runner treats a
		// clean exit as "the agent's own terminal write is authoritative" and
		// fires no OnFailure callback, so nothing overwrites `paused`.
		if errors.Is(err, ai.ErrPauseRequested) {
			applog.WithFields(applog.Fields{
				"project_id": projectID,
				"run_id":     runID,
			}).Info("discovery run paused at an operator's request; exiting cleanly so the run stays resumable")
			return nil
		}
		// Record the failure on the run document itself, from the process
		// that knows what went wrong.
		//
		// Everything the dashboard shows about a failed run comes from here,
		// and until now a failure raised before the compute phase produced a
		// result wrote nothing at all: `finalizeStatus` is only reached once
		// there is a result to finalize, so a Phase-2 error left the run
		// `running` and the only account of it was whatever the runner's
		// watcher could infer from outside the process. On Kubernetes that
		// was the container's terminated reason — the literal string
		// "Error" — and on a deployment with no container-log collection it
		// is nothing at all.
		//
		// Safe to call unconditionally on this path. The write is
		// attempt-fenced AND status-fenced to pending/running, so it cannot
		// overwrite a status the orchestrator already wrote (a cancelled
		// run, a paused one, or a `failed` from finalizeStatus with its own
		// message) and it cannot write as an attempt that no longer owns the
		// run. The runner watcher's later FailAttempt is status-fenced the
		// same way, so once this lands that call becomes the no-op it should
		// be and the agent's message is what survives.
		//
		// Its own context: the error may well BE a cancellation (SIGTERM, the
		// DISCOVERY_MAX_DURATION cap), and a write on a cancelled ctx never
		// leaves the process — which is exactly the case that most needs a
		// recorded reason. Same WithoutCancel + short budget the orchestrator
		// uses for its own terminal write.
		failCtx, failCancel := context.WithTimeout(context.WithoutCancel(ctx), terminalWriteTimeout)
		recordRunFailure(failCtx, runRepo, runID, resumeState.AttemptNumber(), err)
		failCancel()

		notify.NotifyAll(ctx, notify.Event{
			Type:        notify.EventDiscoveryFailed,
			ProjectID:   projectID,
			ProjectName: project.Name,
			RunID:       runID,
			Error:       err.Error(),
			Timestamp:   time.Now(),
		})
		telemetry.TrackDiscoveryFailed(
			project.Warehouse.Provider,
			project.LLM.Provider,
			project.Domain,
			classifyError(err),
		)
		return fmt.Errorf("discovery run failed: %w", err)
	}

	// Notify registered channels (async, non-fatal)
	notify.NotifyAll(ctx, notify.Event{
		Type:               notify.EventDiscoveryCompleted,
		ProjectID:          projectID,
		ProjectName:        project.Name,
		Domain:             project.Domain,
		Category:           project.Category,
		RunID:              runID,
		DiscoveryID:        result.ID,
		Duration:           result.Duration,
		InsightsTotal:      len(result.Insights),
		InsightsCritical:   countByTier(result.Insights, gomodels.PriorityTierCritical),
		InsightsHigh:       countByTier(result.Insights, gomodels.PriorityTierHigh),
		InsightsMedium:     countByTier(result.Insights, gomodels.PriorityTierInvestigate),
		Recommendations:    len(result.Recommendations),
		QueriesExecuted:    result.TotalSteps,
		TopInsights:        topInsightBriefs(result.Insights, 5),
		TopRecommendations: topRecommendationBriefs(result.Recommendations, 3),
		Timestamp:          time.Now(),
	})

	telemetry.TrackDiscoveryCompleted(
		project.Warehouse.Provider,
		project.LLM.Provider,
		project.Domain,
		project.Category,
		result.Duration.Seconds(),
		len(result.Insights),
		len(result.Recommendations),
		result.TotalSteps,
	)

	// Clarifying-questions hop — runs here, AFTER the completion event +
	// telemetry, so a slow (or timed-out) best-effort generation call never
	// delays the user-facing "discovery completed" notification. It reads
	// findings from the persisted result and self-gates on the deployment flag +
	// per-project toggle; a no-op when either is off or nothing was uncertain.
	orchestrator.RunPhaseQuestions(ctx, result)

	// Reflection / Discovery Ledger hop — also AFTER the completion event, for
	// the same reason: it consolidates the run into the persistent ledger so the
	// next run builds on it, and must never delay or fail the completed run. It
	// reads findings from the persisted result and self-gates on the deployment
	// flag + per-project toggle + sources entitlement; a no-op when off.
	orchestrator.RunPhaseReflection(ctx, result)

	applog.WithFields(applog.Fields{
		"project_id":      projectID,
		"total_steps":     result.TotalSteps,
		"duration_sec":    result.Duration.Seconds(),
		"schemas":         len(result.Schemas),
		"insights":        len(result.Insights),
		"recommendations": len(result.Recommendations),
	}).Info("Discovery results summary")

	return nil
}

// countByTier counts the insights of one priority tier, falling back to the
// severity word on a document written before the tiers existed.
//
// Counting by tier rather than by severity, because `critical` is a tier now
// and no insight writes it as a severity any more. Counting by the word would
// have reported "0 critical" on every run from the moment severity became
// derived -- a silent zero in the one surface a reader sees without opening
// the dashboard, which is why the severity vocabulary and the priority matrix
// had to land together.
//
// The legacy fallback maps each tier onto the severity word that used to carry
// the same meaning, so a notification about a run of older insights still says
// something true. A document with a tier is never read through the fallback.
func countByTier(insights []models.Insight, tier string) int {
	count := 0
	for _, in := range insights {
		if in.Scoring != nil && in.Scoring.PriorityTier != "" {
			if in.Scoring.PriorityTier == tier {
				count++
			}
			continue
		}
		// The mapping has to EXIST, not merely match. `investigate` has no
		// legacy equivalent, so its lookup yields "" -- and a legacy insight
		// that carries no severity at all also has "", which an equality
		// check alone would count into a tier nothing ever triaged it by.
		if word, ok := legacySeverityForTier[tier]; ok && word != "" && word == in.Severity {
			count++
		}
	}
	return count
}

// legacySeverityForTier is how a pre-derivation severity word is counted
// against a tier.
//
// `investigate` has no legacy equivalent at all -- it is the cell the old
// vocabulary had no way to express, a severe finding nothing could check --
// so nothing maps onto it and a run of legacy insights reports none. That is
// the honest answer: those documents were never triaged that way.
var legacySeverityForTier = map[string]string{
	gomodels.PriorityTierCritical: "critical",
	gomodels.PriorityTierHigh:     "high",
	gomodels.PriorityTierLow:      "low",
}

// legacyTierForSeverity is the same mapping read the other way, for ordering a
// mixed run. `medium` lands on the `high` tier because that is the cell a
// trusted medium-severity finding occupies, and an old `medium` document is
// one nothing contradicted.
var legacyTierForSeverity = map[string]string{
	"critical": gomodels.PriorityTierCritical,
	"high":     gomodels.PriorityTierCritical,
	"medium":   gomodels.PriorityTierHigh,
	"low":      gomodels.PriorityTierLow,
	"info":     gomodels.PriorityTierLow,
}

func topInsightBriefs(insights []models.Insight, limit int) []notify.InsightBrief {
	// Sort by priority tier: critical > investigate > high > low, through the
	// engine's own ordering rather than a second copy of it here.
	//
	// A legacy document has no tier, so it is placed by the severity word it
	// does carry -- mapped onto the tier that word used to mean, so the two
	// kinds of document interleave in one order instead of all the legacy ones
	// sinking to the bottom of a mixed run.
	rank := func(in models.Insight) int {
		if in.Scoring != nil && in.Scoring.PriorityTier != "" {
			return scoring.PriorityTierRank(in.Scoring.PriorityTier)
		}
		return scoring.PriorityTierRank(legacyTierForSeverity[in.Severity])
	}
	sorted := make([]models.Insight, len(insights))
	copy(sorted, insights)
	sort.SliceStable(sorted, func(i, j int) bool {
		return rank(sorted[i]) > rank(sorted[j])
	})
	if len(sorted) > limit {
		sorted = sorted[:limit]
	}
	briefs := make([]notify.InsightBrief, len(sorted))
	for i, ins := range sorted {
		brief := notify.InsightBrief{
			ID:            ins.ID,
			Name:          ins.Name,
			Severity:      ins.Severity,
			AnalysisArea:  ins.AnalysisArea,
			AffectedCount: ins.AffectedCount,
		}
		if ins.Scoring != nil {
			brief.PriorityTier = ins.Scoring.PriorityTier
		}
		briefs[i] = brief
	}
	return briefs
}

func topRecommendationBriefs(recs []models.Recommendation, limit int) []notify.RecommendationBrief {
	if len(recs) > limit {
		recs = recs[:limit]
	}
	briefs := make([]notify.RecommendationBrief, len(recs))
	for i, rec := range recs {
		briefs[i] = notify.RecommendationBrief{
			ID:                   rec.ID,
			Title:                rec.Title,
			Metric:               rec.ExpectedImpact.Metric,
			EstimatedImprovement: rec.ExpectedImpact.EstimatedImprovement,
		}
	}
	return briefs
}

// runStepIndexNeeded reports whether this invocation builds the per-run step
// index, and what is missing when it must.
func runStepIndexNeeded(runID string, hasEmbedder bool) (bool, error) {
	if !hasEmbedder {
		return true, fmt.Errorf("analysis ranking requires an embedding provider — configure one in project settings")
	}
	if runID == "" {
		return true, fmt.Errorf("run id is required for run-scoped step index — caller must pass --run-id")
	}
	return true, nil
}

// newRunStepIndexClient opens a gRPC connection to Qdrant for the
// run-scoped step index. The returned closer must be invoked at end
// of run — defer it.
func newRunStepIndexClient(cfg *config.Config) (*pb.Client, func(), error) {
	if cfg.Qdrant.URL == "" {
		return nil, func() {}, fmt.Errorf("qdrant is required (set QDRANT_URL)")
	}
	host := cfg.Qdrant.URL
	port := 6334
	if parts := strings.SplitN(host, ":", 2); len(parts) == 2 {
		host = parts[0]
		if p, err := strconv.Atoi(parts[1]); err == nil {
			port = p
		}
	}
	client, err := pb.NewClient(qdrantstore.ClientConfig(host, port, cfg.Qdrant.APIKey, false))
	if err != nil {
		return nil, func() {}, fmt.Errorf("qdrant client: %w", err)
	}
	return client, func() {
		if err := client.Close(); err != nil {
			applog.WithError(err).Warn("Failed to close run-step-index Qdrant client")
		}
	}, nil
}

// loadActiveRunIDs returns the set of discovery_runs ids that are
// considered "live" — recent and not in a terminal status. The
// boot-time orphan sweep keeps these and drops every other per-run
// Qdrant collection.
//
// Best-effort: a Mongo error returns an empty set, which is the safe
// default (the sweep will leave possibly-live collections in place
// rather than destroying ongoing work).
func loadActiveRunIDs(ctx context.Context, db *database.DB) map[string]struct{} {
	out := make(map[string]struct{})
	if db == nil {
		return out
	}
	repo := database.NewRunRepository(db)
	// Lookback tracks DISCOVERY_MAX_DURATION (with a small buffer)
	// so a long-running discovery is never misclassified as orphaned
	// and stripped of its run-step collection mid-flight.
	lookback := discoverySweepLookback()
	runs, err := repo.ListActiveRecent(ctx, lookback)
	if err != nil {
		applog.WithError(err).Warn("Could not list active runs for orphan sweep; sweep will be conservative")
		return out
	}
	for _, r := range runs {
		if r.ID != "" {
			out[r.ID] = struct{}{}
		}
	}

	// A run with live checkpoints is resumable, so its per-run step
	// collection must survive the sweep: dropping it would make the
	// resume pay to re-embed every step it replays.
	//
	// Not covered by the active-runs query above, and that is the whole
	// point — a crashed run's status is `failed`, which is terminal, and
	// terminal is exactly the state a resumable run sits in. Bounded by
	// DISCOVERY_CHECKPOINT_RETENTION, which reclaims the rows.
	cpRepo := database.NewDiscoveryCheckpointRepository(db)
	checkpointed, err := cpRepo.ListRunIDsWithCheckpoints(ctx)
	if err != nil {
		applog.WithError(err).Warn("Could not list runs with checkpoints for orphan sweep; a resumable run's step index may be dropped")
		return out
	}
	// A checkpoint row is not by itself proof that a run still wants an
	// index. A cancelled run's dying agent can re-create one after CancelRun
	// purged them — cancel leaves the attempt unchanged and the runners can
	// return before the workload is gone — and holding a collection open on
	// the strength of that row costs Qdrant storage for a run nothing can
	// ever resume.
	//
	// The narrowing keeps live runs as well as resumable ones. A resumed
	// attempt that is RUNNING has checkpoint rows too, and the active query
	// above can miss it: resume keeps the run's original started_at, which
	// may be older than the sweep lookback. Narrowing to resumable-only
	// would let one agent's boot sweep delete another's live index.
	//
	// Best-effort like everything else here: if the narrowing read fails,
	// keep all of them. Over-keeping costs storage until the next boot;
	// under-keeping either makes a legitimate resume re-embed every replayed
	// step or degrades a running one mid-flight.
	resumable, err := repo.ResumableOrActiveIDs(ctx, checkpointed)
	if err != nil {
		applog.WithError(err).Warn("Could not confirm which checkpointed runs are resumable; keeping them all for this sweep")
		resumable = checkpointed
	}

	kept := 0
	for _, id := range resumable {
		if _, already := out[id]; already {
			continue
		}
		out[id] = struct{}{}
		kept++
	}
	if kept > 0 {
		applog.WithField("resumable_runs", kept).Info("orphan sweep: keeping the step index of runs that still have checkpoints")
	}
	return out
}

// terminalWriteTimeout bounds the failure record below. Matches the
// orchestrator's own terminal-write budget (discovery.completeTimeout): the
// write is a single UpdateOne, and a process on its way out must not hang on
// an unreachable Mongo.
const terminalWriteTimeout = 30 * time.Second

// runFailureRecorder is the slice of *database.RunRepository recordRunFailure
// writes through. An interface so the call can be exercised without standing
// up MongoDB.
type runFailureRecorder interface {
	FailWithLifecycle(ctx context.Context, runID, discoveryID, errMsg string, attempt int, ev models.RunLifecycleEvent) (bool, error)
}

// recordRunFailure writes why this run failed onto the run document, with the
// matching lifecycle event, in one write.
//
// Both halves or neither. The status is what the dashboard shows now; the
// event is what survives a resume, since BeginResume clears `error` and
// `completed_at` on the grounds that the lifecycle log keeps the failure. A
// resume landing between two separate writes would take the first and lose the
// second — see FailWithLifecycle.
//
// No discovery id: this seam runs before any partial result exists, so there
// is nothing to back-reference.
//
// Failures are logged and swallowed. The process is already exiting with the
// error, and a run left without its reason is worse reported than not
// reported at all.
func recordRunFailure(ctx context.Context, runRepo runFailureRecorder, runID string, attempt int, cause error) {
	if runRepo == nil || runID == "" {
		return
	}
	recorded, err := runRepo.FailWithLifecycle(ctx, runID, "", cause.Error(), attempt, models.RunLifecycleEvent{
		Status:  models.RunStatusFailed,
		At:      time.Now(),
		Attempt: attempt,
		Reason:  cause.Error(),
	})
	if err != nil {
		applog.WithFields(applog.Fields{
			"run_id": runID, "attempt": attempt, "error": err.Error(),
		}).Error("could not record the run's failure on the run document; the run keeps whatever status it had")
		return
	}
	if !recorded {
		// Status-fenced, so a no-op means something had already reached a
		// terminal status — the orchestrator's own finalizeStatus with its own
		// message, a cancel, a pause — or the run belongs to another attempt
		// now. All of those are answers to leave alone.
		applog.WithFields(applog.Fields{
			"run_id": runID, "attempt": attempt,
		}).Info("run already carried a terminal status or belongs to another attempt; leaving it as it stands")
	}
}

// loadResumeState assembles what a resumed run needs: which attempt this is,
// how much compute the earlier attempts already spent, and the contiguous
// prefix of exploration it may replay.
//
// Fails rather than degrading when there is nothing to replay. The API
// refuses a resume with no checkpoints, but the retention TTL can expire
// between that check and this one — and silently re-exploring a run the
// operator was told would resume is the one outcome that spends their money
// without telling them.
func loadResumeState(
	ctx context.Context,
	runID string,
	spawnAttempt int,
	runRepo *database.RunRepository,
	cpRepo *database.DiscoveryCheckpointRepository,
) (*discovery.ResumeState, error) {
	if runID == "" {
		return nil, fmt.Errorf("--resume requires --run-id: there is no run to resume")
	}

	set, err := cpRepo.LoadPrefix(ctx, runID)
	if err != nil {
		return nil, fmt.Errorf("load checkpoints for run %s: %w", runID, err)
	}
	if set.Len() == 0 && !set.ExplorationComplete() {
		return nil, fmt.Errorf(
			"run %s has no exploration checkpoint to resume from — it expired (see %s) or was never written; start a new run instead",
			runID, "DISCOVERY_CHECKPOINT_RETENTION",
		)
	}

	// The run document carries two things, and only one of them is advisory.
	//
	// ActiveMs is: it moves a displayed elapsed figure and nothing else.
	// Attempt is NOT. It is the fence every write this process makes is
	// filtered on — the run document, the checkpoints, the live feed, the
	// terminal claim. Getting it wrong does not degrade the run, it unmakes
	// it: every write silently matches nothing, the agent reads that as
	// "another attempt owns this run" and exits deliberately WITHOUT
	// reporting a failure, and the run is left `running` with no agent
	// behind it until the sweep or the duration cap notices.
	//
	// So the attempt is read, never derived. `set.Attempt + 1` looks like a
	// safe approximation and is not: checkpoints are only restamped as the
	// replay re-persists them, so an attempt that died before its first
	// checkpoint write leaves them on the attempt before it. Resume twice
	// with the middle attempt dying early and the derivation is a full
	// attempt behind the counter the API has already moved.
	//
	// A read we cannot complete therefore fails the resume. That costs a
	// recoverable error the operator can retry; the alternative costs a run
	// that looks alive and is not.
	run, err := runRepo.GetByID(ctx, runID)
	if err != nil {
		return nil, fmt.Errorf("read run %s before resuming it: %w", runID, err)
	}
	if run == nil {
		return nil, fmt.Errorf("run %s no longer exists, so there is no attempt to resume as", runID)
	}
	if run.Attempt <= 0 {
		// BeginResume always writes a computed attempt of at least 2, so a
		// run being resumed cannot legitimately lack one. Refusing beats
		// guessing the number every subsequent write is fenced on.
		return nil, fmt.Errorf("run %s carries no attempt number; refusing to guess which attempt this resume is", runID)
	}

	// The attempt this process IS, versus the attempt the run is on now.
	//
	// They differ when this workload started slowly: the API can restart in
	// the meantime, its startup sweep marks in-flight runs `failed` without
	// reaping them, and an operator can resume again — so by the time this
	// process reaches here the run may be two attempts ahead. Adopting the
	// current number then is the worst possible answer: every fence in the
	// system compares against it, so this process would become
	// indistinguishable from the live attempt and could overwrite its
	// checkpoints and its result rather than being turned away.
	//
	// The spawner is the only one that knows which attempt it launched, so
	// it says so on the command line. If the run has moved on, this process
	// has nothing to do: stop before spending anything. The API's failure
	// callback is fenced to the attempt it spawned, so this exit cannot
	// disturb the attempt that now owns the run.
	if spawnAttempt > 0 && run.Attempt != spawnAttempt {
		return nil, fmt.Errorf(
			"run %s has moved on to attempt %d while this process was starting as attempt %d; stopping rather than writing as an attempt it is not",
			runID, run.Attempt, spawnAttempt,
		)
	}
	if spawnAttempt <= 0 {
		// An older API does not pass --attempt. Fall back to the document,
		// which is what this did before the flag existed, and say so: the
		// race above is open on this path.
		applog.WithFields(applog.Fields{
			"run_id":  runID,
			"attempt": run.Attempt,
		}).Warn("resuming without a spawn attempt; taking the run document's current attempt, which is only correct while the run has not moved on")
	}

	return &discovery.ResumeState{
		Attempt:       run.Attempt,
		PriorActiveMs: run.ActiveMs,
		Checkpoints:   set,
	}, nil
}

// discoveryMaxDurationEnv is the env var that controls the outer
// cap on a single discovery run. Value parses with
// time.ParseDuration ("24h", "168h"). Set to "0" to disable the
// cap entirely and rely on per-step budgets only. Empty / unset
// falls back to defaultDiscoveryMaxDuration.
const discoveryMaxDurationEnv = "DISCOVERY_MAX_DURATION"

// defaultDiscoveryMaxDuration is generous on purpose. Enterprise
// warehouses can return long-running SQL; the cap is a
// runaway-loop safety net, not a per-operation budget.
const defaultDiscoveryMaxDuration = 24 * time.Hour

// discoveryRunContext derives the discovery run ctx from parent
// ctx, applying DISCOVERY_MAX_DURATION if set. A value of "0"
// disables the cap (returns the parent ctx with a no-op cancel).
// An invalid value falls back to the default and logs a warning
// — better to keep the run going under a sane cap than to refuse
// to start because of a typo.
func discoveryRunContext(parent context.Context) (context.Context, context.CancelFunc) {
	raw := strings.TrimSpace(os.Getenv(discoveryMaxDurationEnv))
	d := defaultDiscoveryMaxDuration

	if raw != "" {
		parsed, err := time.ParseDuration(raw)
		switch {
		case err != nil:
			applog.WithFields(applog.Fields{
				"env":      discoveryMaxDurationEnv,
				"value":    raw,
				"fallback": defaultDiscoveryMaxDuration.String(),
			}).Warn("invalid DISCOVERY_MAX_DURATION; falling back to default")
		case parsed == 0:
			applog.Info("DISCOVERY_MAX_DURATION=0 — outer cap disabled, per-step budgets only")
			return parent, func() {}
		case parsed < 0:
			applog.WithFields(applog.Fields{
				"env":      discoveryMaxDurationEnv,
				"value":    raw,
				"fallback": defaultDiscoveryMaxDuration.String(),
			}).Warn("negative DISCOVERY_MAX_DURATION; falling back to default")
		default:
			d = parsed
		}
	}

	applog.WithField("max_duration", d.String()).Info("Discovery outer cap configured")
	return context.WithTimeout(parent, d)
}

// sweepLookbackFloor is the minimum lookback used for the boot-time
// run-step orphan sweep. Keeps behaviour identical to the old
// hard-coded value when DISCOVERY_MAX_DURATION is unset / short.
const sweepLookbackFloor = 24 * time.Hour

// sweepLookbackBuffer is added to the parsed DISCOVERY_MAX_DURATION
// when computing the orphan-sweep lookback. The cap is when the
// agent gives up; the run might still be wrapping up its persistence
// tail for another ~10 minutes after that, and clock skew between
// the API and the agent pod can shift started_at by a few seconds.
// One hour absorbs both comfortably.
const sweepLookbackBuffer = time.Hour

// sweepLookbackDisabled is the lookback used when
// DISCOVERY_MAX_DURATION=0 (cap disabled). The operator has opted
// into runs of arbitrary length, so the sweep must err very
// conservatively or it will delete the run-step collection of a
// long-running discovery. 30 days is large enough that no realistic
// discovery is older — the status filter (`pending`/`running`) is
// the strong signal for "still live"; the lookback is just an
// extra safety net for orphaned `running` runs whose process
// crashed without updating Mongo.
const sweepLookbackDisabled = 30 * 24 * time.Hour

// discoverySweepLookback computes the lookback window for the
// boot-time orphan sweep so it always covers the configured outer
// cap. Without this, setting DISCOVERY_MAX_DURATION above 24h
// (e.g. 168h for week-long enterprise runs) shadows the
// hard-coded lookback — a still-running discovery older than 24h
// gets dropped from keepRunIDs and its Qdrant run-step collection
// is deleted mid-flight, breaking the in-progress run.
func discoverySweepLookback() time.Duration {
	raw := strings.TrimSpace(os.Getenv(discoveryMaxDurationEnv))
	d := defaultDiscoveryMaxDuration
	if raw != "" {
		parsed, err := time.ParseDuration(raw)
		switch {
		case err != nil:
			// Fall through with defaultDiscoveryMaxDuration — matches
			// the behavior of discoveryRunContext, which also falls
			// back to the default on invalid values.
		case parsed == 0:
			return sweepLookbackDisabled
		case parsed < 0:
			// Same fall-through as the invalid case.
		default:
			d = parsed
		}
	}
	// Apply the buffer to the EFFECTIVE cap — including the default,
	// not just an explicit env-var setting. Without the buffer here,
	// an unset-env run started at minute 24:00:01 would be dropped
	// by the sweep at the next agent boot (clock skew + the agent's
	// own persistence-tail wraps it just past the floor).
	withBuffer := d + sweepLookbackBuffer
	if withBuffer < sweepLookbackFloor {
		return sweepLookbackFloor
	}
	return withBuffer
}

// classifyError returns a coarse error class for telemetry.
// Never sends the actual error message — only a category.
func classifyError(err error) string {
	msg := err.Error()
	switch {
	case strings.Contains(msg, "warehouse") || strings.Contains(msg, "query"):
		return "warehouse_error"
	case strings.Contains(msg, "LLM") || strings.Contains(msg, "llm") || strings.Contains(msg, "rate limit"):
		return "llm_error"
	case strings.Contains(msg, "timeout") || strings.Contains(msg, "deadline"):
		return "timeout"
	case strings.Contains(msg, "MongoDB") || strings.Contains(msg, "mongo"):
		return "database_error"
	default:
		return "unknown"
	}
}

// refuterEnabled mirrors the gate the validation phase itself applies, so the
// refuter's provider is built exactly when the refuter will be called.
// Reading it here is env parsing, not I/O.
func refuterEnabled() bool {
	cfg, _ := verifier.LoadConfigFromEnv()
	return cfg.RefuterEnabled
}
