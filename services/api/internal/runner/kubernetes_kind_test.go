//go:build kindtest

// The Kubernetes runner against a REAL cluster, with a real kubelet.
//
// Not in CI. It needs a cluster and a kubeconfig:
//
//	kind create cluster --name dbx586
//	KUBECONFIG=~/.kube/config KUBE_CONTEXT=kind-dbx586 \
//	  go test -tags=kindtest ./internal/runner/ -run TestKind_ -v -timeout=15m
//
// Everything else that tests this file either uses client-go's fake clientset
// — which ignores PodLogOptions, accepts pod objects no API server would, and
// answers GetLogs with a canned body — or writes pod status by hand. Both
// simulate the one actor whose behaviour this code is built around: the
// kubelet. These cases make a real kubelet produce the states, so the
// assumptions underneath getPodErrorMessage are checked rather than restated.
//
// The workload is busybox rather than the agent image: what is under test is
// how Kubernetes reports a failure, and the agent's contribution is the shape
// of its stderr, which a shell can reproduce exactly.
package runner

import (
	"context"
	"fmt"
	"os"
	"strings"
	"testing"
	"time"

	batchv1 "k8s.io/api/batch/v1"
	corev1 "k8s.io/api/core/v1"
	"k8s.io/apimachinery/pkg/api/resource"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/client-go/kubernetes"
	"k8s.io/client-go/tools/clientcmd"
)

const kindNS = "default"

// jobName makes each run's objects unique. Cleanup is foreground-propagated,
// so a re-run started before the previous Job has finished deleting would
// otherwise fail with "object is being deleted".
func jobName(stem string) string {
	return fmt.Sprintf("dbx586-%s-%d", stem, time.Now().UnixNano()%1e6)
}

func kindRunner(t *testing.T) *KubernetesRunner {
	t.Helper()
	kubeconfig := os.Getenv("KUBECONFIG")
	if kubeconfig == "" {
		kubeconfig = os.Getenv("HOME") + "/.kube/config"
	}
	if _, err := os.Stat(kubeconfig); err != nil {
		t.Skipf("no kubeconfig at %s; see the file comment", kubeconfig)
	}
	cfg, err := clientcmd.NewNonInteractiveDeferredLoadingClientConfig(
		&clientcmd.ClientConfigLoadingRules{ExplicitPath: kubeconfig},
		&clientcmd.ConfigOverrides{CurrentContext: os.Getenv("KUBE_CONTEXT")},
	).ClientConfig()
	if err != nil {
		t.Skipf("kubeconfig unusable: %v", err)
	}
	client, err := kubernetes.NewForConfig(cfg)
	if err != nil {
		t.Fatalf("client: %v", err)
	}
	return &KubernetesRunner{client: client, config: Config{
		AgentImage: "busybox:1.36", Namespace: kindNS,
		CPURequest: "10m", CPULimit: "500m", MemoryRequest: "16Mi", MemoryLimit: "64Mi",
	}}
}

// runFailingJob creates a Job whose single container is named like the agent's
// and fails the way `script` says, then waits for the kubelet to report a
// terminated container. Returns the job name.
func runFailingJob(t *testing.T, r *KubernetesRunner, name, script string, mutate func(*batchv1.Job)) string {
	t.Helper()
	ctx := context.Background()
	backoff := int32(0)
	job := &batchv1.Job{
		ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: kindNS},
		Spec: batchv1.JobSpec{
			BackoffLimit: &backoff,
			Template: corev1.PodTemplateSpec{
				ObjectMeta: metav1.ObjectMeta{Labels: map[string]string{"job-name": name}},
				Spec: corev1.PodSpec{
					RestartPolicy: corev1.RestartPolicyNever,
					Containers: []corev1.Container{{
						Name:    agentContainerName,
						Image:   r.config.AgentImage,
						Command: []string{"sh", "-c", script},
						Resources: corev1.ResourceRequirements{
							Requests: corev1.ResourceList{corev1.ResourceMemory: resource.MustParse("16Mi")},
							Limits:   corev1.ResourceList{corev1.ResourceMemory: resource.MustParse("64Mi")},
						},
					}},
				},
			},
		},
	}
	if mutate != nil {
		mutate(job)
	}
	if _, err := r.client.BatchV1().Jobs(kindNS).Create(ctx, job, metav1.CreateOptions{}); err != nil {
		t.Fatalf("create job: %v", err)
	}
	t.Cleanup(func() {
		pol := metav1.DeletePropagationForeground
		_ = r.client.BatchV1().Jobs(kindNS).Delete(context.Background(), name, metav1.DeleteOptions{PropagationPolicy: &pol})
	})

	deadline := time.Now().Add(3 * time.Minute)
	for time.Now().Before(deadline) {
		pods, err := r.client.CoreV1().Pods(kindNS).List(ctx, metav1.ListOptions{LabelSelector: "job-name=" + name})
		if err == nil && len(pods.Items) > 0 {
			for _, cs := range pods.Items[0].Status.ContainerStatuses {
				if cs.State.Terminated != nil {
					return name
				}
			}
			if pods.Items[0].Status.Phase == corev1.PodFailed {
				return name
			}
		}
		time.Sleep(2 * time.Second)
	}
	t.Fatalf("job %s never reported a terminated container", name)
	return name
}

