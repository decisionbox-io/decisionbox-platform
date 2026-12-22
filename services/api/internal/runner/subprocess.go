package runner

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"regexp"
	"strings"
	"sync"

	apilog "github.com/decisionbox-io/decisionbox/services/api/internal/log"
)

// SubprocessRunner spawns the agent as a local subprocess.
// Default mode for local development — agent binary must be in PATH.
type SubprocessRunner struct {
	mu sync.Mutex
	// processes is keyed by run id and then by ATTEMPT, because a resume
	// re-enters the same run id while the previous attempt's process can
	// still be alive — the agent writes its own `failed` status before it
	// exits, and an operator resuming inside that window leaves two agents
	// up for one run.
	//
	// Keyed by run id alone, the newer attempt overwrote the older entry and
	// whichever wait goroutine finished first deleted the survivor, so
	// Cancel could report success with an agent still running. Cancel is
	// documented as a terminal hard-kill, which it then was not.
	processes map[string]map[int]*os.Process
}

func NewSubprocessRunner() *SubprocessRunner {
	apilog.Info("Runner mode: subprocess (local dev)")
	return &SubprocessRunner{
		processes: make(map[string]map[int]*os.Process),
	}
}

// attemptKey normalises the attempt an entry is filed under. 0 and 1 both
// mean "first attempt", matching RunOptions.Attempt and discoveryJobName.
func attemptKey(attempt int) int {
	if attempt < 1 {
		return 1
	}
	return attempt
}

func (r *SubprocessRunner) Run(ctx context.Context, opts RunOptions) error {
	args := discoveryArgs(opts)

	cmd := exec.Command("decisionbox-agent", args...) //nolint:gosec // controlled binary name
	cmd.Env = append(os.Environ(),
		"MONGODB_URI="+getEnv("MONGODB_URI", "mongodb://localhost:27017"),
		"MONGODB_DB="+getEnv("MONGODB_DB", "decisionbox"),
	)

	// Live-tail the agent's stderr to the API stderr (so operators
	// watching the API log see structured agent debug output in real
	// time) while also keeping a rolling tail buffer so a non-zero
	// exit can still surface the last error message.
	stderrPipe, err := cmd.StderrPipe()
	if err != nil {
		return fmt.Errorf("agent stderr pipe: %w", err)
	}

	if err := cmd.Start(); err != nil {
		apilog.WithFields(apilog.Fields{
			"run_id": opts.RunID, "error": err.Error(),
		}).Error("Failed to start agent subprocess")
		return err
	}

	apilog.WithFields(apilog.Fields{
		"run_id":     opts.RunID,
		"project_id": opts.ProjectID,
		"pid":        cmd.Process.Pid,
		"areas":      opts.Areas,
		"max_steps":  opts.MaxSteps,
	}).Info("Agent subprocess started")

	attempt := attemptKey(opts.Attempt)
	r.mu.Lock()
	if r.processes[opts.RunID] == nil {
		r.processes[opts.RunID] = make(map[int]*os.Process)
	}
	r.processes[opts.RunID][attempt] = cmd.Process
	r.mu.Unlock()

	// Rolling tail buffer — capped so a runaway log volume can't blow
	// API memory while we still keep enough context for an
	// extractErrorMessage call after a non-zero exit.
	const tailCap = 64 * 1024
	var tail bytes.Buffer
	tail.Grow(tailCap)

	prefix := fmt.Sprintf("[agent %s] ", opts.RunID)
	pumpDone := make(chan struct{})
	go func() {
		defer close(pumpDone)
		scanner := bufio.NewScanner(stderrPipe)
		// Bump buffer for long zap JSON log lines (default is 64KiB).
		scanner.Buffer(make([]byte, 0, 128*1024), 512*1024)
		for scanner.Scan() {
			line := scanner.Bytes()
			_, _ = io.WriteString(os.Stderr, prefix)
			_, _ = os.Stderr.Write(line)
			_, _ = os.Stderr.Write([]byte{'\n'})
			if tail.Len()+len(line)+1 > tailCap {
				tail.Reset()
			}
			tail.Write(line)
			tail.WriteByte('\n')
		}
	}()

	// Wait in background, handle failure
	go func() {
		err := cmd.Wait()
		<-pumpDone
		// Only THIS attempt's entry. Deleting by run id would drop a
		// newer attempt's live process along with it.
		r.mu.Lock()
		if byAttempt := r.processes[opts.RunID]; byAttempt != nil {
			delete(byAttempt, attempt)
			if len(byAttempt) == 0 {
				delete(r.processes, opts.RunID)
			}
		}
		r.mu.Unlock()

		if err != nil {
			errMsg := extractErrorMessage(tail.String(), err)
			apilog.WithFields(apilog.Fields{
				"run_id": opts.RunID, "error": errMsg,
			}).Warn("Agent subprocess exited with error")

			if opts.OnFailure != nil {
				opts.OnFailure(opts.RunID, errMsg)
			}
		} else {
			apilog.WithField("run_id", opts.RunID).Info("Agent subprocess completed")
		}
	}()

	return nil
}

