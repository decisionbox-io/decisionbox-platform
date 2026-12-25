package warehouse

import "testing"

// The three shapes a provider's methods come in, registered once for this
// file. Named apart from every other test's slugs because the registry is
// process-global.
func init() {
	RegisterWithMeta("identity-test-source", func(ProviderConfig) (Provider, error) { return nil, nil }, ProviderMeta{
		Name: "Identity test source",
		AuthMethods: []AuthMethod{
			{ID: "ambient", Name: "Ambient identity"},
			{ID: "password", Name: "Password", Fields: []ConfigField{
				{Key: "credentials", Type: FieldTypeCredential, Required: true},
			}},
			{ID: "consent", Name: "Consent", Flow: FlowAuthorizationCode},
			{ID: "role", Name: "Assume a role", Fields: []ConfigField{
				{Key: "role_arn", Type: "string", Required: true},
			}},
		},
	})
	RegisterWithMeta("identity-test-silent", func(ProviderConfig) (Provider, error) { return nil, nil }, ProviderMeta{
		Name: "Declares no methods",
	})
}

// The method in force is the one the config names, and the FIRST declared one
// when it names none — which is what the selector defaults to and what the
// credential libraries themselves default to, so a datasource configured
// before the selector existed resolves to what it has been using all along.
func TestSelectedAuthMethod(t *testing.T) {
	cases := []struct {
		name   string
		cfg    ProviderConfig
		wantID string
		wantOK bool
	}{
		{"named", ProviderConfig{AuthMethodKey: "password"}, "password", true},
		{"unnamed falls to the first", ProviderConfig{}, "ambient", true},
		{"empty falls to the first", ProviderConfig{AuthMethodKey: ""}, "ambient", true},
		{"a method that is not declared", ProviderConfig{AuthMethodKey: "invented"}, "", false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			m, ok := SelectedAuthMethod("identity-test-source", tc.cfg)
			if ok != tc.wantOK {
				t.Fatalf("ok = %v, want %v", ok, tc.wantOK)
			}
			if m.ID != tc.wantID {
				t.Errorf("id = %q, want %q", m.ID, tc.wantID)
			}
		})
	}

	if _, ok := SelectedAuthMethod("identity-test-silent", ProviderConfig{}); ok {
		t.Error("a provider that declares no methods must report that it cannot say")
	}
	if _, ok := SelectedAuthMethod("not-registered-at-all", ProviderConfig{}); ok {
		t.Error("an unregistered provider must report that it cannot say")
	}
}

// Whether the stored credential is what the connection is made with. The
// consent case is the one a fields-only test gets wrong: it renders no form,
// and its credential is the durable token the consent produced.
func TestCredentialEstablishesIdentity(t *testing.T) {
	cases := []struct {
		method string
		want   bool
		why    string
	}{
		{"password", true, "the form value IS the credential"},
		{"consent", true, "the stored refresh token is the credential, and there is no form"},
		{"ambient", false, "authenticates as whatever the process already is"},
		{"role", false, "a role to assume is not the credential the connection is made with"},
		{"invented", false, "a method that cannot be established is not an identity"},
	}
	for _, tc := range cases {
		t.Run(tc.method, func(t *testing.T) {
			got := CredentialEstablishesIdentity("identity-test-source", ProviderConfig{AuthMethodKey: tc.method})
			if got != tc.want {
				t.Errorf("CredentialEstablishesIdentity(%q) = %v, want %v — %s", tc.method, got, tc.want, tc.why)
			}
		})
	}

	if CredentialEstablishesIdentity("identity-test-silent", ProviderConfig{}) {
		t.Error("a provider that cannot say which method is in force establishes no identity")
	}
}
