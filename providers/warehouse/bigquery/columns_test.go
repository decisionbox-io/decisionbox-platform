package bigquery

import (
	"strings"
	"testing"

	bq "cloud.google.com/go/bigquery"
)

// Every FieldType the SDK defines, paired with the INFORMATION_SCHEMA
// data_type for the same column. A wrong pair here is permanent false drift:
// the bulk read and the per-table read would describe the same column
// differently on every run, and nothing anybody does to the dataset would
// reconcile them.
func TestFieldTypeOf_EveryFieldType(t *testing.T) {
	cases := []struct {
		dataType string // what INFORMATION_SCHEMA.COLUMNS reports
		want     bq.FieldType
	}{
		// Same name in both vocabularies.
		{"STRING", bq.StringFieldType},
		{"BYTES", bq.BytesFieldType},
		{"TIMESTAMP", bq.TimestampFieldType},
		{"DATE", bq.DateFieldType},
		{"TIME", bq.TimeFieldType},
		{"DATETIME", bq.DateTimeFieldType},
		{"GEOGRAPHY", bq.GeographyFieldType},
		{"INTERVAL", bq.IntervalFieldType},
		{"JSON", bq.JSONFieldType},
		{"NUMERIC", bq.NumericFieldType},
		{"BIGNUMERIC", bq.BigNumericFieldType},
		// Standard SQL name differs from the FieldType name.
		{"INT64", bq.IntegerFieldType},
		{"FLOAT64", bq.FloatFieldType},
		{"BOOL", bq.BooleanFieldType},
		{"DECIMAL", bq.NumericFieldType},
		{"BIGDECIMAL", bq.BigNumericFieldType},
		// Parameterised: the parameters are INFORMATION_SCHEMA's alone.
		{"STRUCT<a INT64, b STRING>", bq.RecordFieldType},
		{"STRUCT<a STRUCT<b INT64>>", bq.RecordFieldType},
		{"NUMERIC(10, 2)", bq.NumericFieldType},
		{"BIGNUMERIC(38, 9)", bq.BigNumericFieldType},
		{"RANGE<DATE>", bq.RangeFieldType},
		// Repeated: Table.Metadata reports the ELEMENT type and sets Repeated,
		// so the element type is what the two paths share.
		{"ARRAY<INT64>", bq.IntegerFieldType},
		{"ARRAY<STRING>", bq.StringFieldType},
		{"ARRAY<STRUCT<a INT64>>", bq.RecordFieldType},
		{"ARRAY<NUMERIC(10, 2)>", bq.NumericFieldType},
		// Case and whitespace are INFORMATION_SCHEMA's to vary.
		{"  int64  ", bq.IntegerFieldType},
		{"array<bool>", bq.BooleanFieldType},
	}
	for _, c := range cases {
		if got := fieldTypeOf(c.dataType); got != string(c.want) {
			t.Errorf("fieldTypeOf(%q) = %q, want %q", c.dataType, got, c.want)
		}
	}
}

// Every FieldType the SDK defines must be reachable. If BigQuery adds a type
// whose standard SQL name differs from its FieldType name, the alias table
// above needs an entry — and this test is what says so, because the symptom
// in production is a datasource that re-indexes forever.
func TestFieldTypeOf_CoversEverySDKFieldType(t *testing.T) {
	all := []bq.FieldType{
		bq.StringFieldType, bq.BytesFieldType, bq.IntegerFieldType, bq.FloatFieldType,
		bq.BooleanFieldType, bq.TimestampFieldType, bq.RecordFieldType, bq.DateFieldType,
		bq.TimeFieldType, bq.DateTimeFieldType, bq.NumericFieldType, bq.GeographyFieldType,
		bq.BigNumericFieldType, bq.IntervalFieldType, bq.JSONFieldType, bq.RangeFieldType,
	}
	reachable := map[string]bool{}
	for _, alias := range bqFieldAliases {
		reachable[alias] = true
	}
	for _, ft := range all {
		// Either the FieldType name is itself a legal data_type (so it passes
		// through), or an alias maps onto it.
		if fieldTypeOf(string(ft)) == string(ft) || reachable[string(ft)] {
			continue
		}
		t.Errorf("FieldType %q is unreachable: no alias maps onto it and its own name does not pass through", ft)
	}
}

// An unknown type must pass through upper-cased rather than become empty: a
// type BigQuery adds later should leave the two paths agreeing on its name,
// which they do whenever the standard SQL name IS the FieldType name.
func TestFieldTypeOf_UnknownPassesThrough(t *testing.T) {
	if got := fieldTypeOf("some_future_type"); got != "SOME_FUTURE_TYPE" {
		t.Fatalf("fieldTypeOf(unknown) = %q, want the name upper-cased", got)
	}
	if got := fieldTypeOf(""); got != "" {
		t.Fatalf("fieldTypeOf(\"\") = %q, want \"\"", got)
	}
}

// The bulk query must exclude BigQuery's system-defined pseudocolumns.
//
// INFORMATION_SCHEMA.COLUMNS lists _PARTITIONTIME and _PARTITIONDATE for an
// ingestion-time partitioned table; Table.Metadata's schema — which is what the
// per-table read returns — does not. Without the exclusion the two disagree on
// every such table, for good, which is the exact failure the capability's
// contract exists to prevent, on an ordinary BigQuery feature.
//
// Asserted on the query text because that is the only place the rule lives: a
// container-backed check needs a real BigQuery.
func TestListColumns_QueryExcludesSystemDefinedColumns(t *testing.T) {
	p := &BigQueryProvider{dataset: "sales", dataProjectID: "proj", config: BigQueryConfig{ProjectID: "proj"}}
	q := p.bulkColumnsQuery("sales")

	for _, want := range []string{
		"is_system_defined = 'NO'",
		"table_type NOT IN ('VIEW', 'MATERIALIZED VIEW')",
		"INFORMATION_SCHEMA.COLUMNS",
		"INFORMATION_SCHEMA.TABLES",
		"ORDER BY c.table_name, c.ordinal_position",
	} {
		if !strings.Contains(q, want) {
			t.Errorf("the bulk query is missing %q:\n%s", want, q)
		}
	}
	// BASE TABLE would drop every external table and snapshot the per-table
	// path keeps.
	if strings.Contains(q, "= 'BASE TABLE'") {
		t.Errorf("the predicate must not be = 'BASE TABLE':\n%s", q)
	}
}

// A cross-project read qualifies INFORMATION_SCHEMA with the DATA project: the
// client runs jobs in the billing project, and an unqualified reference would
// look for the dataset there.
func TestListColumns_QueryQualifiesTheDataProject(t *testing.T) {
	same := &BigQueryProvider{dataset: "sales", dataProjectID: "proj", config: BigQueryConfig{ProjectID: "proj"}}
	if got := same.bulkColumnsQuery("sales"); !strings.Contains(got, "`sales`.INFORMATION_SCHEMA.COLUMNS") {
		t.Errorf("a same-project read needs no project prefix:\n%s", got)
	}
	cross := &BigQueryProvider{dataset: "sales", dataProjectID: "data-proj", config: BigQueryConfig{ProjectID: "jobs-proj"}}
	if got := cross.bulkColumnsQuery("sales"); !strings.Contains(got, "`data-proj.sales`.INFORMATION_SCHEMA.COLUMNS") {
		t.Errorf("a cross-project read must name the data project:\n%s", got)
	}
}
