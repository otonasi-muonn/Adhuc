//go:build !windows

package main

import "os"

// Outside Windows there is no OS-level cap yet: only the in-process watchdog
// (limitMemory) applies, which a single sudden allocation can outrun.
type memoryCap struct{}

func capMemory(*os.Process, uint64) (*memoryCap, error) { return &memoryCap{}, nil }

func (*memoryCap) close() {}

func (*memoryCap) peak() uint64 { return 0 }
