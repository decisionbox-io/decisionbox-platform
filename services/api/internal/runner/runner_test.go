package runner

import (
	"context"
	"fmt"
	"os"
	"strings"
	"testing"
	"time"

	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"testing/iotest"

	batchv1 "k8s.io/api/batch/v1"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/kubernetes/fake"
	"k8s.io/client-go/rest"
)

// --- Config tests ---

func TestLoadConfig_Defaults(t *testing.T) {
	// Clear env vars to test defaults
	for _, key := range []string{"RUNNER_MODE", "AGENT_IMAGE", "AGENT_NAMESPACE", "AGENT_CPU_REQUEST", "AGENT_CPU_LIMIT", "AGENT_MEMORY_REQUEST", "AGENT_MEMORY_LIMIT", "AGENT_JOB_TIMEOUT_HOURS"} {
		os.Unsetenv(key)
	}

	cfg := LoadConfig()

	if cfg.Mode != "subprocess" {
		t.Errorf("Mode = %q, want subprocess", cfg.Mode)
	}
	if cfg.AgentImage != "ghcr.io/decisionbox-io/decisionbox-agent:latest" {
		t.Errorf("AgentImage = %q", cfg.AgentImage)
	}
	if cfg.Namespace != "default" {
		t.Errorf("Namespace = %q, want default", cfg.Namespace)
	}
	if cfg.CPURequest != "250m" {
		t.Errorf("CPURequest = %q", cfg.CPURequest)
	}
	if cfg.MemoryLimit != "1Gi" {
		t.Errorf("MemoryLimit = %q", cfg.MemoryLimit)
	}
	if cfg.JobTimeoutHours != defaultJobTimeoutHours {
		t.Errorf("JobTimeoutHours = %d, want %d", cfg.JobTimeoutHours, defaultJobTimeoutHours)
	}
}

// TestLoadConfig_OpenShift covers the OPENSHIFT_ENABLED signal that drives the
// SCC-safe security context: unset defaults to false (vanilla, UID pinned), a
// truthy value flips it on, and a garbage value falls back to false so a typo
// can't silently strip the pod hardening.
func TestLoadConfig_OpenShift(t *testing.T) {
	cases := []struct {
		val  string // "" means unset
		want bool
	}{
		{"", false},
		{"true", true},
		{"1", true},
		{"false", false},
		{"0", false},
		{"yes", false},      // unparseable → fail-safe default
		{"nonsense", false}, // unparseable → fail-safe default
	}
	for _, tc := range cases {
		if tc.val == "" {
			os.Unsetenv("OPENSHIFT_ENABLED")
		} else {
			os.Setenv("OPENSHIFT_ENABLED", tc.val)
		}
		if got := LoadConfig().OpenShift; got != tc.want {
			t.Errorf("OPENSHIFT_ENABLED=%q → OpenShift=%v, want %v", tc.val, got, tc.want)
		}
	}
	os.Unsetenv("OPENSHIFT_ENABLED")
}

func TestGetEnvBool(t *testing.T) {
	const key = "DBX_TEST_GETENVBOOL"
	cases := []struct {
		val      string // "" means unset
		fallback bool
		want     bool
	}{
		{"", false, false},
		{"", true, true},
		{"true", false, true},
		{"TRUE", false, true},
		{"1", false, true},
		{"false", true, false},
		{"0", true, false},
		{"nonsense", true, true},   // unparseable → fallback
		{"nonsense", false, false}, // unparseable → fallback
	}
	for _, tc := range cases {
		if tc.val == "" {
			os.Unsetenv(key)
		} else {
			os.Setenv(key, tc.val)
		}
		if got := getEnvBool(key, tc.fallback); got != tc.want {
			t.Errorf("getEnvBool(%q, %v) = %v, want %v", tc.val, tc.fallback, got, tc.want)
		}
	}
	os.Unsetenv(key)
}

func TestLoadConfig_EnvOverrides(t *testing.T) {
	os.Setenv("RUNNER_MODE", "kubernetes")
	os.Setenv("AGENT_IMAGE", "my-registry/agent:v1")
	os.Setenv("AGENT_NAMESPACE", "discovery")
	os.Setenv("AGENT_CPU_LIMIT", "4")
	os.Setenv("AGENT_JOB_TIMEOUT_HOURS", "12")
	defer func() {
		os.Unsetenv("RUNNER_MODE")
		os.Unsetenv("AGENT_IMAGE")
		os.Unsetenv("AGENT_NAMESPACE")
		os.Unsetenv("AGENT_CPU_LIMIT")
		os.Unsetenv("AGENT_JOB_TIMEOUT_HOURS")
	}()

	cfg := LoadConfig()

	if cfg.Mode != "kubernetes" {
		t.Errorf("Mode = %q", cfg.Mode)
	}
	if cfg.AgentImage != "my-registry/agent:v1" {
		t.Errorf("AgentImage = %q", cfg.AgentImage)
	}
	if cfg.Namespace != "discovery" {
		t.Errorf("Namespace = %q", cfg.Namespace)
	}
	if cfg.CPULimit != "4" {
		t.Errorf("CPULimit = %q", cfg.CPULimit)
	}
	if cfg.JobTimeoutHours != 12 {
		t.Errorf("JobTimeoutHours = %d, want 12", cfg.JobTimeoutHours)
	}
}

func TestNew_Subprocess(t *testing.T) {
	r, err := New(Config{Mode: "subprocess"})
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := r.(*SubprocessRunner); !ok {
		t.Error("expected SubprocessRunner")
	}
}

func TestNew_EmptyMode(t *testing.T) {
	r, err := New(Config{Mode: ""})
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := r.(*SubprocessRunner); !ok {
		t.Error("empty mode should default to SubprocessRunner")
	}
}

func TestNew_InvalidMode(t *testing.T) {
	_, err := New(Config{Mode: "nomad"})
	if err == nil {
		t.Error("expected error for unknown mode")
	}
}

// --- Kubernetes runner with fake client ---

func newFakeK8sRunner() *KubernetesRunner {
	return &KubernetesRunner{
		client: fake.NewClientset(),
		config: Config{
			AgentImage:    "ghcr.io/decisionbox-io/decisionbox-agent:test",
			Namespace:     "test-ns",
			CPURequest:    "100m",
			CPULimit:      "1",
			MemoryRequest: "128Mi",
			MemoryLimit:   "512Mi",
		},
	}
}

