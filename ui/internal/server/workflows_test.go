package server

import "testing"

func TestWorkflowRoutesProxyAndAuth(t *testing.T) {
	assertNoStoreResourceProxy(t, "workflows", "wf-abc123",
		map[string]any{"runs": []any{map[string]any{"id": "wf-abc123", "name": "pipeline", "status": "running"}}},
		map[string]any{"run": map[string]any{"id": "wf-abc123", "phases": []any{}, "events": []any{}}},
	)
}
