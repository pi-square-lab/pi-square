package hostproto

import (
	"bytes"
	"context"
	"errors"
	"testing"
)

type retiringProposal struct{ cancel context.CancelFunc }

func (e retiringProposal) MarshalJSON() ([]byte, error) {
	e.cancel()
	return []byte(`{"type":"delivery_chat","chatId":"old"}`), nil
}

func TestWriterRetiredBeforeCommit(t *testing.T) {
	var buf bytes.Buffer
	w := NewWriter(&buf)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	if err := w.WriteFrameContext(ctx, retiringProposal{cancel}); !errors.Is(err, context.Canceled) {
		t.Fatalf("expected retirement, got %v", err)
	}
	if buf.Len() != 0 {
		t.Fatalf("old proposal committed: %s", buf.String())
	}
	if err := w.WriteFrame(DeliveryChatEvent{Type: TypeDeliveryChat, ChatID: "new"}); err != nil || !bytes.Contains(buf.Bytes(), []byte(`"chatId":"new"`)) {
		t.Fatalf("active proposal: %s, err=%v", buf.String(), err)
	}
}
