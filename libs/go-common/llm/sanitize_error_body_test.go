package llm

import (
	"bytes"
	"encoding/json"
	"net/http"
	"strings"
	"testing"
	"time"
	"unicode/utf8"
)

// TestSanitizeErrorBody_RedactsEchoedCredentials covers both shapes an
// upstream echoes a credential in: a header line, and the same header
// rendered as JSON. The JSON shape is the one that used to survive —
// the header-line pattern needs the name followed directly by ":" or
// "=", and JSON puts a quote between them — and it mattered for a key
// with no recognisable prefix, such as an Azure OpenAI key's 32 hex
// characters, which neither the "sk-" nor the "Bearer" branch reaches.
func TestSanitizeErrorBody_RedactsEchoedCredentials(t *testing.T) {
	secret := "0123456789abcdef0123456789abcdef"
	cases := []struct {
		name string
		body string
		// keep is a fragment that must survive, so redaction does not
		// swallow the diagnostic along with the credential.
		keep string
	}{
		{"json_api_key", `{"error":"unauthorized","headers":{"api-key":"` + secret + `"}}`, "unauthorized"},
		{"json_api_key_underscore", `{"headers":{"api_key":"` + secret + `"}}`, "api_key"},
		{"json_x_api_key", `{"headers":{"x-api-key":"` + secret + `"}}`, "x-api-key"},
		{"json_authorization", `{"headers":{"authorization":"` + secret + `"}}`, "authorization"},
		{"json_access_token", `{"headers":{"access_token":"` + secret + `"}}`, "access_token"},
		{"json_mixed_case_name", `{"headers":{"Api-Key":"` + secret + `"}}`, "Api-Key"},
		{"json_spaced_colon", `{"headers":{"api-key" : "` + secret + `"}}`, "headers"},
		{"header_line", "api-key: " + secret, ""},
		{"bearer_header", `{"headers":{"authorization":"Bearer ` + secret + `"}}`, "authorization"},
		{"openai_style_key", "invalid key sk-live-" + secret, "invalid key"},
	}

	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got := SanitizeErrorBody([]byte(c.body), 0)
			if strings.Contains(got, secret) {
				t.Errorf("credential survived sanitization: %q", got)
			}
			if !strings.Contains(got, "[REDACTED]") {
				t.Errorf("want the credential masked, got %q", got)
			}
			if c.keep != "" && !strings.Contains(got, c.keep) {
				t.Errorf("want %q to survive, got %q", c.keep, got)
			}
		})
	}
}

// TestSanitizeErrorBody_LeavesInnocuousBodiesAlone keeps the sanitizer
// from eating the error it exists to show. A body that merely mentions
// a key by name, with no value beside it, is the common 401 shape.
func TestSanitizeErrorBody_LeavesInnocuousBodiesAlone(t *testing.T) {
	body := `{"error":{"message":"Incorrect API key provided","type":"invalid_request_error"}}`
	if got := SanitizeErrorBody([]byte(body), 0); got != body {
		t.Errorf("innocuous body was altered:\n got %q\nwant %q", got, body)
	}
}

// TestSanitizeErrorBody_TruncatesAfterRedacting pins the order: a
// credential past maxLen is removed from the string before the string
// is cut, so no caller can be handed a half-masked key.
func TestSanitizeErrorBody_TruncatesAfterRedacting(t *testing.T) {
	secret := "0123456789abcdef0123456789abcdef"
	body := strings.Repeat("x", 100) + `{"api-key":"` + secret + `"}`
	got := SanitizeErrorBody([]byte(body), 120)
	if strings.Contains(got, secret[:8]) {
		t.Errorf("a prefix of the credential survived: %q", got)
	}
	if len(got) > 130 {
		t.Errorf("maxLen not honoured: %d bytes", len(got))
	}
}

// TestSanitizeErrorBody_RedactsATruncatedJSONValue covers the body that
// was clipped before it got here — the agent's embedding retry bounds a
// provider error before logging it, so the value can arrive without its
// closing quote. A pattern that insisted on one would match nothing and
// pass the partial key straight through.
func TestSanitizeErrorBody_RedactsATruncatedJSONValue(t *testing.T) {
	secret := "0123456789abcdef0123456789abcdef"
	full := `{"error":"unauthorized","headers":{"api-key":"` + secret + `"}}`
	for _, cut := range []int{len(full) - 20, len(full) - 10, len(full) - 2} {
		got := SanitizeErrorBody([]byte(full[:cut]), 0)
		if strings.Contains(got, secret[:8]) {
			t.Errorf("cut at %d left a prefix of the credential: %q", cut, got)
		}
		if !strings.Contains(got, "[REDACTED]") {
			t.Errorf("cut at %d was not masked: %q", cut, got)
		}
	}
}

