package runner

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"strings"
	"time"

	apilog "github.com/decisionbox-io/decisionbox/services/api/internal/log"
	batchv1 "k8s.io/api/batch/v1"
	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/rest"
)

// KubernetesRunner spawns agent containers as K8s Jobs.
// Production mode — each discovery run is an isolated container.
// watchTickInterval is the watchJob poll interval. Package-level
// var (not const) so tests can shorten it from the production 30s
// cadence to milliseconds. Production callers never mutate it.
var watchTickInterval = 30 * time.Second

// watchTotalWindow returns the full watch window duration for the
// configured JobTimeoutHours plus the grace period. Tests override
// this when they need exhaustion to fire fast — the production
// implementation is the hours-based math.
var watchTotalWindow = func(jobTimeoutHours int) time.Duration {
	return time.Duration(jobTimeoutHours)*time.Hour + watcherGracePeriod
}

// watcherGracePeriod extends the watchJob polling window past
// ActiveDeadlineSeconds so the watcher observes the K8s Job
// controller's deadline-failure condition AFTER the deadline
// actually fires. Without this buffer, the final watcher tick can
// land before the controller marks the failure, and OnFailure is
// never called even though the kubelet kills the pod moments later.
// 5 minutes covers controller-loop latency, etcd sync, and our own
// 30s polling cadence with comfortable margin.
const watcherGracePeriod = 5 * time.Minute

type KubernetesRunner struct {
	client kubernetes.Interface
	config Config
}

func NewKubernetesRunner(cfg Config) (*KubernetesRunner, error) {
	// Use in-cluster config (assumes API runs inside K8s)
	k8sCfg, err := rest.InClusterConfig()
	if err != nil {
		return nil, fmt.Errorf("kubernetes runner: failed to get in-cluster config (is the API running in K8s?): %w", err)
	}

	clientset, err := kubernetes.NewForConfig(k8sCfg)
	if err != nil {
		return nil, fmt.Errorf("kubernetes runner: failed to create client: %w", err)
	}

	apilog.WithFields(apilog.Fields{
		"namespace": cfg.Namespace,
		"image":     cfg.AgentImage,
	}).Info("Runner mode: kubernetes")

	return &KubernetesRunner{
		client: clientset,
		config: cfg,
	}, nil
}

// agentContainerName is the one container buildJob creates. Named rather than
// written twice because every pod-log read has to ask for it by name: in a
// namespace with an injected sidecar the pod has more than one container and
// the log API refuses a request that does not say which — so a mismatch would
// break log recovery on exactly the clusters that have a service mesh, and
// nowhere else.
const agentContainerName = "agent"

// jobSpec holds the variable parts for building a K8s Job.
type jobSpec struct {
	name      string
	labels    map[string]string
	podLabels map[string]string
	args      []string
	ttl       int32
	deadline  *int64 // nil = no deadline
	cpuReq    string
	cpuLim    string
	memReq    string
	memLim    string
}

// buildJob creates a K8s Job from the spec, using shared config (image, SA, env vars).
func (r *KubernetesRunner) buildJob(spec jobSpec) *batchv1.Job {
	// Base vars (Mongo connection + writable HOME/TMPDIR for SDKs that
	// touch disk under ReadOnlyRootFilesystem=true) plus the curated
	// passthrough set shared with the Docker runner. See env.go.
	var envVars []corev1.EnvVar
	for _, kv := range agentBaseEnv() {
		envVars = append(envVars, corev1.EnvVar{Name: kv.Key, Value: kv.Value})
	}
	for _, kv := range collectForwardedEnv(agentForwardedEnvKeys) {
		envVars = append(envVars, corev1.EnvVar{Name: kv.Key, Value: kv.Value})
	}

	backoffLimit := int32(0)

	// SecurityContext fields satisfy PodSecurity "restricted" admission: agent
	// pods run on tenant namespaces labeled pod-security.kubernetes.io/enforce=
	// restricted, which rejects pods missing any of these. The agent image
	// (Alpine + static Go binary) already runs as UID 1000 and needs no
	// capabilities, so these are spec-only changes — no runtime behavior change.
	// On OpenShift (OPENSHIFT_ENABLED=true) the numeric UID/GID pins are omitted
	// so the restricted-v2 SCC can assign them from the namespace's allocated
	// range — see podSecurityContext / containerSecurityContext below.
	job := &batchv1.Job{
		ObjectMeta: metav1.ObjectMeta{
			Name:      spec.name,
			Namespace: r.config.Namespace,
			Labels:    spec.labels,
		},
		Spec: batchv1.JobSpec{
			BackoffLimit:            &backoffLimit,
			TTLSecondsAfterFinished: &spec.ttl,
			ActiveDeadlineSeconds:   spec.deadline,
			Template: corev1.PodTemplateSpec{
				ObjectMeta: metav1.ObjectMeta{Labels: spec.podLabels},
				Spec: corev1.PodSpec{
					ServiceAccountName: r.config.ServiceAccountName,
					RestartPolicy:      corev1.RestartPolicyNever,
					SecurityContext:    r.podSecurityContext(),
					Volumes: []corev1.Volume{
						{
							Name:         "tmp",
							VolumeSource: corev1.VolumeSource{EmptyDir: &corev1.EmptyDirVolumeSource{}},
						},
					},
					Containers: []corev1.Container{
						{
							Name:  agentContainerName,
							Image: r.config.AgentImage,
							Args:  spec.args,
							Env:   envVars,
							// Without a policy the kubelet only fills
							// Terminated.Message from /dev/termination-log,
							// which the agent never writes — so every failed
							// run reported the terminated REASON instead, and
							// Kubernetes sets that to the literal string
							// "Error" for any non-zero exit. The whole record
							// of a crash was "Container exited with code 1:
							// Error".
							//
							// FallbackToLogsOnError makes the kubelet fill the
							// message with the container's log tail whenever it
							// exits non-zero, which is the same evidence the
							// Docker and subprocess runners already parse. No
							// API call, no RBAC, and it covers every job this
							// runner creates because they all come through
							// here. getPodErrorMessage parses it.
							TerminationMessagePolicy: corev1.TerminationMessageFallbackToLogsOnError,
							SecurityContext:          r.containerSecurityContext(),
							VolumeMounts: []corev1.VolumeMount{
								{Name: "tmp", MountPath: "/tmp"},
							},
							Resources: corev1.ResourceRequirements{
								Requests: corev1.ResourceList{
									corev1.ResourceCPU:    resource.MustParse(spec.cpuReq),
									corev1.ResourceMemory: resource.MustParse(spec.memReq),
								},
								Limits: corev1.ResourceList{
									corev1.ResourceCPU:    resource.MustParse(spec.cpuLim),
									corev1.ResourceMemory: resource.MustParse(spec.memLim),
								},
							},
						},
					},
				},
			},
		},
	}
	return job
}

