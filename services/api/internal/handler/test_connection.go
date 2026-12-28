package handler

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"time"

	llmlayer "github.com/decisionbox-io/decisionbox/libs/go-common/llmlayer"
	"github.com/decisionbox-io/decisionbox/services/api/database"
	apilog "github.com/decisionbox-io/decisionbox/services/api/internal/log"
	"github.com/decisionbox-io/decisionbox/services/api/internal/runner"
	"github.com/decisionbox-io/decisionbox/services/api/models"
)

// TestConnectionHandler handles provider test endpoints.
// Tests run via the Runner interface (subprocess or K8s Job).
type TestConnectionHandler struct {
	projectRepo database.ProjectRepo
	runner      runner.Runner
	candidates  database.WarehouseCandidateRepo
}

func NewTestConnectionHandler(projectRepo database.ProjectRepo, r runner.Runner) *TestConnectionHandler {
	return &TestConnectionHandler{projectRepo: projectRepo, runner: r}
}

// WithCandidates lets the warehouse routes take an unsaved connection in the
// request body. Without it, a body is refused.
func (h *TestConnectionHandler) WithCandidates(c database.WarehouseCandidateRepo) *TestConnectionHandler {
	h.candidates = c
	return h
}

// targetWarehouseSchemas is the warehouse schema listing, run through the same
// path as the connection tests (agent --list-schemas).
const targetWarehouseSchemas = "warehouse-schemas"

// TestWarehouse tests the warehouse connection for a project. An optional body
// (warehouseCandidateRequest) tests that unsaved connection instead of the
// saved one, and saves nothing.
// POST /api/v1/projects/{id}/test/warehouse[?warehouse_id=]
func (h *TestConnectionHandler) TestWarehouse(w http.ResponseWriter, r *http.Request) {
	h.runTest(w, r, "warehouse")
}

// ListWarehouseSchemas lists the schemas the warehouse's account can read:
// {"success":true,"supported":true,"schemas":[...]}, supported false with an
// empty list for a provider that cannot list them. Takes the same optional
// body as TestWarehouse.
// POST /api/v1/projects/{id}/warehouse/schemas[?warehouse_id=]
func (h *TestConnectionHandler) ListWarehouseSchemas(w http.ResponseWriter, r *http.Request) {
	h.runTest(w, r, targetWarehouseSchemas)
}

// warehouseCandidateRequest is the optional body of the warehouse routes: a
// connection that is not saved yet. An empty credential keeps the saved one,
// for editing a connection whose password is not being changed.
type warehouseCandidateRequest struct {
	Warehouse  *models.WarehouseConfig `json:"warehouse"`
	Credential string                  `json:"credential"`
}

// maxCandidateBody bounds the body: a config and one credential, which a
// service-account key file keeps to a few kilobytes.
const maxCandidateBody = 1 << 20

// stageCandidate stores the request's unsaved connection, if it has one, for
// the agent to read, and returns its id ("" when the request has no body). The
// caller deletes it once the run ends. status is non-zero, with a message,
// when the body is refused.
func (h *TestConnectionHandler) stageCandidate(w http.ResponseWriter, r *http.Request, projectID, warehouseID string) (id string, status int, msg string) {
	if r.Body == nil {
		return "", 0, ""
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxCandidateBody))
	if err != nil {
		return "", http.StatusBadRequest, "invalid request body"
	}
	if len(bytes.TrimSpace(body)) == 0 {
		return "", 0, ""
	}
	var req warehouseCandidateRequest
	if err := json.Unmarshal(body, &req); err != nil {
		return "", http.StatusBadRequest, "invalid request body"
	}
	if req.Warehouse == nil {
		if req.Credential == "" {
			return "", 0, ""
		}
		return "", http.StatusBadRequest, "warehouse is required with a credential"
	}
	if strings.TrimSpace(req.Warehouse.Provider) == "" {
		return "", http.StatusBadRequest, "warehouse.provider is required"
	}
	if h.candidates == nil {
		return "", http.StatusServiceUnavailable, "testing an unsaved connection is not available"
	}

	raw := make([]byte, 16)
	if _, err := rand.Read(raw); err != nil {
		return "", http.StatusInternalServerError, "failed to store the connection to test"
	}
	now := time.Now().UTC()
	c := &models.WarehouseCandidate{
		ID:          hex.EncodeToString(raw),
		ProjectID:   projectID,
		WarehouseID: warehouseID,
		Warehouse:   *req.Warehouse,
		Credential:  req.Credential,
		CreatedAt:   now,
		ExpiresAt:   now.Add(models.WarehouseCandidateTTL),
	}
	if err := h.candidates.Insert(r.Context(), c); err != nil {
		apilog.WithFields(apilog.Fields{"project_id": projectID}).Warn("Failed to store a warehouse candidate")
		return "", http.StatusInternalServerError, "failed to store the connection to test"
	}
	return c.ID, 0, ""
}

