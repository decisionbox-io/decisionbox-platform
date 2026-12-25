package warehouse

import (
	"fmt"
	"strings"
)

// PGCatalogAccessQuery reads, for one schema, whether the signed-in account
// can write to any of its tables, create objects in it, or is a superuser,
// through the PostgreSQL catalog functions Redshift shares. withTruncate adds
// TRUNCATE, which PostgreSQL grants on its own and Redshift's
// has_table_privilege does not know.
func PGCatalogAccessQuery(schema string, withTruncate bool) string {
	s := QuoteLiteral(schema)
	privileges := []string{"INSERT", "UPDATE", "DELETE"}
	if withTruncate {
		privileges = append(privileges, "TRUNCATE")
	}
	checks := make([]string, len(privileges))
	for i, p := range privileges {
		checks[i] = fmt.Sprintf("has_table_privilege(quote_ident(t.schemaname) || '.' || quote_ident(t.tablename), '%s')", p)
	}
	return fmt.Sprintf(`SELECT
  (SELECT count(*) FROM pg_tables t WHERE t.schemaname = %[1]s AND (%[2]s)) AS writable_tables,
  has_schema_privilege(%[1]s, 'CREATE') AS schema_create,
  (SELECT usesuper FROM pg_user WHERE usename = current_user) AS superuser`, s, strings.Join(checks, " OR "))
}

// PGCatalogAccessReport turns that query's one row into a report.
func PGCatalogAccessReport(res *QueryResult) AccessReport {
	if res == nil || len(res.Rows) == 0 {
		return AccessReport{Access: WriteAccessUnknown}
	}
	row := res.Rows[0]
	var found []string
	if TruthyValue(RowValue(row, "superuser")) {
		found = append(found, "SUPERUSER")
	}
	if CountValue(RowValue(row, "writable_tables")) > 0 {
		found = append(found, "INSERT")
	}
	if TruthyValue(RowValue(row, "schema_create")) {
		found = append(found, "CREATE")
	}
	if len(found) > 0 {
		return AccessReport{Access: WriteAccessFound, Found: found}
	}
	return AccessReport{Access: WriteAccessNone}
}
