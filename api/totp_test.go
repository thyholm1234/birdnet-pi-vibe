package main

import "testing"

// RFC 6238 appendix B: SHA-1 key "12345678901234567890", T=59 s gives 94287082 (8 digits), so 287082 in 6.
func TestTOTPVector(t *testing.T) {
	if got := totpAt([]byte("12345678901234567890"), 59/30); got != "287082" {
		t.Fatalf("got %s", got)
	}
	if got := totpAt([]byte("12345678901234567890"), 1111111109/30); got != "081804" {
		t.Fatalf("got %s", got)
	}
}

func TestRecoveryNormalize(t *testing.T) {
	if normalizeRecovery("ABCDE-fghjk ") != "abcdefghjk" {
		t.Fatal("normalize")
	}
}