// podSecurityContext builds the Job pod's security context. The
// hardening required by PodSecurity "restricted" (RunAsNonRoot +
// RuntimeDefault seccomp) is always set. The numeric identity pins
// (RunAsUser / RunAsGroup / FSGroup = 1000) are set ONLY on vanilla
// Kubernetes; on OpenShift (config.OpenShift) they are omitted so the
// restricted-v2 SCC assigns a UID/GID from the namespace's allocated
// range — pinning 1000 there is rejected as out-of-range. The agent
// image runs as a non-root USER, so RunAsNonRoot still holds once the
// SCC injects a range UID; the /tmp emptyDir needs no fsGroup.
func (r *KubernetesRunner) podSecurityContext() *corev1.PodSecurityContext {
	sc := &corev1.PodSecurityContext{
		RunAsNonRoot: boolPtr(true),
		SeccompProfile: &corev1.SeccompProfile{
			Type: corev1.SeccompProfileTypeRuntimeDefault,
		},
	}
	if !r.config.OpenShift {
		sc.RunAsUser = int64Ptr(1000)
		sc.RunAsGroup = int64Ptr(1000)
		sc.FSGroup = int64Ptr(1000)
	}
	return sc
}

// containerSecurityContext builds the agent container's security
// context. Same rule as podSecurityContext: the always-on hardening
// (no privilege escalation, RunAsNonRoot, read-only rootfs, drop ALL
// caps, RuntimeDefault seccomp) is unconditional; the RunAsUser /
// RunAsGroup pins are dropped on OpenShift so the SCC can assign them.
func (r *KubernetesRunner) containerSecurityContext() *corev1.SecurityContext {
	sc := &corev1.SecurityContext{
		AllowPrivilegeEscalation: boolPtr(false),
		RunAsNonRoot:             boolPtr(true),
		ReadOnlyRootFilesystem:   boolPtr(true),
		Capabilities: &corev1.Capabilities{
			Drop: []corev1.Capability{"ALL"},
		},
		SeccompProfile: &corev1.SeccompProfile{
			Type: corev1.SeccompProfileTypeRuntimeDefault,
		},
	}
	if !r.config.OpenShift {
		sc.RunAsUser = int64Ptr(1000)
		sc.RunAsGroup = int64Ptr(1000)
	}
	return sc
}

func boolPtr(b bool) *bool    { return &b }
func int64Ptr(i int64) *int64 { return &i }

// sanitizeK8sLabelSegment trims an identifier to maxLen characters
// AND strips any leading/trailing dashes so the result satisfies the
// DNS-1123 label rule (lowercase alphanumeric + dashes, first and
// last character must be alphanumeric). UUID-v4 ids have hyphens at
// positions 8, 13, 18, and 23; truncating to 24 chars would leave
// the last position on a hyphen, producing an invalid label.
func sanitizeK8sLabelSegment(id string, maxLen int) string {
	if maxLen > 0 && len(id) > maxLen {
		id = id[:maxLen]
	}
	// Trim trailing dashes (the common UUID-truncation failure
	// mode) plus any leading dashes for symmetry.
	for len(id) > 0 && id[len(id)-1] == '-' {
		id = id[:len(id)-1]
	}
	for len(id) > 0 && id[0] == '-' {
		id = id[1:]
	}
	return id
}

// discoveryJobName is the Job name for one attempt of a discovery run.
//
// Attempt 1 keeps the historical, un-suffixed name byte for byte. Later
// attempts get a suffix because resume re-enters the SAME runID: the
// previous attempt's Job lingers for its TTL (an hour), so a resume inside
// that window would fail with AlreadyExists — i.e. resume would be broken on
// the production runner, and only there.
//
// 20 chars of run id plus "discovery-" and "-a<n>" stays well inside the
// 63-character DNS-1123 label limit.
func discoveryJobName(runID string, attempt int) string {
	base := fmt.Sprintf("discovery-%s", runID[:min(len(runID), 20)])
	if attempt <= 1 {
		return base
	}
	return fmt.Sprintf("%s-a%d", base, attempt)
}

