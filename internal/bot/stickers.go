package bot

import (
	"bytes"
	"context"
	"embed"
	"errors"
	"io"
	"math/rand"
	"strings"
	"time"

	"github.com/disgoorg/disgo/discord"
)

//go:embed assets/stickers/*.png
var stickerAssets embed.FS

const (
	cryingStickerID      = "s14"
	stickerCooldown      = 100 * time.Second
	specialStickerChance = 0.75
	longTechnicalRunes   = 1500
)

var stickerCatalog = []struct {
	ID          string
	Description string
}{
	{"s01", "平靜友善、正面看向觀眾"},
	{"s02", "張開雙臂、開心大笑"},
	{"s03", "害羞微笑、雙手交握、愛心"},
	{"s04", "眨眼比讚、星星"},
	{"s05", "困惑、托腮、問號"},
	{"s06", "思考、省略號對話框"},
	{"s07", "震驚、驚嘆號"},
	{"s08", "害怕緊張、冒汗"},
	{"s09", "抱鯨魚玩偶睡覺"},
	{"s10", "寫字讀書、燈泡靈感"},
	{"s11", "開心吃餅乾、鯨魚馬克杯"},
	{"s12", "喝熱飲、鯨魚馬克杯"},
	{"s13", "從邊緣探頭張望"},
	{"s14", "大哭、淚流滿面"},
	{"s15", "搖頭拒絕、花朵飛舞"},
	{"s16", "揮手打招呼"},
}

type stickerPicker interface {
	choose(context.Context, string, stickerMode, Record, func() error) (*string, error)
}

type stickerChooser struct {
	model modelAsker
	rand  func() float64
}

func newStickerChooser(model modelAsker) *stickerChooser {
	return &stickerChooser{model: model, rand: rand.Float64}
}

type stickerMode int

const (
	stickerModeNormal stickerMode = iota
	stickerModeSpecial
)

func validStickerID(id string) bool {
	for _, s := range stickerCatalog {
		if s.ID == id {
			return true
		}
	}
	return false
}

func replyHasCode(text string) bool {
	return codeSpans.MatchString(text)
}

func replyIsLongTechnical(text string) bool {
	return utf16Len(text) >= longTechnicalRunes
}

func validateStickerDecision(o Fields) bool {
	attach, ok := o["attach"].(bool)
	if !ok {
		return false
	}
	if !attach {
		return len(o) == 1
	}
	return len(o) == 2 && validStickerID(field(o, "sticker"))
}

func stickerPrompt() string {
	var b bytes.Buffer
	b.WriteString(`回覆正文已定稿。判斷是否附上合適的貼圖，以及貼哪一張。
貼圖只在能明顯增添情緒或語氣時附上；平淡、純資訊、嚴肅說明通常不附。
可選貼圖：
`)
	for _, s := range stickerCatalog {
		b.WriteString("- ")
		b.WriteString(s.ID)
		b.WriteString("：")
		b.WriteString(s.Description)
		b.WriteString("\n")
	}
	b.WriteString(`只輸出 JSON。欄位 attach 為 true 或 false；attach 為 true 時還要有 sticker，值為上列代號（例如 "s02"）。不附圖時只輸出 attach。`)
	return b.String()
}

func (s *stickerChooser) choose(ctx context.Context, reply string, mode stickerMode, audit Record, guard func() error) (*string, error) {
	if reply == "" {
		return nil, nil
	}
	switch mode {
	case stickerModeSpecial:
		if s.rand() >= specialStickerChance {
			if err := audit(Audit{Stage: "sticker", Outcome: "skipped", Data: Fields{"reason": "special_roll_miss"}}); err != nil {
				return nil, err
			}
			return nil, nil
		}
		id := cryingStickerID
		if err := audit(Audit{Stage: "sticker", Outcome: "forced", Data: Fields{"sticker": id, "reason": "special_reply"}}); err != nil {
			return nil, err
		}
		return &id, nil
	default:
		choice, err := s.model.ask(ctx, "sticker", prompt(stickerPrompt(), Fields{"reply": reply}), validateStickerDecision, audit, guard)
		if err != nil {
			return nil, err
		}
		if choice["attach"] != true {
			if err := audit(Audit{Stage: "sticker", Outcome: "none", Data: Fields{"reason": "model_skip"}}); err != nil {
				return nil, err
			}
			return nil, nil
		}
		id := field(choice, "sticker")
		if err := audit(Audit{Stage: "sticker", Outcome: "chosen", Data: Fields{"sticker": id}}); err != nil {
			return nil, err
		}
		return &id, nil
	}
}

func stickerModeFor(outcome, text string) stickerMode {
	if outcome == "refused" || text == temporaryError {
		return stickerModeSpecial
	}
	if replyHasCode(text) || replyIsLongTechnical(text) {
		return stickerModeSpecial
	}
	return stickerModeNormal
}

func stickerIDFromFilename(name string) string {
	if len(name) != 7 || !strings.HasSuffix(name, ".png") {
		return ""
	}
	id := name[:3]
	if validStickerID(id) {
		return id
	}
	return ""
}

func stickerDescription(id string) string {
	for _, s := range stickerCatalog {
		if s.ID == id {
			return s.Description
		}
	}
	return ""
}

func botOwnsMessage(m Message, botID string) bool {
	return botID != "" && m.AuthorID == botID
}

// botDeliveredStickerID returns a catalog sticker only when this message is the bot's own
// and the attachment was actually sent (filename s01.png … s16.png).
func botDeliveredStickerID(m Message, botID string) string {
	if !botOwnsMessage(m, botID) {
		return ""
	}
	for _, a := range m.Attachments {
		if id := stickerIDFromFilename(a.Filename); id != "" {
			return id
		}
	}
	return ""
}

func botStickerAttachment(m Message, botID string, a Attachment) bool {
	return botOwnsMessage(m, botID) && stickerIDFromFilename(a.Filename) != ""
}

func messageDeliveredSticker(m Message, stickerID string) bool {
	if stickerID == "" {
		return false
	}
	want := stickerID + ".png"
	for _, a := range m.Attachments {
		if a.Filename == want {
			return true
		}
	}
	return false
}

func openStickerFile(id string) (*discord.File, error) {
	raw, err := stickerAssets.ReadFile("assets/stickers/" + id + ".png")
	if err != nil {
		return nil, err
	}
	return discord.NewFile(id+".png", "", bytes.NewReader(raw)), nil
}

func stickerFileReader(id string) (io.Reader, int, error) {
	raw, err := stickerAssets.ReadFile("assets/stickers/" + id + ".png")
	if err != nil {
		return nil, 0, err
	}
	return bytes.NewReader(raw), len(raw), nil
}

func attachFallback(err error) bool {
	var custom *rejectedDelivery
	if errors.As(err, &custom) {
		return custom.code != "rate_limited"
	}
	if r := rejected(err); r != nil {
		return r.code != "rate_limited"
	}
	return false
}