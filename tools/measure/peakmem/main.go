// peakmem runs a command and prints the peak working set and peak private
// bytes of that process (not its children), sampled every 5 ms.
package main

import (
	"fmt"
	"os"
	"os/exec"
	"syscall"
	"time"
	"unsafe"
)

type counters struct {
	cb                                                                                       uint32
	pageFaultCount                                                                           uint32
	peakWorkingSet, workingSet, qpPeakPaged, qpPaged, qpPeakNP, qpNP, pagefile, peakPagefile uintptr
}

var getInfo = syscall.NewLazyDLL("psapi.dll").NewProc("GetProcessMemoryInfo")

func main() {
	cmd := exec.Command(os.Args[1], os.Args[2:]...)
	cmd.Stdout, cmd.Stderr = os.Stdout, os.Stderr
	start := time.Now()
	if err := cmd.Start(); err != nil {
		panic(err)
	}
	h, err := syscall.OpenProcess(0x1000|0x0010, false, uint32(cmd.Process.Pid))
	if err != nil {
		panic(err)
	}
	var c counters
	done := make(chan struct{})
	go func() { cmd.Wait(); close(done) }()
	read := func() {
		c.cb = uint32(unsafe.Sizeof(c))
		getInfo.Call(uintptr(h), uintptr(unsafe.Pointer(&c)), uintptr(c.cb))
	}
	for {
		read()
		select {
		case <-done:
			read()
			fmt.Fprintf(os.Stderr, "parent peak working set %d MB, peak private %d MB, wall %d ms\n", c.peakWorkingSet>>20, c.peakPagefile>>20, time.Since(start).Milliseconds())
			return
		case <-time.After(5 * time.Millisecond):
		}
	}
}