func (r *SubprocessRunner) RunSync(ctx context.Context, opts RunSyncOptions) (*RunSyncResult, error) {
	args := append([]string{"--project-id", opts.ProjectID}, opts.Args...)

	cmd := exec.CommandContext(ctx, "decisionbox-agent", args...) //nolint:gosec // controlled binary name
	cmd.Env = append(os.Environ(),
		"MONGODB_URI="+getEnv("MONGODB_URI", "mongodb://localhost:27017"),
		"MONGODB_DB="+getEnv("MONGODB_DB", "decisionbox"),
	)

	var stderr bytes.Buffer
	cmd.Stderr = &stderr

	output, err := cmd.Output()
	if err != nil {
		return &RunSyncResult{
			Output: output,
			Error:  extractErrorMessage(stderr.String(), err),
		}, err
	}

	return &RunSyncResult{Output: output}, nil
}

// RunIndexSchema executes the agent in schema-indexing mode and blocks
// until it exits. Unlike Run (which backgrounds the agent and reports
// failure via a callback), indexing runs are owned by the single-node
// worker loop in the API — it needs the exit code synchronously to
// decide whether to flip the project's schema_index_status to ready
// or failed.
func (r *SubprocessRunner) RunIndexSchema(ctx context.Context, opts IndexSchemaOptions) error {
	args := []string{
		"--mode", "index-schema",
		"--project-id", opts.ProjectID,
	}
	if opts.RunID != "" {
		args = append(args, "--run-id", opts.RunID)
	}

	cmd := exec.CommandContext(ctx, "decisionbox-agent", args...) //nolint:gosec // controlled binary name
	cmd.Env = append(os.Environ(),
		"MONGODB_URI="+getEnv("MONGODB_URI", "mongodb://localhost:27017"),
		"MONGODB_DB="+getEnv("MONGODB_DB", "decisionbox"),
	)

	// Agent writes structured logs to stderr. We want two things
	// simultaneously:
	//   1. Live-tail the output to the API stderr so operators watching
	//      /tmp/dbx-schema-retrieval/api.log see progress in real time
	//      (buffering until exit means a hung run shows nothing).
	//   2. Keep the full stderr in a byte buffer so `extractErrorMessage`
	//      can still surface a human-readable failure when the agent
	//      exits non-zero.
	// The tee writer below does both — each line is forked to the API's
	// os.Stderr (prefixed so it's obvious which subprocess it came from)
	// and to the tail-capture buffer.
	stderrPipe, err := cmd.StderrPipe()
	if err != nil {
		return fmt.Errorf("agent stderr pipe: %w", err)
	}

	apilog.WithFields(apilog.Fields{
		"project_id": opts.ProjectID,
		"run_id":     opts.RunID,
	}).Info("Agent index-schema subprocess starting")

	if err := cmd.Start(); err != nil {
		return fmt.Errorf("agent start: %w", err)
	}

	// Rolling tail buffer. Cap at 64 KiB so a runaway log output doesn't
	// blow API memory while still holding enough context for the
	// extractErrorMessage call post-exit.
	const tailCap = 64 * 1024
	var tail bytes.Buffer
	tail.Grow(tailCap)

	// Single goroutine consumes the pipe, forwards each line to API
	// stderr (visible in /tmp/.../api.log) and pushes to the tail buffer
	// with ring-style trimming.
	prefix := fmt.Sprintf("[agent %s] ", opts.RunID)
	done := make(chan struct{})
	go func() {
		defer close(done)
		scanner := bufio.NewScanner(stderrPipe)
		// Bump buffer for long zap JSON log lines (default is 64KiB).
		scanner.Buffer(make([]byte, 0, 128*1024), 512*1024)
		for scanner.Scan() {
			line := scanner.Bytes()
			_, _ = io.WriteString(os.Stderr, prefix)
			_, _ = os.Stderr.Write(line)
			_, _ = os.Stderr.Write([]byte{'\n'})
			// Ring-style append with soft cap.
			if tail.Len()+len(line)+1 > tailCap {
				tail.Reset()
			}
			tail.Write(line)
			tail.WriteByte('\n')
			if opts.OnLogLine != nil {
				// Copy out of scanner's internal buffer — scanner
				// reuses the byte slice across iterations, so handing
				// the raw []byte to an async consumer would tear.
				opts.OnLogLine(string(line))
			}
		}
	}()

	waitErr := cmd.Wait()
	<-done

	if waitErr != nil {
		msg := extractErrorMessage(tail.String(), waitErr)
		apilog.WithFields(apilog.Fields{
			"project_id": opts.ProjectID,
			"run_id":     opts.RunID,
			"error":      msg,
		}).Warn("Agent index-schema subprocess failed")
		return fmt.Errorf("agent --mode index-schema: %s", msg)
	}
	apilog.WithFields(apilog.Fields{
		"project_id": opts.ProjectID,
		"run_id":     opts.RunID,
	}).Info("Agent index-schema subprocess completed")
	return nil
}

