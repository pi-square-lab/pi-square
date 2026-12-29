//go:build !windows

package main

import (
	"fmt"
	"os"
	"syscall"
)

// run replaces this process with Electron so the CLI keeps the caller's PID,
// TTY, job control and signals exactly as a directly executed binary would.
func run(electron string, args []string, env []string) int {
	err := syscall.Exec(electron, append([]string{electron}, args...), env)
	fmt.Fprintln(os.Stderr, "pi-square:", err)
	return 1
}
