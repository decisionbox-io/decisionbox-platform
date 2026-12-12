package llm

import "strings"

// Model-family rules that hold whichever provider serves the model.
//
// The catalog is keyed on (provider, model), and a gateway (LiteLLM, an
// OpenAI-compatible proxy) hides the backend behind whatever name its operator
// chose. A rule that depends on what the model IS, rather than on which
// catalog row it matched, therefore has to read the name itself, or every
// gateway route falls through to the defaults for a model nobody knows.

// QwenMinInputWindow is the smallest context window DecisionBox assumes for a
// Qwen model.
//
// Current Qwen models serve 128K or more. Smaller figures reach DecisionBox
// from a self-hosted server started with a short max-model-len, or a gateway
// route annotated for one, and budgeting a run against them starves every
// phase of evidence. An operator who really runs a shorter window says so
// with max_input_tokens, which still wins, and a context-overflow response
// still teaches the run the endpoint's real window.
const QwenMinInputWindow = 131072

// IsQwenModel reports whether a model name names a Qwen model, under any
// provider's spelling: "qwen3.5", "Qwen/Qwen3.8-27B", "qwen.qwen3-32b-v1:0",
// "deepinfra/Qwen/Qwen3.8-Max".
func IsQwenModel(model string) bool {
	return strings.Contains(strings.ToLower(model), "qwen")
}

// FloorInputWindow raises a resolved input window to the model family's
// floor. Ollama is exempt: its num_ctx is the server's real allocation, and
// Ollama silently cuts a prompt that exceeds it instead of rejecting it, so a
// window above num_ctx would lose evidence without any error to learn from.
// A non-positive window means "unknown" and is returned unchanged.
func FloorInputWindow(providerName, model string, window int) int {
	if window <= 0 || providerName == "ollama" {
		return window
	}
	if IsQwenModel(model) && window < QwenMinInputWindow {
		return QwenMinInputWindow
	}
	return window
}

// nonThinkingQwenMarkers are the name parts of Qwen 3 variants released
// without a thinking mode (the 2507 Instruct and Coder lines).
var nonThinkingQwenMarkers = []string{"instruct", "coder", "non-thinking", "nothink"}

// ThinksByDefault reports a model family that writes a hidden reasoning
// block before every answer unless the request switches it off.
//
// That block is generated output: it counts against max_tokens exactly like
// the answer does. A budget sized for a model that answers directly is spent
// on the thinking and the answer is cut off, so every phase that sizes an
// output budget needs to know.
//
// Only budget sizing reads this. Whether a request carries a reasoning
// setting is still decided by the catalog (IsReasoningModel), because a
// provider rejects a reasoning field it does not accept.
func ThinksByDefault(model string) bool {
	lc := strings.ToLower(model)
	if !strings.Contains(lc, "qwen3") {
		return false
	}
	for _, m := range nonThinkingQwenMarkers {
		if strings.Contains(lc, m) {
			return false
		}
	}
	return true
}
