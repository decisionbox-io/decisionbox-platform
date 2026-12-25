package handler

import (
	"encoding/json"
	"net/http/httptest"
	"reflect"
	"testing"

	_ "github.com/decisionbox-io/decisionbox/providers/warehouse/postgres"
)

// A field's fixed choices reach the UI with the provider listing; a field
// without any carries no options key at all.
func TestListWarehouseProviders_CarriesFieldOptions(t *testing.T) {
	w := httptest.NewRecorder()
	NewProvidersHandler().ListWarehouseProviders(w, httptest.NewRequest("GET", "/api/v1/providers/warehouse", nil))

	var wrapped struct {
		Data []struct {
			ID           string           `json:"id"`
			ConfigFields []map[string]any `json:"config_fields"`
		} `json:"data"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &wrapped); err != nil {
		t.Fatalf("decode: %v", err)
	}
	for _, p := range wrapped.Data {
		if p.ID != "postgres" {
			continue
		}
		for _, f := range p.ConfigFields {
			switch f["key"] {
			case "sslmode":
				var want []any
				for _, v := range []string{"disable", "require", "verify-ca", "verify-full"} {
					want = append(want, map[string]any{"value": v, "label": v})
				}
				if !reflect.DeepEqual(f["options"], want) {
					t.Errorf("sslmode options = %v, want %v", f["options"], want)
				}
			case "host":
				if _, present := f["options"]; present {
					t.Errorf("host carries options: %v", f)
				}
			}
		}
		return
	}
	t.Fatal("postgres not listed")
}
