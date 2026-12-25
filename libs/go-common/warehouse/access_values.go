package warehouse

import (
	"fmt"
	"strconv"
	"strings"
)

// Row values from catalog queries come back typed differently by each
// driver: a bool, "t", "true", 1. These read them the same way, for the
// access inspectors.

// TruthyValue reads a catalog boolean.
func TruthyValue(v interface{}) bool {
	switch t := v.(type) {
	case bool:
		return t
	case int, int8, int16, int32, int64, uint, uint8, uint16, uint32, uint64, float32, float64:
		return fmt.Sprint(t) != "0"
	case string:
		s := strings.ToLower(strings.TrimSpace(t))
		return s == "t" || s == "true" || s == "1" || s == "yes"
	case []byte:
		return TruthyValue(string(t))
	}
	return false
}

// CountValue reads a catalog count; anything unreadable is 0.
func CountValue(v interface{}) int64 {
	switch t := v.(type) {
	case int64:
		return t
	case int:
		return int64(t)
	case int32:
		return int64(t)
	case float64:
		return int64(t)
	case string:
		n, _ := strconv.ParseInt(strings.TrimSpace(t), 10, 64)
		return n
	case []byte:
		return CountValue(string(t))
	}
	return 0
}

// RowValue finds a column in a result row whatever case the driver gave it.
func RowValue(row map[string]interface{}, column string) interface{} {
	if v, ok := row[column]; ok {
		return v
	}
	for k, v := range row {
		if strings.EqualFold(k, column) {
			return v
		}
	}
	return nil
}

// QuoteLiteral quotes s as a SQL string literal.
func QuoteLiteral(s string) string {
	return "'" + strings.ReplaceAll(s, "'", "''") + "'"
}
