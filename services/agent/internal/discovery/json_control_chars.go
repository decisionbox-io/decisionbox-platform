package discovery

import (
	"fmt"
	"strings"
)

// escapeControlCharsInStrings makes a model's JSON legal where it wrote a raw control
// character inside a string literal.
//
// JSON forbids U+0000 to U+001F inside a string; they must be escaped. Models write them
// raw anyway -- a line break typed as an actual newline, or, from Qwen 3.8, a paragraph
// break typed as two vertical tabs (U+000B). The strict decoder then rejects the whole
// answer ("invalid character '\v' in string literal") and the area is asked again: on a
// thinking model that is ten minutes of generation thrown away for one byte.
//
// Inside a string literal, a newline, carriage return or tab is escaped as itself, a
// vertical tab or form feed as the line break it stands for, and anything else as its
// \u escape. Outside a string nothing changes: whitespace there is legal, and anything
// else is a syntax error this must not paper over. Escapes the model wrote are left
// alone, so an escaped quote does not end the string.
func escapeControlCharsInStrings(s string) string {
	// Fast path: nothing to escape.
	clean := true
	for i := 0; i < len(s); i++ {
		if s[i] < 0x20 && s[i] != ' ' {
			clean = false
			break
		}
	}
	if clean {
		return s
	}

	var b strings.Builder
	b.Grow(len(s) + 16)
	inString, escaped := false, false
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !inString {
			if c == '"' {
				inString = true
			}
			b.WriteByte(c)
			continue
		}
		if escaped {
			escaped = false
			b.WriteByte(c)
			continue
		}
		switch {
		case c == '\\':
			escaped = true
			b.WriteByte(c)
		case c == '"':
			inString = false
			b.WriteByte(c)
		case c == '\n', c == '\v', c == '\f':
			b.WriteString(`\n`)
		case c == '\r':
			b.WriteString(`\r`)
		case c == '\t':
			b.WriteString(`\t`)
		case c < 0x20:
			fmt.Fprintf(&b, `\u%04x`, c)
		default:
			b.WriteByte(c)
		}
	}
	return b.String()
}