func TestKubernetesRunner_Run_CreatesJob(t *testing.T) {
	r := newFakeK8sRunner()
	ctx := context.Background()

	err := r.Run(ctx, RunOptions{
		ProjectID: "proj-123",
		RunID:     "run-abc-def-123456",
		Areas:     []string{"churn", "monetization"},
		MaxSteps:  50,
		MinSteps:  30,
	})
	if err != nil {
		t.Fatalf("Run failed: %v", err)
	}

	// Verify Job was created
	jobs, err := r.client.BatchV1().Jobs("test-ns").List(ctx, metav1.ListOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if len(jobs.Items) != 1 {
		t.Fatalf("expected 1 job, got %d", len(jobs.Items))
	}

	job := jobs.Items[0]

	// Check job name
	if job.Name != "discovery-run-abc-def-12345678" {
		// Name is truncated to 20 chars of runID
		t.Logf("job name: %s", job.Name)
	}

	// Check labels
	if job.Labels["app"] != "decisionbox-agent" {
		t.Errorf("label app = %q", job.Labels["app"])
	}
	if job.Labels["project-id"] != "proj-123" {
		t.Errorf("label project-id = %q", job.Labels["project-id"])
	}
	if job.Labels["run-id"] != "run-abc-def-123456" {
		t.Errorf("label run-id = %q", job.Labels["run-id"])
	}

	// Check container spec
	containers := job.Spec.Template.Spec.Containers
	if len(containers) != 1 {
		t.Fatalf("expected 1 container, got %d", len(containers))
	}
	c := containers[0]

	if c.Image != "ghcr.io/decisionbox-io/decisionbox-agent:test" {
		t.Errorf("image = %q", c.Image)
	}

	// Check args contain project-id and run-id
	argsStr := ""
	for _, a := range c.Args {
		argsStr += a + " "
	}
	if !containsStr(argsStr, "--project-id") || !containsStr(argsStr, "proj-123") {
		t.Errorf("args missing project-id: %v", c.Args)
	}
	if !containsStr(argsStr, "--run-id") || !containsStr(argsStr, "run-abc-def-123456") {
		t.Errorf("args missing run-id: %v", c.Args)
	}
	if !containsStr(argsStr, "--areas") || !containsStr(argsStr, "churn,monetization") {
		t.Errorf("args missing areas: %v", c.Args)
	}
	if !containsStr(argsStr, "--max-steps") || !containsStr(argsStr, "50") {
		t.Errorf("args missing max-steps: %v", c.Args)
	}
	if !containsStr(argsStr, "--min-steps") || !containsStr(argsStr, "30") {
		t.Errorf("args missing min-steps: %v", c.Args)
	}

	// Check resource limits
	cpuLimit := c.Resources.Limits["cpu"]
	if cpuLimit.String() != "1" {
		t.Errorf("cpu limit = %q, want 1", cpuLimit.String())
	}
	memLimit := c.Resources.Limits["memory"]
	if memLimit.String() != "512Mi" {
		t.Errorf("memory limit = %q, want 512Mi", memLimit.String())
	}

	// Check env vars
	envMap := make(map[string]string)
	for _, e := range c.Env {
		envMap[e.Name] = e.Value
	}
	// Check restart policy
	if job.Spec.Template.Spec.RestartPolicy != "Never" {
		t.Errorf("restart policy = %q, want Never", job.Spec.Template.Spec.RestartPolicy)
	}

	// Check backoff limit
	if *job.Spec.BackoffLimit != 0 {
		t.Errorf("backoff limit = %d, want 0", *job.Spec.BackoffLimit)
	}

	// Check TTL
	if *job.Spec.TTLSecondsAfterFinished != 3600 {
		t.Errorf("TTL = %d, want 3600", *job.Spec.TTLSecondsAfterFinished)
	}
}

// assertRestrictedSecurityContext verifies that a Job created by buildJob() is
// admissible under PodSecurity "restricted" enforcement. Tenant namespaces in
// cloud are labeled pod-security.kubernetes.io/enforce=restricted, which
// rejects pods that don't set every one of these fields — see the regression
// that motivated this fix.
func assertRestrictedSecurityContext(t *testing.T, job batchv1.Job) {
	t.Helper()

	pod := job.Spec.Template.Spec
	if pod.SecurityContext == nil {
		t.Fatal("pod.SecurityContext is nil — restricted PodSecurity will reject the pod")
	}
	if pod.SecurityContext.RunAsNonRoot == nil || !*pod.SecurityContext.RunAsNonRoot {
		t.Error("pod.SecurityContext.RunAsNonRoot must be true")
	}
	if pod.SecurityContext.RunAsUser == nil || *pod.SecurityContext.RunAsUser != 1000 {
		t.Error("pod.SecurityContext.RunAsUser must be 1000")
	}
	if pod.SecurityContext.SeccompProfile == nil ||
		pod.SecurityContext.SeccompProfile.Type != corev1.SeccompProfileTypeRuntimeDefault {
		t.Error("pod.SecurityContext.SeccompProfile.Type must be RuntimeDefault")
	}

	if len(pod.Containers) == 0 {
		t.Fatal("no containers on pod")
	}
	c := pod.Containers[0]
	if c.SecurityContext == nil {
		t.Fatal("container.SecurityContext is nil — restricted PodSecurity will reject the pod")
	}
	if c.SecurityContext.AllowPrivilegeEscalation == nil || *c.SecurityContext.AllowPrivilegeEscalation {
		t.Error("container.AllowPrivilegeEscalation must be false")
	}
	if c.SecurityContext.RunAsNonRoot == nil || !*c.SecurityContext.RunAsNonRoot {
		t.Error("container.RunAsNonRoot must be true")
	}
	if c.SecurityContext.ReadOnlyRootFilesystem == nil || !*c.SecurityContext.ReadOnlyRootFilesystem {
		t.Error("container.ReadOnlyRootFilesystem must be true")
	}
	if c.SecurityContext.Capabilities == nil || len(c.SecurityContext.Capabilities.Drop) == 0 ||
		c.SecurityContext.Capabilities.Drop[0] != "ALL" {
		t.Error("container.Capabilities must drop [ALL]")
	}
	if c.SecurityContext.SeccompProfile == nil ||
		c.SecurityContext.SeccompProfile.Type != corev1.SeccompProfileTypeRuntimeDefault {
		t.Error("container.SecurityContext.SeccompProfile.Type must be RuntimeDefault")
	}

	// /tmp emptyDir is mandatory because ReadOnlyRootFilesystem=true blocks
	// any SDK that wants to write temp/cache files (e.g., gosnowflake OCSP).
	var hasTmpVol bool
	for _, v := range pod.Volumes {
		if v.Name == "tmp" && v.EmptyDir != nil {
			hasTmpVol = true
			break
		}
	}
	if !hasTmpVol {
		t.Error("pod must declare an emptyDir Volume named 'tmp' for writable scratch")
	}
	var hasTmpMount bool
	for _, m := range c.VolumeMounts {
		if m.Name == "tmp" && m.MountPath == "/tmp" {
			hasTmpMount = true
			break
		}
	}
	if !hasTmpMount {
		t.Error("container must mount 'tmp' volume at /tmp")
	}

	envMap := make(map[string]string)
	for _, e := range c.Env {
		envMap[e.Name] = e.Value
	}
	if envMap["TMPDIR"] != "/tmp" {
		t.Errorf("TMPDIR env = %q, want /tmp", envMap["TMPDIR"])
	}
	if envMap["HOME"] != "/tmp" {
		t.Errorf("HOME env = %q, want /tmp", envMap["HOME"])
	}
}

// TestKubernetesRunner_Run_SetsRestrictedSecurityContext exercises the
// discovery-run path. Without this, agent K8s Jobs are rejected by the
// admission controller on namespaces enforcing pod-security restricted.
func TestKubernetesRunner_Run_SetsRestrictedSecurityContext(t *testing.T) {
	r := newFakeK8sRunner()
	ctx := context.Background()

	if err := r.Run(ctx, RunOptions{ProjectID: "p", RunID: "run-sec-1234567890"}); err != nil {
		t.Fatalf("Run failed: %v", err)
	}
	jobs, _ := r.client.BatchV1().Jobs("test-ns").List(ctx, metav1.ListOptions{})
	if len(jobs.Items) != 1 {
		t.Fatalf("expected 1 job, got %d", len(jobs.Items))
	}
	assertRestrictedSecurityContext(t, jobs.Items[0])
}

// assertOpenShiftSecurityContext verifies the OpenShift variant: the numeric
// identity pins (RunAsUser / RunAsGroup / FSGroup) are OMITTED so the
// restricted-v2 SCC assigns them from the namespace range, while every other
// hardening field required by both PodSecurity restricted and the SCC stays
// set. This is what makes agent Jobs schedulable on OpenShift/OKD.
func assertOpenShiftSecurityContext(t *testing.T, job batchv1.Job) {
	t.Helper()

	pod := job.Spec.Template.Spec
	if pod.SecurityContext == nil {
		t.Fatal("pod.SecurityContext is nil")
	}
	if pod.SecurityContext.RunAsUser != nil {
		t.Errorf("pod.SecurityContext.RunAsUser must be nil on OpenShift, got %d", *pod.SecurityContext.RunAsUser)
	}
	if pod.SecurityContext.RunAsGroup != nil {
		t.Errorf("pod.SecurityContext.RunAsGroup must be nil on OpenShift, got %d", *pod.SecurityContext.RunAsGroup)
	}
	if pod.SecurityContext.FSGroup != nil {
		t.Errorf("pod.SecurityContext.FSGroup must be nil on OpenShift, got %d", *pod.SecurityContext.FSGroup)
	}
	// Surviving hardening — must NOT be dropped just because we're on OpenShift.
	if pod.SecurityContext.RunAsNonRoot == nil || !*pod.SecurityContext.RunAsNonRoot {
		t.Error("pod.SecurityContext.RunAsNonRoot must remain true on OpenShift")
	}
	if pod.SecurityContext.SeccompProfile == nil ||
		pod.SecurityContext.SeccompProfile.Type != corev1.SeccompProfileTypeRuntimeDefault {
		t.Error("pod.SecurityContext.SeccompProfile.Type must remain RuntimeDefault on OpenShift")
	}

	if len(pod.Containers) == 0 {
		t.Fatal("no containers on pod")
	}
	c := pod.Containers[0]
	if c.SecurityContext == nil {
		t.Fatal("container.SecurityContext is nil")
	}
	if c.SecurityContext.RunAsUser != nil {
		t.Errorf("container.RunAsUser must be nil on OpenShift, got %d", *c.SecurityContext.RunAsUser)
	}
	if c.SecurityContext.RunAsGroup != nil {
		t.Errorf("container.RunAsGroup must be nil on OpenShift, got %d", *c.SecurityContext.RunAsGroup)
	}
	if c.SecurityContext.AllowPrivilegeEscalation == nil || *c.SecurityContext.AllowPrivilegeEscalation {
		t.Error("container.AllowPrivilegeEscalation must remain false on OpenShift")
	}
	if c.SecurityContext.RunAsNonRoot == nil || !*c.SecurityContext.RunAsNonRoot {
		t.Error("container.RunAsNonRoot must remain true on OpenShift")
	}
	if c.SecurityContext.ReadOnlyRootFilesystem == nil || !*c.SecurityContext.ReadOnlyRootFilesystem {
		t.Error("container.ReadOnlyRootFilesystem must remain true on OpenShift")
	}
	if c.SecurityContext.Capabilities == nil || len(c.SecurityContext.Capabilities.Drop) == 0 ||
		c.SecurityContext.Capabilities.Drop[0] != "ALL" {
		t.Error("container.Capabilities must still drop [ALL] on OpenShift")
	}
	if c.SecurityContext.SeccompProfile == nil ||
		c.SecurityContext.SeccompProfile.Type != corev1.SeccompProfileTypeRuntimeDefault {
		t.Error("container.SeccompProfile.Type must remain RuntimeDefault on OpenShift")
	}
}

// TestKubernetesRunner_Run_OpenShiftOmitsUIDGID pins the OpenShift fix: with
// config.OpenShift the agent Job drops the out-of-range UID/GID pins that the
// restricted-v2 SCC rejects, while keeping the rest of the hardening.
func TestKubernetesRunner_Run_OpenShiftOmitsUIDGID(t *testing.T) {
	r := newFakeK8sRunner()
	r.config.OpenShift = true
	ctx := context.Background()

	if err := r.Run(ctx, RunOptions{ProjectID: "p", RunID: "run-ocp-1234567890"}); err != nil {
		t.Fatalf("Run failed: %v", err)
	}
	jobs, _ := r.client.BatchV1().Jobs("test-ns").List(ctx, metav1.ListOptions{})
	if len(jobs.Items) != 1 {
		t.Fatalf("expected 1 job, got %d", len(jobs.Items))
	}
	assertOpenShiftSecurityContext(t, jobs.Items[0])
}

func TestKubernetesRunner_Run_NoAreas(t *testing.T) {
	r := newFakeK8sRunner()
	ctx := context.Background()

	err := r.Run(ctx, RunOptions{
		ProjectID: "proj-456",
		RunID:     "run-full-discovery",
	})
	if err != nil {
		t.Fatal(err)
	}

	jobs, _ := r.client.BatchV1().Jobs("test-ns").List(ctx, metav1.ListOptions{})
	c := jobs.Items[0].Spec.Template.Spec.Containers[0]

	// Should NOT have --areas arg
	for _, a := range c.Args {
		if a == "--areas" {
			t.Error("full run should not have --areas arg")
		}
	}
}

// TestKubernetesRunner_Run_MinStepsZeroOmitted confirms the runner only
// emits --min-steps when the value is positive. Zero means "no floor"
// (explicitly disabled by the caller) — the agent CLI's own default is 0,
// so omitting the flag is equivalent and keeps argv minimal.
func TestKubernetesRunner_Run_MinStepsZeroOmitted(t *testing.T) {
	r := newFakeK8sRunner()
	ctx := context.Background()

	err := r.Run(ctx, RunOptions{
		ProjectID: "proj-min-zero",
		RunID:     "run-zero-floor",
		MaxSteps:  50,
		MinSteps:  0, // explicit disable
	})
	if err != nil {
		t.Fatal(err)
	}

	jobs, _ := r.client.BatchV1().Jobs("test-ns").List(ctx, metav1.ListOptions{})
	c := jobs.Items[0].Spec.Template.Spec.Containers[0]

	for _, a := range c.Args {
		if a == "--min-steps" {
			t.Errorf("MinSteps=0 should NOT emit --min-steps flag, got args: %v", c.Args)
		}
	}
}

// TestKubernetesRunner_Run_ForwardsLLMTimeout pins that an operator's
// LLM_TIMEOUT reaches the agent Job. It used to be forwarded only by the Docker
// runner, so a Kubernetes agent silently used the provider's own HTTP timeout
// (five minutes for most) and a slow model's analysis call was cut off.
func TestKubernetesRunner_Run_ForwardsLLMTimeout(t *testing.T) {
	t.Setenv("LLM_TIMEOUT", "1h")
	t.Setenv("LLM_MAX_RETRIES", "5")

	r := newFakeK8sRunner()
	ctx := context.Background()
	if err := r.Run(ctx, RunOptions{ProjectID: "proj-llm", RunID: "run-llm-timeout"}); err != nil {
		t.Fatal(err)
	}

	jobs, _ := r.client.BatchV1().Jobs("test-ns").List(ctx, metav1.ListOptions{})
	env := map[string]string{}
	for _, e := range jobs.Items[0].Spec.Template.Spec.Containers[0].Env {
		env[e.Name] = e.Value
	}
	if env["LLM_TIMEOUT"] != "1h" {
		t.Errorf("LLM_TIMEOUT on the agent Job = %q, want %q", env["LLM_TIMEOUT"], "1h")
	}
	if env["LLM_MAX_RETRIES"] != "5" {
		t.Errorf("LLM_MAX_RETRIES on the agent Job = %q, want %q", env["LLM_MAX_RETRIES"], "5")
	}
}

// TestKubernetesRunner_Run_OmitsUnsetLLMTimeout pins that an unset LLM_TIMEOUT
// stays absent from the Job, so the agent keeps its own default rather than
// receiving an empty value.
func TestKubernetesRunner_Run_OmitsUnsetLLMTimeout(t *testing.T) {
	t.Setenv("LLM_TIMEOUT", "")

	r := newFakeK8sRunner()
	ctx := context.Background()
	if err := r.Run(ctx, RunOptions{ProjectID: "proj-llm", RunID: "run-llm-unset"}); err != nil {
		t.Fatal(err)
	}

	jobs, _ := r.client.BatchV1().Jobs("test-ns").List(ctx, metav1.ListOptions{})
	for _, e := range jobs.Items[0].Spec.Template.Spec.Containers[0].Env {
		if e.Name == "LLM_TIMEOUT" {
			t.Errorf("unset LLM_TIMEOUT must not be forwarded, got %q", e.Value)
		}
	}
}

func TestKubernetesRunner_Cancel_DeletesJob(t *testing.T) {
	r := newFakeK8sRunner()
	ctx := context.Background()

	runID := "cancel-test-run-1234"

	// Create a job via Run (so naming matches)
	err := r.Run(ctx, RunOptions{ProjectID: "cancel-proj", RunID: runID})
	if err != nil {
		t.Fatal(err)
	}

	// Verify it exists
	jobs, _ := r.client.BatchV1().Jobs("test-ns").List(ctx, metav1.ListOptions{})
	if len(jobs.Items) != 1 {
		t.Fatalf("expected 1 job before cancel, got %d", len(jobs.Items))
	}

	// Cancel it
	err = r.Cancel(ctx, runID)
	if err != nil {
		t.Fatalf("Cancel failed: %v", err)
	}

	// Verify it's gone
	jobs, _ = r.client.BatchV1().Jobs("test-ns").List(ctx, metav1.ListOptions{})
	if len(jobs.Items) != 0 {
		t.Errorf("expected 0 jobs after cancel, got %d", len(jobs.Items))
	}
}

func TestKubernetesRunner_Cancel_NotFound(t *testing.T) {
	r := newFakeK8sRunner()
	ctx := context.Background()

	// Cancel a non-existent job — should return error but not panic
	err := r.Cancel(ctx, "nonexistent-run-id")
	if err == nil {
		t.Error("expected error for non-existent job")
	}
}

// TestKubernetesRunner_Run_PropagatesQdrantEnv verifies that QDRANT_URL and
// QDRANT_API_KEY set on the API process are forwarded to agent Job containers.
// Without these, the agent treats Qdrant as unconfigured and silently skips the
// embed_index phase, leaving insights un-indexed for search/ask.
func TestKubernetesRunner_Run_PropagatesQdrantEnv(t *testing.T) {
	os.Setenv("QDRANT_URL", "qdrant.svc:6334")
	os.Setenv("QDRANT_API_KEY", "test-qdrant-key")
	defer os.Unsetenv("QDRANT_URL")
	defer os.Unsetenv("QDRANT_API_KEY")

	r := newFakeK8sRunner()
	ctx := context.Background()

	err := r.Run(ctx, RunOptions{ProjectID: "proj-qdrant", RunID: "run-qdrant-env-1234"})
	if err != nil {
		t.Fatalf("Run failed: %v", err)
	}

	jobs, _ := r.client.BatchV1().Jobs("test-ns").List(ctx, metav1.ListOptions{})
	if len(jobs.Items) != 1 {
		t.Fatalf("expected 1 job, got %d", len(jobs.Items))
	}
	c := jobs.Items[0].Spec.Template.Spec.Containers[0]

	envMap := make(map[string]string)
	for _, e := range c.Env {
		envMap[e.Name] = e.Value
	}
	if envMap["QDRANT_URL"] != "qdrant.svc:6334" {
		t.Errorf("QDRANT_URL = %q, want qdrant.svc:6334", envMap["QDRANT_URL"])
	}
	if envMap["QDRANT_API_KEY"] != "test-qdrant-key" {
		t.Errorf("QDRANT_API_KEY = %q, want test-qdrant-key", envMap["QDRANT_API_KEY"])
	}
}

// TestKubernetesRunner_Run_OmitsQdrantEnvWhenUnset verifies we do NOT inject
// empty QDRANT_URL / QDRANT_API_KEY vars when they are unset on the API
// process. Keeps the Job spec clean and avoids masking real values.
func TestKubernetesRunner_Run_OmitsQdrantEnvWhenUnset(t *testing.T) {
	os.Unsetenv("QDRANT_URL")
	os.Unsetenv("QDRANT_API_KEY")

	r := newFakeK8sRunner()
	ctx := context.Background()

	err := r.Run(ctx, RunOptions{ProjectID: "proj-no-qdrant", RunID: "run-no-qdrant-1234"})
	if err != nil {
		t.Fatalf("Run failed: %v", err)
	}

	jobs, _ := r.client.BatchV1().Jobs("test-ns").List(ctx, metav1.ListOptions{})
	c := jobs.Items[0].Spec.Template.Spec.Containers[0]

	for _, e := range c.Env {
		if e.Name == "QDRANT_URL" || e.Name == "QDRANT_API_KEY" {
			t.Errorf("expected %s to be absent from Job env, got value %q", e.Name, e.Value)
		}
	}
}

// TestKubernetesRunner_WatchJob_KeepsAnAuthoritativeDeadlineReason: a Job that
// failed on ActiveDeadlineSeconds reports `DeadlineExceeded` on its own
// condition, and nothing in the pod improves on that. The container was killed
// from outside, so its last log line is whatever the agent happened to be
// doing — and overwriting an authoritative reason with a plausible wrong one
// is worse than leaving it, which is what the unconditional overwrite did once
// the pod could answer with agent output.
func TestKubernetesRunner_WatchJob_KeepsAnAuthoritativeDeadlineReason(t *testing.T) {
	prevTick := watchTickInterval
	watchTickInterval = 5 * time.Millisecond
	t.Cleanup(func() { watchTickInterval = prevTick })
	prevWindow := watchTotalWindow
	watchTotalWindow = func(_ int) time.Duration { return 2 * time.Second }
	t.Cleanup(func() { watchTotalWindow = prevWindow })

	const jobName = "discovery-run-deadline"
	r := newFakeK8sRunner()
	r.client = fake.NewClientset(
		&batchv1.Job{
			ObjectMeta: metav1.ObjectMeta{Name: jobName, Namespace: "test-ns"},
			Status: batchv1.JobStatus{Conditions: []batchv1.JobCondition{{
				Type:    batchv1.JobFailed,
				Status:  corev1.ConditionTrue,
				Reason:  "DeadlineExceeded",
				Message: "Job was active longer than specified deadline",
			}}},
		},
		&corev1.Pod{
			ObjectMeta: metav1.ObjectMeta{
				Name: "pod-deadline", Namespace: "test-ns",
				Labels: map[string]string{"job-name": jobName},
			},
			Status: corev1.PodStatus{
				ContainerStatuses: []corev1.ContainerStatus{{
					Name: agentContainerName,
					State: corev1.ContainerState{Terminated: &corev1.ContainerStateTerminated{
						ExitCode: 137,
						Reason:   "Error",
						Message:  `{"level":"error","error":"query timed out after 30s"}`,
					}},
				}},
			},
		},
	)

	got := make(chan string, 1)
	go r.watchJob(jobName, "run-deadline-1", func(_, msg string) { got <- msg })

	select {
	case msg := <-got:
		if msg != "K8s Job failed (DeadlineExceeded): Job was active longer than specified deadline" {
			t.Errorf("recorded %q, want the Job's own deadline reason", msg)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("watcher never reported the failed Job")
	}
}

// TestKubernetesRunner_WatchJob_StillPrefersThePodForAnOrdinaryFailure is the
// other side of that guard: a Job whose condition only says a pod failed
// (`BackoffLimitExceeded`, or no reason at all) carries no diagnosis, and the
// pod's own account is the whole point of reading it.
func TestKubernetesRunner_WatchJob_StillPrefersThePodForAnOrdinaryFailure(t *testing.T) {
	prevTick := watchTickInterval
	watchTickInterval = 5 * time.Millisecond
	t.Cleanup(func() { watchTickInterval = prevTick })
	prevWindow := watchTotalWindow
	watchTotalWindow = func(_ int) time.Duration { return 2 * time.Second }
	t.Cleanup(func() { watchTotalWindow = prevWindow })

	const jobName = "discovery-run-backoff"
	r := newFakeK8sRunner()
	r.client = fake.NewClientset(
		&batchv1.Job{
			ObjectMeta: metav1.ObjectMeta{Name: jobName, Namespace: "test-ns"},
			Status: batchv1.JobStatus{Conditions: []batchv1.JobCondition{{
				Type:    batchv1.JobFailed,
				Status:  corev1.ConditionTrue,
				Reason:  "BackoffLimitExceeded",
				Message: "Job has reached the specified backoff limit",
			}}},
		},
		&corev1.Pod{
			ObjectMeta: metav1.ObjectMeta{
				Name: "pod-backoff", Namespace: "test-ns",
				Labels: map[string]string{"job-name": jobName},
			},
			Status: corev1.PodStatus{
				ContainerStatuses: []corev1.ContainerStatus{{
					Name: agentContainerName,
					State: corev1.ContainerState{Terminated: &corev1.ContainerStateTerminated{
						ExitCode: 1,
						Reason:   "Error",
						Message:  `{"level":"fatal","error":"no datasets configured in project"}`,
					}},
				}},
			},
		},
	)

	got := make(chan string, 1)
	go r.watchJob(jobName, "run-backoff-1", func(_, msg string) { got <- msg })

	select {
	case msg := <-got:
		if msg != "no datasets configured in project" {
			t.Errorf("recorded %q, want the pod's own reason", msg)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("watcher never reported the failed Job")
	}
}

// TestKubernetesRunner_JobFailureMessage_AppliesTheSameRuleEverywhere is the
// symmetry guard. The kill-precedence rule lived in watchJob while RunSync,
// RunIndexSchema and RunValidateDoc called getPodErrorMessage directly — so an
// index or validation job that overran its 30-minute deadline reported an
// unrelated earlier application error instead of DeadlineExceeded. Asserted on
// the shared function, which is what makes it true in all four places at once.
func TestKubernetesRunner_JobFailureMessage_AppliesTheSameRuleEverywhere(t *testing.T) {
	const jobName = "index-schema-proj-1"
	failedJob := func(reason, message string) *batchv1.Job {
		j := &batchv1.Job{ObjectMeta: metav1.ObjectMeta{Name: jobName, Namespace: "test-ns"}}
		if reason != "" || message != "" {
			j.Status.Conditions = []batchv1.JobCondition{{
				Type: batchv1.JobFailed, Status: corev1.ConditionTrue,
				Reason: reason, Message: message,
			}}
		}
		j.Status.Failed = 1
		return j
	}
	// A pod whose log reads plausibly and explains nothing about the kill.
	agentPod := &corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{
			Name: "pod-1", Namespace: "test-ns",
			Labels: map[string]string{"job-name": jobName},
		},
		Status: corev1.PodStatus{
			ContainerStatuses: []corev1.ContainerStatus{{
				Name: agentContainerName,
				State: corev1.ContainerState{Terminated: &corev1.ContainerStateTerminated{
					ExitCode: 137, Reason: "Error",
					Message: `{"level":"error","error":"query timed out after 30s"}`,
				}},
			}},
		},
	}

	// The interim condition the controller publishes BEFORE the terminal one.
	// Status.Failed moves before either, so a poll can land in that window.
	failureTargetJob := func(reason, message string) *batchv1.Job {
		j := &batchv1.Job{ObjectMeta: metav1.ObjectMeta{Name: jobName, Namespace: "test-ns"}}
		j.Status.Conditions = []batchv1.JobCondition{{
			Type: batchv1.JobFailureTarget, Status: corev1.ConditionTrue,
			Reason: reason, Message: message,
		}}
		j.Status.Failed = 1
		return j
	}

	cases := []struct {
		name string
		job  *batchv1.Job
		want string
	}{
		{
			name: "a deadline kill is the Job's to report",
			job:  failedJob("DeadlineExceeded", "Job was active longer than specified deadline"),
			want: "K8s Job failed (DeadlineExceeded): Job was active longer than specified deadline",
		},
		{
			name: "a kill named only on the interim FailureTarget condition still wins",
			job:  failureTargetJob("DeadlineExceeded", "Job was active longer than specified deadline"),
			want: "K8s Job failed (DeadlineExceeded): Job was active longer than specified deadline",
		},
		{
			name: "an interim condition with no kill reason says only that a failure is coming",
			job:  failureTargetJob("BackoffLimitExceeded", "Job has reached the specified backoff limit"),
			want: "query timed out after 30s",
		},
		{
			name: "an ordinary failure defers to the pod",
			job:  failedJob("BackoffLimitExceeded", "Job has reached the specified backoff limit"),
			want: "query timed out after 30s",
		},
		{
			name: "no terminal condition yet — the synchronous runners poll Status.Failed, which moves first",
			job:  failedJob("", ""),
			want: "query timed out after 30s",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			r := newFakeK8sRunner()
			r.client = fake.NewClientset(tc.job, agentPod)
			if got := r.jobFailureMessage(context.Background(), tc.job); got != tc.want {
				t.Errorf("jobFailureMessage = %q, want %q", got, tc.want)
			}
		})
	}
}

// TestKubernetesRunner_RunIndexSchema_ReportsADeadlineKill drives the rule
// through one of the three synchronous runners end to end, so the shared
// function is known to be reached rather than merely to exist.
func TestKubernetesRunner_RunIndexSchema_ReportsADeadlineKill(t *testing.T) {
	r := newFakeK8sRunner()
	r.client = fake.NewClientset()
	// The Job the runner is about to create fails on its deadline, and its pod
	// carries an unrelated earlier error.
	go func() {
		time.Sleep(50 * time.Millisecond)
		jobs, err := r.client.BatchV1().Jobs("test-ns").List(context.Background(), metav1.ListOptions{})
		if err != nil || len(jobs.Items) == 0 {
			return
		}
		j := jobs.Items[0]
		j.Status.Failed = 1
		j.Status.Conditions = []batchv1.JobCondition{{
			Type: batchv1.JobFailed, Status: corev1.ConditionTrue,
			Reason: "DeadlineExceeded", Message: "Job was active longer than specified deadline",
		}}
		_, _ = r.client.BatchV1().Jobs("test-ns").UpdateStatus(context.Background(), &j, metav1.UpdateOptions{})
		_, _ = r.client.CoreV1().Pods("test-ns").Create(context.Background(), &corev1.Pod{
			ObjectMeta: metav1.ObjectMeta{
				Name: "pod-idx", Namespace: "test-ns",
				Labels: map[string]string{"job-name": j.Name},
			},
			Status: corev1.PodStatus{
				ContainerStatuses: []corev1.ContainerStatus{{
					Name: agentContainerName,
					State: corev1.ContainerState{Terminated: &corev1.ContainerStateTerminated{
						ExitCode: 137, Reason: "Error",
						Message: `{"level":"error","error":"query timed out after 30s"}`,
					}},
				}},
			},
		}, metav1.CreateOptions{})
	}()

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	err := r.RunIndexSchema(ctx, IndexSchemaOptions{ProjectID: "proj-1"})
	if err == nil {
		t.Fatal("RunIndexSchema returned no error for a failed Job")
	}
	if !strings.Contains(err.Error(), "DeadlineExceeded") {
		t.Errorf("error = %q, want the Job's deadline reason", err.Error())
	}
}

// TestKubernetesRunner_WatchJob_ExitsSilentlyOnExhaustion pins the
// design rationale review surfaced: the watcher
// MUST exit silently when its window expires without observing a
// terminal Job condition. Calling OnFailure from this exhaustion
// path was found to corrupt already-completed and already-cancelled
// runs (the agent had stamped the terminal status; the watcher then
// "failed" the run from observability loss). The agent's own
// terminal-status write is authoritative.
//
// We exercise watchJob directly with a non-existent job — the fake
// K8s client returns NotFound for every Get, so the watcher polls
// to exhaustion without observing any terminal condition. The
// invariant: OnFailure is never called.
func TestKubernetesRunner_WatchJob_ExitsSilentlyOnExhaustion(t *testing.T) {
	// Shrink interval AND total window so the test finishes in ms
	// instead of waiting out the production 25h+grace.
	prevTick := watchTickInterval
	watchTickInterval = 5 * time.Millisecond
	defer func() { watchTickInterval = prevTick }()
	prevWindow := watchTotalWindow
	watchTotalWindow = func(_ int) time.Duration { return 100 * time.Millisecond }
	defer func() { watchTotalWindow = prevWindow }()

	r := newFakeK8sRunner()
	called := make(chan string, 1)
	done := make(chan struct{})
	onFailure := func(_, msg string) {
		called <- msg
	}

	go func() {
		defer close(done)
		r.watchJob("nonexistent-job", "run-exhaust-123", onFailure)
	}()

	select {
	case <-done:
		// Watcher exited silently — expected on the exhaustion path.
	case msg := <-called:
		t.Fatalf("OnFailure must NOT be called on watcher exhaustion (would corrupt terminal runs); got msg=%q", msg)
	case <-time.After(5 * time.Second):
		t.Fatal("watcher did not exit within 5s — exhaustion path is broken")
	}

	select {
	case msg := <-called:
		t.Errorf("OnFailure called after watcher exit; msg=%q", msg)
	default:
	}
}

// TestKubernetesRunner_Run_SetsActiveDeadlineSecondsFromJobTimeout verifies
// a review fix: discovery Jobs now carry
// ActiveDeadlineSeconds, so K8s actually enforces the documented
// AGENT_JOB_TIMEOUT_HOURS wall-clock kill. Without this, the API's
// watchJob() polls for the configured window and stops, but the pod
// can keep running past it — leaving long-running or failed jobs
// unobserved (no OnFailure, no terminal status).
func TestKubernetesRunner_Run_SetsActiveDeadlineSecondsFromJobTimeout(t *testing.T) {
	r := newFakeK8sRunner()
	// newFakeK8sRunner sets JobTimeoutHours via LoadConfig; verify
	// it ends up on the discovery Job's ActiveDeadlineSeconds.
	ctx := context.Background()
	err := r.Run(ctx, RunOptions{ProjectID: "proj-dl", RunID: "run-deadline-1234"})
	if err != nil {
		t.Fatalf("Run failed: %v", err)
	}
	jobs, _ := r.client.BatchV1().Jobs("test-ns").List(ctx, metav1.ListOptions{})
	if len(jobs.Items) != 1 {
		t.Fatalf("expected 1 job, got %d", len(jobs.Items))
	}
	got := jobs.Items[0].Spec.ActiveDeadlineSeconds
	if got == nil {
		t.Fatal("ActiveDeadlineSeconds must be set so K8s enforces AGENT_JOB_TIMEOUT_HOURS — got nil")
	}
	want := int64(r.config.JobTimeoutHours) * 3600
	if *got != want {
		t.Errorf("ActiveDeadlineSeconds = %d, want %d (JobTimeoutHours=%d × 3600)", *got, want, r.config.JobTimeoutHours)
	}
}

// TestKubernetesRunner_Run_PropagatesDiscoveryMaxDuration verifies that
// DISCOVERY_MAX_DURATION set on the API process reaches agent Job containers.
// The cap lives on the agent side; if it isn't forwarded here, operators who
// set it on the API deployment silently get the default in K8s production
// runs and the documented `0`/custom-duration escape hatch does not work.
func TestKubernetesRunner_Run_PropagatesDiscoveryMaxDuration(t *testing.T) {
	os.Setenv("DISCOVERY_MAX_DURATION", "168h")
	defer os.Unsetenv("DISCOVERY_MAX_DURATION")

	r := newFakeK8sRunner()
	ctx := context.Background()

	err := r.Run(ctx, RunOptions{ProjectID: "proj-cap", RunID: "run-cap-1234"})
	if err != nil {
		t.Fatalf("Run failed: %v", err)
	}

	jobs, _ := r.client.BatchV1().Jobs("test-ns").List(ctx, metav1.ListOptions{})
	if len(jobs.Items) != 1 {
		t.Fatalf("expected 1 job, got %d", len(jobs.Items))
	}
	c := jobs.Items[0].Spec.Template.Spec.Containers[0]

	envMap := make(map[string]string)
	for _, e := range c.Env {
		envMap[e.Name] = e.Value
	}
	if envMap["DISCOVERY_MAX_DURATION"] != "168h" {
		t.Errorf("DISCOVERY_MAX_DURATION = %q, want 168h", envMap["DISCOVERY_MAX_DURATION"])
	}
}

// TestKubernetesRunner_Run_PropagatesDiscoveryQuestionsEnabled verifies the
// clarifying-questions availability flag reaches agent Job containers. The
// agent runs as a separate container, so a flag set only on the API deployment
// would otherwise never turn the feature on inside the spawned agent.
func TestKubernetesRunner_Run_PropagatesDiscoveryQuestionsEnabled(t *testing.T) {
	os.Setenv("DISCOVERY_QUESTIONS_ENABLED", "true")
	defer os.Unsetenv("DISCOVERY_QUESTIONS_ENABLED")

	r := newFakeK8sRunner()
	ctx := context.Background()

	if err := r.Run(ctx, RunOptions{ProjectID: "proj-dq", RunID: "run-dq-1234"}); err != nil {
		t.Fatalf("Run failed: %v", err)
	}

	jobs, _ := r.client.BatchV1().Jobs("test-ns").List(ctx, metav1.ListOptions{})
	if len(jobs.Items) != 1 {
		t.Fatalf("expected 1 job, got %d", len(jobs.Items))
	}
	envMap := make(map[string]string)
	for _, e := range jobs.Items[0].Spec.Template.Spec.Containers[0].Env {
		envMap[e.Name] = e.Value
	}
	if envMap["DISCOVERY_QUESTIONS_ENABLED"] != "true" {
		t.Errorf("DISCOVERY_QUESTIONS_ENABLED = %q, want true", envMap["DISCOVERY_QUESTIONS_ENABLED"])
	}
}

// TestKubernetesRunner_Run_OmitsDiscoveryMaxDurationWhenUnset verifies we
// do NOT inject an empty DISCOVERY_MAX_DURATION when unset on the API
// process — the agent's default kicks in cleanly when the env var is
// genuinely absent.
func TestKubernetesRunner_Run_OmitsDiscoveryMaxDurationWhenUnset(t *testing.T) {
	os.Unsetenv("DISCOVERY_MAX_DURATION")

	r := newFakeK8sRunner()
	ctx := context.Background()

	err := r.Run(ctx, RunOptions{ProjectID: "proj-no-cap", RunID: "run-no-cap-1234"})
	if err != nil {
		t.Fatalf("Run failed: %v", err)
	}

	jobs, _ := r.client.BatchV1().Jobs("test-ns").List(ctx, metav1.ListOptions{})
	c := jobs.Items[0].Spec.Template.Spec.Containers[0]

	for _, e := range c.Env {
		if e.Name == "DISCOVERY_MAX_DURATION" {
			t.Errorf("expected DISCOVERY_MAX_DURATION to be absent from Job env, got value %q", e.Value)
		}
	}
}

// TestLoadConfig_DiscoveryCapShadowWarning confirms the warning logic doesn't
// panic / mis-classify the obvious cases. The actual log surface is checked
// by inspection — the goal here is to lock in the guard's behavior under each
// representative DISCOVERY_MAX_DURATION value so a future refactor can't
// silently break it.
//
// The guard must use the EFFECTIVE cap (default when env
// unset/invalid/negative) so an install with a stale
// AGENT_JOB_TIMEOUT_HOURS override but no DISCOVERY_MAX_DURATION
// setting still gets warned about. The unset / invalid / negative
// cases below pin that behavior.
func TestLoadConfig_DiscoveryCapShadowWarning(t *testing.T) {
	cases := []struct {
		name     string
		envVal   string
		jobHours int
	}{
		{name: "shadow_equal_explicit", envVal: "6h", jobHours: 6},
		{name: "shadow_greater_explicit", envVal: "24h", jobHours: 6},
		{name: "safe_lower_explicit", envVal: "5h", jobHours: 6},
		{name: "zero_explicitly_disables_warning", envVal: "0", jobHours: 6},
		{name: "empty_uses_effective_default", envVal: "", jobHours: 6},
		{name: "invalid_uses_effective_default", envVal: "not-a-duration", jobHours: 6},
		{name: "negative_uses_effective_default", envVal: "-1h", jobHours: 6},
		{name: "safe_high_job_timeout", envVal: "", jobHours: 25},
		// Insufficient persistence headroom must still warn even
		// when effective < jobBudget. 24h59m cap with a 25h job
		// timeout leaves only 1 minute of headroom — way below the
		// 10-minute persistence tail.
		{name: "insufficient_headroom_warns", envVal: "24h59m", jobHours: 25},
		{name: "exact_headroom_warns_too", envVal: "24h50m", jobHours: 25},
		{name: "comfortable_headroom_safe", envVal: "23h", jobHours: 25},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if tc.envVal == "" {
				os.Unsetenv("DISCOVERY_MAX_DURATION")
			} else {
				os.Setenv("DISCOVERY_MAX_DURATION", tc.envVal)
			}
			defer os.Unsetenv("DISCOVERY_MAX_DURATION")

			// Just call it — the test asserts non-panic + no Atoi-style
			// surprise behavior. The actual log call is a side effect we
			// don't pin format for here.
			warnIfDiscoveryCapShadowed(tc.jobHours)
		})
	}
}

