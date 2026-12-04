package database

import (
	"crypto/rand"
	"fmt"
	"strconv"
	"strings"
)

// splitTopLevel splits on a delimiter only outside parentheses and quotes.
func splitTopLevel(s string, delim rune) []string {
	var out []string
	var cur strings.Builder
	depth := 0
	var quote rune
	for _, r := range s {
		if quote != 0 {
			cur.WriteRune(r)
			if r == quote {
				quote = 0
			}
			continue
		}
		switch r {
		case '\'', '"', '`':
			quote = r
			cur.WriteRune(r)
		case '(':
			depth++
			cur.WriteRune(r)
		case ')':
			if depth > 0 {
				depth--
			}
			cur.WriteRune(r)
		default:
			if r == delim && depth == 0 {
				out = append(out, cur.String())
				cur.Reset()
			} else {
				cur.WriteRune(r)
			}
		}
	}
	out = append(out, cur.String())
	return out
}

func atOI(s string) int {
	n, _ := strconv.Atoi(strings.TrimSpace(s))
	return n
}

func randomUUID() (string, error) {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		// Never emit an all-zero UUID on RNG failure: callers insert these as
		// primary keys, so collisions would silently corrupt data.
		return "", err
	}
	b[6] = (b[6] & 0x0f) | 0x40 // version 4
	b[8] = (b[8] & 0x3f) | 0x80 // variant
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:16]), nil
}
