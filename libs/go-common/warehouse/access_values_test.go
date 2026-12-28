package warehouse

import (
	"reflect"
	"testing"
)

func TestTruthyValueReadsEachDriverShape(t *testing.T) {
	for _, tc := range []struct {
		in   interface{}
		want bool
	}{
		{true, true}, {false, false},
		{int64(1), true}, {int64(0), false}, {int32(2), true}, {float64(0), false}, {uint8(1), true},
		{"t", true}, {"TRUE", true}, {" yes ", true}, {"1", true}, {"f", false}, {"", false},
		{[]byte("t"), true}, {[]byte("false"), false},
		{nil, false}, {struct{}{}, false},
	} {
		if got := TruthyValue(tc.in); got != tc.want {
			t.Errorf("TruthyValue(%#v) = %v, want %v", tc.in, got, tc.want)
		}
	}
}

func TestCountValueReadsEachDriverShape(t *testing.T) {
	for _, tc := range []struct {
		in   interface{}
		want int64
	}{
		{int64(3), 3}, {int(4), 4}, {int32(5), 5}, {float64(6), 6},
		{" 7 ", 7}, {"x", 0}, {[]byte("8"), 8}, {nil, 0}, {true, 0},
	} {
		if got := CountValue(tc.in); got != tc.want {
			t.Errorf("CountValue(%#v) = %d, want %d", tc.in, got, tc.want)
		}
	}
}

func TestRowValueIgnoresTheColumnsCase(t *testing.T) {
	row := map[string]interface{}{"WRITABLE_TABLES": int64(2), "superuser": true}
	if got := RowValue(row, "superuser"); got != true {
		t.Fatalf("exact match = %v", got)
	}
	if got := RowValue(row, "writable_tables"); got != int64(2) {
		t.Fatalf("case-insensitive match = %v", got)
	}
	if got := RowValue(row, "missing"); got != nil {
		t.Fatalf("missing column = %v, want nil", got)
	}
}

func TestQuoteLiteralDoublesQuotes(t *testing.T) {
	if got := QuoteLiteral("o'brien"); got != "'o''brien'" {
		t.Fatalf("QuoteLiteral = %s", got)
	}
}

func TestChoicesLabelsEachValueWithItself(t *testing.T) {
	want := []ConfigOption{{Value: "a", Label: "a"}, {Value: "b", Label: "b"}}
	if got := Choices("a", "b"); !reflect.DeepEqual(got, want) {
		t.Fatalf("Choices = %v, want %v", got, want)
	}
}
