package main

import "testing"

// T3 finds the worlds mirrors through this rather than assuming /var/lib/worlds.
func TestStatsNamesTheCache(t *testing.T) {
	w := newTestWorld(t, "example.com/x/a")
	m, _ := newTestMachine(t, w, defaultPolicy)
	if got := m.stats()["cache"]; got != w.cache {
		t.Fatalf("stats cache %v, want %s", got, w.cache)
	}
}
