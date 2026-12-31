package send_service

import (
	"bytes"
	"image"
	"image/color"
	"image/png"
	"testing"

	"github.com/HugoSmits86/nativewebp"
	xwebp "golang.org/x/image/webp"
)

// TestWebPEncodeRoundTrip verifies the pure-Go encoder/decoder pair used by
// standalone (CGO_ENABLED=0) sticker send/receive paths.
func TestWebPEncodeRoundTrip(t *testing.T) {
	src := image.NewNRGBA(image.Rect(0, 0, 32, 24))
	for y := 0; y < 24; y++ {
		for x := 0; x < 32; x++ {
			src.SetNRGBA(x, y, color.NRGBA{R: uint8(x * 8), G: uint8(y * 10), B: 128, A: 255})
		}
	}

	var buf bytes.Buffer
	if err := nativewebp.Encode(&buf, src, &nativewebp.Options{CompressionLevel: nativewebp.DefaultCompression}); err != nil {
		t.Fatalf("pure-Go WebP encode failed: %v", err)
	}

	got, err := xwebp.Decode(bytes.NewReader(buf.Bytes()))
	if err != nil {
		t.Fatalf("pure-Go WebP decode failed: %v", err)
	}
	if got.Bounds() != src.Bounds() {
		t.Fatalf("bounds mismatch: got %v, want %v", got.Bounds(), src.Bounds())
	}
	for y := 0; y < 24; y++ {
		for x := 0; x < 32; x++ {
			want := color.NRGBAModel.Convert(src.At(x, y)).(color.NRGBA)
			actual := color.NRGBAModel.Convert(got.At(x, y)).(color.NRGBA)
			// Lossless VP8L should be exact; allow tiny tolerance for safety.
			if diff := absDiff(want.R, actual.R) + absDiff(want.G, actual.G) + absDiff(want.B, actual.B) + absDiff(want.A, actual.A); diff > 4 {
				t.Fatalf("pixel (%d,%d) mismatch: got %v want %v", x, y, actual, want)
			}
		}
	}

	// Also ensure standard PNG-encoded images can be converted via convertToWebP's
	// encoder path and decoded back to PNG (sticker webhook path).
	var pngBuf bytes.Buffer
	if err := png.Encode(&pngBuf, src); err != nil {
		t.Fatalf("png encode failed: %v", err)
	}
	img, err := png.Decode(bytes.NewReader(pngBuf.Bytes()))
	if err != nil {
		t.Fatalf("png decode failed: %v", err)
	}
	var webpBuf bytes.Buffer
	if err := nativewebp.Encode(&webpBuf, img, nil); err != nil {
		t.Fatalf("webp encode of png-decoded image failed: %v", err)
	}
	if _, err := xwebp.Decode(bytes.NewReader(webpBuf.Bytes())); err != nil {
		t.Fatalf("webp decode of converted png failed: %v", err)
	}
}

func absDiff(a, b uint8) int {
	if a > b {
		return int(a - b)
	}
	return int(b - a)
}
