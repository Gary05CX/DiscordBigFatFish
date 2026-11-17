package bot

import (
	"context"
	"os"
	osexec "os/exec"
	"reflect"
	"strings"
	"testing"
)

type modelStep struct {
	Stage string `json:"stage"`
	Value Fields `json:"value"`
}

type modelCall struct {
	Stage  string `json:"stage"`
	System string `json:"system"`
	Input  Fields `json:"input"`
}

type conversationFixture struct {
	Name    string            `json:"name"`
	Trigger string            `json:"trigger"`
	Adult   bool              `json:"adult"`
	Search  bool              `json:"search"`
	Input   conversationInput `json:"input"`
	Steps   []modelStep       `json:"steps"`
}

type conversationResult struct {
	Calls   []modelCall `json:"calls"`
	Events  []Audit     `json:"events"`
	Outcome string      `json:"outcome"`
	Reply   *string     `json:"reply"`
}

type fixtureModel struct {
	t      *testing.T
	steps  []modelStep
	result *conversationResult
}

func (m *fixtureModel) ask(_ context.Context, stage string, p Prompt, validate func(Fields) bool, _ Record, _ func() error) (Fields, error) {
	i := len(m.result.Calls)
	if i >= len(m.steps) || stage != m.steps[i].Stage {
		m.t.Fatalf("unexpected model stage %q at call %d", stage, i)
	}
	call := modelCall{Stage: stage, System: p[0].Content}
	require(m.t, decode([]byte(p[1].Content), &call.Input, false))
	m.result.Calls = append(m.result.Calls, call)
	value := m.steps[i].Value
	if !validate(value) {
		m.t.Fatalf("%s rejected fixture %#v", stage, value)
	}
	return value, nil
}

func TestBunConversationParity(t *testing.T) {
	if os.Getenv("DISCORD_GO_TEST_BUN") != "1" {
		t.Skip("set DISCORD_GO_TEST_BUN=1 with Bun dependencies installed")
	}
	input := conversationInput{
		Current: contextMessage{ID: "600", ReferenceID: ptr("500"), AuthorID: "40", Author: "小魚",
			Role: "user", Text: "你知唔知今日點樣？", ImageText: "附圖文字", AttachmentCount: 1},
		History: []contextMessage{{ID: "500", AuthorID: "20", Author: "bot",
			Bot: true, Role: "assistant", Text: "前文"}},
	}
	input.Self.ID = "20"
	review := Fields{"verdict": "allow"}
	answer := Fields{"final_text": "<think>hidden</think>公開答案 [1] https://example.com"}
	cases := []conversationFixture{
		{"direct", "mention", false, false, input, []modelStep{{"answer", answer}}},
		{"background skip", "installed", false, false, input, []modelStep{{"decide", Fields{"action": "skip", "reason": "等候"}}}},
		{"adult review", "reply", true, false, input, []modelStep{
			{"filter_input", review}, {"answer", answer}, {"filter_output", Fields{"verdict": "reject"}},
		}},
		{"blocked search", "mention", false, true, input, []modelStep{
			{"draft", Fields{"search_query": "香港天氣"}}, {"search_gate", Fields{"public": false}}, {"answer", answer},
		}},
	}
	bun := osexec.Command("bun", "-e", `
import { Conversation, loadPrompts } from './src/ai/conversation.ts';
const cases = await Bun.stdin.json();
const prompts = await loadPrompts();
const results = [];
for (const c of cases) {
  const calls = [], events = [];
  const model = { async json(stage, messages, schema) {
    const step = c.steps[calls.length];
    if (step?.stage !== stage) throw new Error("Unexpected stage: " + stage);
    calls.push({ stage, system: messages[0].content, input: JSON.parse(messages[1].content) });
    return schema.parse(step.value);
  } };
  const search = c.search ? () => { throw new Error("Private search must be blocked"); } : undefined;
  const turn = { trigger: c.trigger, scope: { adult: c.adult }, message: { isBot: false } };
  const result = await new Conversation(model, prompts, search).run(turn, c.input,
    async (event) => { events.push(event); }, async () => {});
  results.push({ calls, events, ...result });
}
console.log(JSON.stringify(results));
`)
	bun.Dir = "../.."
	bun.Stdin = strings.NewReader(compactJSON(cases))
	raw, err := bun.CombinedOutput()
	if err != nil {
		t.Fatalf("Bun fixtures: %v\n%s", err, raw)
	}
	var expected []conversationResult
	require(t, decode(raw, &expected, false))
	p := prompts{}
	for path, dest := range map[string]*string{"systemPrompt.md": &p.General, "system18Prompt.md": &p.Adult, "filterSystemPrompt.md": &p.Filter} {
		data, err := os.ReadFile("../../" + path)
		require(t, err)
		*dest = string(data)
	}
	p.Refusal = refusalText.FindStringSubmatch(p.Filter)[1]
	for i, tc := range cases {
		t.Run(tc.Name, func(t *testing.T) {
			actual := conversationResult{}
			service := conversation{model: &fixtureModel{t, tc.Steps, &actual}, p: p}
			if tc.Search {
				service.searchRoot = "disabled-by-fixture"
			}
			turn := Turn{Trigger: tc.Trigger, Scope: Scope{Adult: tc.Adult}}
			result, err := service.run(t.Context(), turn, tc.Input, func(a Audit) error {
				actual.Events = append(actual.Events, a)
				return nil
			}, func() error { return nil }, nil)
			require(t, err)
			actual.Outcome, actual.Reply = result.State, result.Reply
			if !reflect.DeepEqual(expected[i], actual) {
				t.Fatalf("Bun and Go differ\nBun: %s\n Go: %s", compactJSON(expected[i]), compactJSON(actual))
			}
		})
	}
}