// TestSanitizeErrorBody_RedactsAMarshalledHeaderMap covers the shape a
// Go gateway echoing the request produces: http.Header is a
// map[string][]string, so each value marshals as an ARRAY and the
// quote no longer follows the colon directly.
func TestSanitizeErrorBody_RedactsAMarshalledHeaderMap(t *testing.T) {
	secret := "0123456789abcdef0123456789abcdef"
	header := http.Header{}
	header.Set("Api-Key", secret)
	header.Set("Authorization", "Bearer "+secret)
	header.Set("Content-Type", "application/json")

	marshalled, err := json.Marshal(map[string]any{"error": "unauthorized", "headers": header})
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}

	got := SanitizeErrorBody(marshalled, 0)
	if strings.Contains(got, secret) {
		t.Errorf("credential survived sanitization: %q", got)
	}
	if !strings.Contains(got, "unauthorized") {
		t.Errorf("want the diagnostic to survive, got %q", got)
	}
	if !strings.Contains(got, "Content-Type") {
		t.Errorf("want innocuous headers untouched, got %q", got)
	}

	// And the same body clipped mid-value, as the agent's embedding
	// retry hands it over.
	for _, cut := range []int{len(marshalled) - 30, len(marshalled) - 12, len(marshalled) - 3} {
		clipped := SanitizeErrorBody(marshalled[:cut], 0)
		if strings.Contains(clipped, secret[:8]) {
			t.Errorf("cut at %d left a prefix of the credential: %q", cut, clipped)
		}
	}
}

// TestSanitizeErrorBody_RedactsEveryValueInAHeaderArray pins that the
// whole value is masked, not its first string. An http.Header can hold
// several values under one name, so masking the first would leave the
// rest — and which of them is the live credential is not something a
// sanitizer can know.
func TestSanitizeErrorBody_RedactsEveryValueInAHeaderArray(t *testing.T) {
	secret := "0123456789abcdef0123456789abcdef"
	header := http.Header{}
	header.Add("Api-Key", "first-value")
	header.Add("Api-Key", secret)
	header.Add("Content-Type", "application/json")

	marshalled, err := json.Marshal(map[string]any{"error": "unauthorized", "headers": header})
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}

	got := SanitizeErrorBody(marshalled, 0)
	if strings.Contains(got, secret) {
		t.Errorf("the second value survived sanitization: %q", got)
	}
	if strings.Contains(got, "first-value") {
		t.Errorf("the whole array should be masked, not just one value: %q", got)
	}
	if !strings.Contains(got, "Content-Type") || !strings.Contains(got, "application/json") {
		t.Errorf("an innocuous header array must be untouched: %q", got)
	}
	if !strings.Contains(got, "unauthorized") {
		t.Errorf("want the diagnostic to survive, got %q", got)
	}

	// Every clip through the array, including one landing inside the
	// second value, must leave nothing recognisable behind.
	for cut := len(marshalled) - 1; cut > strings.Index(string(marshalled), "Api-Key"); cut-- {
		clipped := SanitizeErrorBody(marshalled[:cut], 0)
		if strings.Contains(clipped, secret[:8]) {
			t.Fatalf("cut at %d left a prefix of the credential: %q", cut, clipped)
		}
	}
}

// TestSanitizeErrorBody_MasksABase64BearerToken covers the alphabet a
// bearer token actually uses. Standard base64 carries "+", "/" and "="
// padding, and a class that stopped at word characters ended the match
// on the first of them — leaving the token in the string it was meant
// to be removed from.
func TestSanitizeErrorBody_MasksABase64BearerToken(t *testing.T) {
	cases := []struct {
		name  string
		body  string
		token string
	}{
		{"base64_with_plus_and_padding", "upstream rejected: Authorization: Bearer +Abc123/def==", "+Abc123/def=="},
		{"base64_padding_only", `{"headers":{"authorization":"Bearer YWJjZGVmZ2hpamts=="}}`, "YWJjZGVmZ2hpamts=="},
		{"api_key_header_line_padded", "api-key: YWJjZGVmZ2hpamts==", "YWJjZGVmZ2hpamts=="},
		{"jwt", "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc-_123", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abc-_123"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got := SanitizeErrorBody([]byte(c.body), 0)
			if strings.Contains(got, c.token) {
				t.Errorf("token survived sanitization: %q", got)
			}
			if !strings.Contains(got, "[REDACTED]") {
				t.Errorf("want the token masked, got %q", got)
			}
		})
	}
}