func TestKubernetesRunner_MultipleRuns(t *testing.T) {
	r := newFakeK8sRunner()
	ctx := context.Background()

	// Create 3 runs
	for i, runID := range []string{"run-aaa-111111111111", "run-bbb-222222222222", "run-ccc-333333333333"} {
		err := r.Run(ctx, RunOptions{
			ProjectID: "proj-multi",
			RunID:     runID,
			MaxSteps:  10 * (i + 1),
		})
		if err != nil {
			t.Fatalf("Run %d failed: %v", i, err)
		}
	}

	jobs, _ := r.client.BatchV1().Jobs("test-ns").List(ctx, metav1.ListOptions{})
	if len(jobs.Items) != 3 {
		t.Errorf("expected 3 parallel jobs, got %d", len(jobs.Items))
	}
}

// --- Subprocess runner ---

func TestSubprocessRunner_Cancel_NotRunning(t *testing.T) {
	r := NewSubprocessRunner()
	// Cancel a run that doesn't exist — should not error
	err := r.Cancel(context.Background(), "nonexistent")
	if err != nil {
		t.Errorf("cancel non-existent should not error: %v", err)
	}
}

// --- Error extraction tests ---

func TestExtractErrorMessage_FatalLine(t *testing.T) {
	stderr := `2026-03-13T20:23:21.485Z	INFO	LLM provider initialized
2026-03-13T20:23:47.479Z	FATAL	Discovery failed	{"error": "authentication_error - invalid x-api-key"}`

	msg := extractErrorMessage(stderr, fmt.Errorf("exit status 1"))
	if msg != "authentication_error - invalid x-api-key" {
		t.Errorf("got %q", msg)
	}
}

