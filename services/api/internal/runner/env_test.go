package runner

import (
	"testing"

	gollm "github.com/decisionbox-io/decisionbox/libs/go-common/llm"
)

// TestForwardedEnv_InferenceCredentials pins that the managed-inference
// gateway credential env vars are forwarded to spawned agents when set —
// the managed mode has no per-project AI secret, so the agent's
// resolveCredential env fallback must find these inside the agent
// container. Absent vars must not be forwarded (per-project-secret model
// stays clean for self-hosted).
func TestForwardedEnv_InferenceCredentials(t *testing.T) {
	t.Setenv("LLM_API_KEY", "dbx-live-analysis")
	t.Setenv("EMBEDDING_API_KEY", "dbx-live-embed")
	// BLURB_LLM_API_KEY deliberately left unset — it must NOT appear.

	got := collectForwardedEnv(agentForwardedEnvKeys)
	found := map[string]string{}
	for _, kv := range got {
		found[kv.Key] = kv.Value
	}

	if found["LLM_API_KEY"] != "dbx-live-analysis" {
		t.Errorf("LLM_API_KEY not forwarded: %q", found["LLM_API_KEY"])
	}
	if found["EMBEDDING_API_KEY"] != "dbx-live-embed" {
		t.Errorf("EMBEDDING_API_KEY not forwarded: %q", found["EMBEDDING_API_KEY"])
	}
	if _, present := found["BLURB_LLM_API_KEY"]; present {
		t.Error("BLURB_LLM_API_KEY should not be forwarded when unset")
	}
}

// TestForwardedEnv_SourcesEnabled pins that SOURCES_ENABLED reaches agent
// containers. Without it the enterprise sources plugin still loads but returns
// the community NoOp retriever, so discovery runs with no knowledge-source
// context while the API reports Knowledge Sources as enabled.
func TestForwardedEnv_SourcesEnabled(t *testing.T) {
	t.Setenv("SOURCES_ENABLED", "true")

	found := map[string]string{}
	for _, kv := range collectForwardedEnv(agentForwardedEnvKeys) {
		found[kv.Key] = kv.Value
	}

	if found["SOURCES_ENABLED"] != "true" {
		t.Errorf("SOURCES_ENABLED not forwarded: %q", found["SOURCES_ENABLED"])
	}
}

// TestForwardedEnv_CloudPolicyIdentity pins that the cloud policy-checker
// identity + the governance init gate reach agent Jobs. On cloud tenants the
// agent runs the cloud-enterprise agent image, whose policy.Checker is the
// cloud policy-plugin (POLICY_PROVIDER=cloud) and needs CONTROL_PLANE_URL /
// DEPLOYMENT_ID / CONTROL_PLANE_INTERNAL_TOKEN, and whose governance plugin
// needs GOVERNANCE_ENABLED to wrap the warehouse provider. Without forwarding,
// every agent-side entitlement was denied by the onprem license checker and
// governance never engaged (decisionbox-cloud-enterprise-tenant#39).
func TestForwardedEnv_CloudPolicyIdentity(t *testing.T) {
	t.Setenv("POLICY_PROVIDER", "cloud")
	t.Setenv("CONTROL_PLANE_URL", "https://cloud.decisionbox.io")
	t.Setenv("DEPLOYMENT_ID", "deadbeefdeadbeefdeadbeef")
	t.Setenv("CONTROL_PLANE_INTERNAL_TOKEN", "internal.jwt.token")
	t.Setenv("GOVERNANCE_ENABLED", "true")

	found := map[string]string{}
	for _, kv := range collectForwardedEnv(agentForwardedEnvKeys) {
		found[kv.Key] = kv.Value
	}

	for k, want := range map[string]string{
		"POLICY_PROVIDER":              "cloud",
		"CONTROL_PLANE_URL":            "https://cloud.decisionbox.io",
		"DEPLOYMENT_ID":                "deadbeefdeadbeefdeadbeef",
		"CONTROL_PLANE_INTERNAL_TOKEN": "internal.jwt.token",
		"GOVERNANCE_ENABLED":           "true",
	} {
		if found[k] != want {
			t.Errorf("%s not forwarded: got %q, want %q", k, found[k], want)
		}
	}
}

