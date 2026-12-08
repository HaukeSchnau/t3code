package main

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestUpgradeWaitsUntilNoThreadRuns(t *testing.T) {
	w := newTestWorld(t, "example.com/x/a")
	m, ns := newTestMachine(t, w, defaultPolicy)
	m.hostMnt = mntnsOf(os.Getpid())
	th := registerThread(t, m, "t1", 101)
	m.release = filepath.Join(t.TempDir(), "worldfs")
	write(t, m.release, "#!/bin/sh\necho next\n")
	if err := os.Chmod(m.release, 0o755); err != nil {
		t.Fatal(err)
	}
	l, err := listen(m.socket)
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	m.listener = l
	m.peerTimeout = 100 * time.Millisecond
	m.startServing()
	var execs [][]string
	m.exec = func(path string, argv, env []string) error {
		execs = append(execs, append([]string{path}, env...))
		return errors.New("no exec in tests")
	}
	pending := func() *pendingUpgrade {
		m.mu.Lock()
		defer m.mu.Unlock()
		return m.upgrade
	}

	ns.alive = true
	m.followRelease(vouch{})
	if u := pending(); len(execs) != 0 || u == nil || u.Revision != "next" || !slices.Equal(u.WaitingFor, []string{"t1"}) {
		t.Fatalf("with t1 running: execs %v, upgrade %+v", execs, u)
	}

	ns.alive = false
	m.launching(th)
	m.followRelease(vouch{})
	if u := pending(); len(execs) != 0 || !slices.Equal(u.WaitingFor, []string{"t1"}) {
		t.Fatalf("with t1 launching: execs %v, upgrade %+v", execs, u)
	}

	// A caller that connects and never sends its line doesn't hold the upgrade off.
	silent, err := net.Dial("unix", m.socket)
	if err != nil {
		t.Fatal(err)
	}
	defer silent.Close()
	stats(t, m.socket) // accepted after the silent one, so its handler is reading
	m.mu.Lock()
	th.launched = time.Now().Add(-launchGrace)
	m.mu.Unlock()
	m.followRelease(vouch{})
	if len(execs) != 1 || execs[0][0] != m.release || !slices.ContainsFunc(execs[0], func(e string) bool { return strings.HasPrefix(e, listenFDEnv+"=") }) {
		t.Fatalf("once nothing runs: execs %v", execs)
	}

	// The exec failed, so the daemon serves on.
	if line := stats(t, m.socket); !strings.Contains(line, `"revision":"dev"`) || !strings.Contains(line, `"upgrade":{"revision":"next"`) {
		t.Fatalf("stats after a failed exec: %q", line)
	}
}