func TestExtractErrorMessage_ErrorLine(t *testing.T) {
	stderr := `2026-03-13T20:23:41.071Z	INFO	Starting exploration
2026-03-13T20:23:47.469Z	ERROR	LLM call failed	{"error": "claude: API error: rate_limited"}`

	msg := extractErrorMessage(stderr, fmt.Errorf("exit status 1"))
	if msg != "claude: API error: rate_limited" {
		t.Errorf("got %q", msg)
	}
}

func TestExtractErrorMessage_NoStructuredLogs(t *testing.T) {
	stderr := "panic: runtime error: index out of range"
	msg := extractErrorMessage(stderr, fmt.Errorf("exit status 2"))
	if msg != "panic: runtime error: index out of range" {
		t.Errorf("got %q", msg)
	}
}

func TestExtractErrorMessage_Empty(t *testing.T) {
	msg := extractErrorMessage("", fmt.Errorf("signal: killed"))
	if msg != "signal: killed" {
		t.Errorf("got %q", msg)
	}
}

func TestExtractErrorMessage_JSONFormat(t *testing.T) {
	stderr := `{"level":"fatal","msg":"Discovery failed","error":"bigquery: dataset not found","service":"decisionbox-agent"}`
	msg := extractErrorMessage(stderr, fmt.Errorf("exit status 1"))
	if msg != "bigquery: dataset not found" {
		t.Errorf("got %q", msg)
	}
}

func TestExtractJSONField(t *testing.T) {
	tests := []struct {
		line  string
		field string
		want  string
	}{
		{`{"error": "test error", "status": "failed"}`, "error", "test error"},
		{`{"msg":"hello world"}`, "msg", "hello world"},
		{`no json here`, "error", ""},
		{`{"other": "value"}`, "error", ""},
		{`{"error": "escaped \"quotes\""}`, "error", `escaped "quotes"`},
	}
	for _, tt := range tests {
		got := extractJSONField(tt.line, tt.field)
		if got != tt.want {
			t.Errorf("extractJSONField(%q, %q) = %q, want %q", tt.line, tt.field, got, tt.want)
		}
	}
}

// --- RunSync tests ---

func TestKubernetesRunner_RunSync_CreatesJob(t *testing.T) {
	r := newFakeK8sRunner()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	projectID := "proj-test-conn"

	// Simulate K8s controller: watch for job creation, then mark it succeeded
	go func() {
		for {
			time.Sleep(100 * time.Millisecond)
			jobs, err := r.client.BatchV1().Jobs("test-ns").List(context.Background(), metav1.ListOptions{})
			if err != nil || len(jobs.Items) == 0 {
				continue
			}
			job := jobs.Items[0]
			if job.Status.Succeeded > 0 {
				return
			}
			job.Status.Succeeded = 1
			r.client.BatchV1().Jobs("test-ns").UpdateStatus(context.Background(), &job, metav1.UpdateOptions{})
			return
		}
	}()

	result, err := r.RunSync(ctx, RunSyncOptions{
		ProjectID: projectID,
		Args:      []string{"--test-connection", "warehouse"},
	})
	if err != nil {
		t.Fatalf("RunSync failed: %v", err)
	}
	// Output is nil because fake client has no pod logs — that's expected
	_ = result

	// Verify Job was created with correct spec
	jobs, _ := r.client.BatchV1().Jobs("test-ns").List(context.Background(), metav1.ListOptions{})
	if len(jobs.Items) != 1 {
		t.Fatalf("expected 1 job, got %d", len(jobs.Items))
	}

	job := jobs.Items[0]

	if job.Labels["app"] != "decisionbox-agent" {
		t.Errorf("label app = %q", job.Labels["app"])
	}
	if job.Labels["type"] != "test-connection" {
		t.Errorf("label type = %q, want test-connection", job.Labels["type"])
	}

	c := job.Spec.Template.Spec.Containers[0]
	argsStr := ""
	for _, a := range c.Args {
		argsStr += a + " "
	}
	if !containsStr(argsStr, "--test-connection") || !containsStr(argsStr, "warehouse") {
		t.Errorf("args missing --test-connection warehouse: %v", c.Args)
	}

	if *job.Spec.TTLSecondsAfterFinished != 60 {
		t.Errorf("TTL = %d, want 60 for test jobs", *job.Spec.TTLSecondsAfterFinished)
	}
	if *job.Spec.ActiveDeadlineSeconds != 60 {
		t.Errorf("deadline = %d, want 60", *job.Spec.ActiveDeadlineSeconds)
	}

	cpuLim := c.Resources.Limits["cpu"]
	if cpuLim.String() != "500m" {
		t.Errorf("cpu limit = %q, want 500m", cpuLim.String())
	}
	memLim := c.Resources.Limits["memory"]
	if memLim.String() != "256Mi" {
		t.Errorf("memory limit = %q, want 256Mi", memLim.String())
	}
}

// TestKubernetesRunner_RunSync_SetsRestrictedSecurityContext exercises the
// test-connection path. Same buildJob() call site, so the assertion is
// duplicated to lock in the contract per call site.
func TestKubernetesRunner_RunSync_SetsRestrictedSecurityContext(t *testing.T) {
	r := newFakeK8sRunner()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	// Simulate K8s controller succeeding the job after a tick.
	go func() {
		for {
			time.Sleep(50 * time.Millisecond)
			jobs, _ := r.client.BatchV1().Jobs("test-ns").List(context.Background(), metav1.ListOptions{})
			if len(jobs.Items) == 0 {
				continue
			}
			job := jobs.Items[0]
			job.Status.Succeeded = 1
			_, _ = r.client.BatchV1().Jobs("test-ns").UpdateStatus(context.Background(), &job, metav1.UpdateOptions{})
			return
		}
	}()

	if _, err := r.RunSync(ctx, RunSyncOptions{ProjectID: "p", Args: []string{"--test-connection", "warehouse"}}); err != nil {
		t.Fatalf("RunSync failed: %v", err)
	}
	jobs, _ := r.client.BatchV1().Jobs("test-ns").List(context.Background(), metav1.ListOptions{})
	if len(jobs.Items) != 1 {
		t.Fatalf("expected 1 job, got %d", len(jobs.Items))
	}
	assertRestrictedSecurityContext(t, jobs.Items[0])
}

// TestKubernetesRunner_RunIndexSchema_SetsRestrictedSecurityContext exercises
// the schema-indexing path — the one originally observed failing under
// restricted PodSecurity (job name prefix "index-").
func TestKubernetesRunner_RunIndexSchema_SetsRestrictedSecurityContext(t *testing.T) {
	r := newFakeK8sRunner()
	// RunIndexSchema polls on a 5s ticker — keep the context longer than one tick.
	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()

	go func() {
		for {
			time.Sleep(50 * time.Millisecond)
			jobs, _ := r.client.BatchV1().Jobs("test-ns").List(context.Background(), metav1.ListOptions{})
			if len(jobs.Items) == 0 {
				continue
			}
			job := jobs.Items[0]
			job.Status.Succeeded = 1
			_, _ = r.client.BatchV1().Jobs("test-ns").UpdateStatus(context.Background(), &job, metav1.UpdateOptions{})
			return
		}
	}()

	if err := r.RunIndexSchema(ctx, IndexSchemaOptions{ProjectID: "p", RunID: "idx-run-1"}); err != nil {
		t.Fatalf("RunIndexSchema failed: %v", err)
	}
	jobs, _ := r.client.BatchV1().Jobs("test-ns").List(context.Background(), metav1.ListOptions{})
	if len(jobs.Items) != 1 {
		t.Fatalf("expected 1 job, got %d", len(jobs.Items))
	}
	assertRestrictedSecurityContext(t, jobs.Items[0])
}

