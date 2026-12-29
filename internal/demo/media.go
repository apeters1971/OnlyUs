package demo

import (
	"bytes"
	"encoding/binary"
	"image"
	"image/color"
	"image/png"
	"math"
)

// SynthesizeChimeWAV creates a warm, pleasant multi-tone demo voice clip as a 16-bit PCM WAV.
func SynthesizeChimeWAV() ([]byte, int) {
	const (
		sampleRate = 16000
		durationMs = 2400
	)
	numSamples := sampleRate * durationMs / 1000
	pcm := make([]int16, numSamples)

	type note struct {
		startSec float64
		lenSec   float64
		freq     float64
	}
	notes := []note{
		{0.05, 0.55, 523.25}, // C5
		{0.42, 0.55, 659.25}, // E5
		{0.78, 0.65, 783.99}, // G5
		{1.22, 0.95, 1046.5}, // C6
	}

	for i := 0; i < numSamples; i++ {
		t := float64(i) / float64(sampleRate)
		var v float64
		for _, n := range notes {
			dt := t - n.startSec
			if dt < 0 || dt > n.lenSec {
				continue
			}
			env := math.Sin(math.Pi * dt / n.lenSec)
			if dt < 0.02 {
				env *= dt / 0.02
			}
			v += 0.28 * env * (math.Sin(2*math.Pi*n.freq*dt) + 0.25*math.Sin(4*math.Pi*n.freq*dt))
		}
		if v > 0.95 {
			v = 0.95
		} else if v < -0.95 {
			v = -0.95
		}
		pcm[i] = int16(v * 32767)
	}

	var buf bytes.Buffer
	dataSize := uint32(len(pcm) * 2)
	buf.WriteString("RIFF")
	_ = binary.Write(&buf, binary.LittleEndian, uint32(36+dataSize))
	buf.WriteString("WAVEfmt ")
	_ = binary.Write(&buf, binary.LittleEndian, uint32(16))
	_ = binary.Write(&buf, binary.LittleEndian, uint16(1))
	_ = binary.Write(&buf, binary.LittleEndian, uint16(1))
	_ = binary.Write(&buf, binary.LittleEndian, uint32(sampleRate))
	_ = binary.Write(&buf, binary.LittleEndian, uint32(sampleRate*2))
	_ = binary.Write(&buf, binary.LittleEndian, uint16(2))
	_ = binary.Write(&buf, binary.LittleEndian, uint16(16))
	buf.WriteString("data")
	_ = binary.Write(&buf, binary.LittleEndian, dataSize)
	_ = binary.Write(&buf, binary.LittleEndian, pcm)
	return buf.Bytes(), durationMs
}

// GenerateDemoPhotoPNG renders a sleek aurora-style encrypted demo card PNG.
func GenerateDemoPhotoPNG() []byte {
	const w, h = 640, 400
	img := image.NewRGBA(image.Rect(0, 0, w, h))
	for y := 0; y < h; y++ {
		fy := float64(y) / float64(h)
		for x := 0; x < w; x++ {
			fx := float64(x) / float64(w)
			wave := 0.5 + 0.5*math.Sin(fx*5.2+fy*2.6)
			glow := math.Exp(-((fx-0.32)*(fx-0.32)+(fy-0.38)*(fy-0.38)) * 7.5)
			glow2 := math.Exp(-((fx-0.72)*(fx-0.72)+(fy-0.65)*(fy-0.65)) * 6.5)

			r := clamp8(12 + 28*wave + 42*glow + 95*glow2)
			g := clamp8(26 + 85*wave + 150*glow + 55*glow2)
			b := clamp8(40 + 95*fy + 130*glow + 120*glow2)
			img.SetRGBA(x, y, color.RGBA{R: r, G: g, B: b, A: 255})
		}
	}
	// Draw concentric P2P rings in the center
	cx, cy := float64(w)/2, float64(h)/2
	for _, rad := range []float64{46, 86, 128} {
		for deg := 0; deg < 720; deg++ {
			ang := float64(deg) * math.Pi / 360
			px := int(math.Round(cx + rad*math.Cos(ang)))
			py := int(math.Round(cy + rad*math.Sin(ang)))
			if px >= 0 && px < w && py >= 0 && py < h {
				c := img.RGBAAt(px, py)
				img.SetRGBA(px, py, blend(c, color.RGBA{220, 255, 245, 255}, 0.45))
			}
		}
	}
	// Draw two glowing P2P nodes connected by a line
	drawDisc(img, int(cx-86), int(cy), 14, color.RGBA{52, 211, 153, 255})
	drawDisc(img, int(cx+86), int(cy), 14, color.RGBA{56, 189, 248, 255})
	for x := int(cx - 72); x <= int(cx+72); x++ {
		for dy := -2; dy <= 2; dy++ {
			y := int(cy) + dy
			c := img.RGBAAt(x, y)
			img.SetRGBA(x, y, blend(c, color.RGBA{180, 255, 232, 255}, 0.65))
		}
	}

	var buf bytes.Buffer
	_ = png.Encode(&buf, img)
	return buf.Bytes()
}

