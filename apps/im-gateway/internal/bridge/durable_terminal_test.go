package bridge

import (
	"fmt"
	"pi-square-im-gateway/internal/hostclient"
	"pi-square-im-gateway/internal/transport"
	"strings"
	"testing"
)

func TestDurableTerminalReceipt(t *testing.T) {
	for _, caps := range []transport.Capabilities{{MaxMessageLength: 1024}, deferredCaps()} {
		for _, test := range []struct{ flags, status, reason string }{{"replayed", "completed", ""}, {"replayed", "cancelled", "cancelled"}, {"replayed", "failed", "failed"}, {"rejected", "failed", "rejected"}, {"replayed", "unknown", "invalid"}} {
			tr := newFakeTransport(caps)
			b := New(tr, "chat")
			terminal := hostclient.AgentEvent{Type: hostclient.AgentEventTypeAgentEnd, Raw: []byte(fmt.Sprintf(`{"type":"agent_end","messageId":"same",%q:true,"status":%q}`, test.flags, test.status))}
			err := runTurn(t, b, terminal)
			if test.reason == "" && err != nil || test.reason != "" && (err == nil || !strings.Contains(err.Error(), test.reason)) {
				t.Errorf("%+v: %v", test, err)
			}
			if calls := sendsOnly(tr.snapshot()); len(calls) != 0 {
				t.Errorf("duplicate digest: %v", calls)
			}
		}
	}
}
