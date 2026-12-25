package warehouse

import "context"

// WriteAccess is what a connection test can say about whether the account a
// provider signs in with could change data: no, yes, or that it cannot tell.
// It is read from the account's own grants. A provider never tries a write
// to find out.
type WriteAccess string

const (
	// WriteAccessNone: the grants the provider could read allow reading only.
	WriteAccessNone WriteAccess = "none"
	// WriteAccessFound: the account holds at least one privilege that can
	// change data or create objects.
	WriteAccessFound WriteAccess = "write"
	// WriteAccessUnknown: the provider could not read enough of the grants to
	// say either, for example roles it cannot see into.
	WriteAccessUnknown WriteAccess = "unknown"
)

// AccessReport is the result of an access inspection.
type AccessReport struct {
	Access WriteAccess `json:"access"`
	// Found names the kinds of privilege that allow writing ("INSERT",
	// "CREATE TABLE", "OWNERSHIP"), never an object, a row or a value.
	Found []string `json:"found,omitempty"`
}

// AccessInspector is an optional provider capability: telling, from the
// account's grants, whether it can change data. It reads privilege metadata
// only, never a table's rows, so reaching it past a middleware with
// FindCapability bypasses no control the middleware imposes on data.
type AccessInspector interface {
	InspectWriteAccess(ctx context.Context) (AccessReport, error)
}

// InspectWriteAccess asks p, or the provider it wraps, for its access report.
// A provider without the capability answers WriteAccessUnknown.
func InspectWriteAccess(ctx context.Context, p Provider) (AccessReport, error) {
	if i, ok := FindCapability[AccessInspector](p); ok {
		return i.InspectWriteAccess(ctx)
	}
	return AccessReport{Access: WriteAccessUnknown}, nil
}

// WritePrivileges are the privilege names, as SQL warehouses report them,
// that allow an account to change data or create objects.
var WritePrivileges = map[string]bool{
	"INSERT":         true,
	"UPDATE":         true,
	"DELETE":         true,
	"TRUNCATE":       true,
	"MERGE":          true,
	"OWNERSHIP":      true,
	"CREATE":         true,
	"CREATE TABLE":   true,
	"CREATE SCHEMA":  true,
	"CREATE VIEW":    true,
	"ALTER":          true,
	"DROP":           true,
	"CONTROL":        true,
	"ALL":            true,
	"ALL PRIVILEGES": true,
}