// TestForwardedEnv_CloudPolicyAbsentOnSelfHosted pins that the cloud identity
// vars are NOT forwarded when unset — self-hosted deployments (no
// POLICY_PROVIDER) must see none of them so the agent uses the OSS Noop
// checker and its behavior is unchanged.
func TestForwardedEnv_CloudPolicyAbsentOnSelfHosted(t *testing.T) {
	// Explicitly clear so a polluted CI env can't mask a regression.
	for _, k := range []string{
		"POLICY_PROVIDER", "CONTROL_PLANE_URL", "DEPLOYMENT_ID",
		"CONTROL_PLANE_INTERNAL_TOKEN", "GOVERNANCE_ENABLED",
	} {
		t.Setenv(k, "")
	}

	for _, kv := range collectForwardedEnv(agentForwardedEnvKeys) {
		switch kv.Key {
		case "POLICY_PROVIDER", "CONTROL_PLANE_URL", "DEPLOYMENT_ID",
			"CONTROL_PLANE_INTERNAL_TOKEN", "GOVERNANCE_ENABLED":
			t.Errorf("%s must not be forwarded when unset, got %q", kv.Key, kv.Value)
		}
	}
}

// TestForwardedEnv_LLMBehaviourKnobs pins that the LLM behaviour knobs are in
// the set every runner forwards, and in exactly one list, so the Docker runner
// (which forwards both lists) never emits them twice.
func TestForwardedEnv_LLMBehaviourKnobs(t *testing.T) {
	knobs := map[string]string{
		"LLM_TIMEOUT":            "1h",
		"LLM_MAX_RETRIES":        "5",
		"LLM_REQUEST_DELAY_MS":   "250",
		"LLM_RETRY_BASE_BACKOFF": "2s",
		"LLM_RETRY_MAX_ATTEMPTS": "4",
		// Capacity-error budget (429 / 503 / 529, throttling, "model busy").
		"LLM_RETRY_CAPACITY_MAX_ATTEMPTS": "8",
	}
	for k, v := range knobs {
		t.Setenv(k, v)
	}

	found := map[string]string{}
	for _, kv := range collectForwardedEnv(agentForwardedEnvKeys) {
		found[kv.Key] = kv.Value
	}
	for k, want := range knobs {
		if found[k] != want {
			t.Errorf("%s not forwarded to every runner: got %q, want %q", k, found[k], want)
		}
	}

	counts := map[string]int{}
	for _, kv := range collectForwardedEnv(agentForwardedEnvKeys, dockerAgentExtraEnvKeys) {
		counts[kv.Key]++
	}
	for k := range knobs {
		if counts[k] != 1 {
			t.Errorf("%s forwarded %d times by the Docker runner, want 1", k, counts[k])
		}
	}
}

// TestForwardedEnv_DiscoveryRunBudget pins that both halves of the discovery
// run budget reach agent containers.
//
// The agent is what applies DISCOVERY_MAX_DURATION and what creates the
// checkpoint TTL index, so neither value means anything if it stops at the
// API. And the two are constrained to each other — retention must exceed the
// run cap, or a long run's checkpoints expire while it is still running — so
// an operator raising one and not seeing the other take effect gets exactly
// the configuration the constraint exists to prevent.
func TestForwardedEnv_DiscoveryRunBudget(t *testing.T) {
	t.Setenv("DISCOVERY_MAX_DURATION", "168h")
	t.Setenv("DISCOVERY_CHECKPOINT_RETENTION", "192h")

	found := map[string]string{}
	for _, kv := range collectForwardedEnv(agentForwardedEnvKeys) {
		found[kv.Key] = kv.Value
	}

	if found["DISCOVERY_MAX_DURATION"] != "168h" {
		t.Errorf("DISCOVERY_MAX_DURATION not forwarded: %q", found["DISCOVERY_MAX_DURATION"])
	}
	if found["DISCOVERY_CHECKPOINT_RETENTION"] != "192h" {
		t.Errorf("DISCOVERY_CHECKPOINT_RETENTION not forwarded: %q — a resumable long run's checkpoints would expire mid-run", found["DISCOVERY_CHECKPOINT_RETENTION"])
	}
}