func stats(t *testing.T, socket string) string {
	t.Helper()
	c, err := net.Dial("unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	c.Write([]byte(`{"method":"stats"}` + "\n"))
	line, err := bufio.NewReader(c).ReadString('\n')
	if err != nil {
		t.Fatal(err)
	}
	return line
}

func TestUpgradeGoesAheadForThreadsT3VouchesAreIdle(t *testing.T) {
	w := newTestWorld(t, "example.com/x/a")
	m, ns := newTestMachine(t, w, defaultPolicy)
	m.hostMnt = mntnsOf(os.Getpid())
	t1 := registerThread(t, m, "t1", 101)
	registerThread(t, m, "t2", 102)
	m.release = filepath.Join(t.TempDir(), "worldfs")
	write(t, m.release, "#!/bin/sh\necho next\n")
	if err := os.Chmod(m.release, 0o755); err != nil {
		t.Fatal(err)
	}
	l, err := listen(m.socket)
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	m.listener = l
	m.peerTimeout = 100 * time.Millisecond
	m.startServing()
	execs := 0
	m.exec = func(path string, argv, env []string) error {
		execs++
		return errors.New("no exec in tests")
	}
	m.mu.Lock()
	for _, th := range m.threads {
		th.launched = time.Now().Add(-launchGrace)
	}
	m.mu.Unlock()

	// tower on 3 Dec: a dev server keeps one thread's namespace live for days.
	ns.alive = true
	m.followRelease(vouch{})
	if execs != 0 {
		t.Fatalf("with live threads: %d execs", execs)
	}
	// T3 vouches for one of the two: the other still holds the upgrade.
	// It still lists t1, so T3 vouches for both at once once t2 is idle too.
	m.followRelease(vouchFor([]string{"t1"}, time.Now()))
	if u := m.upgrade; execs != 0 || u == nil || !slices.Equal(u.WaitingFor, []string{"t1", "t2"}) {
		t.Fatalf("with t2 unvouched: execs %d, upgrade %+v", execs, u)
	}
	// A vouch holds only for the attempt it asks for, not for a later poll.
	m.followRelease(vouch{})
	if execs != 0 {
		t.Fatalf("on a poll after the vouch: %d execs", execs)
	}
	// A launch after T3 checked makes the thread busy, even once its grace ran
	// out while the upgrade waited behind another job.
	checked := time.Now().Add(-2 * launchGrace)
	m.launching(t1)
	m.mu.Lock()
	t1.launched = checked.Add(time.Millisecond)
	m.mu.Unlock()
	m.followRelease(vouchFor([]string{"t1", "t2"}, checked))
	if execs != 0 {
		t.Fatalf("after t1 launched again: %d execs", execs)
	}
	m.mu.Lock()
	t1.launched = time.Now().Add(-launchGrace)
	m.mu.Unlock()
	m.followRelease(vouchFor([]string{"t1", "t2"}, time.Now()))
	if execs != 1 {
		t.Fatalf("with both vouched: %d execs", execs)
	}
}

// At T3's forced release restart the daemon may not have polled since the
// Release moved, so `upgrade` checks before it answers.
func TestUpgradeAnswersWithWhatTheUpgradeWaitsOnNow(t *testing.T) {
	w := newTestWorld(t, "example.com/x/a")
	m, ns := newTestMachine(t, w, defaultPolicy)
	m.hostMnt = mntnsOf(os.Getpid())
	registerThread(t, m, "t1", 101)
	m.mu.Lock()
	for _, th := range m.threads {
		th.launched = time.Now().Add(-launchGrace)
	}
	m.mu.Unlock()
	m.release = filepath.Join(t.TempDir(), "worldfs")
	write(t, m.release, "#!/bin/sh\necho next\n")
	if err := os.Chmod(m.release, 0o755); err != nil {
		t.Fatal(err)
	}
	l, err := listen(m.socket)
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	m.listener = l
	m.peerTimeout = 100 * time.Millisecond
	m.startServing()
	execs := make(chan string, 1)
	m.exec = func(path string, argv, env []string) error {
		execs <- path
		return errors.New("no exec in tests")
	}
	upgrade := func(body string) pendingUpgrade {
		t.Helper()
		var res struct {
			OK      bool           `json:"ok"`
			Checked bool           `json:"checked"`
			Upgrade pendingUpgrade `json:"upgrade"`
		}
		if err := json.Unmarshal([]byte(ctl(t, m.socket, body)), &res); err != nil || !res.OK || !res.Checked {
			t.Fatalf("%s: %+v, %v", body, res, err)
		}
		return res.Upgrade
	}

	// No poll ran since the Release moved, and a dev server keeps t1 live.
	ns.alive = true
	if u := upgrade(`{"method":"upgrade"}`); u.Revision != "next" || !slices.Equal(u.WaitingFor, []string{"t1"}) {
		t.Fatalf("before any poll: %+v", u)
	}
	// T3 stopped t1's world and vouches for it: nothing holds the upgrade.
	since := time.Now().UnixMilli()
	if u := upgrade(fmt.Sprintf(`{"method":"upgrade","idle":["t1"],"since":%d}`, since)); len(u.WaitingFor) != 0 {
		t.Fatalf("after the vouch: %+v", u)
	}
	select {
	case path := <-execs:
		if path != m.release {
			t.Fatalf("exec %s", path)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("the vouched upgrade never executed the release")
	}
}

func ctl(t *testing.T, socket, body string) string {
	t.Helper()
	c, err := net.Dial("unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	c.Write([]byte(body + "\n"))
	line, err := bufio.NewReader(c).ReadString('\n')
	if err != nil {
		t.Fatal(err)
	}
	return line
}

// A poll that re-executes holds m.periodic while it waits for every request
// to end, so `upgrade` must answer without the lock.
func TestUpgradeAnswersWhileAPollHoldsTheDaemon(t *testing.T) {
	w := newTestWorld(t, "example.com/x/a")
	m, _ := newTestMachine(t, w, defaultPolicy)
	m.hostMnt = mntnsOf(os.Getpid())
	l, err := listen(m.socket)
	if err != nil {
		t.Fatal(err)
	}
	defer l.Close()
	m.listener = l
	m.peerTimeout = 100 * time.Millisecond
	m.startServing()
	defer func(wait time.Duration) { upgradeCheckWait = wait }(upgradeCheckWait)
	upgradeCheckWait = 50 * time.Millisecond

	m.periodic.Lock()
	defer m.periodic.Unlock()
	answered := make(chan string, 1)
	go func() { answered <- ctl(t, m.socket, `{"method":"upgrade"}`) }()
	select {
	case line := <-answered:
		if !strings.Contains(line, `"ok":true`) || !strings.Contains(line, `"checked":false`) {
			t.Fatalf("answer: %s", line)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("upgrade waited for the poll, which waits for it")
	}
}

// At T3's forced release restart a thread may have launched less than a
// minute ago. T3 stopped its world itself, so the launch grace doesn't hold
// the upgrade; a plain vouch still waits it out.
func TestUpgradeGoesAheadForAThreadT3StoppedWithinItsLaunchGrace(t *testing.T) {
	w := newTestWorld(t, "example.com/x/a")
	m, ns := newTestMachine(t, w, defaultPolicy)
	registerThread(t, m, "t1", 101)
	ns.alive = true
	m.mu.Lock()
	for _, th := range m.threads {
		th.launched = time.Now()
	}
	m.mu.Unlock()
	since := time.Now().Add(time.Second)

	if busy := m.busyThreads(vouchFor([]string{"t1"}, since)); !slices.Equal(busy, []string{"t1"}) {
		t.Fatalf("vouched within the grace: busy %v", busy)
	}
	stopped := vouchFor([]string{"t1"}, since)
	stopped.stopped = true
	if busy := m.busyThreads(stopped); len(busy) != 0 {
		t.Fatalf("stopped by T3: busy %v", busy)
	}
	// A launch after T3 began to check is new work, stopped or not.
	m.mu.Lock()
	for _, th := range m.threads {
		th.launched = since.Add(time.Second)
	}
	m.mu.Unlock()
	if busy := m.busyThreads(stopped); !slices.Equal(busy, []string{"t1"}) {
		t.Fatalf("launched after the check: busy %v", busy)
	}
}
