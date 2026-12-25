package snowflake

import (
	"context"
	"sort"
	"strings"

	gowarehouse "github.com/decisionbox-io/decisionbox/libs/go-common/warehouse"
)

// maxAccessRoles bounds how many roles the inspection follows. A dedicated
// read-only user has one or two; an account that reaches more than this is
// reported as unknown rather than guessed at.
const maxAccessRoles = 25

// quoteIdent quotes a Snowflake identifier for SHOW GRANTS.
func quoteIdent(name string) string {
	return `"` + strings.ReplaceAll(name, `"`, `""`) + `"`
}

type sfQuery func(ctx context.Context, sql string) (*gowarehouse.QueryResult, error)

// sfAccessReport follows every role the user holds, and the roles granted to
// those, and reports the write privileges any of them carries. It reads
// grants only (SHOW GRANTS), never a table's rows.
func sfAccessReport(ctx context.Context, query sfQuery) (gowarehouse.AccessReport, error) {
	unknown := gowarehouse.AccessReport{Access: gowarehouse.WriteAccessUnknown}
	who, err := query(ctx, "SELECT CURRENT_USER() AS U, CURRENT_ROLE() AS R")
	if err != nil || who == nil || len(who.Rows) == 0 {
		return unknown, err
	}
	user, _ := gowarehouse.RowValue(who.Rows[0], "U").(string)
	current, _ := gowarehouse.RowValue(who.Rows[0], "R").(string)

	var queue []string
	if current != "" {
		queue = append(queue, current)
	}
	// Every role the user holds: a read-only current role says nothing about
	// another one it could switch to, so roles that cannot be listed leave
	// the answer unknown.
	if user == "" {
		return unknown, nil
	}
	res, err := query(ctx, "SHOW GRANTS TO USER "+quoteIdent(user))
	if err != nil || res == nil {
		return unknown, nil
	}
	for _, row := range res.Rows {
		if role, _ := gowarehouse.RowValue(row, "role").(string); role != "" {
			queue = append(queue, role)
		}
	}
	if len(queue) == 0 {
		return unknown, nil
	}

	seen := map[string]bool{}
	found := map[string]bool{}
	for len(queue) > 0 {
		role := queue[0]
		queue = queue[1:]
		if seen[strings.ToUpper(role)] {
			continue
		}
		seen[strings.ToUpper(role)] = true
		if len(seen) > maxAccessRoles {
			return unknown, nil
		}
		res, err := query(ctx, "SHOW GRANTS TO ROLE "+quoteIdent(role))
		if err != nil {
			return unknown, err
		}
		for _, row := range res.Rows {
			privilege, _ := gowarehouse.RowValue(row, "privilege").(string)
			grantedOn, _ := gowarehouse.RowValue(row, "granted_on").(string)
			privilege = strings.ToUpper(strings.TrimSpace(privilege))
			if strings.EqualFold(grantedOn, "ROLE") && privilege == "USAGE" {
				if child, _ := gowarehouse.RowValue(row, "name").(string); child != "" {
					queue = append(queue, child)
				}
				continue
			}
			if gowarehouse.WritePrivileges[privilege] || strings.HasPrefix(privilege, "CREATE ") {
				found[privilege] = true
			}
		}
	}
	if len(found) == 0 {
		return gowarehouse.AccessReport{Access: gowarehouse.WriteAccessNone}, nil
	}
	kinds := make([]string, 0, len(found))
	for k := range found {
		kinds = append(kinds, k)
	}
	sort.Strings(kinds)
	return gowarehouse.AccessReport{Access: gowarehouse.WriteAccessFound, Found: kinds}, nil
}

// InspectWriteAccess reports whether the signed-in account's roles can change
// data, from their grants.
func (p *SnowflakeProvider) InspectWriteAccess(ctx context.Context) (gowarehouse.AccessReport, error) {
	return sfAccessReport(ctx, func(ctx context.Context, sql string) (*gowarehouse.QueryResult, error) {
		return p.Query(ctx, sql, nil)
	})
}