func (r *KubernetesRunner) Run(ctx context.Context, opts RunOptions) error {
	jobName := discoveryJobName(opts.RunID, opts.Attempt)

	// The SHARED builder, not a copy of it. This block used to duplicate
	// the flag list, and discoveryArgs exists precisely because that
	// duplication meant every new flag had to be added in three places —
	// "a mode that missed one would differ from the others in a way only a
	// production run would reveal". That is not hypothetical: --attempt was
	// added for the resume fence and landed in Docker and subprocess, which
	// call discoveryArgs, while this path kept building its own list and
	// left the fence defeatable in exactly the mode production uses.
	args := discoveryArgs(opts)

	// Cap the discovery Job's wall-clock budget via
	// ActiveDeadlineSeconds. Without this the K8s control plane
	// never enforces AGENT_JOB_TIMEOUT_HOURS — the watcher in
	// watchJob() polls for that window and then stops, but the pod
	// can keep running past it, leaving long-running or failed
	// jobs unobserved (no OnFailure callback, no terminal status).
	// The deadline matches the watcher window so both stop at the
	// same wall-clock moment; the agent's own DISCOVERY_MAX_DURATION
	// (default 24h, paired 1h below this 25h default) fires first
	// and lets the agent fail gracefully through its persistence
	// tail rather than getting hard-killed by the kubelet.
	jobDeadline := int64(r.config.JobTimeoutHours) * 3600

	job := r.buildJob(jobSpec{
		name: jobName,
		labels: map[string]string{
			"app": "decisionbox-agent", "project-id": opts.ProjectID, "run-id": opts.RunID,
		},
		podLabels: map[string]string{
			"app": "decisionbox-agent", "run-id": opts.RunID,
		},
		args:     args,
		ttl:      3600,
		deadline: &jobDeadline,
		cpuReq:   r.config.CPURequest, cpuLim: r.config.CPULimit,
		memReq: r.config.MemoryRequest, memLim: r.config.MemoryLimit,
	})

	created, err := r.client.BatchV1().Jobs(r.config.Namespace).Create(ctx, job, metav1.CreateOptions{})
	if err != nil {
		apilog.WithFields(apilog.Fields{
			"job": jobName, "namespace": r.config.Namespace, "error": err.Error(),
		}).Error("Failed to create K8s Job")
		return fmt.Errorf("failed to create K8s Job: %w", err)
	}

	apilog.WithFields(apilog.Fields{
		"job":        created.Name,
		"namespace":  r.config.Namespace,
		"image":      r.config.AgentImage,
		"run_id":     opts.RunID,
		"project_id": opts.ProjectID,
		"areas":      opts.Areas,
		"max_steps":  opts.MaxSteps,
	}).Info("K8s Job created for discovery run")

	// Watch Job completion in background to detect failures
	if opts.OnFailure != nil {
		go r.watchJob(created.Name, opts.RunID, opts.OnFailure) //nolint:gosec // intentional: long-running watcher outlives request context
	}

	return nil
}

func (r *KubernetesRunner) RunSync(ctx context.Context, opts RunSyncOptions) (*RunSyncResult, error) {
	jobName := fmt.Sprintf("test-%s-%d", opts.ProjectID[:min(len(opts.ProjectID), 12)], time.Now().UnixMilli()%100000)
	args := append([]string{"--project-id", opts.ProjectID}, opts.Args...)
	// Default 60s (historical test-connection budget); a caller can extend it —
	// e.g. --list-tables on a large warehouse — via TimeoutSeconds so the Job's
	// ActiveDeadlineSeconds doesn't kill a legitimately slow run.
	deadline := int64(60)
	if opts.TimeoutSeconds > 0 {
		deadline = int64(opts.TimeoutSeconds)
	}
	// TTL mirrors the deadline. Bound the int64→int32 narrowing (a Job TTL never
	// needs more than a day) so gosec's overflow check is satisfied.
	ttl := int32(60)
	if deadline > 0 && deadline <= 86400 {
		ttl = int32(deadline)
	}

	job := r.buildJob(jobSpec{
		name: jobName,
		labels: map[string]string{
			"app": "decisionbox-agent", "type": "test-connection", "project-id": opts.ProjectID,
		},
		podLabels: map[string]string{
			"app": "decisionbox-agent", "type": "test-connection",
		},
		args: args, ttl: ttl, deadline: &deadline,
		cpuReq: "100m", cpuLim: "500m", memReq: "128Mi", memLim: "256Mi",
	})

	if _, err := r.client.BatchV1().Jobs(r.config.Namespace).Create(ctx, job, metav1.CreateOptions{}); err != nil {
		return nil, fmt.Errorf("failed to create test Job: %w", err)
	}

	apilog.WithFields(apilog.Fields{
		"job": jobName, "project_id": opts.ProjectID,
	}).Info("Test connection K8s Job created")

	// Poll until Job completes or fails
	ticker := time.NewTicker(2 * time.Second)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-ticker.C:
			j, err := r.client.BatchV1().Jobs(r.config.Namespace).Get(ctx, jobName, metav1.GetOptions{})
			if err != nil {
				continue
			}
			if j.Status.Succeeded > 0 {
				logs := r.readPodLogs(ctx, jobName)
				return &RunSyncResult{Output: logs}, nil
			}
			if j.Status.Failed > 0 {
				logs := r.readPodLogs(ctx, jobName)
				errMsg := r.jobFailureMessage(ctx, j)
				if errMsg == "" {
					errMsg = "test connection job failed"
				}
				return &RunSyncResult{Output: logs, Error: errMsg}, fmt.Errorf("%s", errMsg)
			}
		}
	}
}

