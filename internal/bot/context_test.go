package bot

import (
	"context"
	"testing"
)

func TestContextSnapshotDeliveredSticker(t *testing.T) {
	botID := "99"
	m := Message{
		ID: "100", AuthorID: botID, Author: "Bot", Role: "assistant", Bot: true,
		Text: "別難過", Attachments: []Attachment{{ID: "a1", Filename: "s14.png"}},
	}
	snap := contextSnapshot(m, botID, false)
	if snap.StickerID != "s14" || snap.StickerDescription != "大哭、淚流滿面" {
		t.Fatalf("snapshot: %+v", snap)
	}
}

func TestContextSnapshotNoStickerWhenNotDelivered(t *testing.T) {
	botID := "99"
	m := Message{ID: "101", AuthorID: botID, Author: "Bot", Role: "assistant", Bot: true, Text: "答案"}
	snap := contextSnapshot(m, botID, false)
	if snap.StickerID != "" || snap.StickerDescription != "" {
		t.Fatalf("must not claim undelivered sticker: %+v", snap)
	}
}

func TestContextSnapshotUserFileNamedLikeSticker(t *testing.T) {
	m := Message{
		ID: "102", AuthorID: "42", Author: "user", Role: "user",
		Attachments: []Attachment{{ID: "a1", Filename: "s01.png"}},
	}
	snap := contextSnapshot(m, "99", false)
	if snap.StickerID != "" {
		t.Fatalf("user attachment must not appear as bot sticker: %+v", snap)
	}
}

type countingOCR struct {
	calls []string
}

func (c *countingOCR) read(_ context.Context, a Attachment) (string, error) {
	c.calls = append(c.calls, a.Filename)
	return "ocr-text", nil
}

func validDiscordImageAttachment(name string) Attachment {
	ct := "image/png"
	return Attachment{
		ID: "att", Filename: name, URL: "https://cdn.discordapp.com/attachments/1/2/" + name,
		ContentType: &ct, Bytes: 1024, Width: ptr(100), Height: ptr(100),
	}
}

func TestRecognizeSkipsBotStickerAttachment(t *testing.T) {
	ctx := context.Background()
	s := fixtureDB(t, "duckdb", true)
	ocr := &countingOCR{}
	b := &contextBuilder{store: s, botID: "bot-1", ocr: ocr, imageLimit: 2}
	m := Message{
		ID: "200", AuthorID: "bot-1", Role: "assistant",
		Attachments: []Attachment{validDiscordImageAttachment("s14.png")},
	}
	out, err := b.recognize(ctx, m, func(Audit) error { return nil })
	require(t, err)
	if len(ocr.calls) != 0 {
		t.Fatalf("expected no OCR on bot sticker, got %v", ocr.calls)
	}
	if out.OCR != nil {
		t.Fatalf("expected no OCR text, got %v", out.OCR)
	}
}

func TestRecognizeUserImageNamedLikeSticker(t *testing.T) {
	ctx := context.Background()
	s := fixtureDB(t, "duckdb", true)
	ocr := &countingOCR{}
	b := &contextBuilder{store: s, botID: "bot-1", ocr: ocr, imageLimit: 2}
	m := Message{
		ID: "201", AuthorID: "user-9", Role: "user",
		Attachments: []Attachment{validDiscordImageAttachment("s01.png")},
	}
	out, err := b.recognize(ctx, m, func(Audit) error { return nil })
	require(t, err)
	if len(ocr.calls) != 1 || ocr.calls[0] != "s01.png" {
		t.Fatalf("expected user image OCR, got %v", ocr.calls)
	}
	if val(out.OCR) != "ocr-text" {
		t.Fatalf("ocr result: %v", out.OCR)
	}
}

func TestStickerIDFromFilename(t *testing.T) {
	if stickerIDFromFilename("s14.png") != "s14" {
		t.Fatal("catalog sticker")
	}
	if stickerIDFromFilename("s99.png") != "" {
		t.Fatal("invalid id")
	}
	if stickerIDFromFilename("photo.png") != "" {
		t.Fatal("non-sticker name")
	}
}