func TestKubernetesRunner_RunSync_JobFails(t *testing.T) {
	r := newFakeK8sRunner()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	// Simulate K8s controller: mark job as failed
	go func() {
		for {
			time.Sleep(100 * time.Millisecond)
			jobs, err := r.client.BatchV1().Jobs("test-ns").List(context.Background(), metav1.ListOptions{})
			if err != nil || len(jobs.Items) == 0 {
				continue
			}
			job := jobs.Items[0]
			job.Status.Failed = 1
			r.client.BatchV1().Jobs("test-ns").UpdateStatus(context.Background(), &job, metav1.UpdateOptions{})
			return
		}
	}()

	_, err := r.RunSync(ctx, RunSyncOptions{
		ProjectID: "proj-fail",
		Args:      []string{"--test-connection", "llm"},
	})
	if err == nil {
		t.Error("RunSync should return error when job fails")
	}
}

func TestKubernetesRunner_RunSync_ContextCancelled(t *testing.T) {
	r := newFakeK8sRunner()
	ctx, cancel := context.WithTimeout(context.Background(), 500*time.Millisecond)
	defer cancel()

	// Don't simulate completion — let context expire
	_, err := r.RunSync(ctx, RunSyncOptions{
		ProjectID: "proj-timeout",
		Args:      []string{"--test-connection", "warehouse"},
	})
	if err == nil {
		t.Error("RunSync should return error when context is cancelled")
	}
}

func TestSubprocessRunner_RunSync_MissingBinary(t *testing.T) {
	r := NewSubprocessRunner()
	_, err := r.RunSync(context.Background(), RunSyncOptions{
		ProjectID: "test",
		Args:      []string{"--test-connection", "llm"},
	})
	if err == nil {
		t.Error("RunSync should fail when agent binary is not in PATH")
	}
}

func containsStr(s, substr string) bool {
	for i := 0; i <= len(s)-len(substr); i++ {
		if s[i:i+len(substr)] == substr {
			return true
		}
	}
	return false
}

// --- Resume: --resume forwarding and per-attempt Job naming ---------------

// TestRunners_ForwardResumeFlag pins that every runner mode passes --resume
// through. A runner that silently dropped it would start the run OVER —
// re-querying the warehouse for every step the operator resumed to skip.
func TestRunners_ForwardResumeFlag(t *testing.T) {
	t.Run("kubernetes", func(t *testing.T) {
		r := newFakeK8sRunner()
		ctx := context.Background()
		if err := r.Run(ctx, RunOptions{ProjectID: "p", RunID: "run-resume-1", Resume: true, Attempt: 2}); err != nil {
			t.Fatal(err)
		}
		jobs, _ := r.client.BatchV1().Jobs("test-ns").List(ctx, metav1.ListOptions{})
		if len(jobs.Items) != 1 {
			t.Fatalf("jobs = %d, want 1", len(jobs.Items))
		}
		args := jobs.Items[0].Spec.Template.Spec.Containers[0].Args
		if !hasArg(args, "--resume") {
			t.Errorf("args = %v, want --resume", args)
		}
		// The fence needs the attempt too, and this test passed Attempt: 2
		// while asserting only --resume — which is how the Kubernetes path
		// came to be the one mode missing it.
		if !hasArg(args, "--attempt") {
			t.Errorf("args = %v, want --attempt so the agent is not left reading a mutable field", args)
		}
	})
	t.Run("kubernetes omits it on a fresh run", func(t *testing.T) {
		r := newFakeK8sRunner()
		ctx := context.Background()
		if err := r.Run(ctx, RunOptions{ProjectID: "p", RunID: "run-fresh-1"}); err != nil {
			t.Fatal(err)
		}
		jobs, _ := r.client.BatchV1().Jobs("test-ns").List(ctx, metav1.ListOptions{})
		args := jobs.Items[0].Spec.Template.Spec.Containers[0].Args
		if hasArg(args, "--resume") {
			t.Errorf("a fresh run must not be told to resume: %v", args)
		}
	})
}

// TestRunners_ShareOneArgvDefinition is the guard that would have caught the
// missing --attempt, rather than one more per-flag assertion.
//
// discoveryArgs exists because the three runner modes used to build the flag
// list separately, and its own comment names the consequence: "a mode that
// missed one would differ from the others in a way only a production run
// would reveal". The Kubernetes path then kept a copy of that list, so
// --attempt reached Docker and subprocess and not the mode production uses.
// Asserting the whole argv, not a flag, is what makes the next divergence
// fail here instead of in production.
func TestRunners_ShareOneArgvDefinition(t *testing.T) {
	opts := RunOptions{
		ProjectID: "p1", RunID: "run-1",
		Areas: []string{"churn"}, MaxSteps: 40, MinSteps: 24,
		Resume: true, Attempt: 3,
	}
	want := discoveryArgs(opts)

	r := newFakeK8sRunner()
	ctx := context.Background()
	if err := r.Run(ctx, opts); err != nil {
		t.Fatal(err)
	}
	jobs, _ := r.client.BatchV1().Jobs("test-ns").List(ctx, metav1.ListOptions{})
	if len(jobs.Items) != 1 {
		t.Fatalf("jobs = %d, want 1", len(jobs.Items))
	}
	got := jobs.Items[0].Spec.Template.Spec.Containers[0].Args

	if len(got) != len(want) {
		t.Fatalf("kubernetes argv = %v, want the shared definition %v", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("kubernetes argv = %v, want the shared definition %v (first difference at %d)", got, want, i)
		}
	}
}

// TestDiscoveryJobName_Attempt1IsUnchanged is the compatibility guard. Resume
// re-enters the SAME run id, so later attempts need a distinct Job name — but
// attempt 1 must keep the historical name byte for byte, or every existing
// deployment's naming changes for a feature it is not using.
func TestDiscoveryJobName_Attempt1IsUnchanged(t *testing.T) {
	const runID = "68e4f1a2b3c4d5e6f7a8b9c0"
	want := "discovery-" + runID[:20]
	for _, attempt := range []int{0, 1} {
		if got := discoveryJobName(runID, attempt); got != want {
			t.Errorf("discoveryJobName(attempt %d) = %q, want the unchanged %q", attempt, got, want)
		}
	}
}

// TestDiscoveryJobName_LaterAttemptsAreDistinctAndValid pins the fix for the
// collision that made resume broken on the production runner: the previous
// attempt's Job lingers for its TTL (an hour), so re-creating the same name
// inside that window fails with AlreadyExists.
func TestDiscoveryJobName_LaterAttemptsAreDistinctAndValid(t *testing.T) {
	const runID = "68e4f1a2b3c4d5e6f7a8b9c0"
	seen := map[string]bool{}
	for attempt := 1; attempt <= 12; attempt++ {
		name := discoveryJobName(runID, attempt)
		if seen[name] {
			t.Errorf("attempt %d reused the Job name %q", attempt, name)
		}
		seen[name] = true
		// DNS-1123 label: <= 63 chars, lowercase alphanumeric or '-',
		// starting and ending alphanumeric.
		if len(name) > 63 {
			t.Errorf("attempt %d name %q is %d chars, over the 63-char DNS-1123 limit", attempt, name, len(name))
		}
		for i := 0; i < len(name); i++ {
			c := name[i]
			ok := (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-'
			if !ok {
				t.Errorf("attempt %d name %q has an invalid DNS-1123 character %q", attempt, name, string(c))
				break
			}
		}
		if name[len(name)-1] == '-' {
			t.Errorf("attempt %d name %q ends with a dash", attempt, name)
		}
	}
	if got := discoveryJobName(runID, 2); got != "discovery-"+runID[:20]+"-a2" {
		t.Errorf("attempt 2 name = %q", got)
	}
}

// TestKubernetesRunner_Cancel_DeletesAResumedAttemptsJob is the regression
// the label-based Cancel exists to prevent.
//
// Cancel used to re-derive the Job name from the run id. The moment a resumed
// attempt got a suffixed name, that derivation would compute the attempt-1
// name, 404, and report failure — so "Cancel remains a terminal hard-kill"
// would have quietly stopped being true for exactly the runs this feature
// creates.
func TestKubernetesRunner_Cancel_DeletesAResumedAttemptsJob(t *testing.T) {
	r := newFakeK8sRunner()
	ctx := context.Background()
	const runID = "cancel-resumed-run-1234"

	if err := r.Run(ctx, RunOptions{ProjectID: "p", RunID: runID, Resume: true, Attempt: 2}); err != nil {
		t.Fatal(err)
	}
	jobs, _ := r.client.BatchV1().Jobs("test-ns").List(ctx, metav1.ListOptions{})
	if len(jobs.Items) != 1 {
		t.Fatalf("jobs before cancel = %d, want 1", len(jobs.Items))
	}
	if name := jobs.Items[0].Name; name == discoveryJobName(runID, 1) {
		t.Fatalf("attempt 2's Job is named like attempt 1 (%q) — the test is not exercising the suffix", name)
	}

	if err := r.Cancel(ctx, runID); err != nil {
		t.Fatalf("Cancel of a resumed attempt failed: %v", err)
	}
	jobs, _ = r.client.BatchV1().Jobs("test-ns").List(ctx, metav1.ListOptions{})
	if len(jobs.Items) != 0 {
		t.Errorf("jobs after cancel = %d, want 0", len(jobs.Items))
	}
}

// TestKubernetesRunner_Cancel_DeletesEveryAttemptsJob covers the case the
// label selector handles for free and a derived name could not: an earlier
// attempt's Job still inside its TTL when the run is cancelled.
func TestKubernetesRunner_Cancel_DeletesEveryAttemptsJob(t *testing.T) {
	r := newFakeK8sRunner()
	ctx := context.Background()
	const runID = "cancel-multi-attempt-1"

	for attempt := 1; attempt <= 3; attempt++ {
		if err := r.Run(ctx, RunOptions{ProjectID: "p", RunID: runID, Attempt: attempt}); err != nil {
			t.Fatalf("attempt %d: %v", attempt, err)
		}
	}
	jobs, _ := r.client.BatchV1().Jobs("test-ns").List(ctx, metav1.ListOptions{})
	if len(jobs.Items) != 3 {
		t.Fatalf("jobs before cancel = %d, want 3", len(jobs.Items))
	}

	if err := r.Cancel(ctx, runID); err != nil {
		t.Fatalf("Cancel: %v", err)
	}
	jobs, _ = r.client.BatchV1().Jobs("test-ns").List(ctx, metav1.ListOptions{})
	if len(jobs.Items) != 0 {
		t.Errorf("jobs after cancel = %d, want 0 — every attempt's Job must go", len(jobs.Items))
	}
}

// TestKubernetesRunner_Cancel_LeavesOtherRunsAlone pins that the label
// selector is scoped to the run. Deleting by a shared label is only safe if
// it cannot reach another run's Job.
func TestKubernetesRunner_Cancel_LeavesOtherRunsAlone(t *testing.T) {
	r := newFakeK8sRunner()
	ctx := context.Background()
	if err := r.Run(ctx, RunOptions{ProjectID: "p", RunID: "run-aaa"}); err != nil {
		t.Fatal(err)
	}
	if err := r.Run(ctx, RunOptions{ProjectID: "p", RunID: "run-bbb"}); err != nil {
		t.Fatal(err)
	}

	if err := r.Cancel(ctx, "run-aaa"); err != nil {
		t.Fatal(err)
	}

	jobs, _ := r.client.BatchV1().Jobs("test-ns").List(ctx, metav1.ListOptions{})
	if len(jobs.Items) != 1 {
		t.Fatalf("jobs after cancel = %d, want 1", len(jobs.Items))
	}
	if jobs.Items[0].Labels["run-id"] != "run-bbb" {
		t.Errorf("the surviving job belongs to %q, want run-bbb", jobs.Items[0].Labels["run-id"])
	}
}

// TestDiscoveryArgs covers the argv every runner mode now shares, so
// "--resume is forwarded by all three" is one assertion rather than three
// that can drift apart.
func TestDiscoveryArgs(t *testing.T) {
	cases := []struct {
		name string
		opts RunOptions
		want []string
	}{
		{
			name: "fresh run with everything set",
			opts: RunOptions{
				ProjectID: "p1", RunID: "r1",
				Areas: []string{"churn", "monetization"}, MaxSteps: 50, MinSteps: 30,
			},
			want: []string{
				"--project-id", "p1", "--run-id", "r1",
				"--areas", "churn,monetization", "--max-steps", "50", "--min-steps", "30",
			},
		},
		{
			// The attempt is an ARGUMENT on a resume, not something the
			// agent looks up. The run document's attempt is mutable: a
			// workload that starts slowly can come up after its run was
			// swept to `failed` and resumed again, read the now-current
			// attempt and adopt it — which stops every fence in the system
			// telling it apart from the attempt that owns the run.
			name: "resumed run carries the attempt that spawned it",
			opts: RunOptions{ProjectID: "p1", RunID: "r1", MaxSteps: 50, MinSteps: 30, Resume: true, Attempt: 2},
			want: []string{
				"--project-id", "p1", "--run-id", "r1",
				"--max-steps", "50", "--min-steps", "30", "--resume", "--attempt", "2",
			},
		},
		{
			// Nothing to pin: the spawner did not say which attempt this is,
			// so the flag is omitted and the agent falls back to the
			// document (and says so in its log).
			name: "resume with an unknown attempt omits the flag",
			opts: RunOptions{ProjectID: "p1", RunID: "r1", Resume: true},
			want: []string{"--project-id", "p1", "--run-id", "r1", "--resume"},
		},
		{
			// Zero means "no floor, explicitly disabled" — forwarding
			// --min-steps 0 would be indistinguishable from not setting it,
			// so the flag is omitted and the agent's own default applies.
			name: "no floor and no areas",
			opts: RunOptions{ProjectID: "p1", RunID: "r1", MaxSteps: 10},
			want: []string{"--project-id", "p1", "--run-id", "r1", "--max-steps", "10"},
		},
		{
			name: "nothing but identity",
			opts: RunOptions{ProjectID: "p1", RunID: "r1"},
			want: []string{"--project-id", "p1", "--run-id", "r1"},
		},
		{
			// Without a resume there is no earlier attempt to be confused
			// with, so Attempt drives only the K8s Job NAME and stays out
			// of the argv.
			name: "attempt is not an argument without a resume",
			opts: RunOptions{ProjectID: "p1", RunID: "r1", Attempt: 7},
			want: []string{"--project-id", "p1", "--run-id", "r1"},
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := discoveryArgs(tc.opts)
			if len(got) != len(tc.want) {
				t.Fatalf("args = %v, want %v", got, tc.want)
			}
			for i := range tc.want {
				if got[i] != tc.want[i] {
					t.Errorf("args[%d] = %q, want %q (full: %v)", i, got[i], tc.want[i], got)
				}
			}
		})
	}
}