// RunIndexSchema runs the agent in --mode index-schema as a K8s Job and
// blocks until it completes. Same polling shape as RunSync but with a
// longer deadline (schema indexing on 2K-table warehouses takes ~6 min
// with default workers; 30 minutes is the documented headroom in §9).
func (r *KubernetesRunner) RunIndexSchema(ctx context.Context, opts IndexSchemaOptions) error {
	safeProjectID := opts.ProjectID
	if len(safeProjectID) > 12 {
		safeProjectID = safeProjectID[:12]
	}
	jobName := fmt.Sprintf("index-%s-%d", safeProjectID, time.Now().UnixMilli()%100000)
	args := []string{"--mode", "index-schema", "--project-id", opts.ProjectID}
	if opts.RunID != "" {
		args = append(args, "--run-id", opts.RunID)
	}
	deadline := int64(30 * 60) // 30 minutes

	job := r.buildJob(jobSpec{
		name: jobName,
		labels: map[string]string{
			"app": "decisionbox-agent", "type": "index-schema", "project-id": opts.ProjectID,
		},
		podLabels: map[string]string{
			"app": "decisionbox-agent", "type": "index-schema",
		},
		args:     args,
		ttl:      300, // keep pod around 5 min after completion for log fetch
		deadline: &deadline,
		cpuReq:   r.config.CPURequest, cpuLim: r.config.CPULimit,
		memReq: r.config.MemoryRequest, memLim: r.config.MemoryLimit,
	})

	if _, err := r.client.BatchV1().Jobs(r.config.Namespace).Create(ctx, job, metav1.CreateOptions{}); err != nil {
		return fmt.Errorf("create index-schema Job: %w", err)
	}
	apilog.WithFields(apilog.Fields{
		"job": jobName, "project_id": opts.ProjectID, "run_id": opts.RunID,
	}).Info("Agent index-schema K8s Job created")

	ticker := time.NewTicker(5 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-ticker.C:
			j, err := r.client.BatchV1().Jobs(r.config.Namespace).Get(ctx, jobName, metav1.GetOptions{})
			if err != nil {
				continue
			}
			if j.Status.Succeeded > 0 {
				apilog.WithFields(apilog.Fields{
					"job": jobName, "project_id": opts.ProjectID,
				}).Info("Agent index-schema K8s Job completed")
				return nil
			}
			if j.Status.Failed > 0 {
				errMsg := r.jobFailureMessage(ctx, j)
				if errMsg == "" {
					errMsg = "index-schema job failed"
				}
				return fmt.Errorf("%s", errMsg)
			}
		}
	}
}

// RunValidateDoc runs the agent in --mode=validate-doc as a K8s Job
// for one insight / recommendation. Blocks until the Job completes or
// ctx is cancelled.
//
// ON ctx.Done() the implementation issues
// Jobs.Delete(name, propagation=Foreground) BEFORE returning so the
// validation work actually stops running on the cluster. Silently
// returning ctx.Err() (as RunIndexSchema historically did) would
// leave the Job running uncancellable on the cluster every time the
// worker is killed or the user cancels — `TestKubernetesRunner_
// RunValidateDoc_DeletesJobOnContextCancel` pins the fixed behaviour.
func (r *KubernetesRunner) RunValidateDoc(ctx context.Context, opts ValidateDocOptions) error {
	if opts.JobID == "" {
		return fmt.Errorf("validate-doc: job_id is required")
	}
	// K8s DNS-1123 labels: lowercase alphanumeric + dashes, but the
	// last character MUST NOT be a dash. The enqueue handler stamps
	// ValidationJob.ID as a UUID-v4 which has hyphens at positions
	// 8, 13, 18, 23. A blind 24-char truncation lands the final
	// character on position 23's hyphen, producing
	// `validate-xxxxxxxx-xxxx-xxxx-xxxx-` — rejected by the
	// apiserver and every manual K8s validation would fail at
	// creation before the agent could run. Trim trailing dashes
	// after truncation.
	safeJobID := sanitizeK8sLabelSegment(opts.JobID, 24)
	jobName := fmt.Sprintf("validate-%s", safeJobID)
	args := []string{"--mode", "validate-doc", "--job-id", opts.JobID}
	// 30 minutes is generous — a single doc takes ~60s on the
	// production benchmark; the headroom covers cold-start +
	// outliers.
	deadline := int64(30 * 60)

	job := r.buildJob(jobSpec{
		name: jobName,
		labels: map[string]string{
			"app":          "decisionbox-agent",
			"type":         "validate-doc",
			"project-id":   opts.ProjectID,
			"discovery-id": opts.DiscoveryID,
			"doc-kind":     opts.DocKind,
			"job-id":       opts.JobID,
		},
		podLabels: map[string]string{
			"app":  "decisionbox-agent",
			"type": "validate-doc",
		},
		args:     args,
		ttl:      300,
		deadline: &deadline,
		cpuReq:   r.config.CPURequest, cpuLim: r.config.CPULimit,
		memReq: r.config.MemoryRequest, memLim: r.config.MemoryLimit,
	})

	if _, err := r.client.BatchV1().Jobs(r.config.Namespace).Create(ctx, job, metav1.CreateOptions{}); err != nil {
		return fmt.Errorf("create validate-doc Job: %w", err)
	}
	apilog.WithFields(apilog.Fields{
		"job": jobName, "job_id": opts.JobID, "project_id": opts.ProjectID,
	}).Info("Agent validate-doc K8s Job created")

	// deleteJob runs the foreground-propagation delete. Used both on
	// ctx-cancel (the documented bug fix) and on success paths that
	// want to short-circuit the TTL.
	deleteJob := func() {
		// Detached ctx so the delete actually runs even when the
		// caller's ctx is already cancelled.
		delCtx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		propagation := metav1.DeletePropagationForeground
		if err := r.client.BatchV1().Jobs(r.config.Namespace).Delete(delCtx, jobName, metav1.DeleteOptions{
			PropagationPolicy: &propagation,
		}); err != nil {
			apilog.WithFields(apilog.Fields{
				"job":    jobName,
				"job_id": opts.JobID,
				"error":  err.Error(),
			}).Warn("Failed to delete validate-doc Job on cancel")
		} else {
			apilog.WithFields(apilog.Fields{
				"job": jobName, "job_id": opts.JobID,
			}).Info("validate-doc K8s Job deleted on cancel")
		}
	}

	ticker := time.NewTicker(5 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			deleteJob()
			return ctx.Err()
		case <-ticker.C:
			j, err := r.client.BatchV1().Jobs(r.config.Namespace).Get(ctx, jobName, metav1.GetOptions{})
			if err != nil {
				continue
			}
			if j.Status.Succeeded > 0 {
				apilog.WithFields(apilog.Fields{
					"job": jobName, "job_id": opts.JobID,
				}).Info("Agent validate-doc K8s Job completed")
				return nil
			}
			if j.Status.Failed > 0 {
				errMsg := r.jobFailureMessage(ctx, j)
				if errMsg == "" {
					errMsg = "validate-doc job failed"
				}
				return fmt.Errorf("%s", errMsg)
			}
		}
	}
}

