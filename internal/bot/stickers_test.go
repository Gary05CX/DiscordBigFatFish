package bot

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
)

func TestValidateStickerDecision(t *testing.T) {
	if !validateStickerDecision(Fields{"attach": false}) {
		t.Fatal("false attach")
	}
	if !validateStickerDecision(Fields{"attach": true, "sticker": "s14"}) {
		t.Fatal("valid sticker")
	}
	if validateStickerDecision(Fields{"attach": true, "sticker": "s99"}) {
		t.Fatal("invalid id")
	}
	if validateStickerDecision(Fields{"attach": true}) {
		t.Fatal("missing sticker")
	}
}

func TestReplyStickerModes(t *testing.T) {
	if stickerModeFor("answered", "hello") != stickerModeNormal {
		t.Fatal("plain answer")
	}
	if stickerModeFor("refused", "拒絕") != stickerModeSpecial {
		t.Fatal("refusal")
	}
	if stickerModeFor("answered", temporaryError) != stickerModeSpecial {
		t.Fatal("error text")
	}
	if stickerModeFor("answered", "說明如下：\n```go\nfmt.Println(\"x\")\n```") != stickerModeSpecial {
		t.Fatal("code reply")
	}
	long := string(make([]rune, longTechnicalRunes))
	if stickerModeFor("answered", long) != stickerModeSpecial {
		t.Fatal("long technical")
	}
}

func TestSpecialStickerRoll(t *testing.T) {
	chooser := &stickerChooser{rand: func() float64 { return 0.0 }}
	id, err := chooser.choose(context.Background(), temporaryError, stickerModeSpecial, func(Audit) error { return nil }, nil)
	require(t, err)
	if val(id) != cryingStickerID {
		t.Fatal("expected crying sticker", id)
	}
	chooser.rand = func() float64 { return 0.99 }
	id, err = chooser.choose(context.Background(), temporaryError, stickerModeSpecial, func(Audit) error { return nil }, nil)
	require(t, err)
	if id != nil {
		t.Fatal("expected miss", id)
	}
}

func TestStickerDecisionModel(t *testing.T) {
	model := &stickerFixture{steps: []Fields{
		{"attach": true, "sticker": "s02"},
	}}
	chooser := &stickerChooser{model: model, rand: func() float64 { return 0 }}
	var logged Audit
	id, err := chooser.choose(context.Background(), "開心！", stickerModeNormal, func(a Audit) error {
		logged = a
		return nil
	}, nil)
	require(t, err)
	if val(id) != "s02" || logged.Stage != "sticker" || logged.Outcome != "chosen" {
		t.Fatal(logged, id)
	}
	if model.calls != 1 {
		t.Fatal("unexpected model calls", model.calls)
	}
}

type stickerFixture struct {
	steps  []Fields
	calls  int
}

func (s *stickerFixture) ask(_ context.Context, stage string, _ Prompt, valid func(Fields) bool, _ Record, _ func() error) (Fields, error) {
	if stage != "sticker" || s.calls >= len(s.steps) {
		return nil, errors.New("unexpected sticker model call")
	}
	value := s.steps[s.calls]
	s.calls++
	if !valid(value) {
		return nil, errors.New("invalid fixture")
	}
	return value, nil
}

func TestStickerCooldownPersistence(t *testing.T) {
	for _, driver := range []string{"duckdb", "postgres"} {
		t.Run(driver, func(t *testing.T) {
			ctx := context.Background()
			s := fixtureDB(t, driver, true)
			ch := fixtureObservation(roomID)
			status, err := s.changeInstallation(ctx, ch, "install", Invocation{ID: "1200000000000000004", ActorID: userID, At: nowISO()})
			require(t, err)
			if !status.Enabled {
				t.Fatal(status)
			}
			turnID := "1200000000000000990"
			fixtureInput(ctx, t, s, ch, turnID, userID, "mention", nil, "")
			require(t, exec(ctx, s.db, qStickerCooldown, ch.ChannelID, "s03"))
			cooling, err := s.stickerOnCooldown(ctx, ch.ChannelID, "s03")
			require(t, err)
			if !cooling {
				t.Fatal("expected cooling")
			}
			ok, err := s.stickerOnCooldown(ctx, ch.ChannelID, "s02")
			require(t, err)
			if ok {
				t.Fatal("other sticker should not cool")
			}
			require(t, s.apply(ctx, uuid.NewString(), Entry{Kind: "finish", TurnID: turnID, Outcome: "answered", Reply: ptr("hi"), StickerID: ptr("s03")}))
			require(t, s.recordStickerUse(ctx, turnID, ch.ChannelID, "s03"))
			require(t, s.recordStickerUse(ctx, turnID, ch.ChannelID, "s03"))
			var count int
			require(t, s.db.QueryRowContext(ctx, "SELECT count(*) FROM sticker_cooldowns WHERE channel_id=$1 AND sticker_id='s03'", ch.ChannelID).Scan(&count))
			if count != 1 {
				t.Fatal("duplicate cooldown rows", count)
			}
		})
	}
}

