package warehouse

import (
	"context"
	"fmt"
)

// SchemaLister is an optional provider capability: naming the schemas the
// signed-in account can read, so a connection being set up can offer them to
// pick from. It reads catalog metadata only, never a table's rows, so reaching
// it past a middleware with FindCapability bypasses no control the middleware
// imposes on data (the AccessInspector precedent).
type SchemaLister interface {
	ListSchemas(ctx context.Context) ([]string, error)
}

// ListSchemas asks p, or the provider it wraps, for the schemas its account can
// read. supported is false, with an empty list, for a provider without the
// capability. The list is never nil when err is nil.
func ListSchemas(ctx context.Context, p Provider) (schemas []string, supported bool, err error) {
	l, ok := FindCapability[SchemaLister](p)
	if !ok {
		return []string{}, false, nil
	}
	schemas, err = l.ListSchemas(ctx)
	if err != nil {
		return nil, true, err
	}
	if schemas == nil {
		schemas = []string{}
	}
	return schemas, true, nil
}

// PGSchemaListQuery lists the schemas holding at least one table the account
// can access, through the information_schema PostgreSQL and Redshift share
// (it only shows tables the current user holds a privilege on). Base tables
// only, as discovery lists them: a schema of views alone would be offered
// and then read as empty. The pg_ prefix
// is matched with LEFT rather than LIKE so the underscore is literal on both
// without an escape character, whose spelling differs between them.
const PGSchemaListQuery = `SELECT DISTINCT table_schema AS schema_name
FROM information_schema.tables
WHERE table_schema NOT IN ('information_schema', 'pg_catalog')
  AND LEFT(table_schema, 3) <> 'pg_'
  AND table_type = 'BASE TABLE'
ORDER BY 1`

// SchemaNames reads a schema listing's result: the first column of each row,
// whatever case the driver gave its name. Empty values are skipped.
func SchemaNames(res *QueryResult) []string {
	names := []string{}
	if res == nil {
		return names
	}
	column := "schema_name"
	if len(res.Columns) > 0 {
		column = res.Columns[0]
	}
	for _, row := range res.Rows {
		var name string
		switch v := RowValue(row, column).(type) {
		case string:
			name = v
		case []byte:
			name = string(v)
		case nil:
		default:
			name = fmt.Sprint(v)
		}
		if name != "" {
			names = append(names, name)
		}
	}
	return names
}