// readPodLogs reads stdout from a pod created by a Job.
func (r *KubernetesRunner) readPodLogs(ctx context.Context, jobName string) []byte {
	pods, err := r.client.CoreV1().Pods(r.config.Namespace).List(ctx, metav1.ListOptions{
		LabelSelector: fmt.Sprintf("job-name=%s", jobName),
	})
	if err != nil || len(pods.Items) == 0 {
		return nil
	}

	// Container named for the same reason tailPodLogs names it: a pod with an
	// injected sidecar has more than one, and the log API refuses a request
	// that does not say which.
	req := r.client.CoreV1().Pods(r.config.Namespace).GetLogs(pods.Items[0].Name, &corev1.PodLogOptions{
		Container: agentContainerName,
	})
	stream, err := req.Stream(ctx)
	if err != nil {
		return nil
	}
	defer stream.Close()

	var buf bytes.Buffer
	if _, err = buf.ReadFrom(stream); err != nil {
		return nil
	}
	return buf.Bytes()
}

// watchJob polls the Job status until it completes or fails.
//
// The watch window deliberately extends past ActiveDeadlineSeconds
// by watcherGracePeriod so we observe the kubelet's deadline-failure
// condition AFTER the deadline fires (the Job controller marks the
// failure asynchronously — without grace, the final tick can land
// before the failure is observable and OnFailure would be silently
// skipped, leaving the run non-terminal).
//
// If the watcher exhausts its window without seeing a terminal Job
// condition — kube-apiserver unreachable the whole time, Job
// controller wedged, Job deleted out from under us via TTL or
// operator cleanup — we exit silently. We deliberately do NOT call
// OnFailure on exhaustion: the agent's own terminal-status write is
// the source of truth (it owns Save → Complete or Save → Fail
// through StatusReporter), ActiveDeadlineSeconds on the Job means
// the kubelet will kill the pod if it runs over, and a watcher that
// "fails the run from observability loss" was found to corrupt
// successful and cancelled runs in observable degraded scenarios
// (codex review rounds 10-13). When the agent is reachable, its
// own terminal-status writes are correct; when it is not, leaving
// the run in `running` is the safer outcome — an operator can see
// the stuck run and intervene.
func (r *KubernetesRunner) watchJob(jobName, runID string, onFailure func(string, string)) {
	ctx := context.Background()
	// Poll every watchTickInterval for the full watch window
	// (JobTimeoutHours hours + grace). Grace gives K8s time to
	// observe its own deadline and surface the failure condition
	// to our Get call.
	tickInterval := watchTickInterval
	total := watchTotalWindow(r.config.JobTimeoutHours)
	maxTicks := int(total / tickInterval)
	if maxTicks < 1 {
		maxTicks = 1
	}
	ticker := newTicker(tickInterval, maxTicks)

	for range ticker {
		job, err := r.client.BatchV1().Jobs(r.config.Namespace).Get(ctx, jobName, metav1.GetOptions{})
		if err != nil {
			apilog.WithFields(apilog.Fields{
				"job": jobName, "error": err.Error(),
			}).Warn("Failed to get Job status")
			continue
		}

		// Check for failure conditions
		for _, cond := range job.Status.Conditions {
			if cond.Type == batchv1.JobFailed && cond.Status == corev1.ConditionTrue {
				// Scoped to this attempt's Job, not the run — a resumed run's
				// previous Job lingers for its TTL under the same run-id.
				errMsg := r.jobFailureMessage(ctx, job)
				if errMsg == "" {
					errMsg = jobConditionMessage(cond)
				}

				apilog.WithFields(apilog.Fields{
					"job": jobName, "run_id": runID, "error": errMsg,
				}).Error("Agent K8s Job failed — updating run status")
				onFailure(runID, errMsg)
				return
			}
			if cond.Type == batchv1.JobComplete && cond.Status == corev1.ConditionTrue {
				return // completed successfully
			}
		}

		// Also check if the Job has been running too long (safety net)
		if job.Status.Failed > 0 {
			errMsg := r.jobFailureMessage(ctx, job)
			if errMsg == "" {
				errMsg = "K8s Job failed (container exited with error)"
			}
			onFailure(runID, errMsg)
			return
		}
		if job.Status.Succeeded > 0 {
			return
		}
	}

	// Watcher exhausted its full window without seeing a terminal
	// Job condition. We exit silently here on purpose — see the
	// function comment for the design rationale. The agent's own
	// terminal-status write is authoritative; calling OnFailure
	// from here would corrupt successful and cancelled runs in
	// degraded observability scenarios.
	apilog.WithFields(apilog.Fields{
		"job": jobName, "run_id": runID,
	}).Warn("K8s Job watcher exhausted without observing a terminal condition; leaving terminal-status decision to the agent")
}

