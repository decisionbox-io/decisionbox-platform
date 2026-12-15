package handler

import (
	"encoding/json"
	"errors"
	"io"
	"net/http"

	apilog "github.com/decisionbox-io/decisionbox/services/api/internal/log"
)

// APIResponse is the standard response wrapper.
//
// Error is the human-readable message kept for backwards compat with
// every caller that does `throw new Error(json.error)`. Code is a
// machine-readable identifier so the dashboard can branch on
// recoverable conditions (e.g. show "context overflow — start a new
// chat" instead of the generic "Sorry, I could not answer this
// question"). Details, when populated, carries provider-specific
// context the dashboard may surface in a "what happened" expander.
type APIResponse struct {
	Data    interface{} `json:"data,omitempty"`
	Error   string      `json:"error,omitempty"`
	Code    string      `json:"code,omitempty"`
	Details string      `json:"details,omitempty"`
}

func writeJSON(w http.ResponseWriter, status int, data interface{}) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(APIResponse{Data: data})
}

func writeError(w http.ResponseWriter, status int, msg string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(APIResponse{Error: msg})
}

// writeErrorCode writes a structured error with both a
// human-readable message and a machine-readable code. Dashboards
// branch on Code; the message is what falls out of
// `new Error(json.error)` paths that don't know about Code.
//
// Details is optional — keep it empty for conditions where the
// upstream message would leak provider internals or secrets. The
// caller is responsible for sanitisation (see
// gollm.SanitizeErrorBody for upstream LLM bodies).
func writeErrorCode(w http.ResponseWriter, status int, code, msg, details string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(APIResponse{
		Error:   msg,
		Code:    code,
		Details: details,
	})
}

func decodeJSON(r *http.Request, v interface{}) error {
	defer r.Body.Close()
	return json.NewDecoder(r.Body).Decode(v)
}

// optionalJSONBodyLimit bounds a body whose shape is a handful of selector
// fields. Large enough that no legitimate caller meets it, small enough that an
// arbitrarily long stream cannot be buffered on the way to being rejected:
// json.Decoder reads a whole value, unknown fields included, before unmarshalling
// it, and a chunked request declares no length for anything to check up front.
const optionalJSONBodyLimit = 64 * 1024

// decodeOptionalJSON reads exactly one JSON value from a request body that the
// endpoint treats as optional, and answers the caller itself when it cannot.
// Returns true when v is ready to use — including when no body was sent, which
// leaves v at its zero value.
//
// Written once because getting it right takes more than one line and two
// handlers were getting it wrong in different ways:
//
//   - A body that is PRESENT and will not parse is not an absent body. Reading
//     the decode error as "no body" silently dropped whatever the caller sent
//     and ran the endpoint's default instead.
//   - io.EOF is the absent-body signal, but json.Decoder also returns it for a
//     body of nothing but whitespace, which is fine to treat the same way: it
//     names no field either.
//   - Decode reads ONE value and stops. `{}{"max_steps":5}` therefore
//     succeeded on the empty object and ignored the rest, so a caller's
//     settings could be dropped by a body that parsed.
//   - A truncated value is io.ErrUnexpectedEOF, not a SyntaxError, so reading
//     "is this the caller's fault?" off the error type alone gets it wrong.
//   - The error from Decode is not always about the body. When the server's
//     ReadTimeout expires mid-upload it is a transport error whose message
//     carries both socket addresses ("read tcp <server>:<port>-><client>:<port>:
//     i/o timeout"), and the server's address has no business in a response.
func decodeOptionalJSON(w http.ResponseWriter, r *http.Request, v interface{}) bool {
	defer r.Body.Close()
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, optionalJSONBodyLimit))

	if err := dec.Decode(v); err != nil {
		if errors.Is(err, io.EOF) {
			return true // no body, or only whitespace: the optional case
		}
		writeBodyError(w, err)
		return false
	}

	// Anything after the first value means the first was a prefix of something
	// else, not the request the caller meant to send. But "not io.EOF" is not
	// the same as "there is another value": this read can fail on the body
	// limit or the transport too, and reporting 65 KB of trailing whitespace
	// as "multiple JSON objects" would be both wrong and a different status
	// from the same body with the whitespace in front of it.
	switch err := dec.Decode(new(json.RawMessage)); {
	case errors.Is(err, io.EOF):
		return true
	case err == nil:
		writeError(w, http.StatusBadRequest,
			"invalid JSON: expected a single JSON object and nothing after it")
		return false
	default:
		writeBodyError(w, err)
		return false
	}
}

