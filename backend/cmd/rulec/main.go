// rulec compiles a TinyGate .tgs rule script into a .tgc bytecode artifact.
//
// Usage:
//
//	go run ./cmd/rulec [-b64] <input.tgs> [output.tgc]
package main

import (
	"flag"
	"fmt"
	"os"
	"strings"

	"tinygate/rules"
)

func main() {
	b64 := flag.Bool("b64", false, "print the base64 tgc payload (for MQTT tgc-v1)")
	flag.Usage = func() {
		fmt.Fprintf(flag.CommandLine.Output(), "usage: rulec [-b64] <input.tgs> [output.tgc]\n")
		flag.PrintDefaults()
	}
	flag.Parse()
	if flag.NArg() < 1 || flag.NArg() > 2 {
		flag.Usage()
		os.Exit(2)
	}
	inPath := flag.Arg(0)
	outPath := ""
	if flag.NArg() == 2 {
		outPath = flag.Arg(1)
	} else if strings.HasSuffix(inPath, ".tgs") {
		outPath = strings.TrimSuffix(inPath, ".tgs") + ".tgc"
	} else {
		outPath = inPath + ".tgc"
	}

	src, err := os.ReadFile(inPath)
	if err != nil {
		fmt.Fprintf(os.Stderr, "rulec: read %s: %v\n", inPath, err)
		os.Exit(1)
	}
	rs, err := rules.Compile(string(src))
	if err != nil {
		fmt.Fprintf(os.Stderr, "rulec: compile failed: %v\n", err)
		os.Exit(1)
	}
	tgc, err := rules.EncodeTGC(rs)
	if err != nil {
		fmt.Fprintf(os.Stderr, "rulec: encode failed: %v\n", err)
		os.Exit(1)
	}
	if err := os.WriteFile(outPath, tgc, 0o644); err != nil {
		fmt.Fprintf(os.Stderr, "rulec: write %s: %v\n", outPath, err)
		os.Exit(1)
	}
	fmt.Fprintf(os.Stderr, "rulec: compiled %d rule(s) -> %s (%d bytes)\n", len(rs.Rules), outPath, len(tgc))
	if *b64 {
		fmt.Println(rules.Base64Encode(tgc))
	}
}
