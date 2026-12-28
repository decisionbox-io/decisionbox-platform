package agentserver

import (
	"testing"

	gowarehouse "github.com/decisionbox-io/decisionbox/libs/go-common/warehouse"
)

// Shape-declaring stub providers for this package's tests. Registration only
// needs a non-nil factory; nothing here is ever constructed.
//
// They live in their own file because more than one test reads them, and the
// registry is process-global: a package whose stubs are registered from
// whichever test file happened to need them first breaks the moment that file
// is the one that moves.

func shapeStubFactory(gowarehouse.ProviderConfig) (gowarehouse.Provider, error) { return nil, nil }

// stubAuthMethods are the two shapes that matter to anything reading a
// datasource's identity: a method whose form value IS the credential, and one
// that authenticates as whatever the deployment already is. Every registered
// provider declares its methods, so a stub that declares none is not a
// simplification — it is a provider the registry cannot answer for.
//
// The credential method is first because first is the default when a config
// names none, which is what a datasource configured before the selector
// existed resolves to.
func stubAuthMethods() []gowarehouse.AuthMethod {
	return []gowarehouse.AuthMethod{
		{
			ID: "password", Name: "Password",
			Fields: []gowarehouse.ConfigField{
				{Key: "credentials", Label: "Password", Required: true, Type: gowarehouse.FieldTypeCredential},
			},
		},
		{ID: "ambient", Name: "Ambient identity"},
	}
}

func init() {
	gowarehouse.RegisterWithMeta("test-tabular-source", shapeStubFactory, gowarehouse.ProviderMeta{
		Name:        "Tabular test source",
		AuthMethods: stubAuthMethods(),
	})
	gowarehouse.RegisterWithMeta("test-cube-source", shapeStubFactory, gowarehouse.ProviderMeta{
		Name:        "Cube test source",
		Capability:  gowarehouse.Capability{Shape: gowarehouse.ShapeCube},
		AuthMethods: stubAuthMethods(),
	})
}

// Every provider this service registers declares its auth methods, and every
// declared method says how it authenticates.
//
// A provider that declares none cannot answer "is the stored credential the
// identity this connects as?", so the agent records no identity for it and such
// a datasource rebuilds its index on every run rather than risk reusing one
// built as somebody else. That is the safe answer, and a silent one: this test
// is where a new provider finds out, rather than a customer wondering why the
// skip never fires.
func TestEveryRegisteredProviderDeclaresItsAuthMethods(t *testing.T) {
	for _, meta := range gowarehouse.RegisteredProvidersMeta() {
		if len(meta.AuthMethods) == 0 {
			t.Errorf("provider %q declares no auth methods, so nothing can tell whether its stored credential is the identity it connects as", meta.ID)
		}
	}
}