// TestForwardedEnv_DiscoveryRunBudgetAbsentWhenUnset keeps the
// forward-only-when-set contract: an unset knob must not be injected as an
// empty string, which the agent would have to parse and fall back from.
func TestForwardedEnv_DiscoveryRunBudgetAbsentWhenUnset(t *testing.T) {
	found := map[string]bool{}
	for _, kv := range collectForwardedEnv(agentForwardedEnvKeys) {
		found[kv.Key] = true
	}
	for _, k := range []string{"DISCOVERY_MAX_DURATION", "DISCOVERY_CHECKPOINT_RETENTION"} {
		if found[k] {
			t.Errorf("%s should not be forwarded when unset", k)
		}
	}
}

// TestForwardedEnv_EmbeddingRetryKnob pins that the embedding retry budget
// reaches container-spawned agents. The agent is what makes every embedding
// call, so an operator who sets this on the API and runs on Kubernetes or
// Docker would otherwise get the default — including when the value they set
// is `1`, the documented way to switch the retry off.
func TestForwardedEnv_EmbeddingRetryKnob(t *testing.T) {
	t.Setenv("EMBEDDING_RETRY_MAX_ATTEMPTS", "1")

	counts := map[string]int{}
	for _, kv := range collectForwardedEnv(agentForwardedEnvKeys) {
		if kv.Key == "EMBEDDING_RETRY_MAX_ATTEMPTS" {
			counts[kv.Key]++
			if kv.Value != "1" {
				t.Errorf("EMBEDDING_RETRY_MAX_ATTEMPTS forwarded as %q, want %q", kv.Value, "1")
			}
		}
	}
	if counts["EMBEDDING_RETRY_MAX_ATTEMPTS"] != 1 {
		t.Errorf("EMBEDDING_RETRY_MAX_ATTEMPTS forwarded %d times by every runner, want 1", counts["EMBEDDING_RETRY_MAX_ATTEMPTS"])
	}

	// The Docker runner forwards both lists, so a key present in each
	// would be emitted twice.
	dockerCounts := map[string]int{}
	for _, kv := range collectForwardedEnv(agentForwardedEnvKeys, dockerAgentExtraEnvKeys) {
		dockerCounts[kv.Key]++
	}
	if dockerCounts["EMBEDDING_RETRY_MAX_ATTEMPTS"] != 1 {
		t.Errorf("EMBEDDING_RETRY_MAX_ATTEMPTS forwarded %d times by the Docker runner, want 1", dockerCounts["EMBEDDING_RETRY_MAX_ATTEMPTS"])
	}
}

// TestForwardedEnv_EmbeddingRetryKnobAbsentWhenUnset keeps the
// forward-only-when-set contract for the embedding retry budget: an empty
// string would be a value the agent has to parse and fall back from.
func TestForwardedEnv_EmbeddingRetryKnobAbsentWhenUnset(t *testing.T) {
	t.Setenv("EMBEDDING_RETRY_MAX_ATTEMPTS", "")
	for _, kv := range collectForwardedEnv(agentForwardedEnvKeys) {
		if kv.Key == "EMBEDDING_RETRY_MAX_ATTEMPTS" {
			t.Errorf("EMBEDDING_RETRY_MAX_ATTEMPTS should not be forwarded when unset, got %q", kv.Value)
		}
	}
}

// TestForwardedEnv_ValidationConcurrency pins that the validation fan-out
// knob reaches container-spawned agents (subprocess agents inherit it).
func TestForwardedEnv_ValidationConcurrency(t *testing.T) {
	t.Setenv("VALIDATION_CONCURRENCY", "4")
	for _, kv := range collectForwardedEnv(agentForwardedEnvKeys) {
		if kv.Key == "VALIDATION_CONCURRENCY" && kv.Value == "4" {
			return
		}
	}
	t.Error("VALIDATION_CONCURRENCY is not forwarded to every runner")
}

