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

var _ gowarehouse.SchemaLister = (*RedshiftProvider)(nil)

func TestListSchemasReadsTheSchemaNames(t *testing.T) {
	mock := &mockDataAPIClient{
		resultColumns: []types.ColumnMetadata{{Name: aws.String("schema_name")}},
		resultRecords: [][]types.Field{
			{&types.FieldMemberStringValue{Value: "public"}},
			{&types.FieldMemberStringValue{Value: "sales"}},
		},
	}
	p := &RedshiftProvider{client: mock, workgroup: "wg", database: "dev", timeout: 10 * time.Second}

	got, err := p.ListSchemas(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if want := []string{"public", "sales"}; !reflect.DeepEqual(got, want) {
		t.Fatalf("schemas = %v, want %v", got, want)
	}
	if mock.executedSQL != gowarehouse.PGSchemaListQuery {
		t.Fatalf("ran %q, want the shared catalog query", mock.executedSQL)
	}
}