// RunValidateDoc executes the agent in --mode=validate-doc for one
// insight / recommendation and blocks until the process exits or ctx
// is cancelled. SIGTERM is delivered automatically by
// exec.CommandContext when ctx fires; the agent's signal handler
// records "cancelled" on the validation_jobs row.
func (r *SubprocessRunner) RunValidateDoc(ctx context.Context, opts ValidateDocOptions) error {
	if opts.JobID == "" {
		return fmt.Errorf("validate-doc: job_id is required")
	}
	args := []string{
		"--mode", "validate-doc",
		"--job-id", opts.JobID,
	}
	cmd := exec.CommandContext(ctx, "decisionbox-agent", args...) //nolint:gosec // controlled binary name
	cmd.Env = append(os.Environ(),
		"MONGODB_URI="+getEnv("MONGODB_URI", "mongodb://localhost:27017"),
		"MONGODB_DB="+getEnv("MONGODB_DB", "decisionbox"),
	)

	stderrPipe, err := cmd.StderrPipe()
	if err != nil {
		return fmt.Errorf("agent stderr pipe: %w", err)
	}

	apilog.WithFields(apilog.Fields{
		"job_id":       opts.JobID,
		"project_id":   opts.ProjectID,
		"discovery_id": opts.DiscoveryID,
		"doc_kind":     opts.DocKind,
		"doc_id":       opts.DocID,
	}).Info("Agent validate-doc subprocess starting")

	if err := cmd.Start(); err != nil {
		return fmt.Errorf("agent start: %w", err)
	}

	// Forward stderr line-by-line to the API's stderr (so the operator
	// sees agent progress in real time) and capture a tail for the
	// post-exit error extraction.
	const tailCap = 64 * 1024
	var tail bytes.Buffer
	tail.Grow(tailCap)
	prefix := fmt.Sprintf("[validate-doc %s] ", opts.JobID)
	done := make(chan struct{})
	go func() {
		defer close(done)
		scanner := bufio.NewScanner(stderrPipe)
		scanner.Buffer(make([]byte, 0, 128*1024), 512*1024)
		for scanner.Scan() {
			line := scanner.Bytes()
			_, _ = io.WriteString(os.Stderr, prefix)
			_, _ = os.Stderr.Write(line)
			_, _ = os.Stderr.Write([]byte{'\n'})
			if tail.Len()+len(line)+1 > tailCap {
				tail.Reset()
			}
			tail.Write(line)
			tail.WriteByte('\n')
		}
	}()

	waitErr := cmd.Wait()
	<-done

	if waitErr != nil {
		// When the worker / API process is shutting down, ctx is
		// cancelled and exec.CommandContext kills the subprocess.
		// cmd.Wait then returns a signal/exit error rather than
		// context.Canceled, which would route the worker into its
		// "mark failed" branch instead of the cancellation branch.
		// Surfacing ctx.Err() directly preserves the intended
		// classification so a shutdown doesn't permanently mark
		// in-flight jobs as failed.
		if ctxErr := ctx.Err(); ctxErr != nil {
			apilog.WithFields(apilog.Fields{
				"job_id": opts.JobID, "ctx_err": ctxErr.Error(),
			}).Info("Agent validate-doc subprocess cancelled via context")
			return ctxErr
		}
		msg := extractErrorMessage(tail.String(), waitErr)
		apilog.WithFields(apilog.Fields{
			"job_id": opts.JobID, "error": msg,
		}).Warn("Agent validate-doc subprocess failed")
		return fmt.Errorf("agent --mode validate-doc: %s", msg)
	}
	apilog.WithField("job_id", opts.JobID).Info("Agent validate-doc subprocess completed")
	return nil
}

