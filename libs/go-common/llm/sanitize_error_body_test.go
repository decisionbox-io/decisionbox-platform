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

// Both shapes an upstream echoes a credential in: a header line, and
// the same header as JSON. The JSON one used to survive, which mattered
// for a key with no prefix the other branches recognise — an Azure
// OpenAI key is 32 hex characters.
func TestSanitizeErrorBody_RedactsEchoedCredentials(t *testing.T) {
	secret := "0123456789abcdef0123456789abcdef"
	cases := []struct {
		name string
		body string
		// keep must survive: redaction may not swallow the diagnostic.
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

// The sanitizer must not eat the error it exists to show. A body naming
// a key with no value beside it is the common 401 shape.
func TestSanitizeErrorBody_LeavesInnocuousBodiesAlone(t *testing.T) {
	body := `{"error":{"message":"Incorrect API key provided","type":"invalid_request_error"}}`
	if got := SanitizeErrorBody([]byte(body), 0); got != body {
		t.Errorf("innocuous body was altered:\n got %q\nwant %q", got, body)
	}
}

// No caller may be handed a half-masked key.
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

// A clipped body arrives without its closing quote, and a pattern that
// insisted on one would match nothing and pass the partial key through.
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

// The shape a Go gateway produces: http.Header is a map[string][]string,
// so a value marshals as an array and the quote no longer follows the
// colon.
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

	// And the same body clipped mid-value.
	for _, cut := range []int{len(marshalled) - 30, len(marshalled) - 12, len(marshalled) - 3} {
		clipped := SanitizeErrorBody(marshalled[:cut], 0)
		if strings.Contains(clipped, secret[:8]) {
			t.Errorf("cut at %d left a prefix of the credential: %q", cut, clipped)
		}
	}
}

// The whole value is masked, not its first string: a header can hold
// several values and which is live is not knowable here.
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

	// Every clip through the array must leave nothing recognisable.
	for cut := len(marshalled) - 1; cut > strings.Index(string(marshalled), "Api-Key"); cut-- {
		clipped := SanitizeErrorBody(marshalled[:cut], 0)
		if strings.Contains(clipped, secret[:8]) {
			t.Fatalf("cut at %d left a prefix of the credential: %q", cut, clipped)
		}
	}
}

// The alphabet a bearer token actually uses: standard base64 carries
// "+", "/" and "=", and a word-character class ended the match on the
// first of them.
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

// Delimiters that appear inside a value: a bracket in the first array
// value ended the array match early and left the rest in the clear, and
// an escaped quote ended a string match early.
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

// The other half of escape handling: a value ending in an escaped
// backslash ends there, so the mask must not swallow what follows. An
// atom that mishandles escapes either leaks or eats the diagnostic.
func TestSanitizeErrorBody_StopsAtAnEscapedBackslash(t *testing.T) {
	got := SanitizeErrorBody([]byte(`{"api-key":"ab\\","next":"keep-me"}`), 0)
	want := `{"api-key":"[REDACTED]","next":"keep-me"}`
	if got != want {
		t.Errorf("got %q, want %q", got, want)
	}
}

// A caller asking for 300 bytes must not pay to scan megabytes: the
// list-models paths read their bodies with an unbounded io.ReadAll.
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

// Why cutting the input first is safe: the marker that makes a
// credential recognisable precedes it, so the surviving head is masked.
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

// A halved character shows up as a replacement glyph in the middle of
// the upstream complaint these snippets exist to carry.
func TestSanitizeErrorBody_CutsOnRuneBoundaries(t *testing.T) {
	// Three-byte runes against caps that are not multiples of three, so
	// both cuts land inside a character.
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
