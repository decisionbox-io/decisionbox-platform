package warehouse

import (
	"crypto/sha256"
	"encoding/hex"
)

// LegacyCredentialsKey is the secret key under which every project's
// warehouse credentials were stored before multi-warehouse. It remains
// the key for the primary/"default" warehouse so existing single-warehouse
// projects keep working with no secret migration.
const LegacyCredentialsKey = "warehouse-credentials"

// DefaultWarehouseID is the reserved id of the primary warehouse for
// legacy / single-warehouse projects. Mirrors models.DefaultWarehouseID
// (kept here so this package has no dependency on the models package).
const DefaultWarehouseID = "default"

// CredentialsKey returns the secret-provider key that holds the
// credentials for a given warehouse id.
//
// The primary/"default" warehouse (and the empty-id case) maps to the
// legacy "warehouse-credentials" key — so existing projects need no
// secret migration. Any additional warehouse maps to a namespaced
// "warehouse-credentials-<hex(id)>" key.
//
// The id is hex-encoded, not appended raw, because cloud secret backends
// compose this key into the provider-side secret name and restrict that name
// to a limited charset: GCP allows [A-Za-z0-9_-], Azure Key Vault only
// [A-Za-z0-9-]. A raw id like "wh_b" (underscore) or an earlier ":" delimiter
// is rejected by those backends, so secondary-warehouse Set/Get would fail.
// Hex ([0-9a-f]) plus the hyphen delimiter is accepted by every supported
// backend (GCP, Azure, AWS, Mongo), is deterministic, and is collision-free
// across distinct ids. The Mongo secrets backend's unique index on
// (namespace, project_id, key) supports one value per key, so N warehouses =
// N distinct secret rows per project.
func CredentialsKey(warehouseID string) string {
	if warehouseID == "" || warehouseID == DefaultWarehouseID {
		return LegacyCredentialsKey
	}
	return LegacyCredentialsKey + "-" + hex.EncodeToString([]byte(warehouseID))
}

// CredentialRefKey is the datasource-config key naming the shared credential a
// datasource reads.
//
// It exists because a credential can be shared. A grant obtained once and used
// by several datasources cannot live under a key derived from any one of them,
// and derivation is exactly what CredentialsKey does. When this is set the agent
// reads the shared slot it names; when it is not — which is every datasource
// that does not share one — nothing about the read changes.
//
// Its value is an opaque id, NOT a secret key. See SharedCredentialKey for why
// that distinction is the whole of the access control here.
const CredentialRefKey = "credential_ref" //nolint:gosec // G101: the name of a config field, not a credential

// sharedCredentialPrefix namespaces credentials that several datasources read.
// Nothing else in a project's secrets lives under it.
const sharedCredentialPrefix = "warehouse-shared-credential"

// SharedCredentialKey returns the secret key holding a credential obtained FOR
// one consumer, named by an opaque id. Reports false when either half is empty.
//
// # Why the consumer is part of the key
//
// A datasource's config is writable by anyone who can edit the project, and a
// reference in it is just a string. Without the consumer, a member could point
// ANY datasource at a credential obtained for another — and some providers make
// that an exfiltration rather than a failure. The Postgres provider reads
// credentials_json as the password and host from config, so a datasource naming
// an analytics connection's slot and an attacker's host would send that
// connection's Google refresh token straight to it.
//
// Composing the consumer in means a datasource can only ever address a
// credential obtained for its own provider. Several datasources of that provider
// still share one, which is the point; nothing else can reach it. Found in
// review — the earlier version namespaced the key away from other FEATURES'
// secrets and stopped there, which left this open.
//
// # Why it is hashed
//
// The parts are joined with a separator that cannot appear in a secret name, so
// a readable key would have to encode them, and the composed Azure Key Vault
// name — "<namespace>-<projectID>-<key>", capped at 127 characters — has no room
// for that. A hash is fixed-width and unambiguous: the domain separator means no
// pair of (consumer, id) values can be rearranged into another pair's key, which
// a hyphen-joined key could be when one provider slug is a prefix of another.
//
// The cost is that a secret's name no longer says which connection it belongs
// to. That is worth one exfiltration path.
func SharedCredentialKey(consumer, id string) (string, bool) {
	if consumer == "" || id == "" {
		return "", false
	}
	sum := sha256.Sum256([]byte(consumer + "\x00" + id))
	return sharedCredentialPrefix + "-" + hex.EncodeToString(sum[:16]), true
}

// SelectedAuthMethod returns the auth method a datasource's configuration
// selects, and whether it could be established.
//
// The method named by AuthMethodKey, or — when the config names none — the
// provider's FIRST declared method. First is what the selector defaults to,
// and every credential library here defaults the same way, so a datasource
// configured before the selector existed resolves to what it has been using
// all along.
//
// Reports false when the provider is not registered, declares no methods at
// all, or the config names one it does not declare. Callers decide what to do
// with "cannot tell" — it is not the same as "no credential".
func SelectedAuthMethod(provider string, cfg ProviderConfig) (AuthMethod, bool) {
	meta, ok := GetProviderMeta(provider)
	if !ok || len(meta.AuthMethods) == 0 {
		return AuthMethod{}, false
	}
	id := cfg[AuthMethodKey]
	if id == "" {
		return meta.AuthMethods[0], true
	}
	for _, m := range meta.AuthMethods {
		if m.ID == id {
			return m, true
		}
	}
	return AuthMethod{}, false
}

// UsesStoredCredential reports whether this method authenticates with the
// credential stored for the datasource, rather than with an ambient identity
// the deployment supplies.
//
// Two shapes count. A method with a FieldTypeCredential field is a form whose
// value IS the credential. A FlowAuthorizationCode method renders no form at
// all — its credential is the durable token a consent produced — so testing
// the fields alone would read it as ambient.
//
// Everything else authenticates as whatever the process already is: an
// instance profile, a workload identity, an ADC chain. A credential may well
// be stored for such a datasource — switching a method does not delete what
// the previous one needed — and it plays no part in the connection.
func (m AuthMethod) UsesStoredCredential() bool {
	if m.Flow == FlowAuthorizationCode {
		return true
	}
	for _, f := range m.Fields {
		if f.Type == FieldTypeCredential {
			return true
		}
	}
	return false
}

// CredentialEstablishesIdentity reports whether the credential stored for a
// datasource identifies who the provider will connect as.
//
// Asked before recording a credential's fingerprint alongside an index, where
// the question is not "is there a credential?" but "is this credential what
// the connection is made with?". For an ambient method it is not: the stored
// value is ignored, so hashing it would record an identity that cannot change
// when the real one does — and a later run comparing the two would find them
// equal and reuse sample rows collected as somebody else.
//
// False when the method cannot be established, which is the same answer for
// the same reason: an identity that cannot be shown is not an identity.
func CredentialEstablishesIdentity(provider string, cfg ProviderConfig) bool {
	m, ok := SelectedAuthMethod(provider, cfg)
	return ok && m.UsesStoredCredential()
}