// writeBodyError answers a request whose body could not be read or parsed,
// without putting the reason in the response unless the reason is the body.
//
// A json.SyntaxError or json.UnmarshalTypeError describes what the caller sent
// and is the most useful thing to tell them. Everything else is the transport
// or the limit, and is logged rather than echoed.
func writeBodyError(w http.ResponseWriter, err error) {
	var syntax *json.SyntaxError
	var unmarshalType *json.UnmarshalTypeError
	if errors.As(err, &syntax) || errors.As(err, &unmarshalType) {
		writeError(w, http.StatusBadRequest, "invalid JSON: "+err.Error())
		return
	}

	// A value that simply stops — `{"slot":"blu` — is io.ErrUnexpectedEOF
	// rather than a SyntaxError, and is the shape a truncated upload arrives
	// in, so it is worth naming as such. Its own message carries nothing but
	// "unexpected EOF", so this says what it means instead.
	if errors.Is(err, io.ErrUnexpectedEOF) {
		writeError(w, http.StatusBadRequest,
			"invalid JSON: the body ends part-way through a value")
		return
	}

	var tooLarge *http.MaxBytesError
	if errors.As(err, &tooLarge) {
		writeError(w, http.StatusRequestEntityTooLarge,
			"request body exceeds the limit for this endpoint")
		return
	}

	apilog.WithError(err).Warn("Request body could not be read")
	writeError(w, http.StatusBadRequest, "request body could not be read")
}

// Machine-readable error codes returned by Ask and any other
// endpoint that needs the dashboard to branch on condition. Strings,
// not iota — they cross the network and the dashboard pattern-matches
// against them directly.
const (
	// ErrCodeEmbeddingNotConfigured: project has no embedding
	// provider configured. 412 — fix by configuring an embedding
	// provider in project settings.
	ErrCodeEmbeddingNotConfigured = "embedding_not_configured"

	// ErrCodeLLMNotConfigured: project has no LLM provider
	// configured, or the configured provider failed to instantiate.
	// 412 — fix by configuring an LLM provider in project settings.
	ErrCodeLLMNotConfigured = "llm_not_configured"

	// ErrCodeContextOverflow: even after trimming history and
	// shrinking RAG context, the request would exceed the model's
	// input window. 413 — fix by starting a new chat or picking a
	// model with a wider context window.
	ErrCodeContextOverflow = "context_overflow"

	// ErrCodeLLMUpstream: the LLM provider returned a 4xx that is
	// not specifically a context-overflow (rate-limit, content
	// filter, billing). 502 — fix typically requires action on the
	// upstream provider's side.
	ErrCodeLLMUpstream = "llm_upstream"

	// ErrCodeLLMSynthesisFailed: catch-all for unexpected provider
	// failures (5xx, transport error). 500 — see API logs for the
	// upstream error and try again.
	ErrCodeLLMSynthesisFailed = "llm_synthesis_failed"
)

// queryFlag reads an opt-in boolean query parameter: present and "1" or
// "true" is on, anything else — including absent, empty, and a value nobody
// meant — is off.
//
// Deliberately not strconv.ParseBool with a 400 on failure, matching the
// convention the other handlers in this package already use for flags. These
// parameters widen a response rather than change what it means, so the safe
// reading of a malformed one is the default, not a rejected request.
func queryFlag(r *http.Request, name string) bool {
	switch r.URL.Query().Get(name) {
	case "1", "true":
		return true
	}
	return false
}
