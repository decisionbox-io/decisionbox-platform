package discovery

import (
	"encoding/json"
	"testing"
)

func TestEscapeControlCharsInStrings(t *testing.T) {
	cases := []struct{ name, in, want string }{
		{"paragraph break as vertical tabs", "{\"d\":\"a.\v\vb\"}", `{"d":"a.\n\nb"}`},
		{"raw newline and tab", "{\"d\":\"a\nb\tc\r\"}", `{"d":"a\nb\tc\r"}`},
		{"other control char", "{\"d\":\"a\x01b\"}", `{"d":"a\u0001b"}`},
		{"escaped quote does not end the string", "{\"d\":\"say \\\"hi\\\"\vnow\"}", `{"d":"say \"hi\"\nnow"}`},
		{"escapes already written are kept", `{"d":"a\nb"}`, `{"d":"a\nb"}`},
		{"whitespace between tokens is untouched", "{\n\t\"d\": \"x\"\n}", "{\n\t\"d\": \"x\"\n}"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			got := escapeControlCharsInStrings(c.in)
			if got != c.want {
				t.Fatalf("got %q, want %q", got, c.want)
			}
			var v any
			if err := json.Unmarshal([]byte(got), &v); err != nil {
				t.Fatalf("result is not valid JSON: %v", err)
			}
		})
	}
}

// The analysis response that failed live: a paragraph break written as two raw vertical
// tabs inside the description. It parses after cleaning, and the break survives as one.
func TestCleanJSONResponse_AcceptsRawVerticalTabs(t *testing.T) {
	raw := "{\"insights\":[{\"name\":\"n\",\"description\":\"First paragraph.\v\vSecond paragraph.\"}]}"
	var v struct {
		Insights []struct{ Description string } `json:"insights"`
	}
	if err := json.Unmarshal([]byte(cleanJSONResponse(raw)), &v); err != nil {
		t.Fatalf("cleaned response does not parse: %v", err)
	}
	if got, want := v.Insights[0].Description, "First paragraph.\n\nSecond paragraph."; got != want {
		t.Fatalf("description = %q, want %q", got, want)
	}
}
