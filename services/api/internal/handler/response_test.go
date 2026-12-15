package handler

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// --- writeError (legacy) ------------------------------------------

func TestWriteError_OmitsCodeAndDetails(t *testing.T) {
	rec := httptest.NewRecorder()
	writeError(rec, http.StatusBadRequest, "bad input")
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400", rec.Code)
	}
	if got := rec.Header().Get("Content-Type"); got != "application/json" {
		t.Errorf("Content-Type = %q, want application/json", got)
	}
	var resp APIResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("json: %v", err)
	}
	if resp.Error != "bad input" {
		t.Errorf("Error = %q, want %q", resp.Error, "bad input")
	}
	if resp.Code != "" || resp.Details != "" {
		t.Errorf("legacy writeError must not set Code/Details; got %+v", resp)
	}
}

// --- writeErrorCode -----------------------------------------------

func TestWriteErrorCode_SetsAllFields(t *testing.T) {
	rec := httptest.NewRecorder()
	writeErrorCode(rec, http.StatusRequestEntityTooLarge,
		ErrCodeContextOverflow,
		"context too long",
		"model=claude-sonnet window=200000")

	if rec.Code != 413 {
		t.Fatalf("status = %d, want 413", rec.Code)
	}
	var resp APIResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("json: %v", err)
	}
	if resp.Code != ErrCodeContextOverflow {
		t.Errorf("Code = %q, want %q", resp.Code, ErrCodeContextOverflow)
	}
	if resp.Error != "context too long" {
		t.Errorf("Error = %q, want %q", resp.Error, "context too long")
	}
	if resp.Details != "model=claude-sonnet window=200000" {
		t.Errorf("Details = %q", resp.Details)
	}
}

func TestWriteErrorCode_EmptyDetailsAreOmitted(t *testing.T) {
	rec := httptest.NewRecorder()
	writeErrorCode(rec, http.StatusPreconditionFailed,
		ErrCodeLLMNotConfigured,
		"no llm",
		"")
	// json.Marshal honours `omitempty`, so the wire shape should not
	// include "details": "".
	if got := rec.Body.String(); contains(got, "\"details\"") {
		t.Errorf("body leaked empty Details: %s", got)
	}
}

func TestWriteErrorCode_AllCodesAreStrings(t *testing.T) {
	// Guard against the codes accidentally drifting to ints — the
	// dashboard pattern-matches on strings.
	codes := []string{
		ErrCodeEmbeddingNotConfigured,
		ErrCodeLLMNotConfigured,
		ErrCodeContextOverflow,
		ErrCodeLLMUpstream,
		ErrCodeLLMSynthesisFailed,
	}
	for _, c := range codes {
		if c == "" {
			t.Fatalf("empty error code in registry")
		}
	}
}

// --- writeJSON ----------------------------------------------------

