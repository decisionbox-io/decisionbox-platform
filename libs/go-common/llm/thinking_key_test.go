package llm

import "testing"

func TestThinkingSwitchedOff(t *testing.T) {
	cases := []struct {
		cfg  ProviderConfig
		want bool
	}{
		{nil, false},
		{ProviderConfig{}, false},
		{ProviderConfig{ThinkingKey: "off"}, true},
		{ProviderConfig{ThinkingKey: " OFF "}, true},
		{ProviderConfig{ThinkingKey: "on"}, false},
		{ProviderConfig{ThinkingKey: "false"}, false},
		{ProviderConfig{ThinkingKey: ""}, false},
	}
	for _, c := range cases {
		if got := ThinkingSwitchedOff(c.cfg); got != c.want {
			t.Errorf("ThinkingSwitchedOff(%v) = %v, want %v", c.cfg, got, c.want)
		}
	}
}