// TestSanitizeErrorBody_RespectsJSONStringBoundaries covers the
// delimiters that can appear INSIDE a value. Matching "everything up
// to the next ]" ended an array early at a bracket in the first value
// and left the ones after it in the clear; matching "everything up to
// the next quote" ended a string early at an escaped quote.
func TestSanitizeErrorBody_RespectsJSONStringBoundaries(t *testing.T) {
	secret := "0123456789abcdef0123456789abcdef"
	cases := []struct {
		name string
		body string
		keep string
	}{
		{
			"bracket_in_the_first_array_value",
			`{"Api-Key":["[REDACTED]","` + secret + `"],"Content-Type":["application/json"]}`,
			"Content-Type",
		},
		{
			"bracket_inside_a_value",
			`{"Api-Key":["a]b","` + secret + `"],"Content-Type":["application/json"]}`,
			"Content-Type",
		},
		{
			"escaped_quote_in_a_scalar_value",
			`{"api-key":"ab\"` + secret + `","error":"unauthorized"}`,
			"unauthorized",
		},
		{
			"escaped_quote_in_an_array_value",
			`{"api-key":["ab\"` + secret + `"],"error":"unauthorized"}`,
			"unauthorized",
		},
	}

	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got := SanitizeErrorBody([]byte(c.body), 0)
			if strings.Contains(got, secret) {
				t.Errorf("credential survived sanitization: %q", got)
			}
			if !strings.Contains(got, "[REDACTED]") {
				t.Errorf("want the value masked, got %q", got)
			}
			if c.keep != "" && !strings.Contains(got, c.keep) {
				t.Errorf("want %q to survive, got %q", c.keep, got)
			}
			// Every clip through the value must leave nothing usable.
			for cut := len(c.body); cut > strings.Index(c.body, ":")+1; cut-- {
				if clipped := SanitizeErrorBody([]byte(c.body[:cut]), 0); strings.Contains(clipped, secret[:8]) {
					t.Fatalf("cut at %d left a prefix of the credential: %q", cut, clipped)
				}
			}
		})
	}
}

// TestSanitizeErrorBody_StopsAtAnEscapedBackslash pins the other half
// of escape handling: a value ending in an escaped backslash ends
// there, so the mask must not run on and swallow the fields after it.
// The pair of cases matters — an atom that mishandles escapes either
// stops too early (leaking) or too late (eating the diagnostic).
func TestSanitizeErrorBody_StopsAtAnEscapedBackslash(t *testing.T) {
	got := SanitizeErrorBody([]byte(`{"api-key":"ab\\","next":"keep-me"}`), 0)
	want := `{"api-key":"[REDACTED]","next":"keep-me"}`
	if got != want {
		t.Errorf("got %q, want %q", got, want)
	}
}

// TestSanitizeErrorBody_BoundsWorkByMaxLen pins that a caller asking
// for 300 bytes does not pay to scan megabytes. The list-models paths
// read their bodies with an unbounded io.ReadAll, so the input is
// whatever the upstream sent.
func TestSanitizeErrorBody_BoundsWorkByMaxLen(t *testing.T) {
	secret := "0123456789abcdef0123456789abcdef"
	big := append([]byte(`{"error":"unauthorized","headers":{"api-key":"`+secret+`"},"detail":"`),
		bytes.Repeat([]byte("x"), 8<<20)...) // 8 MB

	start := time.Now()
	got := SanitizeErrorBody(big, 300)
	elapsed := time.Since(start)

	if elapsed > 250*time.Millisecond {
		t.Errorf("took %v on an 8 MB body for a 300-byte snippet", elapsed)
	}
	if strings.Contains(got, secret) {
		t.Errorf("credential survived: %q", got)
	}
	if len(got) > 303+len("...") {
		t.Errorf("snippet is %d bytes, want at most maxLen plus the ellipsis", len(got))
	}
	if !strings.Contains(got, "unauthorized") {
		t.Errorf("want the head of the body kept, got %q", got)
	}
}

// TestSanitizeErrorBody_MasksACredentialStraddlingMaxLen is the reason
// cutting the input first is safe: the marker that makes a credential
// recognisable precedes it, so the head that survives the cut is still
// matched and masked.
func TestSanitizeErrorBody_MasksACredentialStraddlingMaxLen(t *testing.T) {
	secret := "0123456789abcdef0123456789abcdef"
	for _, shape := range []string{
		`{"api-key":"` + secret + `"}`,
		"authorization: Bearer " + secret,
		"key sk-live-" + secret,
	} {
		for cut := len(shape) - len(secret) + 1; cut < len(shape); cut++ {
			got := SanitizeErrorBody([]byte(shape), cut)
			if strings.Contains(got, secret[:8]) {
				t.Fatalf("maxLen %d left a prefix of the credential: %q", cut, got)
			}
		}
	}
}

// TestSanitizeErrorBody_CutsOnRuneBoundaries keeps a non-ASCII body
// readable. These snippets travel into JSON error responses and logs,
// and a halved character shows up as a replacement glyph in the middle
// of the upstream complaint someone is trying to read.
func TestSanitizeErrorBody_CutsOnRuneBoundaries(t *testing.T) {
	// Three-byte runes against caps that are not multiples of three, so
	// both the input cut and the output cut land inside a character.
	body := strings.Repeat("ü", 200) + "€" + strings.Repeat("ß", 200)
	for _, maxLen := range []int{1, 2, 7, 50, 101, 299, 300} {
		got := SanitizeErrorBody([]byte(body), maxLen)
		if !utf8.ValidString(got) {
			t.Errorf("maxLen %d produced invalid UTF-8: %q", maxLen, got)
		}
		if len(got) > maxLen+len("...") {
			t.Errorf("maxLen %d produced %d bytes", maxLen, len(got))
		}
	}
}