// Cancel kills EVERY live attempt of the run, which is what the Docker and
// Kubernetes runners do (both select on the run-id label rather than
// deriving one workload's name). A cancel is a deliberate hard-kill of the
// run, not of one of its attempts — and leaving a superseded attempt alive
// would leave it writing checkpoints for a run the operator just stopped.
func (r *SubprocessRunner) Cancel(ctx context.Context, runID string) error {
	r.mu.Lock()
	byAttempt := r.processes[runID]
	live := make(map[int]*os.Process, len(byAttempt))
	for attempt, proc := range byAttempt {
		live[attempt] = proc
	}
	r.mu.Unlock()

	if len(live) == 0 {
		return nil // not running (already finished or never started)
	}

	// Every attempt is killed even if one fails, so a single error cannot
	// leave a later attempt running.
	var errs []error
	for attempt, proc := range live {
		apilog.WithFields(apilog.Fields{
			"run_id": runID, "attempt": attempt, "pid": proc.Pid,
		}).Info("Killing agent subprocess")
		if err := proc.Kill(); err != nil {
			errs = append(errs, fmt.Errorf("attempt %d (pid %d): %w", attempt, proc.Pid, err))
		}
	}
	if len(errs) > 0 {
		return fmt.Errorf("kill agent subprocess(es) for run %s: %w", runID, errors.Join(errs...))
	}
	return nil
}

// ansiSGRPattern matches the SGR colour escapes the agent's console logger
// wraps its level tags in ("\x1b[34mINFO\x1b[0m"). The runner captures the
// agent's own formatted output, so they arrive here, and storing them put raw
// escapes in the run's error field and mojibake in the dashboard.
var ansiSGRPattern = regexp.MustCompile(`\x1b\[[0-9;]*m`)

// nonErrorLevelPattern matches a routine log level. A line carrying one is
// progress, not a reason a run failed, so it must not become one — see
// extractErrorMessage's fallback.
var nonErrorLevelPattern = regexp.MustCompile(`\b(?:DEBUG|INFO|WARN)\b`)

// extractErrorMessage gets a user-friendly error message from agent stderr output.
// The agent logs structured JSON to stderr — we look for the last FATAL or ERROR line.
//
// Failing that it takes the last line, which is what makes a panic or a bare
// stderr write readable. But that fallback must skip routine log lines: a
// SIGKILLed agent writes no error line at all, so the last line is whatever it
// happened to be logging, and the run's recorded reason became
//
//	INFO  Indexes created successfully
//	DEBUG Sending LLM request
//
// — observed twice while testing resume, with the escapes intact. For a
// crashed run that text is what an operator reads next to the Resume button to
// decide whether to press it, and it was reassuring nonsense. When nothing in
// the tail is an error, the exit status is the honest answer.
func extractErrorMessage(stderr string, exitErr error) string {
	lines := stderrLines(stderr)

	if msg := diagnosticLine(lines); msg != "" {
		return msg
	}

	// Fallback: last non-empty line of stderr that is not routine progress.
	for i := len(lines) - 1; i >= 0; i-- {
		if strings.TrimSpace(lines[i]) != "" {
			line := lines[i]
			if nonErrorLevelPattern.MatchString(line) {
				continue
			}
			// Truncate if too long
			if len(line) > 200 {
				line = line[:200] + "..."
			}
			return line
		}
	}

	return exitErr.Error()
}

