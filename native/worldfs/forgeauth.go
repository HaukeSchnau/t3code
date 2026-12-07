package main

import (
	"encoding/base64"
	"encoding/json"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

// forgesFile is infra's <cache>/<world>/forges.json: the files that hold
// each forge's token, which the machine cache sync fetches with. It names
// files only; the tokens stay in them.
type forgesFile struct {
	TokenFiles map[string]string `json:"tokenFiles"`
}

// originFetchEnv is the environment for the daemon's own fetches from a
// mirror's origin, which a capsule import makes for blobs the source's
// checkouts use and this mirror lacks. It keeps origin's URL as configured:
// a thread's `git config` writes into the mirror's shared config, and one
// added an ssh insteadOf that the daemon has no key for, while git uses the
// longest matching insteadOf, which this one is. It sends the forge's token
// when infra names one, as a header, never in argv: on 5 Dec dev-hauke
// failed eleven imports of a private repository asking for a user name.
func originFetchEnv(cache, world, mirror string) []string {
	origin, err := runGit(mirror, nil, "config", "--get", "remote.origin.url")
	if err != nil || origin == "" {
		return nil
	}
	config := []string{"url." + origin + ".insteadOf", origin}
	if u, err := url.Parse(origin); err == nil && u.Scheme == "https" && u.Host != "" {
		if token := forgeToken(cache, world, u.Host); token != "" {
			credentials := base64.StdEncoding.EncodeToString([]byte("x-access-token:" + token))
			config = append(config, "http.https://"+u.Host+"/.extraHeader", "Authorization: Basic "+credentials)
		}
	}
	env := []string{"GIT_CONFIG_COUNT=" + strconv.Itoa(len(config)/2)}
	for i := 0; i < len(config); i += 2 {
		n := strconv.Itoa(i / 2)
		env = append(env, "GIT_CONFIG_KEY_"+n+"="+config[i], "GIT_CONFIG_VALUE_"+n+"="+config[i+1])
	}
	return env
}

// forgeToken reads host's token from the file world's forges.json names.
func forgeToken(cache, world, host string) string {
	b, err := os.ReadFile(filepath.Join(cache, world, "forges.json"))
	if err != nil {
		return ""
	}
	var f forgesFile
	if json.Unmarshal(b, &f) != nil {
		return ""
	}
	file := f.TokenFiles[host]
	if file == "" || !filepath.IsAbs(file) {
		return ""
	}
	token, err := os.ReadFile(file)
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(token))
}