// dropCandidate deletes a staged candidate. It runs after the agent whatever
// the outcome, on its own context: a request the client abandoned must still
// not leave a credential behind.
func (h *TestConnectionHandler) dropCandidate(projectID, id string) {
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := h.candidates.Delete(ctx, id); err != nil {
		apilog.WithFields(apilog.Fields{"project_id": projectID}).Warn("Failed to delete a warehouse candidate; its TTL will")
	}
}

// TestLLM tests the LLM provider connection for a project.
//
// An optional ?layer=<key> tests one layer's own provider entry and model
// (the ?warehouse_id= precedent on the warehouse target). Absent, it tests
// the default layer — exactly today's behaviour.
//
// POST /api/v1/projects/{id}/test/llm[?layer=exploration]
func (h *TestConnectionHandler) TestLLM(w http.ResponseWriter, r *http.Request) {
	h.runTest(w, r, "llm")
}

// TestEmbedding tests the embedding provider connection for a project.
// POST /api/v1/projects/{id}/test/embedding
func (h *TestConnectionHandler) TestEmbedding(w http.ResponseWriter, r *http.Request) {
	h.runTest(w, r, "embedding")
}

// TestBlurbLLM tests the blurb LLM connection for a project. Falls
// back to the analysis LLM credential when the blurb provider matches
// the analysis provider — same path discovery uses.
//
// Kept as its own target rather than folded into ?layer=table_descriptions:
// it is a published API the dashboard and scripts already call, and the agent
// side treats the two as equivalent.
//
// POST /api/v1/projects/{id}/test/blurb-llm
func (h *TestConnectionHandler) TestBlurbLLM(w http.ResponseWriter, r *http.Request) {
	h.runTest(w, r, "blurb-llm")
}

