// Command pi-square-ssh-helper runs on a remote project host and answers requests
// from the pi-square desktop app over the SSH channel's stdio.
//
// It runs as the login user, listens on no socket, and needs nothing installed
// on the host: a single static binary uploaded by the desktop app.
package main

import (
	"fmt"
	"os"
	"path/filepath"

	"pi-square-ssh-helper/internal/protocol"
	"pi-square-ssh-helper/internal/server"
)

func main() {
	if len(os.Args) > 1 {
		switch os.Args[1] {
		case "--version", "version":
			fmt.Println(protocol.Version)
			return
		case "serve":
		default:
			fmt.Fprintf(os.Stderr, "usage: %s [serve|version]\n", filepath.Base(os.Args[0]))
			os.Exit(2)
		}
	}
	stateDir, err := server.ResolveStateDir()
	if err != nil {
		fmt.Fprintln(os.Stderr, "pi-square-ssh-helper:", err)
		os.Exit(1)
	}
	if err := server.New(server.Options{StateDir: stateDir}).Serve(os.Stdin, os.Stdout); err != nil {
		fmt.Fprintln(os.Stderr, "pi-square-ssh-helper:", err)
		os.Exit(1)
	}
}