// GenerateAvatarPNG renders a crisp stylized avatar for the virtual demo user.
func GenerateAvatarPNG() []byte {
	const size = 256
	img := image.NewRGBA(image.Rect(0, 0, size, size))
	cx, cy := float64(size)/2, float64(size)/2
	for y := 0; y < size; y++ {
		fy := float64(y) / float64(size)
		for x := 0; x < size; x++ {
			fx := float64(x) / float64(size)
			d := math.Hypot(fx-0.5, fy-0.5)
			r := clamp8(12 + 24*fx + 35*(1-d))
			g := clamp8(110 + 90*(1-fy) + 30*(1-d))
			b := clamp8(125 + 95*fx + 25*(1-d))
			img.SetRGBA(x, y, color.RGBA{R: r, G: g, B: b, A: 255})
		}
	}
	// Stylized spark / star mark in the middle
	for y := 0; y < size; y++ {
		for x := 0; x < size; x++ {
			dx := math.Abs(float64(x)-cx) / 76.0
			dy := math.Abs(float64(y)-cy) / 76.0
			// 4-point astroid star: dx^(2/3) + dy^(2/3) <= 1
			v := math.Pow(dx, 0.68) + math.Pow(dy, 0.68)
			if v < 0.92 {
				alpha := math.Min(1, (0.92-v)*8)
				c := img.RGBAAt(x, y)
				img.SetRGBA(x, y, blend(c, color.RGBA{242, 255, 251, 255}, alpha))
			}
		}
	}
	var buf bytes.Buffer
	_ = png.Encode(&buf, img)
	return buf.Bytes()
}

func drawDisc(img *image.RGBA, cx, cy, r int, col color.RGBA) {
	b := img.Bounds()
	for y := cy - r; y <= cy+r; y++ {
		for x := cx - r; x <= cx+r; x++ {
			if x < b.Min.X || x >= b.Max.X || y < b.Min.Y || y >= b.Max.Y {
				continue
			}
			d := math.Hypot(float64(x-cx), float64(y-cy))
			if d <= float64(r) {
				alpha := math.Min(1, float64(r)-d+0.5)
				img.SetRGBA(x, y, blend(img.RGBAAt(x, y), col, alpha))
			}
		}
	}
}

func blend(bg, fg color.RGBA, a float64) color.RGBA {
	if a < 0 {
		a = 0
	}
	if a > 1 {
		a = 1
	}
	return color.RGBA{
		R: clamp8(float64(bg.R)*(1-a) + float64(fg.R)*a),
		G: clamp8(float64(bg.G)*(1-a) + float64(fg.G)*a),
		B: clamp8(float64(bg.B)*(1-a) + float64(fg.B)*a),
		A: 255,
	}
}

func clamp8(v float64) uint8 {
	if v < 0 {
		return 0
	}
	if v > 255 {
		return 255
	}
	return uint8(v)
}