// TestForwardedEnv_AnalysisPhaseKnobs pins that the analysis phase's knobs reach
// container-spawned agents, ANALYSIS_STRUCTURED_OUTPUT above all.
//
// That one is the rollback for sending the insight schema on the first analysis call, and a
// rollback an operator cannot reach is not a rollback: on Docker and Kubernetes the agent
// gets only what agentForwardedEnvKeys forwards, so setting it on the API deployment would
// have changed nothing while appearing to. Subprocess agents inherit the API's environment,
// which is exactly why the gap is invisible in a local stack.
func TestForwardedEnv_AnalysisPhaseKnobs(t *testing.T) {
	knobs := map[string]string{
		"ANALYSIS_STRUCTURED_OUTPUT": "false",
		"ANALYSIS_PARSE_MAX_RETRIES": "2",
		// The third of the same kind, and the one with the sharpest consequence:
		// `0` is the documented way to switch the corrective rewrite off, so an
		// operator who does not want that model call made was still having it made.
		"ANALYSIS_REPAIR_MAX_ROUNDS": "0",
	}
	for k, v := range knobs {
		t.Setenv(k, v)
	}

	found := map[string]string{}
	for _, kv := range collectForwardedEnv(agentForwardedEnvKeys) {
		found[kv.Key] = kv.Value
	}
	for k, want := range knobs {
		if found[k] != want {
			t.Errorf("%s not forwarded to every runner: got %q, want %q; an operator setting it "+
				"on the API would see no change in a containerised agent", k, found[k], want)
		}
	}

	counts := map[string]int{}
	for _, kv := range collectForwardedEnv(agentForwardedEnvKeys, dockerAgentExtraEnvKeys) {
		counts[kv.Key]++
	}
	for k := range knobs {
		if counts[k] != 1 {
			t.Errorf("%s forwarded %d times by the Docker runner, want 1", k, counts[k])
		}
	}
}

// TestForwardedEnv_DiscoveryTrace pins that the evidence-chain switch reaches agent
// containers.
//
// DISCOVERY_TRACE is read once at package init inside the agent, and it is what an operator
// turns on after a shipped finding turns out to be wrong -- to see which rows each claim
// rested on. Unforwarded, the one deployment shape where that question gets asked in anger
// is the one where the answer is silence, and the variable looks set from the API's side.
//
// Asserted separately from the analysis knobs because it is not one: it gates diagnostics
// across every phase, and filing it under a map named for the analysis phase would make the
// next person look for it in the wrong place.
func TestForwardedEnv_DiscoveryTrace(t *testing.T) {
	t.Setenv("DISCOVERY_TRACE", "true")

	found := map[string]string{}
	for _, kv := range collectForwardedEnv(agentForwardedEnvKeys) {
		found[kv.Key] = kv.Value
	}
	if found["DISCOVERY_TRACE"] != "true" {
		t.Errorf("DISCOVERY_TRACE not forwarded to every runner: got %q; a containerised agent "+
			"would emit no evidence chain however the API is configured", found["DISCOVERY_TRACE"])
	}

	counts := map[string]int{}
	for _, kv := range collectForwardedEnv(agentForwardedEnvKeys, dockerAgentExtraEnvKeys) {
		counts[kv.Key]++
	}
	if counts["DISCOVERY_TRACE"] != 1 {
		t.Errorf("DISCOVERY_TRACE forwarded %d times by the Docker runner, want 1", counts["DISCOVERY_TRACE"])
	}
}