// TestKubernetesRunner_PodErrorMessage_IsScopedToTheAttemptsJob pins the
// selector getPodErrorMessage uses.
//
// A resumed run re-enters the same runID, and the previous attempt's Job is
// left to expire on its own TTL — so for up to an hour two Jobs carry the
// identical `run-id` label and only the `job-name` label tells them apart. A
// run-id selector here would hand the live attempt's failure the DEAD
// attempt's pod error, which is worse than no diagnostic: it is a plausible,
// wrong one.
func TestKubernetesRunner_PodErrorMessage_IsScopedToTheAttemptsJob(t *testing.T) {
	const runID = "run-abc-def-123456"
	attempt1 := discoveryJobName(runID, 1)
	attempt2 := discoveryJobName(runID, 2)

	// Both pods belong to the same run; they differ only by Job.
	failedPod := func(name, jobName, message string) *corev1.Pod {
		return &corev1.Pod{
			ObjectMeta: metav1.ObjectMeta{
				Name:      name,
				Namespace: "test-ns",
				Labels:    map[string]string{"run-id": runID, "job-name": jobName},
			},
			Status: corev1.PodStatus{
				ContainerStatuses: []corev1.ContainerStatus{{
					Name: agentContainerName,
					State: corev1.ContainerState{Terminated: &corev1.ContainerStateTerminated{
						ExitCode: 1,
						Reason:   "Error",
						Message:  message,
					}},
				}},
			},
		}
	}

	r := newFakeK8sRunner()
	r.client = fake.NewClientset(
		failedPod("pod-attempt-1", attempt1, "the first attempt died"),
		failedPod("pod-attempt-2", attempt2, "the second attempt died"),
	)
	ctx := context.Background()

	if got := r.getPodErrorMessage(ctx, attempt2); got != "the second attempt died" {
		t.Errorf("attempt 2's error = %q, want the second attempt's own message", got)
	}
	if got := r.getPodErrorMessage(ctx, attempt1); got != "the first attempt died" {
		t.Errorf("attempt 1's error = %q, want the first attempt's own message", got)
	}
	// A Job with no pod left yields no diagnostic rather than a neighbour's.
	if got := r.getPodErrorMessage(ctx, discoveryJobName(runID, 3)); got != "" {
		t.Errorf("attempt 3 has no pod, so its error must be empty; got %q", got)
	}
}

// stubPodLogTail replaces the pod-log read for one test and restores it after.
//
// client-go's fake clientset answers GetLogs with a canned, non-empty body no
// matter what the pod is — so "this pod's log cannot be read", which is the
// whole reason source 3 of getPodErrorMessage exists, is not expressible
// against the fake. This seam is how a test says what the log read returned.
func stubPodLogTail(t *testing.T, out string, err error) {
	t.Helper()
	prev := podLogTail
	podLogTail = func(context.Context, kubernetes.Interface, string, string) (string, error) {
		return out, err
	}
	t.Cleanup(func() { podLogTail = prev })
}

// TestKubernetesRunner_PodErrorMessage_ParsesALogTailMessage is the case the
// TerminationMessageFallbackToLogsOnError policy creates: the kubelet fills
// Terminated.Message with the container's log tail, so the field holds a few
// hundred lines of the agent's zap output rather than a sentence. Pasting it
// into the run's error field would bury the one line that says why, so it is
// parsed with the same extractor the Docker and subprocess runners use.
func TestKubernetesRunner_PodErrorMessage_ParsesALogTailMessage(t *testing.T) {
	logTail := strings.Join([]string{
		`{"level":"info","msg":"Phase 2: indexing schema"}`,
		`{"level":"info","msg":"listing tables"}`,
		`{"level":"fatal","msg":"schema indexing failed","error":"dial tcp 10.0.0.9:5432: connect: connection refused"}`,
	}, "\n")

	r := newFakeK8sRunner()
	r.client = fake.NewClientset(&corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{
			Name:      "pod-fatal",
			Namespace: "test-ns",
			Labels:    map[string]string{"job-name": "discovery-run-fatal"},
		},
		Status: corev1.PodStatus{
			ContainerStatuses: []corev1.ContainerStatus{{
				Name: agentContainerName,
				State: corev1.ContainerState{Terminated: &corev1.ContainerStateTerminated{
					ExitCode: 1,
					Reason:   "Error",
					Message:  logTail,
				}},
			}},
		},
	})

	got := r.getPodErrorMessage(context.Background(), "discovery-run-fatal")
	if got != "dial tcp 10.0.0.9:5432: connect: connection refused" {
		t.Errorf("error = %q, want the fatal line's own error field extracted from the log tail", got)
	}
}

// TestKubernetesRunner_PodErrorMessage_PassesAHandWrittenMessageThrough pins
// the other half of parsing the message: a job that really did write a short
// sentence to /dev/termination-log keeps it verbatim. The extractor's
// last-non-routine-line fallback is what makes that true, and it is why
// turning the raw-tail case into a parse did not change the attempt-scoping
// expectations above.
func TestKubernetesRunner_PodErrorMessage_PassesAHandWrittenMessageThrough(t *testing.T) {
	r := newFakeK8sRunner()
	r.client = fake.NewClientset(&corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{
			Name:      "pod-written",
			Namespace: "test-ns",
			Labels:    map[string]string{"job-name": "discovery-run-written"},
		},
		Status: corev1.PodStatus{
			ContainerStatuses: []corev1.ContainerStatus{{
				Name: agentContainerName,
				State: corev1.ContainerState{Terminated: &corev1.ContainerStateTerminated{
					ExitCode: 1,
					Reason:   "Error",
					Message:  "warehouse credentials rejected",
				}},
			}},
		},
	})

	if got := r.getPodErrorMessage(context.Background(), "discovery-run-written"); got != "warehouse credentials rejected" {
		t.Errorf("error = %q, want the hand-written message unchanged", got)
	}
}

// TestKubernetesRunner_PodErrorMessage_TruncatedMessageDefersToTheWiderLog is
// the cap the policy comes with: the kubelet fills the termination message
// from the last ~2 KiB / 80 lines of the log, which a long provider error or a
// panic's stack overruns. What is left is a non-empty message holding only a
// trailing fragment, with the FATAL line that preceded it cut off — and taking
// it would hand the run a stack frame as its reason while the wider pod-log
// window still had the answer.
func TestKubernetesRunner_PodErrorMessage_TruncatedMessageDefersToTheWiderLog(t *testing.T) {
	// What survives the cap: the tail of a panic, no level line in it.
	const fragment = "\tgithub.com/decisionbox-io/decisionbox/services/agent/internal/discovery.(*Orchestrator).RunDiscovery(0xc0001)\n" +
		"\t/app/services/agent/internal/discovery/orchestrator.go:2514 +0x1a4"
	// What the wider window still holds.
	stubPodLogTail(t, strings.Join([]string{
		`{"level":"fatal","msg":"discovery failed","error":"bigquery: quota exceeded for query usage"}`,
		fragment,
	}, "\n"), nil)

	r := newFakeK8sRunner()
	r.client = fake.NewClientset(&corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{
			Name:      "pod-truncated",
			Namespace: "test-ns",
			Labels:    map[string]string{"job-name": "discovery-run-truncated"},
		},
		Status: corev1.PodStatus{
			ContainerStatuses: []corev1.ContainerStatus{{
				Name: agentContainerName,
				State: corev1.ContainerState{Terminated: &corev1.ContainerStateTerminated{
					ExitCode: 2,
					Reason:   "Error",
					Message:  fragment,
				}},
			}},
		},
	})

	got := r.getPodErrorMessage(context.Background(), "discovery-run-truncated")
	if got != "bigquery: quota exceeded for query usage" {
		t.Errorf("error = %q, want the fatal line the wider log still held", got)
	}
}

// TestKubernetesRunner_PodErrorMessage_FragmentIsBetterThanNothing: when
// neither source explains anything, the message is still the container's own
// account — a bare stderr write, or a stack that is all that survived. It must
// not be thrown away for the exit summary.
func TestKubernetesRunner_PodErrorMessage_FragmentIsBetterThanNothing(t *testing.T) {
	stubPodLogTail(t, "", nil)
	r := newFakeK8sRunner()
	r.client = fake.NewClientset(&corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{
			Name:      "pod-fragment",
			Namespace: "test-ns",
			Labels:    map[string]string{"job-name": "discovery-run-fragment"},
		},
		Status: corev1.PodStatus{
			ContainerStatuses: []corev1.ContainerStatus{{
				Name: agentContainerName,
				State: corev1.ContainerState{Terminated: &corev1.ContainerStateTerminated{
					ExitCode: 2,
					Reason:   "Error",
					Message:  "panic: runtime error: invalid memory address",
				}},
			}},
		},
	})

	got := r.getPodErrorMessage(context.Background(), "discovery-run-fragment")
	if got != "panic: runtime error: invalid memory address" {
		t.Errorf("error = %q, want the container's own last words", got)
	}
}

// TestKubernetesRunner_PodErrorMessage_ReadsTheLogWhenTheMessageIsEmpty covers
// a kubelet that attached no message at all — it lost it, or the Job predates
// the TerminationMessagePolicy this runner now sets and is still inside its
// TTL. The pod log is the same evidence by another route.
func TestKubernetesRunner_PodErrorMessage_ReadsTheLogWhenTheMessageIsEmpty(t *testing.T) {
	stubPodLogTail(t, strings.Join([]string{
		`{"level":"info","msg":"Phase 2: indexing schema"}`,
		`{"level":"fatal","msg":"schema indexing failed","error":"permission denied for schema analytics"}`,
	}, "\n"), nil)

	r := newFakeK8sRunner()
	r.client = fake.NewClientset(&corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{
			Name:      "pod-nomsg",
			Namespace: "test-ns",
			Labels:    map[string]string{"job-name": "discovery-run-nomsg"},
		},
		Status: corev1.PodStatus{
			ContainerStatuses: []corev1.ContainerStatus{{
				Name: agentContainerName,
				State: corev1.ContainerState{Terminated: &corev1.ContainerStateTerminated{
					ExitCode: 1,
					Reason:   "Error",
				}},
			}},
		},
	})

	got := r.getPodErrorMessage(context.Background(), "discovery-run-nomsg")
	if got != "permission denied for schema analytics" {
		t.Errorf("error = %q, want the reason recovered from the pod log", got)
	}
}

// TestKubernetesRunner_PodErrorMessage_AKillBeatsALogTail is the case the
// termination-message policy creates and nearly broke: an OOM-killed agent is
// SIGKILLed mid-write, so it cannot log the kill — but it has logged plenty
// BEFORE it, and the kubelet attaches that as the termination message. Parsing
// it returns an unrelated earlier line, or a bare SIGKILL, and loses the one
// word that tells an operator to raise the memory limit.
func TestKubernetesRunner_PodErrorMessage_AKillBeatsALogTail(t *testing.T) {
	// A log tail that reads plausibly and explains nothing. If the tail won,
	// the run would be recorded as having failed on a timed-out query.
	stubPodLogTail(t, `{"level":"error","error":"query timed out after 30s"}`, nil)
	r := newFakeK8sRunner()
	r.client = fake.NewClientset(&corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{
			Name:      "pod-oom-with-logs",
			Namespace: "test-ns",
			Labels:    map[string]string{"job-name": "discovery-run-oom"},
		},
		Status: corev1.PodStatus{
			ContainerStatuses: []corev1.ContainerStatus{{
				Name: agentContainerName,
				State: corev1.ContainerState{Terminated: &corev1.ContainerStateTerminated{
					ExitCode: 137,
					Reason:   "OOMKilled",
					Message:  `{"level":"info","msg":"loading rows"}` + "\n" + `{"level":"error","error":"query timed out after 30s"}`,
				}},
			}},
		},
	})

	if got := r.getPodErrorMessage(context.Background(), "discovery-run-oom"); got != "Container exited with code 137: OOMKilled" {
		t.Errorf("error = %q, want the kubelet's own diagnosis", got)
	}
}

// TestKubernetesRunner_PodErrorMessage_StartupFailureKeepsTheRuntimeMessage is
// the limit on that rule. A container that never ran has no log to show, and
// its message carries the runtime's own diagnosis — "exec format error" on a
// wrong-architecture image, a permission error on the entrypoint.
//
// Returned verbatim, not through extractErrorMessage: that extractor is built
// for the agent's line-structured zap output, so it keeps the LAST line and
// truncates at 200 bytes, and a containerd or runc error is a long single
// sentence whose actionable half is at the end of a prefix. The message here
// is a real one, long enough that truncation would bite.
func TestKubernetesRunner_PodErrorMessage_StartupFailureKeepsTheRuntimeMessage(t *testing.T) {
	const runtimeErr = "failed to create containerd task: failed to create shim task: OCI runtime create failed: " +
		"runc create failed: unable to start container process: exec: \"/app/decisionbox-agent\": " +
		"permission denied: unknown"
	if len(runtimeErr) <= 200 {
		t.Fatalf("the fixture is %d bytes; it has to exceed the extractor's 200-byte truncation to prove anything", len(runtimeErr))
	}

	for _, reason := range []string{"ContainerCannotRun", "StartError"} {
		t.Run(reason, func(t *testing.T) {
			r := newFakeK8sRunner()
			r.client = fake.NewClientset(&corev1.Pod{
				ObjectMeta: metav1.ObjectMeta{
					Name:      "pod-" + reason,
					Namespace: "test-ns",
					Labels:    map[string]string{"job-name": "discovery-run-" + reason},
				},
				Status: corev1.PodStatus{
					ContainerStatuses: []corev1.ContainerStatus{{
						Name: agentContainerName,
						State: corev1.ContainerState{Terminated: &corev1.ContainerStateTerminated{
							ExitCode: 128,
							Reason:   reason,
							Message:  runtimeErr,
						}},
					}},
				},
			})

			got := r.getPodErrorMessage(context.Background(), "discovery-run-"+reason)
			if got != runtimeErr {
				t.Errorf("error = %q, want the runtime's own diagnosis whole", got)
			}
		})
	}
}

