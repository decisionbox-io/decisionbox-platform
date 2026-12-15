package discovery

import (
	"strings"
	"testing"
)

// The question text is read by a person. The prompt used to give "insight
// <id>" as an example of what to reference, and Qwen 3.8 27B wrote the
// insight UUID into every question it asked. The example names a finding by
// its title, and the id belongs only in linked_target.
func TestQuestionsPromptKeepsIDsOutOfTheQuestionText(t *testing.T) {
	if strings.Contains(questionsPromptTemplate, "insight <id>") {
		t.Error("the prompt still offers an insight id as something to reference in the question")
	}
	if !strings.Contains(questionsPromptTemplate, "never write an insight or recommendation id") {
		t.Error("the prompt does not tell the model to keep ids out of the question text")
	}
	if !strings.Contains(questionsPromptTemplate, "linked_target") {
		t.Error("the prompt no longer says where the id goes")
	}
}