// jobFailureMessage says why a Job failed, for every path that asks.
//
// One function because the rule has two halves that must not be applied in
// only some places: a Job whose own condition names a KILL is authoritative
// and nothing in the pod improves on it — the container was stopped from
// outside, so its last log line is what the agent happened to be doing — while
// for any other failure the pod's own account is the point of looking. The
// watcher had that rule and the three synchronous runners did not, so an
// index or validation job that overran its deadline reported an unrelated
// earlier application error instead of DeadlineExceeded.
//
// Returns "" when neither the Job nor the pod explains anything; callers
// supply their own default, since "test connection job failed" and
// "index-schema job failed" are not interchangeable.
func (r *KubernetesRunner) jobFailureMessage(ctx context.Context, job *batchv1.Job) string {
	if job == nil {
		return ""
	}

	// A kill named on EITHER condition. The controller publishes
	// JobFailureTarget first and the terminal JobFailed after it, and every
	// caller here polls Status.Failed — which the pod's own termination moves
	// before either — so there is a window in which the authoritative reason
	// exists only on the interim condition. Looking at JobFailed alone let a
	// poll land in that window, fall through to the pod, and record an
	// unrelated earlier application error for a deadline kill.
	for _, cond := range job.Status.Conditions {
		if cond.Status != corev1.ConditionTrue {
			continue
		}
		if cond.Type != batchv1.JobFailed && cond.Type != batchv1.JobFailureTarget {
			continue
		}
		if namesAKill(cond.Reason) {
			return jobConditionMessage(cond)
		}
	}

	// Otherwise the pod's own account, which is the point of reading it.
	if podErr := r.getPodErrorMessage(ctx, job.Name); podErr != "" {
		return podErr
	}

	// Then the terminal condition's own wording, when there is one.
	// Deliberately not JobFailureTarget's: an interim condition with no kill
	// reason says only that a failure is coming, and the terminal condition
	// that follows will say it better.
	for _, cond := range job.Status.Conditions {
		if cond.Type == batchv1.JobFailed && cond.Status == corev1.ConditionTrue {
			return jobConditionMessage(cond)
		}
	}
	return ""
}

// jobConditionMessage renders a Job's own failure condition.
func jobConditionMessage(cond batchv1.JobCondition) string {
	if cond.Reason != "" {
		return fmt.Sprintf("K8s Job failed (%s): %s", cond.Reason, cond.Message)
	}
	return fmt.Sprintf("K8s Job failed: %s", cond.Message)
}

// getPodErrorMessage extracts the error message from the failed pod's
// termination message, for ONE Job.
//
// Selected by `job-name`, not by `run-id`, for two reasons:
//
//   - A resumed run's previous Job deliberately survives for its TTL and
//     carries the SAME run-id label as the live attempt, so a run-id
//     selector can return the earlier attempt's pod and record its error
//     against this attempt's failure.
//   - Three of this function's call sites already passed a Job name into
//     what was a run-id selector, so they matched nothing and silently
//     returned "" — the diagnostic they exist to produce never appeared.
//     Taking the Job name makes those correct by construction.
//
// The Job name carries the attempt suffix, so it is attempt-specific, and it
// is the same selector the log-streaming path already uses.
func (r *KubernetesRunner) getPodErrorMessage(ctx context.Context, jobName string) string {
	pods, err := r.client.CoreV1().Pods(r.config.Namespace).List(ctx, metav1.ListOptions{
		LabelSelector: fmt.Sprintf("job-name=%s", jobName),
	})
	if err != nil || len(pods.Items) == 0 {
		return ""
	}

	pod := pods.Items[0]

	// 1. A kill named at POD level. Kubernetes does not put every kill in the
	// container's terminated reason: an eviction sets pod.Status.Reason to
	// `Evicted` (with the node pressure in pod.Status.Message), and a
	// deadline kill sets `DeadlineExceeded` there, while the container's own
	// reason stays the generic `Error`. Reading only the container status
	// would diagnose an evicted or timed-out agent from an unrelated earlier
	// line of its log.
	if namesAKill(pod.Status.Reason) {
		if msg := strings.TrimSpace(pod.Status.Message); msg != "" {
			return fmt.Sprintf("Pod terminated (%s): %s", pod.Status.Reason, msg)
		}
		return "Pod terminated: " + pod.Status.Reason
	}

	// The AGENT's container, by name. A namespace with an injected sidecar has
	// more than one, and the first with a non-zero exit is not necessarily the
	// one that matters: taking it would pair a sidecar's exit status with the
	// agent's log tail and report the result as the run's failure.
	agent := containerStatus(pod, agentContainerName)
	if agent != nil && agent.State.Terminated != nil && agent.State.Terminated.ExitCode != 0 {
		term := agent.State.Terminated

		// 2. A kill named at CONTAINER level — in practice OOMKilled, the one
		// kill Kubernetes records here. The container was running and
		// something outside it stopped it, so its own output describes what it
		// was doing, not why it stopped, and the reason is the only record of
		// the kill. It is also the case the termination-message policy makes
		// worst: the agent is SIGKILLed mid-write, so it never logs the kill,
		// but it has logged plenty before it and the kubelet attaches THAT as
		// the message. Parsing it returns an unrelated earlier line or a bare
		// SIGKILL, losing the one word that says to raise the memory limit.
		if namesAKill(term.Reason) {
			return containerExitSummary(term)
		}

		// 3. A container that never ran. Here the message is not agent output
		// at all — it is the runtime's own diagnosis ("exec format error" on a
		// wrong-architecture image, a permission error on the entrypoint) —
		// and there is no log behind it. Returned verbatim, because
		// extractErrorMessage is built for the agent's line-structured zap
		// output: it keeps the last line and truncates at 200 bytes, which on
		// a containerd or runc error means dropping the prefix that says which
		// step failed, or the actionable half of a long one.
		if neverRan(term.Reason) {
			if msg := strings.TrimSpace(term.Message); msg != "" {
				return msg
			}
		}

		exitErr := exitStatusError(int64(term.ExitCode))

		// 4. The container's own output, from the termination message. Under
		// TerminationMessageFallbackToLogsOnError (set in buildJob) this is a
		// raw log tail, so it is parsed rather than pasted — pasting it would
		// put a few hundred lines of INFO into the run's error field and bury
		// the one line that says why. extractErrorMessage returns a short
		// hand-written message unchanged, so a job that writes its own
		// /dev/termination-log still reads the way it did.
		//
		// Taken only when it EXPLAINS something. The kubelet caps this
		// fallback at the last ~2 KiB / 80 lines, which a long provider error
		// or a panic's stack overruns — leaving a non-empty message that is
		// only a trailing fragment, with the FATAL line that preceded it cut
		// off. Returning that unconditionally would hand the run a stack frame
		// as its reason and never consult the wider window below.
		trimmedMsg := strings.TrimSpace(term.Message)
		if trimmedMsg != "" && explainsItself(trimmedMsg) {
			return extractErrorMessage(trimmedMsg, exitErr)
		}

		// 5. The same output through the pod log: 200 lines against the
		// kubelet's 80, and the only source at all when no message was
		// attached (a kubelet that lost it, a Job created before this release
		// and still within its TTL).
		if logs := r.tailPodLogs(ctx, pod.Name); logs != "" && (trimmedMsg == "" || explainsItself(logs)) {
			// Deliberately WITHOUT the tail itself. The agent's output is a
			// warehouse driver's output too, and a driver can quote the
			// connection string it failed to parse, password included — which
			// is why listingFailureClass in the schema-index handler logs a
			// failure CLASS and never the driver's message. This path serves
			// RunSync, i.e. the warehouse connection test, so it is the same
			// text. The recovered message is returned to the caller and lands
			// on the run, where it belongs; the log gets the fact that a
			// recovery was needed, which is the part an operator acts on.
			//
			// The returned message is NOT redacted, here or in the Docker and
			// subprocess runners that share extractErrorMessage — tracked as
			// #677, because deciding what to redact changes what every failed
			// run records in every mode.
			apilog.WithFields(apilog.Fields{
				"job": jobName, "pod": pod.Name, "exit_code": term.ExitCode,
				"had_termination_message": trimmedMsg != "",
			}).Warn("Agent pod exited non-zero; recovered its reason from the pod log")
			return extractErrorMessage(logs, exitErr)
		}

		// 6. Neither source explained anything, but the message is still the
		// closest thing to the container's own account — a bare stderr write,
		// a panic whose stack is all that survived the cap.
		if trimmedMsg != "" {
			return extractErrorMessage(trimmedMsg, exitErr)
		}

		// 7. Nothing usable: no kill, no message, no readable log.
		return containerExitSummary(term)
	}

	// The agent is not what failed. Something else in the pod exited non-zero
	// — a sidecar — and the agent's log cannot explain another container's
	// exit, so it is reported as itself rather than recovered from.
	for i := range pod.Status.ContainerStatuses {
		cs := &pod.Status.ContainerStatuses[i]
		if cs.Name == agentContainerName || cs.State.Terminated == nil || cs.State.Terminated.ExitCode == 0 {
			continue
		}
		return fmt.Sprintf("Container %s exited with code %d: %s",
			cs.Name, cs.State.Terminated.ExitCode, cs.State.Terminated.Reason)
	}
	return ""
}

