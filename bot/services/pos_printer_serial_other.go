//go:build !windows

package services

import "fmt"

// Serial printers are only supported on Windows builds (the tarm/serial
// library does not compile on macOS/Linux). Other platforms can use network,
// web, or browser printing instead.
func sendSerial(data []byte, port string) error {
	return fmt.Errorf("serial printing is not supported on this platform (use network or browser printing)")
}