func TestDeliveryReplyCooldownAndPermissions(t *testing.T) {
	ctx := context.Background()
	s := fixtureDB(t, "duckdb", true)
	j, err := openJournal(t.TempDir(), s.apply)
	require(t, err)
	defer j.close()
	d := &stickerTestDiscord{canAttach: true}
	w := &turnWorker{store: s, journal: j, discord: d, conversation: &conversation{}}
	ch := fixtureObservation(roomID)
	status, err := s.changeInstallation(ctx, ch, "install", Invocation{ID: "1200000000000000004", ActorID: userID, At: nowISO()})
	require(t, err)
	if !status.Enabled {
		t.Fatal(status)
	}
	scope := Scope{Observation: ch, Epoch: 1}
	fixtureInput(ctx, t, s, ch, "1200000000000000991", userID, "mention", nil, "")
	require(t, exec(ctx, s.db, qStickerCooldown, ch.ChannelID, "s05"))
	t.Run("cooling", func(t *testing.T) {
		reply, attached := w.deliveryReply(ctx, Turn{Scope: scope, StickerID: ptr("s05"), Reply: ptr("hi")})
		if attached || reply.Sticker != "" {
			t.Fatal("should omit cooling sticker", reply, attached)
		}
	})
	t.Run("other sticker", func(t *testing.T) {
		reply, attached := w.deliveryReply(ctx, Turn{Scope: scope, StickerID: ptr("s06"), Reply: ptr("hi")})
		if !attached || reply.Sticker != "s06" {
			t.Fatal("expected s06", reply, attached)
		}
	})
	d.canAttach = false
	reply, attached := w.deliveryReply(ctx, Turn{Scope: scope, StickerID: ptr("s07"), Reply: ptr("hi")})
	if attached || reply.Sticker != "" {
		t.Fatal("missing attach permission", reply, attached)
	}
}

type stickerTestDiscord struct {
	canAttach bool
	mu        sync.Mutex
	sent      map[string]Message
}

func (d *stickerTestDiscord) inspect(context.Context, Scope) (*Observation, error) { return nil, nil }
func (d *stickerTestDiscord) history(context.Context, string, string, int) ([]Message, error) {
	return nil, nil
}
func (d *stickerTestDiscord) canAttachFiles(context.Context, Scope) bool { return d.canAttach }
func (d *stickerTestDiscord) findThinking(context.Context, string, string, time.Time) (string, error) {
	return "", nil
}
func (d *stickerTestDiscord) discardThinking(context.Context, string, string) (bool, error) {
	return false, nil
}
func (d *stickerTestDiscord) send(_ context.Context, _, id string, reply channelReply) (Message, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.sent == nil {
		d.sent = map[string]Message{}
	}
	if reply.Sticker != "" && !d.canAttach {
		return Message{}, &rejectedDelivery{code: "50013"}
	}
	m := Message{ID: "sent-" + id, Text: reply.Text, ReferenceID: &id}
	d.sent[m.ID] = m
	return m, nil
}
func (d *stickerTestDiscord) edit(context.Context, string, string, channelReply) (Message, error) {
	return Message{}, errors.New("unused")
}

func TestAttachFallbackHelper(t *testing.T) {
	if !attachFallback(&rejectedDelivery{code: "50013"}) {
		t.Fatal("permission rejection")
	}
	if attachFallback(&rejectedDelivery{code: "rate_limited"}) {
		t.Fatal("rate limit is not attach fallback")
	}
}

func TestOpenStickerFile(t *testing.T) {
	file, err := openStickerFile("s14")
	require(t, err)
	if file == nil || file.Name != "s14.png" {
		t.Fatal(file)
	}
}