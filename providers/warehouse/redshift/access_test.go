package redshift

import (
	"context"
	"reflect"
	"testing"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/service/redshiftdata/types"

	gowarehouse "github.com/decisionbox-io/decisionbox/libs/go-common/warehouse"
)

func TestInspectWriteAccessReadsTheCatalog(t *testing.T) {
	cols := []types.ColumnMetadata{{Name: aws.String("writable_tables")}, {Name: aws.String("schema_create")}, {Name: aws.String("superuser")}}
	for _, tc := range []struct {
		name    string
		dataset string
		schema  string
		row     []types.Field
		want    gowarehouse.AccessReport
	}{
		{
			name: "read-only account", dataset: "", schema: "public",
			row:  []types.Field{&types.FieldMemberLongValue{Value: 0}, &types.FieldMemberBooleanValue{Value: false}, &types.FieldMemberBooleanValue{Value: false}},
			want: gowarehouse.AccessReport{Access: gowarehouse.WriteAccessNone},
		},
		{
			name: "account that can write", dataset: "sales", schema: "sales",
			row:  []types.Field{&types.FieldMemberLongValue{Value: 3}, &types.FieldMemberBooleanValue{Value: true}, &types.FieldMemberBooleanValue{Value: false}},
			want: gowarehouse.AccessReport{Access: gowarehouse.WriteAccessFound, Found: []string{"INSERT", "CREATE"}},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			mock := &mockDataAPIClient{resultColumns: cols, resultRecords: [][]types.Field{tc.row}}
			p := &RedshiftProvider{client: mock, workgroup: "wg", database: "dev", dataset: tc.dataset, timeout: 10 * time.Second}

			got, err := p.InspectWriteAccess(context.Background())
			if err != nil {
				t.Fatal(err)
			}
			if !reflect.DeepEqual(got, tc.want) {
				t.Fatalf("report = %+v, want %+v", got, tc.want)
			}
			if want := gowarehouse.PGCatalogAccessQuery(tc.schema, false); mock.executedSQL != want {
				t.Fatalf("ran %q, want the catalog query for %q", mock.executedSQL, tc.schema)
			}
		})
	}
}