func TestWriteJSON_WrapsDataField(t *testing.T) {
	rec := httptest.NewRecorder()
	writeJSON(rec, http.StatusOK, map[string]string{"a": "b"})
	if rec.Code != 200 {
		t.Fatalf("status = %d", rec.Code)
	}
	var resp struct {
		Data map[string]string `json:"data"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("json: %v", err)
	}
	if resp.Data["a"] != "b" {
		t.Fatalf("got %v", resp.Data)
	}
}

func contains(haystack, needle string) bool {
	for i := 0; i+len(needle) <= len(haystack); i++ {
		if haystack[i:i+len(needle)] == needle {
			return true
		}
	}
	return false
}

// decodeOptionalJSON is what "the body is optional" has to mean to be safe:
// an absent body leaves the target alone, a present-but-broken one is refused
// rather than read as absent, and nothing of the transport reaches the caller.
func TestDecodeOptionalJSON(t *testing.T) {
	type selector struct {
		Slot     string `json:"slot"`
		MaxSteps int    `json:"max_steps"`
	}

	cases := []struct {
		name     string
		body     string
		nilBody  bool
		wantOK   bool
		wantCode int
		want     selector
		// wantBody, when set, must appear in the error the caller receives.
		wantBody string
	}{
		{name: "absent body leaves the zero value", nilBody: true, wantOK: true},
		{name: "empty body is absent", body: "", wantOK: true},
		{name: "whitespace names no field either", body: "   \n\t ", wantOK: true},
		{name: "an empty object is a body", body: "{}", wantOK: true},
		{
			name:   "the fields are read",
			body:   `{"slot":"blurb_llm","max_steps":7}`,
			wantOK: true,
			want:   selector{Slot: "blurb_llm", MaxSteps: 7},
		},
		{
			// Cut off mid-value: what a truncated upload looks like. Read as
			// an absent body this silently became the endpoint's default.
			name:     "a truncated body is refused, not treated as absent",
			body:     `{"slot":"blu`,
			wantCode: http.StatusBadRequest,
			wantBody: "invalid JSON",
		},
		{
			// Decode reads ONE value and stops, so this used to succeed on the
			// empty object and drop max_steps entirely.
			name:     "a second value means the first was a prefix",
			body:     `{}{"max_steps":5}`,
			wantCode: http.StatusBadRequest,
			wantBody: "single JSON object",
		},
		{
			name:     "a type mismatch describes the body",
			body:     `{"max_steps":"many"}`,
			wantCode: http.StatusBadRequest,
			wantBody: "invalid JSON",
		},
		{
			name:     "a body past the limit is too large, not malformed",
			body:     `{"slot":"` + strings.Repeat("x", optionalJSONBodyLimit) + `"}`,
			wantCode: http.StatusRequestEntityTooLarge,
			wantBody: "exceeds the limit",
		},
		{
			// The limit can also be met AFTER a complete value, where the
			// trailing-value check does the reading. Same body, same answer:
			// reporting it as "multiple JSON objects" would be wrong, and a
			// different status from the same bytes with the padding in front.
			name:     "the limit is still the limit when it is met past the value",
			body:     `{}` + strings.Repeat(" ", optionalJSONBodyLimit),
			wantCode: http.StatusRequestEntityTooLarge,
			wantBody: "exceeds the limit",
		},
		{
			name:   "trailing whitespace within the limit is not a second value",
			body:   `{"slot":"llm"}` + strings.Repeat(" ", 16),
			wantOK: true,
			want:   selector{Slot: "llm"},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var reader io.Reader
			if !tc.nilBody {
				reader = strings.NewReader(tc.body)
			}
			req := httptest.NewRequest("POST", "/api/v1/x", reader)
			w := httptest.NewRecorder()

			var got selector
			ok := decodeOptionalJSON(w, req, &got)

			if ok != tc.wantOK {
				t.Fatalf("decodeOptionalJSON = %v, want %v (body=%s)", ok, tc.wantOK, w.Body.String())
			}
			if ok {
				if got != tc.want {
					t.Errorf("decoded %+v, want %+v", got, tc.want)
				}
				return
			}
			if w.Code != tc.wantCode {
				t.Errorf("status = %d, want %d (body=%s)", w.Code, tc.wantCode, w.Body.String())
			}
			if !strings.Contains(w.Body.String(), tc.wantBody) {
				t.Errorf("body = %s, want it to mention %q", w.Body.String(), tc.wantBody)
			}
		})
	}
}

// A decode that failed for a transport reason must not put the reason in the
// response: net/http renders a read timeout as "read tcp <server>:<port>->
// <client>:<port>: i/o timeout", and the server's own address is not the
// caller's business.
func TestWriteBodyError_KeepsTransportDetailOutOfTheResponse(t *testing.T) {
	w := httptest.NewRecorder()
	writeBodyError(w, errors.New("read tcp 10.0.1.7:8080->203.0.113.9:51234: i/o timeout"))

	if w.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400", w.Code)
	}
	body := w.Body.String()
	for _, leaked := range []string{"10.0.1.7", "203.0.113.9", "i/o timeout", "read tcp"} {
		if strings.Contains(body, leaked) {
			t.Errorf("response leaks %q: %s", leaked, body)
		}
	}
	if !strings.Contains(body, "could not be read") {
		t.Errorf("body = %s, want a generic read failure", body)
	}
}