func (h *TestConnectionHandler) runTest(w http.ResponseWriter, r *http.Request, target string) {
	projectID := r.PathValue("id")

	p, err := h.projectRepo.GetByID(r.Context(), projectID)
	if err != nil || p == nil {
		writeError(w, http.StatusNotFound, "project not found")
		return
	}

	apilog.WithFields(apilog.Fields{
		"project_id": projectID, "target": target,
	}).Info("Running connection test")

	ctx, cancel := context.WithTimeout(r.Context(), 90*time.Second)
	defer cancel()

	args := []string{"--test-connection", target}
	if target == targetWarehouseSchemas {
		args = []string{"--list-schemas"}
	}
	// For the warehouse targets, an optional ?warehouse_id= selects a specific
	// datasource (the Data Sources UI passes it to test a secondary); empty
	// tests the primary, preserving the original single-warehouse behavior.
	// An optional body stands an unsaved connection in for that datasource.
	if target == "warehouse" || target == targetWarehouseSchemas {
		whid := r.URL.Query().Get("warehouse_id")
		if whid != "" {
			args = append(args, "--warehouse-id", whid)
		}
		candidateID, status, msg := h.stageCandidate(w, r, projectID, whid)
		if status != 0 {
			writeError(w, status, msg)
			return
		}
		if candidateID != "" {
			defer h.dropCandidate(projectID, candidateID)
			args = append(args, "--candidate", candidateID)
		}
	}
	// For the llm target, an optional ?layer= selects one layer's provider
	// entry and model.
	//
	// The flag is OMITTED for the default layer, and the blurb-llm target
	// never carries it: no shipped agent image has a --layer flag, so a
	// per-layer test against an older image has to degrade to the default
	// rather than die on an unknown flag. An unknown layer key is refused
	// here rather than passed through, so the user gets a real message
	// instead of an agent usage error.
	// layerRequested records a non-default layer so a flag-parse failure
	// from an older agent can be reported as what it is.
	var layerRequested string
	if target == "llm" {
		if layer := r.URL.Query().Get("layer"); layer != "" {
			if !llmlayer.ValidateLayerKey(layer) {
				writeError(w, http.StatusBadRequest, "unknown layer: "+layer)
				return
			}
			if layer != llmlayer.DefaultLayer {
				args = append(args, "--layer", layer)
				layerRequested = layer
			}
		}
	}

	result, err := h.runner.RunSync(ctx, runner.RunSyncOptions{
		ProjectID: projectID,
		Args:      args,
	})

	if err != nil {
		// Agent exited with error — try to parse JSON from stdout
		if result != nil && len(result.Output) > 0 {
			jsonBytes := extractJSONObject(result.Output)
			if jsonBytes != nil {
				var parsed map[string]interface{}
				if json.Unmarshal(jsonBytes, &parsed) == nil {
					writeJSON(w, http.StatusOK, parsed)
					return
				}
			}
		}

		errMsg := "connection test failed"
		if result != nil && result.Error != "" {
			errMsg = result.Error
		}
		// An agent image older than the API does not know --layer and dies
		// in flag.Parse, which reads as an unrelated failure. Retrying
		// without the flag would be worse than this message: it would test
		// the DEFAULT layer and report the answer as if it were this
		// layer's.
		if layerRequested != "" && mentionsUnknownLayerFlag(result) {
			errMsg = "this deployment's agent image is older than the API and cannot test one layer on its own. " +
				"Upgrade the agent, or use the default model's connection test."
		}

		apilog.WithFields(apilog.Fields{
			"project_id": projectID, "target": target, "error": errMsg,
		}).Warn("Connection test failed")

		writeJSON(w, http.StatusOK, map[string]interface{}{
			"success": false,
			"error":   errMsg,
		})
		return
	}

	// Parse success JSON from agent stdout
	jsonBytes := extractJSONObject(result.Output)
	if jsonBytes == nil {
		writeJSON(w, http.StatusOK, map[string]interface{}{
			"success": false,
			"error":   "no result from agent",
		})
		return
	}

	var parsed map[string]interface{}
	if err := json.Unmarshal(jsonBytes, &parsed); err != nil {
		writeJSON(w, http.StatusOK, map[string]interface{}{
			"success": false,
			"error":   "failed to parse agent result: " + err.Error(),
		})
		return
	}

	apilog.WithFields(apilog.Fields{
		"project_id": projectID, "target": target, "success": parsed["success"],
	}).Info("Connection test completed")

	writeJSON(w, http.StatusOK, parsed)
}

// mentionsUnknownLayerFlag reports whether an agent's failure looks like
// Go's flag package rejecting --layer, which is what an image older than
// this API does with it.
func mentionsUnknownLayerFlag(result *runner.RunSyncResult) bool {
	if result == nil {
		return false
	}
	haystack := strings.ToLower(result.Error + "\n" + string(result.Output))
	return strings.Contains(haystack, "flag provided but not defined") &&
		strings.Contains(haystack, "layer")
}
