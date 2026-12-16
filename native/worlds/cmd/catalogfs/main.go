package main

import (
	"context"
	"flag"
	"fmt"
	"log"
	"os"
	"os/signal"
	"syscall"
	"time"

	"worlds/internal/catalog"
	"worlds/internal/serve"
)

var revision = "dev"

func main() {
	if len(os.Args) > 1 && (os.Args[1] == "version" || os.Args[1] == "--version") {
		fmt.Println(revision)
		return
	}
	cache := flag.String("cache", catalog.DefaultCacheRoot, "machine cache root containing <area>/catalog.json")
	mount := flag.String("mount", "/catalog", "read-only mount point for catalog areas")
	poll := flag.Duration("poll", 30*time.Second, "catalog refresh interval")
	nfsOnly := flag.String("nfs-listen", "", "serve loopback NFSv3 on this address without mounting (for testing)")
	flag.Parse()

	store := catalog.NewStore(*cache)
	if err := store.Refresh(); err != nil {
		log.Printf("initial catalog scan %s: %v", *cache, err)
	}
	defer store.Close()

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	go func() {
		ticker := time.NewTicker(*poll)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				if err := store.Refresh(); err != nil {
					log.Printf("catalog refresh: %v", err)
				}
				store.ReapIdle(5 * time.Minute)
			}
		}
	}()

	if *nfsOnly != "" {
		addr, err := serve.StartNFS(ctx, store, *nfsOnly)
		if err != nil {
			log.Fatalf("nfs server: %v", err)
		}
		log.Printf("catalogfs NFSv3 listening on %s (cache=%s)", addr, *cache)
		<-ctx.Done()
		return
	}

	log.Printf("catalogfs %s mounting %s from %s", revision, *mount, *cache)
	if err := serve.MountAndServe(ctx, store, *mount); err != nil {
		log.Fatalf("catalogfs: %v", err)
	}
}