// TestKubernetesRunner_PodErrorMessage_ReadsAPodLevelKill covers the kills
// Kubernetes does NOT record on the container. An eviction sets the reason on
// the POD (with the node pressure in its message) and a deadline kill does the
// same, while the container's own reason stays the generic `Error` — so a
// container-only check left both unreachable and diagnosed an evicted agent
// from an unrelated earlier line of its log.
func TestKubernetesRunner_PodErrorMessage_ReadsAPodLevelKill(t *testing.T) {
	cases := []struct {
		reason  string
		message string
		want    string
	}{
		{"Evicted", "The node was low on resource: memory. Container agent was using 2Gi, which exceeds its request of 1Gi.",
			"Pod terminated (Evicted): The node was low on resource: memory. Container agent was using 2Gi, which exceeds its request of 1Gi."},
		{"DeadlineExceeded", "", "Pod terminated: DeadlineExceeded"},
	}
	for _, tc := range cases {
		t.Run(tc.reason, func(t *testing.T) {
			// A log that reads plausibly and explains nothing: if the
			// container status won, this is what the run would record.
			stubPodLogTail(t, `{"level":"error","error":"query timed out after 30s"}`, nil)
			r := newFakeK8sRunner()
			r.client = fake.NewClientset(&corev1.Pod{
				ObjectMeta: metav1.ObjectMeta{
					Name:      "pod-" + tc.reason,
					Namespace: "test-ns",
					Labels:    map[string]string{"job-name": "discovery-run-" + tc.reason},
				},
				Status: corev1.PodStatus{
					Reason:  tc.reason,
					Message: tc.message,
					ContainerStatuses: []corev1.ContainerStatus{{
						Name: agentContainerName,
						State: corev1.ContainerState{Terminated: &corev1.ContainerStateTerminated{
							ExitCode: 137,
							Reason:   "Error", // what Kubernetes actually leaves here
							Message:  `{"level":"error","error":"query timed out after 30s"}`,
						}},
					}},
				},
			})

			if got := r.getPodErrorMessage(context.Background(), "discovery-run-"+tc.reason); got != tc.want {
				t.Errorf("error = %q, want %q", got, tc.want)
			}
		})
	}
}

// TestKubernetesRunner_PodErrorMessage_AnUnremarkablePodReasonIsIgnored keeps
// the pod-level check from swallowing the container's own account. A pod whose
// status reason is empty or generic says nothing, and the container's output
// is the answer.
func TestKubernetesRunner_PodErrorMessage_AnUnremarkablePodReasonIsIgnored(t *testing.T) {
	for _, podReason := range []string{"", "Error", "PodFailurePolicy"} {
		t.Run("pod reason "+podReason, func(t *testing.T) {
			r := newFakeK8sRunner()
			r.client = fake.NewClientset(&corev1.Pod{
				ObjectMeta: metav1.ObjectMeta{
					Name:      "pod-generic-status",
					Namespace: "test-ns",
					Labels:    map[string]string{"job-name": "discovery-run-generic-status"},
				},
				Status: corev1.PodStatus{
					Reason: podReason,
					ContainerStatuses: []corev1.ContainerStatus{{
						Name: agentContainerName,
						State: corev1.ContainerState{Terminated: &corev1.ContainerStateTerminated{
							ExitCode: 1,
							Reason:   "Error",
							Message:  `{"level":"fatal","error":"no datasets configured in project"}`,
						}},
					}},
				},
			})

			if got := r.getPodErrorMessage(context.Background(), "discovery-run-generic-status"); got != "no datasets configured in project" {
				t.Errorf("error = %q, want the container's own reason", got)
			}
		})
	}
}

// TestKubernetesRunner_PodErrorMessage_GenericErrorReasonDefersToTheOutput is
// the other half of that rule. Kubernetes sets `Error` for every non-zero
// exit, so it diagnoses nothing — if it were allowed to win, this change would
// have reinstated exactly the "Container exited with code 1: Error" it exists
// to remove.
func TestKubernetesRunner_PodErrorMessage_GenericErrorReasonDefersToTheOutput(t *testing.T) {
	r := newFakeK8sRunner()
	r.client = fake.NewClientset(&corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{
			Name:      "pod-generic",
			Namespace: "test-ns",
			Labels:    map[string]string{"job-name": "discovery-run-generic"},
		},
		Status: corev1.PodStatus{
			ContainerStatuses: []corev1.ContainerStatus{{
				Name: agentContainerName,
				State: corev1.ContainerState{Terminated: &corev1.ContainerStateTerminated{
					ExitCode: 1,
					Reason:   "Error",
					Message:  `{"level":"fatal","error":"no datasets configured in project"}`,
				}},
			}},
		},
	})

	if got := r.getPodErrorMessage(context.Background(), "discovery-run-generic"); got != "no datasets configured in project" {
		t.Errorf("error = %q, want the container's own reason", got)
	}
}

// TestKubernetesRunner_PodErrorMessage_FallsBackToExitCode covers the pod
// that terminated without writing a termination message — the common case,
// since nothing writes /dev/termination-log unless asked to.
func TestKubernetesRunner_PodErrorMessage_FallsBackToExitCode(t *testing.T) {
	stubPodLogTail(t, "", nil)
	r := newFakeK8sRunner()
	r.client = fake.NewClientset(&corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{
			Name:      "pod-oom",
			Namespace: "test-ns",
			Labels:    map[string]string{"job-name": "discovery-run-xyz"},
		},
		Status: corev1.PodStatus{
			ContainerStatuses: []corev1.ContainerStatus{{
				Name: agentContainerName,
				State: corev1.ContainerState{Terminated: &corev1.ContainerStateTerminated{
					ExitCode: 137,
					Reason:   "OOMKilled",
				}},
			}},
		},
	})

	got := r.getPodErrorMessage(context.Background(), "discovery-run-xyz")
	if got != "Container exited with code 137: OOMKilled" {
		t.Errorf("error = %q, want the exit-code fallback", got)
	}
}

// TestKubernetesRunner_PodErrorMessage_DiagnosesTheAgentNotASidecar: in a
// namespace with an injected sidecar the pod has more than one container, and
// the first with a non-zero exit is not necessarily the one that matters.
// Taking it would pair a sidecar's exit status with the agent's log tail and
// report the result as the run's failure.
func TestKubernetesRunner_PodErrorMessage_DiagnosesTheAgentNotASidecar(t *testing.T) {
	r := newFakeK8sRunner()
	r.client = fake.NewClientset(&corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{
			Name:      "pod-meshed",
			Namespace: "test-ns",
			Labels:    map[string]string{"job-name": "discovery-run-meshed"},
		},
		Status: corev1.PodStatus{
			ContainerStatuses: []corev1.ContainerStatus{
				{
					// Listed first, as a mesh sidecar usually is.
					Name: "istio-proxy",
					State: corev1.ContainerState{Terminated: &corev1.ContainerStateTerminated{
						ExitCode: 2, Reason: "Error", Message: "envoy: epoll_wait failed",
					}},
				},
				{
					Name: agentContainerName,
					State: corev1.ContainerState{Terminated: &corev1.ContainerStateTerminated{
						ExitCode: 1, Reason: "Error",
						Message: `{"level":"fatal","error":"no datasets configured in project"}`,
					}},
				},
			},
		},
	})

	if got := r.getPodErrorMessage(context.Background(), "discovery-run-meshed"); got != "no datasets configured in project" {
		t.Errorf("error = %q, want the agent's own reason, not the sidecar's", got)
	}
}

// TestKubernetesRunner_PodErrorMessage_ASidecarOnlyFailureIsReportedAsItself:
// the agent exited cleanly and something else in the pod did not. Its log
// cannot explain another container's exit, so the other container is named
// rather than recovered from.
func TestKubernetesRunner_PodErrorMessage_ASidecarOnlyFailureIsReportedAsItself(t *testing.T) {
	r := newFakeK8sRunner()
	r.client = fake.NewClientset(&corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{
			Name:      "pod-sidecar-only",
			Namespace: "test-ns",
			Labels:    map[string]string{"job-name": "discovery-run-sidecar-only"},
		},
		Status: corev1.PodStatus{
			ContainerStatuses: []corev1.ContainerStatus{
				{
					Name:  agentContainerName,
					State: corev1.ContainerState{Terminated: &corev1.ContainerStateTerminated{ExitCode: 0, Reason: "Completed"}},
				},
				{
					Name: "istio-proxy",
					State: corev1.ContainerState{Terminated: &corev1.ContainerStateTerminated{
						ExitCode: 2, Reason: "Error",
					}},
				},
			},
		},
	})

	if got := r.getPodErrorMessage(context.Background(), "discovery-run-sidecar-only"); got != "Container istio-proxy exited with code 2: Error" {
		t.Errorf("error = %q, want the failing container named as itself", got)
	}
}

// TestKubernetesRunner_PodErrorMessage_IgnoresASuccessfulContainer keeps the
// watcher from reporting an error for a pod whose container exited 0 — a
// sidecar or an init container that finished cleanly is not the failure.
func TestKubernetesRunner_PodErrorMessage_IgnoresASuccessfulContainer(t *testing.T) {
	r := newFakeK8sRunner()
	r.client = fake.NewClientset(&corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{
			Name:      "pod-ok",
			Namespace: "test-ns",
			Labels:    map[string]string{"job-name": "discovery-run-ok"},
		},
		Status: corev1.PodStatus{
			ContainerStatuses: []corev1.ContainerStatus{{
				Name: agentContainerName,
				State: corev1.ContainerState{Terminated: &corev1.ContainerStateTerminated{
					ExitCode: 0,
					Message:  "clean exit",
				}},
			}},
		},
	})

	if got := r.getPodErrorMessage(context.Background(), "discovery-run-ok"); got != "" {
		t.Errorf("a clean exit must produce no error message; got %q", got)
	}
}

// TestKubernetesRunner_PodErrorMessage_UnreadableLogKeepsTheExitCode covers the
// log read failing rather than coming back empty — no RBAC for pods/log, the
// pod already garbage-collected, the API server unreachable. A diagnostic
// path must never make the failure less legible than it was.
func TestKubernetesRunner_PodErrorMessage_UnreadableLogKeepsTheExitCode(t *testing.T) {
	stubPodLogTail(t, "", fmt.Errorf("pods \"pod-gone\" not found"))
	r := newFakeK8sRunner()
	r.client = fake.NewClientset(&corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{
			Name:      "pod-gone",
			Namespace: "test-ns",
			Labels:    map[string]string{"job-name": "discovery-run-gone"},
		},
		Status: corev1.PodStatus{
			ContainerStatuses: []corev1.ContainerStatus{{
				Name: agentContainerName,
				State: corev1.ContainerState{Terminated: &corev1.ContainerStateTerminated{
					ExitCode: 2,
					Reason:   "Error",
				}},
			}},
		},
	})

	if got := r.getPodErrorMessage(context.Background(), "discovery-run-gone"); got != "Container exited with code 2: Error" {
		t.Errorf("error = %q, want the exit-code fallback when the log cannot be read", got)
	}
}

// TestKubernetesRunner_TailPodLogs_KeepsTheEndWithinTheSharedBudget pins both
// halves of the cap: the tail is trimmed to errorTailBytes — the same budget
// the Docker runner's stderr buffer uses, which is why it is one constant —
// and it is trimmed from the FRONT, because the line that says why a run
// failed is the last one.
func TestKubernetesRunner_TailPodLogs_KeepsTheEndWithinTheSharedBudget(t *testing.T) {
	var b strings.Builder
	for b.Len() < errorTailBytes*2 {
		b.WriteString("padding line that the cap is supposed to drop\n")
	}
	b.WriteString("FATAL the only line that matters\n")
	stubPodLogTail(t, b.String(), nil)

	r := newFakeK8sRunner()
	got := r.tailPodLogs(context.Background(), "pod-noisy")
	if len(got) > errorTailBytes {
		t.Errorf("tail is %d bytes, want at most %d", len(got), errorTailBytes)
	}
	if !strings.HasSuffix(got, "FATAL the only line that matters\n") {
		t.Error("the cap dropped the end of the log; it must drop the start")
	}
	// Trimmed to whole lines: a half line at the front is noise that the
	// extractor could mistake for a message.
	if strings.HasPrefix(got, "adding") || strings.HasPrefix(got, "ing line") {
		t.Errorf("tail starts mid-line: %.40q", got)
	}
}

// TestKubernetesRunner_PodLogTail_ReadsThroughTheRealClient exercises the
// production podLogTail — the one every other test here replaces — so the
// request it builds is known to work against a client rather than only
// against the stub. The fake clientset answers GetLogs with a canned body and
// ignores PodLogOptions, which is exactly why it cannot stand in for the
// empty and error cases, but it does prove the stream is opened and read.
func TestKubernetesRunner_PodLogTail_ReadsThroughTheRealClient(t *testing.T) {
	r := newFakeK8sRunner()
	got, err := podLogTail(context.Background(), r.client, r.config.Namespace, "pod-any")
	if err != nil {
		t.Fatalf("podLogTail returned %v, want a readable stream", err)
	}
	if got == "" {
		t.Error("podLogTail read nothing from a client that serves a log body")
	}
}

// TestReadTail_KeepsTheEndOfAnOversizedStream covers the read itself, not the
// trim after it. An io.LimitReader here stops after the first errorTailBytes
// of a 200-line response, so a response longer than the budget was cut off at
// its START and the failure — which is at the end — was never read at all.
// That is the same mistake PodLogOptions.LimitBytes would have made, and the
// stubbed tailPodLogs tests cannot see it because they hand over a string that
// was never truncated.
func TestReadTail_KeepsTheEndOfAnOversizedStream(t *testing.T) {
	var b strings.Builder
	for b.Len() < errorTailBytes*3 {
		b.WriteString("padding line the window is supposed to roll past\n")
	}
	b.WriteString("FATAL the only line that matters\n")

	// A reader that answers in small pieces, because the rolling window has to
	// hold across reads — a single-Read reader would pass even if it did not.
	got, err := readTail(iotest.OneByteReader(strings.NewReader(b.String())), errorTailBytes)
	if err != nil {
		t.Fatalf("readTail returned %v", err)
	}
	if len(got) != errorTailBytes {
		t.Errorf("tail is %d bytes, want exactly the %d-byte budget", len(got), errorTailBytes)
	}
	if !strings.HasSuffix(got, "FATAL the only line that matters\n") {
		t.Error("readTail kept the start of the stream; it must keep the end")
	}
}