// containerStatus returns one container's status by name, or nil.
func containerStatus(pod corev1.Pod, name string) *corev1.ContainerStatus {
	for i := range pod.Status.ContainerStatuses {
		if pod.Status.ContainerStatuses[i].Name == name {
			return &pod.Status.ContainerStatuses[i]
		}
	}
	return nil
}

// namesAKill reports whether a Kubernetes reason names a kill of a RUNNING
// workload — the case where the workload's own output cannot explain its end,
// because what ended it was outside the process.
//
// Matched against whichever field carries it, because Kubernetes does not use
// one: `OOMKilled` is the container's terminated reason, `Evicted` is the
// pod's status reason, and `DeadlineExceeded` appears as the pod's status
// reason and as the Job condition's. Checking only one field is how two of
// these became unreachable.
//
// Deliberately a short allow-list. A reason outside it is either generic
// (`Error`, which every non-zero exit gets, and `BackoffLimitExceeded`, which
// only says a pod failed) or a container that never started, whose message
// carries the runtime's own diagnosis — all better served by the workload's
// own output than by the word.
func namesAKill(reason string) bool {
	switch reason {
	case "OOMKilled", "DeadlineExceeded", "Evicted":
		return true
	default:
		return false
	}
}

// neverRan reports whether a terminated reason means the container failed
// before its entrypoint executed, so its termination message is the container
// runtime's diagnosis rather than anything the agent wrote.
func neverRan(reason string) bool {
	switch reason {
	case "ContainerCannotRun", "StartError":
		return true
	default:
		return false
	}
}

// containerExitSummary is what we say about a container exit when nothing the
// container wrote explains it: the exit code and the kubelet's reason.
func containerExitSummary(term *corev1.ContainerStateTerminated) string {
	return fmt.Sprintf("Container exited with code %d: %s", term.ExitCode, term.Reason)
}

// podLogTail reads the last podLogTailLines lines of a pod's log. A package
// var, not a method, because client-go's fake clientset answers GetLogs with a
// canned non-empty body no matter what — so the one case this fallback exists
// for, a pod whose log cannot be read, is not expressible against the fake.
// Production callers never reassign it.
var podLogTail = func(ctx context.Context, client kubernetes.Interface, namespace, podName string) (string, error) {
	tailLines := int64(podLogTailLines)
	// TailLines, not LimitBytes: LimitBytes truncates from the FRONT, which
	// would cut off the FATAL line at the end — the only line that matters
	// here. TailLines is also what bounds this read: the response is at most
	// that many lines, so readTail terminates without needing a ceiling of
	// its own, and it holds only the last errorTailBytes of them at a time.
	req := client.CoreV1().Pods(namespace).GetLogs(podName, &corev1.PodLogOptions{
		Container: agentContainerName,
		TailLines: &tailLines,
	})
	stream, err := req.Stream(ctx)
	if err != nil {
		return "", err
	}
	defer stream.Close()

	return readTail(stream, errorTailBytes)
}