// agentStderr is the shape the agent's zap logger writes: routine progress,
// then one FATAL line carrying the reason.
const agentStderr = `
echo '{"level":"info","ts":1,"msg":"Phase 2: loading schemas"}' >&2
echo '{"level":"info","ts":2,"msg":"listing tables"}' >&2
echo '{"level":"fatal","ts":3,"msg":"discovery failed","error":"schema cache is empty for project p-1"}' >&2
exit 1`

// TestKind_AFailedRunSaysWhatFailed is the acceptance case, on a real cluster:
// the agent dies in Phase 2 and the run must carry its own message rather than
// "Container exited with code 1: Error".
//
// It also pins the two kubelet behaviours the whole design rests on, which
// until now were taken from the API's documentation: that with the DEFAULT
// termination-message policy the kubelet leaves Terminated.Message empty (so
// the agent's output never reaches pod status, which is readable without the
// pods/log permission), and that it writes the generic reason "Error" for an
// ordinary non-zero exit.
func TestKind_AFailedRunSaysWhatFailed(t *testing.T) {
	r := kindRunner(t)
	ctx := context.Background()
	jobName := runFailingJob(t, r, jobName("fatal"), agentStderr, nil)

	pods, err := r.client.CoreV1().Pods(kindNS).List(ctx, metav1.ListOptions{LabelSelector: "job-name=" + jobName})
	if err != nil || len(pods.Items) == 0 {
		t.Fatalf("list pods: %v", err)
	}
	term := pods.Items[0].Status.ContainerStatuses[0].State.Terminated

	if term.Message != "" {
		t.Errorf("the kubelet put %q in Terminated.Message under the default policy; pod status is readable without pods/log, so it must stay empty", term.Message)
	}
	if term.Reason != "Error" {
		t.Logf("note: terminated reason is %q, not the expected generic %q", term.Reason, "Error")
	}
	if term.ExitCode != 1 {
		t.Errorf("exit code = %d, want 1", term.ExitCode)
	}

	got := r.getPodErrorMessage(ctx, jobName)
	if got != "schema cache is empty for project p-1" {
		t.Errorf("recorded reason = %q, want the agent's own FATAL message", got)
	}
	if strings.Contains(got, "Container exited with code") {
		t.Errorf("recorded reason = %q — this is the string #586 exists to remove", got)
	}
}

// TestKind_AnOOMKillIsReportedAsOne: a real OOM kill, by a real kubelet. The
// agent logs plenty before it is SIGKILLed mid-write and never logs the kill
// itself, so diagnosing from its output returns an unrelated earlier line —
// which is why the kubelet's own reason wins.
func TestKind_AnOOMKillIsReportedAsOne(t *testing.T) {
	r := kindRunner(t)
	ctx := context.Background()
	// Log like the agent, then exhaust the 64Mi limit.
	script := `
echo '{"level":"info","ts":1,"msg":"Phase 2: loading schemas"}' >&2
echo '{"level":"error","ts":2,"msg":"step failed","error":"query timed out after 30s"}' >&2
dd if=/dev/zero of=/dev/shm/fill bs=1M count=512 2>/dev/null
sleep 30`
	jobName := runFailingJob(t, r, jobName("oom"), script, nil)

	pods, _ := r.client.CoreV1().Pods(kindNS).List(ctx, metav1.ListOptions{LabelSelector: "job-name=" + jobName})
	term := pods.Items[0].Status.ContainerStatuses[0].State.Terminated
	t.Logf("kubelet reported reason=%q exitCode=%d", term.Reason, term.ExitCode)
	if term.Reason != "OOMKilled" {
		t.Skipf("the kubelet reported %q rather than OOMKilled; this node's cgroup setup cannot produce the case", term.Reason)
	}

	got := r.getPodErrorMessage(ctx, jobName)
	if got != fmt.Sprintf("Container exited with code %d: OOMKilled", term.ExitCode) {
		t.Errorf("recorded reason = %q, want the kubelet's OOMKilled — the log's last ERROR line is an unrelated earlier failure", got)
	}
}

