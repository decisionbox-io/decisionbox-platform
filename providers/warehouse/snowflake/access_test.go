package snowflake

import (
	"context"
	"errors"
	"strings"
	"testing"

	gowarehouse "github.com/decisionbox-io/decisionbox/libs/go-common/warehouse"
)

// fakeGrants answers the inspection's queries from a map of role → grants.
func fakeGrants(userRoles []string, grants map[string][][3]string) sfQuery {
	return func(_ context.Context, sql string) (*gowarehouse.QueryResult, error) {
		switch {
		case strings.HasPrefix(sql, "SELECT CURRENT_USER()"):
			return &gowarehouse.QueryResult{Rows: []map[string]interface{}{{"U": "DECISIONBOX", "R": "DECISIONBOX_READ"}}}, nil
		case strings.HasPrefix(sql, "SHOW GRANTS TO USER"):
			var rows []map[string]interface{}
			for _, r := range userRoles {
				rows = append(rows, map[string]interface{}{"role": r})
			}
			return &gowarehouse.QueryResult{Rows: rows}, nil
		case strings.HasPrefix(sql, "SHOW GRANTS TO ROLE"):
			role := strings.Trim(strings.TrimPrefix(sql, "SHOW GRANTS TO ROLE "), `"`)
			var rows []map[string]interface{}
			for _, g := range grants[role] {
				rows = append(rows, map[string]interface{}{"privilege": g[0], "granted_on": g[1], "name": g[2]})
			}
			return &gowarehouse.QueryResult{Rows: rows}, nil
		}
		return nil, errors.New("unexpected query: " + sql)
	}
}

func TestSnowflakeReadOnlyRole(t *testing.T) {
	q := fakeGrants([]string{"DECISIONBOX_READ"}, map[string][][3]string{
		"DECISIONBOX_READ": {{"USAGE", "DATABASE", "RETAIL"}, {"USAGE", "SCHEMA", "RETAIL.PUBLIC"}, {"SELECT", "TABLE", "RETAIL.PUBLIC.SALES"}},
	})
	got, err := sfAccessReport(context.Background(), q)
	if err != nil || got.Access != gowarehouse.WriteAccessNone {
		t.Fatalf("want none, got %+v %v", got, err)
	}
}

func TestSnowflakeWriteThroughAGrantedRole(t *testing.T) {
	// The user's own role only reads, but a role granted to it can insert.
	q := fakeGrants([]string{"DECISIONBOX_READ"}, map[string][][3]string{
		"DECISIONBOX_READ": {{"SELECT", "TABLE", "RETAIL.PUBLIC.SALES"}, {"USAGE", "ROLE", "LOADER"}},
		"LOADER":           {{"INSERT", "TABLE", "RETAIL.PUBLIC.SALES"}, {"CREATE TABLE", "SCHEMA", "RETAIL.PUBLIC"}},
	})
	got, err := sfAccessReport(context.Background(), q)
	if err != nil || got.Access != gowarehouse.WriteAccessFound {
		t.Fatalf("want write, got %+v %v", got, err)
	}
	if strings.Join(got.Found, ",") != "CREATE TABLE,INSERT" {
		t.Fatalf("found = %v", got.Found)
	}
}

func TestSnowflakeTooManyRolesIsUnknown(t *testing.T) {
	grants := map[string][][3]string{}
	for i := 0; i < 40; i++ {
		name := "R" + string(rune('A'+i%26)) + string(rune('A'+i/26))
		next := "R" + string(rune('A'+(i+1)%26)) + string(rune('A'+(i+1)/26))
		grants[name] = [][3]string{{"USAGE", "ROLE", next}}
	}
	grants["DECISIONBOX_READ"] = [][3]string{{"USAGE", "ROLE", "RAA"}}
	got, _ := sfAccessReport(context.Background(), fakeGrants(nil, grants))
	if got.Access != gowarehouse.WriteAccessUnknown {
		t.Fatalf("want unknown, got %+v", got)
	}
}

func TestSnowflakeRolesThatCannotBeListedAreUnknown(t *testing.T) {
	q := func(ctx context.Context, sql string) (*gowarehouse.QueryResult, error) {
		if strings.HasPrefix(sql, "SHOW GRANTS TO USER") {
			return nil, errors.New("insufficient privileges")
		}
		return fakeGrants(nil, map[string][][3]string{"DECISIONBOX_READ": {{"SELECT", "TABLE", "RETAIL.PUBLIC.SALES"}}})(ctx, sql)
	}
	got, _ := sfAccessReport(context.Background(), q)
	if got.Access != gowarehouse.WriteAccessUnknown {
		t.Fatalf("want unknown, got %+v", got)
	}
}

func TestSnowflakeUnreadableIdentityIsUnknown(t *testing.T) {
	for name, q := range map[string]sfQuery{
		"the identity query fails": func(context.Context, string) (*gowarehouse.QueryResult, error) {
			return nil, errors.New("not connected")
		},
		"no user comes back": func(_ context.Context, sql string) (*gowarehouse.QueryResult, error) {
			return &gowarehouse.QueryResult{Rows: []map[string]interface{}{{"U": "", "R": "DECISIONBOX_READ"}}}, nil
		},
		"the user holds no role": func(_ context.Context, sql string) (*gowarehouse.QueryResult, error) {
			if strings.HasPrefix(sql, "SELECT CURRENT_USER()") {
				return &gowarehouse.QueryResult{Rows: []map[string]interface{}{{"U": "DECISIONBOX", "R": ""}}}, nil
			}
			return &gowarehouse.QueryResult{}, nil
		},
		"a role's grants cannot be read": func(_ context.Context, sql string) (*gowarehouse.QueryResult, error) {
			if strings.HasPrefix(sql, "SHOW GRANTS TO ROLE") {
				return nil, errors.New("insufficient privileges")
			}
			return fakeGrants([]string{"DECISIONBOX_READ"}, nil)(context.Background(), sql)
		},
	} {
		if got, _ := sfAccessReport(context.Background(), q); got.Access != gowarehouse.WriteAccessUnknown {
			t.Errorf("%s: want unknown, got %+v", name, got)
		}
	}
}
