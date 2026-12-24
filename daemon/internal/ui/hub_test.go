package ui

import (
	"sync"
	"testing"
	"time"
)

func TestHubSlowSubscriberEvictionAndDoubleUnsubscribe(t *testing.T) {
	h := NewHub()
	slow := h.Subscribe()
	fast := h.Subscribe()
	defer h.Unsubscribe(fast)

	for i := range 260 {
		h.Publish("overview", map[string]int{"i": i})
		select {
		case <-fast.Events():
		case <-fast.Done():
			t.Fatalf("fast subscriber was unexpectedly evicted at event %d", i)
		}
	}

	// Slow subscriber must have been evicted once its 256-slot buffer filled.
	select {
	case <-slow.Done():
	case <-time.After(time.Second):
		t.Fatal("slow subscriber was not evicted at 256 buffer cap")
	}

	// Fast subscriber must still be alive.
	select {
	case <-fast.Done():
		t.Fatal("fast subscriber was evicted")
	default:
	}

	// Double unsubscribe must not panic.
	h.Unsubscribe(slow)
	h.Unsubscribe(slow)
	h.Unsubscribe(fast)
	h.Unsubscribe(fast)
}

func TestHubConcurrentSubscribeUnsubscribePublish(t *testing.T) {
	h := NewHub()
	var pubWG, subWG sync.WaitGroup
	stop := make(chan struct{})

	for range 4 {
		pubWG.Go(func() {
			for {
				select {
				case <-stop:
					return
				default:
					h.Publish("session", map[string]string{"kind": "tick"})
				}
			}
		})
	}
	for range 4 {
		subWG.Go(func() {
			for range 100 {
				sub := h.Subscribe()
				select {
				case <-sub.Events():
				case <-sub.Done():
				default:
				}
				h.Unsubscribe(sub)
			}
		})
	}

	subWG.Wait()
	close(stop)
	pubWG.Wait()
}