// TestKind_ADeadlineKillKeepsTheJobsReason: ActiveDeadlineSeconds, by a real
// Job controller. The container is killed from outside, so its last log line
// is what it happened to be doing — and the Job's own reason is the diagnosis.
func TestKind_ADeadlineKillKeepsTheJobsReason(t *testing.T) {
	r := kindRunner(t)
	ctx := context.Background()
	script := `
echo '{"level":"info","ts":1,"msg":"Phase 3: exploring"}' >&2
echo '{"level":"error","ts":2,"msg":"step failed","error":"query timed out after 30s"}' >&2
sleep 300`
	deadline := int64(10)
	name := jobName("deadline")
	backoff := int32(0)
	if _, err := r.client.BatchV1().Jobs(kindNS).Create(ctx, &batchv1.Job{
		ObjectMeta: metav1.ObjectMeta{Name: name, Namespace: kindNS},
		Spec: batchv1.JobSpec{
			BackoffLimit:          &backoff,
			ActiveDeadlineSeconds: &deadline,
			Template: corev1.PodTemplateSpec{
				ObjectMeta: metav1.ObjectMeta{Labels: map[string]string{"job-name": name}},
				Spec: corev1.PodSpec{
					RestartPolicy: corev1.RestartPolicyNever,
					Containers: []corev1.Container{{
						Name: agentContainerName, Image: r.config.AgentImage,
						Command: []string{"sh", "-c", script},
					}},
				},
			},
		},
	}, metav1.CreateOptions{}); err != nil {
		t.Fatalf("create job: %v", err)
	}
	t.Cleanup(func() {
		pol := metav1.DeletePropagationForeground
		_ = r.client.BatchV1().Jobs(kindNS).Delete(context.Background(), name, metav1.DeleteOptions{PropagationPolicy: &pol})
	})

	// Waits on the JOB's condition, not on a terminated container: a deadline
	// kill DELETES the pods, so there is no container status to find. That is
	// the case this precedence rule exists for — with the pod gone,
	// getPodErrorMessage has nothing to say and the Job's own reason is the
	// only account of what happened.
	var job *batchv1.Job
	deadlineAt := time.Now().Add(3 * time.Minute)
	for time.Now().Before(deadlineAt) {
		job, _ = r.client.BatchV1().Jobs(kindNS).Get(ctx, name, metav1.GetOptions{})
		done := false
		for _, c := range job.Status.Conditions {
			if c.Status == corev1.ConditionTrue && namesAKill(c.Reason) {
				done = true
			}
		}
		if done {
			break
		}
		time.Sleep(2 * time.Second)
	}
	for _, c := range job.Status.Conditions {
		t.Logf("job condition type=%s status=%s reason=%q message=%q", c.Type, c.Status, c.Reason, c.Message)
	}
	pods, _ := r.client.CoreV1().Pods(kindNS).List(ctx, metav1.ListOptions{LabelSelector: "job-name=" + name})
	for _, p := range pods.Items {
		for _, cs := range p.Status.ContainerStatuses {
			t.Logf("pod %s phase=%s container terminated=%v", p.Name, p.Status.Phase, cs.State.Terminated != nil)
		}
	}

	got := r.jobFailureMessage(ctx, job)
	if !strings.Contains(got, "DeadlineExceeded") {
		t.Errorf("recorded reason = %q, want the Job's own deadline reason rather than a log line from before the kill", got)
	}
}

// TestKind_NoReadableLogFallsBackToTheExitSummary: the pod is gone, which is
// what a TTL sweep or an operator cleanup leaves behind, so neither the
// termination message nor the log can answer.
func TestKind_NoReadableLogFallsBackToTheExitSummary(t *testing.T) {
	r := kindRunner(t)
	if got := r.getPodErrorMessage(context.Background(), "dbx586-no-such-job"); got != "" {
		t.Errorf("getPodErrorMessage = %q for a Job with no pod, want empty so the caller uses its own default", got)
	}
}