// stderrLines splits captured output into lines with the console logger's SGR
// colour escapes stripped.
func stderrLines(stderr string) []string {
	return strings.Split(strings.TrimSpace(ansiSGRPattern.ReplaceAllString(stderr, "")), "\n")
}

// runtimeCrashPrefixes are how the Go runtime announces a crash: a header at
// column 0, followed by a goroutine stack. Neither carries a zap level, so
// without this a crashed agent's reason is whatever the backwards walk below
// settles on — which for a panic is the LAST line, i.e. a stack frame. The
// fallback comment says the last line is "what makes a panic readable"; with a
// multi-line stack it is not, and this is what makes that true.
//
// Matched as a prefix, not a substring: a log line that happens to mention a
// panic ("recovered from panic: …") is not the crash.
var runtimeCrashPrefixes = []string{"panic: ", "fatal error: "}

// diagnosticLine returns the message from the last FATAL or ERROR line, or ""
// when the output carries none. Walks backwards: the most relevant error is
// the last one.
func diagnosticLine(lines []string) string {
	for i := len(lines) - 1; i >= 0; i-- {
		line := lines[i]
		for _, prefix := range runtimeCrashPrefixes {
			if strings.HasPrefix(strings.TrimSpace(line), prefix) {
				return strings.TrimSpace(line)
			}
		}
		// Look for FATAL log lines (agent uses zap which outputs "FATAL" in the level field)
		if strings.Contains(line, "FATAL") || strings.Contains(line, "\"level\":\"fatal\"") {
			// Try to extract the message field
			if msg := extractJSONField(line, "error"); msg != "" {
				return msg
			}
			if msg := extractJSONField(line, "msg"); msg != "" {
				return msg
			}
		}
		// Also check ERROR lines
		if strings.Contains(line, "ERROR") || strings.Contains(line, "\"level\":\"error\"") {
			if msg := extractJSONField(line, "error"); msg != "" {
				return msg
			}
		}
	}
	return ""
}

// explainsItself reports whether captured output contains a line that says why
// the run failed, as opposed to only showing what it was doing.
//
// The Kubernetes runner needs the question asked separately from
// extractErrorMessage's answer: it has two sources of the same output and the
// smaller one is capped by the kubelet, so "does this one explain anything"
// decides which to spend an API call on. Everything else only ever has one
// source and goes straight to the answer.
func explainsItself(output string) bool {
	return diagnosticLine(stderrLines(output)) != ""
}

// extractJSONField tries to extract a field value from a JSON-ish log line.
func extractJSONField(line, field string) string {
	// Look for "field":"value" or "field": "value"
	key := `"` + field + `"`

	// Every occurrence, not the first: the quoted token can appear as a VALUE
	// before it appears as a key, and zap writes exactly that shape —
	// {"level":"error","error":"…"} has `"error"` as the level's value first.
	// Taking the first match there found no colon after it and gave up, so the
	// error message of every ERROR line was dropped and the run recorded the
	// raw JSON line instead. A key is the occurrence followed by a colon.
	rest := ""
	for from := 0; ; {
		idx := strings.Index(line[from:], key)
		if idx < 0 {
			return ""
		}
		after := strings.TrimLeft(line[from+idx+len(key):], " ")
		if strings.HasPrefix(after, ":") {
			rest = after
			break
		}
		from += idx + len(key)
	}

	// Skip ": or ":"
	rest = strings.TrimLeft(rest, ": ")
	if len(rest) == 0 || rest[0] != '"' {
		return ""
	}
	rest = rest[1:] // skip opening quote

	// Find closing quote (handle escaped quotes)
	var result strings.Builder
	for i := 0; i < len(rest); i++ {
		if rest[i] == '\\' && i+1 < len(rest) {
			result.WriteByte(rest[i+1])
			i++
			continue
		}
		if rest[i] == '"' {
			break
		}
		result.WriteByte(rest[i])
	}
	return result.String()
}
