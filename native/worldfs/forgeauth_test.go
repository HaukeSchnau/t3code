package main

import (
	"encoding/base64"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func TestOriginFetchEnvSendsTheWorldsTokenAndKeepsOriginsURL(t *testing.T) {
	// A Git hook or a caller's repository must not redirect the fixture's git commands.
	for _, v := range []string{"GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_CONFIG_COUNT"} {
		if old, ok := os.LookupEnv(v); ok {
			os.Unsetenv(v)
			t.Cleanup(func() { os.Setenv(v, old) })
		}
	}
	cache := t.TempDir()
	world := filepath.Join(cache, "schnau")
	if err := os.MkdirAll(world, 0o755); err != nil {
		t.Fatal(err)
	}
	token := filepath.Join(t.TempDir(), "token")
	if err := os.WriteFile(token, []byte("s3cret\n"), 0o400); err != nil {
		t.Fatal(err)
	}
	forges := `{"tokenFiles":{"git.example.test":"` + token + `"}}`
	if err := os.WriteFile(filepath.Join(world, "forges.json"), []byte(forges), 0o644); err != nil {
		t.Fatal(err)
	}
	git := func(dir string, args ...string) string {
		out, err := exec.Command("git", append([]string{"-C", dir}, args...)...).CombinedOutput()
		if err != nil {
			t.Fatalf("git %v: %v %s", args, err, out)
		}
		return strings.TrimSpace(string(out))
	}
	mirror := func(origin string) string {
		dir := t.TempDir()
		git(dir, "init", "-q", "--bare")
		git(dir, "remote", "add", "origin", origin)
		return dir
	}

	origin := "https://git.example.test/schnau/fleet.git"
	fleet := mirror(origin)
	// What a thread's `git config` left in the shared mirror on 6 Dec.
	git(fleet, "config", "url.ssh://git@git.example.test/.insteadOf", "https://git.example.test/")
	env := originFetchEnv(cache, "schnau", fleet)
	header := "Authorization: Basic " + base64.StdEncoding.EncodeToString([]byte("x-access-token:s3cret"))
	want := []string{
		"GIT_CONFIG_COUNT=2",
		"GIT_CONFIG_KEY_0=url." + origin + ".insteadOf",
		"GIT_CONFIG_VALUE_0=" + origin,
		"GIT_CONFIG_KEY_1=http.https://git.example.test/.extraHeader",
		"GIT_CONFIG_VALUE_1=" + header,
	}
	if strings.Join(env, "\n") != strings.Join(want, "\n") {
		t.Fatalf("env = %q, want %q", env, want)
	}
	cmd := gitCmd(fleet, env, "ls-remote", "--get-url", "origin")
	out, err := cmd.Output()
	if err != nil {
		t.Fatal(err)
	}
	if got := strings.TrimSpace(string(out)); got != origin {
		t.Fatalf("the fetch goes to %q, want %q", got, origin)
	}

	// A forge without a token file, or another world's file, sends no header.
	if env := originFetchEnv(cache, "schnau", mirror("https://github.com/schnau/public.git")); len(env) != 3 {
		t.Fatalf("a forge without a token file got %q", env)
	}
	if env := originFetchEnv(cache, "buildlinx", fleet); len(env) != 3 {
		t.Fatalf("a world without forges.json got %q", env)
	}
}
