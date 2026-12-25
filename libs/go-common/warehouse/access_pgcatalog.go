package warehouse

import "fmt"

// PGCatalogAccessQuery reads, for one schema, whether the signed-in account
// can write to any of its tables, create objects in it, or is a superuser,
// through the PostgreSQL catalog functions Redshift shares.
func PGCatalogAccessQuery(schema string) string {
	s := QuoteLiteral(schema)
	return fmt.Sprintf(`SELECT
  (SELECT count(*) FROM pg_tables t WHERE t.schemaname = %[1]s AND (
     has_table_privilege(quote_ident(t.schemaname) || '.' || quote_ident(t.tablename), 'INSERT')
  OR has_table_privilege(quote_ident(t.schemaname) || '.' || quote_ident(t.tablename), 'UPDATE')
  OR has_table_privilege(quote_ident(t.schemaname) || '.' || quote_ident(t.tablename), 'DELETE'))) AS writable_tables,
  has_schema_privilege(%[1]s, 'CREATE') AS schema_create,
  (SELECT usesuper FROM pg_user WHERE usename = current_user) AS superuser`, s)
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