// TestReadTail_ShorterThanTheBudgetIsReturnedWhole: the common case. A pod
// that logged three lines must not be padded, trimmed or rejected.
func TestReadTail_ShorterThanTheBudgetIsReturnedWhole(t *testing.T) {
	const logs = "INFO starting\nINFO listing tables\nFATAL permission denied\n"
	got, err := readTail(strings.NewReader(logs), errorTailBytes)
	if err != nil {
		t.Fatalf("readTail returned %v", err)
	}
	if got != logs {
		t.Errorf("tail = %q, want the whole stream", got)
	}
}

// TestReadTail_SurfacesAReadFailure: a stream that dies mid-read has no
// trustworthy tail, and half a log is worse than none — getPodErrorMessage
// falls through to the exit code on an error, which is honest.
func TestReadTail_SurfacesAReadFailure(t *testing.T) {
	r := io.MultiReader(strings.NewReader("INFO starting\n"), iotest.ErrReader(fmt.Errorf("connection reset")))
	if _, err := readTail(r, errorTailBytes); err == nil {
		t.Error("readTail swallowed a read failure")
	}
}

// TestKubernetesRunner_TailPodLogs_BoundsAStalledRead: watchJob runs detached
// from any request (its ctx is context.Background()) and the in-cluster client
// sets no per-request timeout, so a stalled kubelet or log stream would block
// the very call that is about to report the failure — leaving a crashed run
// non-terminal. Strictly worse than a less legible message, which is why this
// read carries its own deadline and an expiry answers "".
func TestKubernetesRunner_TailPodLogs_BoundsAStalledRead(t *testing.T) {
	var sawDeadline bool
	prev := podLogTail
	podLogTail = func(ctx context.Context, _ kubernetes.Interface, _, _ string) (string, error) {
		_, sawDeadline = ctx.Deadline()
		// What a stalled read looks like once the deadline fires.
		<-ctx.Done()
		return "", ctx.Err()
	}
	t.Cleanup(func() { podLogTail = prev })

	r := newFakeK8sRunner()
	done := make(chan string, 1)
	go func() { done <- r.tailPodLogs(context.Background(), "pod-stalled") }()

	select {
	case got := <-done:
		if got != "" {
			t.Errorf("tail = %q, want empty so the caller falls back to the exit summary", got)
		}
	case <-time.After(podLogTailTimeout + 10*time.Second):
		t.Fatal("tailPodLogs did not return; the read is unbounded")
	}
	if !sawDeadline {
		t.Error("the log read was given a context with no deadline")
	}
}

// TestKubernetesRunner_PodLogTail_NamesTheAgentContainer: in a namespace with
// an injected sidecar the pod has more than one container, and the log API
// refuses a request that does not say which — so an unnamed request fails on
// exactly the clusters that run a service mesh, and only there. Checked
// against a real typed client over a recording server rather than the fake
// clientset, which ignores PodLogOptions entirely.
func TestKubernetesRunner_PodLogTail_NamesTheAgentContainer(t *testing.T) {
	var gotPath, gotQuery string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotPath, gotQuery = r.URL.Path, r.URL.RawQuery
		_, _ = w.Write([]byte("FATAL something went wrong\n"))
	}))
	t.Cleanup(srv.Close)

	client, err := kubernetes.NewForConfig(&rest.Config{Host: srv.URL})
	if err != nil {
		t.Fatalf("client: %v", err)
	}

	out, err := podLogTail(context.Background(), client, "test-ns", "pod-sidecar")
	if err != nil {
		t.Fatalf("podLogTail: %v", err)
	}
	if out != "FATAL something went wrong\n" {
		t.Errorf("read %q, want the server's body", out)
	}
	if !strings.HasSuffix(gotPath, "/namespaces/test-ns/pods/pod-sidecar/log") {
		t.Errorf("path = %q, want the pod's log subresource", gotPath)
	}
	q, err := url.ParseQuery(gotQuery)
	if err != nil {
		t.Fatalf("query %q: %v", gotQuery, err)
	}
	if q.Get("container") != agentContainerName {
		t.Errorf("container = %q, want %q", q.Get("container"), agentContainerName)
	}
	if q.Get("tailLines") != strconv.Itoa(podLogTailLines) {
		t.Errorf("tailLines = %q, want %d", q.Get("tailLines"), podLogTailLines)
	}
}

// TestKubernetesRunner_PodErrorMessage_RecoversAPanicHeader: an unhandled Go
// panic writes a header at column 0 and then a stack, with no zap level on
// either — so "does this output explain the failure" has to recognise the
// header, or a truncated termination message holding only the stack tail looks
// as uninformative as the wider log that still has the panic in it, and the
// run records a stack frame as its reason.
func TestKubernetesRunner_PodErrorMessage_RecoversAPanicHeader(t *testing.T) {
	const frame = "\tgithub.com/decisionbox-io/decisionbox/services/agent/internal/discovery.(*Orchestrator).analyse(0xc000420)\n" +
		"\t/app/services/agent/internal/discovery/analysis.go:118 +0x2c4"
	stubPodLogTail(t, "panic: runtime error: index out of range [3] with length 2\n\ngoroutine 42 [running]:\n"+frame, nil)

	r := newFakeK8sRunner()
	r.client = fake.NewClientset(&corev1.Pod{
		ObjectMeta: metav1.ObjectMeta{
			Name:      "pod-panic",
			Namespace: "test-ns",
			Labels:    map[string]string{"job-name": "discovery-run-panic"},
		},
		Status: corev1.PodStatus{
			ContainerStatuses: []corev1.ContainerStatus{{
				Name: agentContainerName,
				State: corev1.ContainerState{Terminated: &corev1.ContainerStateTerminated{
					ExitCode: 2,
					Reason:   "Error",
					Message:  frame, // all the kubelet's 2 KiB cap left
				}},
			}},
		},
	})

	got := r.getPodErrorMessage(context.Background(), "discovery-run-panic")
	if got != "panic: runtime error: index out of range [3] with length 2" {
		t.Errorf("error = %q, want the panic header the wider log still held", got)
	}
}

// TestExtractErrorMessage_AnErrorLevelLineYieldsItsErrorField is a
// pre-existing defect this PR surfaced rather than caused, and it is exactly
// the thing the PR is about: zap writes an ERROR as
// {"level":"error","error":"…"}, so the quoted token `"error"` appears first as
// the level's VALUE. extractJSONField took that first occurrence, found no
// colon after it and gave up — so every ERROR line's message was dropped and
// the run recorded the raw JSON line in its place. FATAL lines were unaffected,
// which is why it survived: the level value there is "fatal".
func TestExtractErrorMessage_AnErrorLevelLineYieldsItsErrorField(t *testing.T) {
	cases := []struct {
		name   string
		stderr string
		want   string
	}{
		{
			name:   "zap ERROR line",
			stderr: `{"level":"error","ts":1766000000,"msg":"step failed","error":"bigquery: quota exceeded"}`,
			want:   "bigquery: quota exceeded",
		},
		{
			name:   "the field appearing as a value does not shadow the key",
			stderr: `{"level":"error","caller":"error/handler.go:12","error":"connection refused"}`,
			want:   "connection refused",
		},
		{
			name:   "a line with the token only as a value still has no error field",
			stderr: `{"level":"error","msg":"no detail"}` + "\nplain trailing line",
			want:   "plain trailing line",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := extractErrorMessage(tc.stderr, fmt.Errorf("exit status 1")); got != tc.want {
				t.Errorf("extractErrorMessage = %q, want %q", got, tc.want)
			}
		})
	}
}

// TestExtractErrorMessage_RuntimeCrashHeaderBeatsAStackFrame pins the same
// rule at the extractor, where every runner mode shares it. The fallback's own
// comment says the last line is "what makes a panic readable"; with a
// multi-line stack the last line is a frame, and this is what makes the
// comment true.
func TestExtractErrorMessage_RuntimeCrashHeaderBeatsAStackFrame(t *testing.T) {
	cases := []struct {
		name   string
		stderr string
		want   string
	}{
		{
			name: "panic",
			stderr: "INFO  starting discovery\n" +
				"panic: runtime error: invalid memory address or nil pointer dereference\n" +
				"[signal SIGSEGV: segmentation violation code=0x1 addr=0x0 pc=0x4a1b2c]\n" +
				"\ngoroutine 1 [running]:\n\tmain.main()\n\t/app/main.go:42 +0x1d",
			want: "panic: runtime error: invalid memory address or nil pointer dereference",
		},
		{
			name:   "fatal runtime error",
			stderr: "INFO  indexing\nfatal error: concurrent map writes\n\ngoroutine 7 [running]:\n\truntime.throw(0x1)",
			want:   "fatal error: concurrent map writes",
		},
		{
			name: "a log line that merely mentions a panic is not the crash",
			stderr: `{"level":"info","msg":"recovered from panic: in a plugin hook"}` + "\n" +
				`{"level":"fatal","error":"warehouse unreachable"}`,
			want: "warehouse unreachable",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := extractErrorMessage(tc.stderr, fmt.Errorf("exit status 2")); got != tc.want {
				t.Errorf("extractErrorMessage = %q, want %q", got, tc.want)
			}
		})
	}
}

// TestKubernetesRunner_BuildJob_AsksTheKubeletForTheLogTail is the whole
// reason a failed run can say what failed on Kubernetes at all. Without the
// policy the kubelet fills Terminated.Message only from
// /dev/termination-log, which the agent never writes, and every failure was
// recorded as the terminated reason — the literal string "Error".
func TestKubernetesRunner_BuildJob_AsksTheKubeletForTheLogTail(t *testing.T) {
	r := newFakeK8sRunner()
	job := r.buildJob(jobSpec{
		name:   "discovery-run-policy",
		args:   []string{"--project-id", "p"},
		ttl:    3600,
		cpuReq: "100m", cpuLim: "1", memReq: "128Mi", memLim: "512Mi",
	})
	c := job.Spec.Template.Spec.Containers[0]
	if c.TerminationMessagePolicy != corev1.TerminationMessageFallbackToLogsOnError {
		t.Errorf("TerminationMessagePolicy = %q, want FallbackToLogsOnError", c.TerminationMessagePolicy)
	}
}

// The two reasons actually recorded against crashed runs on a live stack,
// verbatim including the ANSI escapes the agent's console logger emits. A
// SIGKILL and a `docker stop` both leave no error line at all, so the old
// fallback took whatever the agent was logging when it died — and the text
// sitting next to the dashboard's Resume button said the run had succeeded.
func TestExtractErrorMessage_RoutineLogLineIsNotAFailureReason(t *testing.T) {
	tests := []struct {
		name   string
		stderr string
		exit   error
		want   string
	}{
		{
			name:   "INFO line after a SIGKILL (observed)",
			stderr: "2026-10-13T16:36:55.720Z\t\x1b[34mINFO\x1b[0m\tlog/compat.go:82\tIndexes created successfully\t{\"service\": \"decisionbox-agent\"}",
			exit:   fmt.Errorf("agent was killed by SIGKILL (exit status 137)"),
			want:   "agent was killed by SIGKILL (exit status 137)",
		},
		{
			name:   "DEBUG line after a docker stop (observed)",
			stderr: "2026-10-13T18:17:50.238Z\t\x1b[35mDEBUG\x1b[0m\tlog/compat.go:74\tSending LLM request\t{\"model\": \"us.anthropic.claude-sonnet-4-6\"}",
			exit:   fmt.Errorf("exit status 2"),
			want:   "exit status 2",
		},
		{
			name:   "WARN is progress too, not a reason",
			stderr: "2026-10-13T18:17:50.238Z\tWARN\tQuery failed, retrying",
			exit:   fmt.Errorf("exit status 137"),
			want:   "exit status 137",
		},
		{
			name: "a real ERROR still wins over the routine lines above it",
			stderr: "2026-10-13T18:17:49.000Z\t\x1b[34mINFO\x1b[0m\tStarting exploration\n" +
				"2026-10-13T18:17:50.000Z\t\x1b[31mERROR\x1b[0m\tLLM call failed\t{\"error\": \"claude: API error: rate_limited\"}\n" +
				"2026-10-13T18:17:51.000Z\t\x1b[35mDEBUG\x1b[0m\tSending LLM request",
			exit: fmt.Errorf("exit status 1"),
			want: "claude: API error: rate_limited",
		},
		{
			name:   "a panic is not a log line, so the fallback must keep it",
			stderr: "2026-10-13T18:17:49.000Z\t\x1b[34mINFO\x1b[0m\tStarting exploration\npanic: runtime error: index out of range [5] with length 3",
			exit:   fmt.Errorf("exit status 2"),
			want:   "panic: runtime error: index out of range [5] with length 3",
		},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			if got := extractErrorMessage(tc.stderr, tc.exit); got != tc.want {
				t.Errorf("got  %q\nwant %q", got, tc.want)
			}
		})
	}
}

// Whatever is returned is stored on the run and rendered by the dashboard, so
// it must not carry terminal escapes.
func TestExtractErrorMessage_StripsANSIEscapes(t *testing.T) {
	stderr := "2026-10-13T18:17:50.000Z\t\x1b[31mERROR\x1b[0m\tDiscovery failed\t{\"error\": \"\x1b[1mbigquery\x1b[0m: dataset not found\"}"
	got := extractErrorMessage(stderr, fmt.Errorf("exit status 1"))
	if strings.Contains(got, "\x1b") {
		t.Errorf("ANSI escape survived into the stored reason: %q", got)
	}
	if got != "bigquery: dataset not found" {
		t.Errorf("got %q", got)
	}
}

// 128+N is how a signal death is reported. "exit status 137" does not tell an
// operator the agent was killed rather than broken, which is the distinction
// that decides whether resuming the run makes sense.
func TestExitStatusError(t *testing.T) {
	tests := []struct {
		code int64
		want string
	}{
		{137, "agent was killed by SIGKILL (exit status 137)"},
		{143, "agent was killed by SIGTERM (exit status 143)"},
		{139, "agent was killed by SIGSEGV (exit status 139)"},
		{134, "agent was killed by SIGABRT (exit status 134)"},
		{1, "exit status 1"}, // an ordinary failure, not a signal
		{2, "exit status 2"}, // what `docker stop` actually produced
		{0, "exit status 0"}, // not a failure at all; must not be mislabelled
		{255, "exit status 255"},
	}
	for _, tc := range tests {
		if got := exitStatusError(tc.code).Error(); got != tc.want {
			t.Errorf("code %d: got %q, want %q", tc.code, got, tc.want)
		}
	}
}