// readTail returns the last max bytes of r.
//
// A rolling window, not an io.LimitReader. A LimitReader stops after the first
// max bytes, so a 200-line response longer than the budget would be cut off at
// its START and the failure — which is at the end — never read at all. That is
// the same mistake LimitBytes would have made, one layer further in.
func readTail(r io.Reader, max int) (string, error) {
	buf := make([]byte, 0, max)
	chunk := make([]byte, 32*1024)
	for {
		n, readErr := r.Read(chunk)
		if n > 0 {
			buf = append(buf, chunk[:n]...)
			if len(buf) > max {
				// copy, not re-slice: the window has to stay at the head of
				// the backing array or it grows without bound.
				copy(buf, buf[len(buf)-max:])
				buf = buf[:max]
			}
		}
		if readErr == io.EOF {
			return string(buf), nil
		}
		if readErr != nil {
			return "", readErr
		}
	}
}

// podLogTailLines is how many trailing log lines the fallback asks for. Enough
// to hold the agent's zap stack around a fatal, small enough that the request
// stays cheap on a pod that logged for hours.
const podLogTailLines = 200

// podLogTailTimeout bounds the diagnostic log read. Generous for a 200-line
// fetch and short enough that a stalled read cannot hold up the failure
// report that depends on it.
const podLogTailTimeout = 15 * time.Second

// tailPodLogs returns the tail of a pod's log, capped at errorTailBytes and
// trimmed to whole lines, or "" when it cannot be read.
//
// Deliberately separate from readPodLogs, which reads the log WHOLE because
// RunSync returns it to the caller. This one feeds an error message, so it is
// bounded on both axes.
func (r *KubernetesRunner) tailPodLogs(ctx context.Context, podName string) string {
	// Its own deadline, because the caller's may be context.Background():
	// watchJob runs detached from any request, and the in-cluster client sets
	// no per-request timeout. A kubelet or log stream that stalls would then
	// block here for ever, and the caller is the path that reports the
	// failure — so a log we cannot read would leave a crashed run
	// non-terminal, which is strictly worse than the failure being less
	// legible. The exit summary is always available as the answer.
	ctx, cancel := context.WithTimeout(ctx, podLogTailTimeout)
	defer cancel()

	out, err := podLogTail(ctx, r.client, r.config.Namespace, podName)
	if err != nil {
		apilog.WithFields(apilog.Fields{
			"pod": podName, "error": err.Error(),
		}).Warn("Could not read the agent pod's log tail for the failure message")
		return ""
	}
	if len(out) > errorTailBytes {
		// Keep the END (that is where the failure is) and drop the partial
		// first line the cut leaves behind.
		out = out[len(out)-errorTailBytes:]
		if i := strings.IndexByte(out, '\n'); i >= 0 {
			out = out[i+1:]
		}
	}
	return out
}

// newTicker creates a channel that ticks every interval, up to maxTicks times.
func newTicker(interval time.Duration, maxTicks int) <-chan struct{} {
	ch := make(chan struct{})
	go func() {
		defer close(ch)
		for i := 0; i < maxTicks; i++ {
			time.Sleep(interval)
			ch <- struct{}{}
		}
	}()
	return ch
}

// Cancel deletes the run's Job(s) by LABEL rather than by deriving a name.
//
// Deriving the name stopped being safe the moment a resumed attempt got a
// suffixed one: Cancel would compute the attempt-1 name, 404, and report
// failure — so "Cancel remains a terminal hard-kill" would have quietly
// stopped being true for exactly the runs this feature creates. The run-id
// label is already on every Job and is attempt-agnostic, which is also what
// the Docker runner's Cancel does.
//
// A non-resumed run has exactly one matching Job, so behaviour there is
// unchanged — including the "no such Job" error, which callers rely on to
// tell a cancelled-while-running run from one that had already exited.
func (r *KubernetesRunner) Cancel(ctx context.Context, runID string) error {
	selector := "run-id=" + runID
	jobs, err := r.client.BatchV1().Jobs(r.config.Namespace).List(ctx, metav1.ListOptions{
		LabelSelector: selector,
	})
	if err != nil {
		apilog.WithFields(apilog.Fields{
			"selector": selector, "error": err.Error(),
		}).Warn("Failed to list K8s Jobs for cancel")
		return fmt.Errorf("failed to list K8s Jobs for run %s: %w", runID, err)
	}
	if len(jobs.Items) == 0 {
		return fmt.Errorf("no K8s Job found for run %s", runID)
	}

	propagation := metav1.DeletePropagationForeground
	var firstErr error
	for _, job := range jobs.Items {
		if err := r.client.BatchV1().Jobs(r.config.Namespace).Delete(ctx, job.Name, metav1.DeleteOptions{
			PropagationPolicy: &propagation,
		}); err != nil {
			apilog.WithFields(apilog.Fields{
				"job": job.Name, "error": err.Error(),
			}).Warn("Failed to delete K8s Job")
			if firstErr == nil {
				firstErr = fmt.Errorf("failed to delete K8s Job %s: %w", job.Name, err)
			}
			continue
		}
		apilog.WithFields(apilog.Fields{
			"job": job.Name, "run_id": runID,
		}).Info("K8s Job deleted (discovery cancelled)")
	}
	return firstErr
}