// TestForwardedEnv_ReasoningEffort pins that the deployment's reasoning-effort
// override reaches agent containers.
//
// Effort is resolved inside the agent, by the provider that talks to the
// model, so a value set only on the API process does nothing: an operator who
// lowered it to cut cost would keep paying for high effort on every discovery
// and validation call, with nothing to explain why the setting had no effect.
func TestForwardedEnv_ReasoningEffort(t *testing.T) {
	t.Setenv(gollm.ReasoningEffortEnvVar, "low")

	found := map[string]string{}
	for _, kv := range collectForwardedEnv(agentForwardedEnvKeys) {
		found[kv.Key] = kv.Value
	}
	if found[gollm.ReasoningEffortEnvVar] != "low" {
		t.Errorf("%s not forwarded: %q", gollm.ReasoningEffortEnvVar, found[gollm.ReasoningEffortEnvVar])
	}
}

// TestForwardedEnv_PromptCompositionBudgets pins that the prompt-composition
// knobs reach container-spawned agents.
//
// They are read by the agent when it assembles each prompt, and production runs
// agents as Kubernetes Jobs — so without forwarding, an operator who tunes them
// on the API would see no effect at all on the runners that matter, while a
// subprocess run would honour them. The same configuration behaving differently
// per runner is the failure this guards.
func TestForwardedEnv_PromptCompositionBudgets(t *testing.T) {
	want := map[string]string{
		"DISCOVERY_PRIOR_CONTEXT_SHARE":                 "0.35",
		"DISCOVERY_CONTEXT_PROVIDER_SHARE":              "0.15",
		"DISCOVERY_CONTEXT_RETRIEVAL_TIMEOUT":           "25s",
		"DISCOVERY_DOCUMENT_DEDUP_MINSCORE":             "0.91",
		"DISCOVERY_CONSOLIDATION_ADJUDICATION_MINSCORE": "0.84",
	}
	for k, v := range want {
		t.Setenv(k, v)
	}

	found := map[string]string{}
	for _, kv := range collectForwardedEnv(agentForwardedEnvKeys) {
		found[kv.Key] = kv.Value
	}
	for k, v := range want {
		if found[k] != v {
			t.Errorf("%s not forwarded (got %q, want %q) — tuning it on the API would silently do nothing on a Kubernetes or Docker run", k, found[k], v)
		}
	}
}

// TestForwardedEnv_PromptCompositionBudgetsAbsentWhenUnset keeps the
// forward-only-when-set contract: an unset share must not arrive as an empty
// string, which the agent would have to parse and fall back from.
func TestForwardedEnv_PromptCompositionBudgetsAbsentWhenUnset(t *testing.T) {
	found := map[string]bool{}
	for _, kv := range collectForwardedEnv(agentForwardedEnvKeys) {
		found[kv.Key] = true
	}
	for _, k := range []string{
		"DISCOVERY_PRIOR_CONTEXT_SHARE",
		"DISCOVERY_CONTEXT_PROVIDER_SHARE",
		"DISCOVERY_CONTEXT_RETRIEVAL_TIMEOUT",
		"DISCOVERY_DOCUMENT_DEDUP_MINSCORE",
		"DISCOVERY_CONSOLIDATION_ADJUDICATION_MINSCORE",
	} {
		if found[k] {
			t.Errorf("%s should not be forwarded when unset", k)
		}
	}
}

// TestForwardedEnv_WebTools pins that the web-tools switches reach
// container-spawned agents. The project default above all: a discovery run on
// Docker or Kubernetes reads it itself, so if it stopped at the API a project
// that Ask treats as on would run discovery as off, with nothing to say why.
func TestForwardedEnv_WebTools(t *testing.T) {
	knobs := map[string]string{
		"WEB_TOOLS_ENABLED":            "true",
		"WEB_TOOLS_PROJECT_DEFAULT_ON": "true",
	}
	for k, v := range knobs {
		t.Setenv(k, v)
	}

	found := map[string]string{}
	for _, kv := range collectForwardedEnv(agentForwardedEnvKeys) {
		found[kv.Key] = kv.Value
	}
	for k, want := range knobs {
		if found[k] != want {
			t.Errorf("%s not forwarded to every runner: got %q, want %q", k, found[k], want)
		}
	}
}
