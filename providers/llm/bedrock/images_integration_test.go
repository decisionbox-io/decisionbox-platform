//go:build integration

package bedrock

import (
	"bytes"
	"context"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"math/rand"
	"strings"
	"testing"
	"time"

	gollm "github.com/decisionbox-io/decisionbox/libs/go-common/llm"
)

// TestInteg_Bedrock_ClaudeReadsToolResultImage proves an image on a tool
// result reaches Claude through the Anthropic wire: a PNG of a random
// number goes back as a view_image result and the model must read it out.
// A random number means a right answer cannot come from anywhere else.
func TestInteg_Bedrock_ClaudeReadsToolResultImage(t *testing.T) {
	region := skipIfNoRegion(t)
	model := bedrockModel()
	if !gollm.SupportsImages(providerName, model, nil) {
		t.Fatalf("SupportsImages(bedrock, %q) = false, want true for a Claude model", model)
	}
	p, err := buildProvider(region, model)
	if err != nil {
		t.Fatalf("build provider: %v", err)
	}

	number := fmt.Sprintf("%05d", rand.New(rand.NewSource(time.Now().UnixNano())).Intn(100000))
	const callID = "toolu_view_page_1"
	resp, err := p.Chat(context.Background(), gollm.ChatRequest{
		Model:     model,
		MaxTokens: 2048,
		Messages: []gollm.Message{
			{Role: "user", Content: "What number is printed on page 1 of the attachment? Reply with the digits only."},
			{Role: "assistant", ToolCalls: []gollm.ToolCall{{ID: callID, Name: "view_image", Input: map[string]interface{}{"page": 1}}}},
			{Role: "user", ToolResults: []gollm.ToolResult{{
				CallID:  callID,
				Content: "Page 1 of the attachment.",
				Images:  []gollm.Image{{MediaType: "image/png", Data: digitsPNG(t, number)}},
			}}},
		},
		Tools: []gollm.ToolDefinition{{
			Name:        "view_image",
			Description: "Show one page of the attached document as an image.",
			InputSchema: map[string]interface{}{
				"type":       "object",
				"properties": map[string]interface{}{"page": map[string]interface{}{"type": "integer"}},
			},
		}},
	})
	maybeSkipOnRateLimit(t, err)
	if err != nil {
		t.Fatalf("Chat: %v", err)
	}
	if !strings.Contains(resp.Content, number) {
		t.Fatalf("model answered %q, want it to read %s from the image", resp.Content, number)
	}
	t.Logf("model %s read %s from the image (answer %q, input tokens %d)", model, number, resp.Content, resp.Usage.InputTokens)
}

// digitFont is a 5x7 bitmap of the digits 0-9, one string per row.
var digitFont = [10][7]string{
	{"01110", "10001", "10011", "10101", "11001", "10001", "01110"},
	{"00100", "01100", "00100", "00100", "00100", "00100", "01110"},
	{"01110", "10001", "00001", "00010", "00100", "01000", "11111"},
	{"11111", "00010", "00100", "00010", "00001", "10001", "01110"},
	{"00010", "00110", "01010", "10010", "11111", "00010", "00010"},
	{"11111", "10000", "11110", "00001", "00001", "10001", "01110"},
	{"00110", "01000", "10000", "11110", "10001", "10001", "01110"},
	{"11111", "00001", "00010", "00100", "01000", "01000", "01000"},
	{"01110", "10001", "10001", "01110", "10001", "10001", "01110"},
	{"01110", "10001", "10001", "01111", "00001", "00010", "01100"},
}

// digitsPNG renders s (digits only) black on white, large enough to read.
func digitsPNG(t *testing.T, s string) []byte {
	t.Helper()
	const scale, margin = 16, 32
	w := margin*2 + len(s)*6*scale
	h := margin*2 + 7*scale
	img := image.NewGray(image.Rect(0, 0, w, h))
	for i := range img.Pix {
		img.Pix[i] = 0xff
	}
	for i, ch := range s {
		glyph := digitFont[ch-'0']
		for row, bits := range glyph {
			for col, bit := range bits {
				if bit != '1' {
					continue
				}
				x0, y0 := margin+(i*6+col)*scale, margin+row*scale
				for y := y0; y < y0+scale; y++ {
					for x := x0; x < x0+scale; x++ {
						img.SetGray(x, y, color.Gray{})
					}
				}
			}
		}
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatalf("encode png: %v", err)
	}
	return buf.Bytes()
}
