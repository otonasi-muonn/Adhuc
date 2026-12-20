// peakmem runs a command and prints, as a JSON line on standard error, the peak
// private memory of that process and of it together with every process it
// started (a job object counts them, also the short-lived ones). Windows only.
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

// jobLimits is JOBOBJECT_EXTENDED_LIMIT_INFORMATION on 64-bit Windows.
type jobLimits struct {
	basic                                                          [8]uint64
	io                                                             [6]uint64
	processMemory, jobMemory, peakProcessMemory, peakJobMemoryUsed uintptr
}

var (
	kernel    = syscall.NewLazyDLL("kernel32.dll")
	getInfo   = syscall.NewLazyDLL("psapi.dll").NewProc("GetProcessMemoryInfo")
	createJob = kernel.NewProc("CreateJobObjectW")
	assignJob = kernel.NewProc("AssignProcessToJobObject")
	queryJob  = kernel.NewProc("QueryInformationJobObject")
	must      = func(r uintptr, _ uintptr, err error) uintptr {
		if r == 0 {
			panic(err)
		}
		return r
	}
)

func main() {
	cmd := exec.Command(os.Args[1], os.Args[2:]...)
	cmd.Stdin, cmd.Stdout, cmd.Stderr = os.Stdin, os.Stdout, os.Stderr
	job := must(createJob.Call(0, 0))
	start := time.Now()
	if err := cmd.Start(); err != nil {
		panic(err)
	}
	h, err := syscall.OpenProcess(0x1000|0x0010|0x0100|0x0001, false, uint32(cmd.Process.Pid))
	if err != nil {
		panic(err)
	}
	must(assignJob.Call(job, uintptr(h)))
	err = cmd.Wait()
	wall := time.Since(start)
	var c counters
	c.cb = uint32(unsafe.Sizeof(c))
	must(getInfo.Call(uintptr(h), uintptr(unsafe.Pointer(&c)), uintptr(c.cb)))
	var l jobLimits
	must(queryJob.Call(job, 9, uintptr(unsafe.Pointer(&l)), unsafe.Sizeof(l), 0))
	fmt.Fprintf(os.Stderr, "{\"peakProcessMB\":%d,\"peakAllMB\":%d,\"wallMs\":%d}\n", c.peakPagefile>>20, l.peakJobMemoryUsed>>20, wall.Milliseconds())
	if err != nil {
		os.Exit(1)
	}
}
